import type { PoolInfo, PoolModel, SourceRef } from '../shared/types.js';
import { Queue, sleep, TtlCache } from './cache.js';
import {
  coingeckoBase,
  coingeckoHeaders,
  config,
  hasCoinGeckoKey,
  onchainBase,
  onchainKeyed,
} from './config.js';
import { fetchJson } from './http.js';
import { WSOL_MINT } from './solana.js';

const cache = new TtlCache();
/**
 * GeckoTerminal's public tier allows about 30 calls a minute per IP, and this host
 * shares that budget. Measured on 2 Dec 2026: a 6 s gap still returned 429 on the
 * fifth call, so the queue is deliberately slower than the docs and every 429 is
 * retried with a long backoff rather than cached as a failure.
 */
const publicQueue = new Queue(6500);
/** The keyed onchain API allows hundreds of calls a minute; keep a small gap anyway. */
const keyedQueue = new Queue(150);
const gtQueue = { run: <T>(fn: () => Promise<T>): Promise<T> => (onchainKeyed() ? keyedQueue : publicQueue).run(fn) };
const onchainEndpoint = (path: string): string =>
  onchainKeyed() ? `GET /api/v3/onchain${path}` : `GET /api/v2${path}`;

interface GtTokenAttributes {
  address: string;
  name: string;
  symbol: string;
  decimals: number;
  image_url?: string | null;
  price_usd?: string | null;
  total_reserve_in_usd?: string | null;
  fdv_usd?: string | null;
  market_cap_usd?: string | null;
  coingecko_coin_id?: string | null;
}

interface GtToken {
  id: string;
  attributes: GtTokenAttributes;
  relationships?: {
    top_pools?: { data?: { id: string }[] };
  };
}

interface GtPoolAttributes {
  address: string;
  name?: string;
  pool_name?: string;
  reserve_in_usd?: string | null;
  pool_created_at?: string | null;
  base_token_price_usd?: string | null;
  quote_token_price_usd?: string | null;
  pool_fee_percentage?: string | number | null;
  volume_usd?: { h24?: string | null } | null;
}

interface GtPool {
  id: string;
  attributes: GtPoolAttributes;
  relationships?: { dex?: { data?: { id?: string } } };
}

export interface TokenMeta {
  mint: string;
  symbol: string;
  name: string;
  image: string | null;
  priceUsd: number;
  liquidityUsd: number | null;
  /** Market cap and FDV from the same tokens/multi payload. Null when absent. */
  marketCapUsd: number | null;
  fdvUsd: number | null;
  topPoolIds: string[];
  at: string;
  source: SourceRef;
}

function num(value: string | number | null | undefined): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** A positive number, or null when the field is absent, empty or zero. */
function optionalNum(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** GeckoTerminal uses these dex ids for concentrated or dynamic liquidity. */
export function poolModel(dex: string): PoolModel {
  const id = dex.toLowerCase();
  if (
    id.includes('clmm') ||
    id.includes('whirlpool') ||
    id.includes('dlmm') ||
    id.includes('concentrated') ||
    id.includes('infinity')
  ) {
    return 'concentrated';
  }
  if (
    id.includes('raydium') ||
    id.includes('orca') ||
    id.includes('meteora') ||
    id.includes('pump') ||
    id.includes('fluxbeam') ||
    id.includes('saber') ||
    id.includes('lifinity') ||
    id.includes('aldrin')
  ) {
    return 'constant-product';
  }
  return 'unknown';
}

function tokenSource(at: string, count: number): SourceRef {
  return {
    label: 'CoinGecko: GeckoTerminal token info',
    endpoint: onchainEndpoint('/networks/solana/tokens/multi/{addresses}'),
    at,
    detail: `${count} token${count === 1 ? '' : 's'} in this response`,
    href: 'https://docs.coingecko.com/reference/onchain-tokens-multi',
  };
}

/**
 * Public GeckoTerminal token info. Batched 30 at a time and cached per mint, so a
 * 150-token wallet costs five calls, not 150. This is the price and pool source;
 * it works without a key, and a paid key moves it to the keyed onchain API.
 */
export async function getTokenInfo(mints: string[]): Promise<Map<string, TokenMeta>> {
  const unique = [...new Set(mints)];
  const out = new Map<string, TokenMeta>();
  const missing: string[] = [];

  for (const mint of unique) {
    const hit = cache.get<TokenMeta | null>(`gt:token:${mint}`);
    if (hit) out.set(mint, hit);
    else if (hit === null) continue;
    else missing.push(mint);
  }

  for (let i = 0; i < missing.length; i += 30) {
    const chunk = missing.slice(i, i + 30);
    const url = `${onchainBase()}/networks/solana/tokens/multi/${chunk.join(',')}`;
    let payload: { data?: GtToken[] } | null = null;
    let at = '';
    for (let attempt = 0; attempt < 3 && !payload; attempt++) {
      try {
        const response = await gtQueue.run(() =>
          fetchJson<{ data?: GtToken[] }>(url, {
            timeoutMs: 25_000,
            retries: 2,
            headers: onchainKeyed() ? coingeckoHeaders() : {},
          }),
        );
        payload = response.data;
        at = response.at;
      } catch {
        await sleep(5_000 + attempt * 4_000);
      }
    }
    if (!payload) continue; // Leave uncached so the next weigh tries again.
    const found = new Map<string, TokenMeta>();
    for (const token of payload.data ?? []) {
      const a = token.attributes;
      found.set(a.address, {
        mint: a.address,
        symbol: a.symbol || `${a.address.slice(0, 4)}…`,
        name: a.name || 'Unknown token',
        image: a.image_url || null,
        priceUsd: num(a.price_usd),
        liquidityUsd: a.total_reserve_in_usd ? num(a.total_reserve_in_usd) : null,
        marketCapUsd: optionalNum(a.market_cap_usd),
        fdvUsd: optionalNum(a.fdv_usd),
        topPoolIds: (token.relationships?.top_pools?.data ?? [])
          .map((p) => p.id.replace(/^solana_/, ''))
          .filter(Boolean),
        at,
        source: tokenSource(at, (payload.data ?? []).length),
      });
    }
    for (const mint of chunk) {
      const meta = found.get(mint) ?? null;
      cache.set(`gt:token:${mint}`, meta, meta ? 600_000 : 300_000);
      if (meta) out.set(mint, meta);
    }
  }
  return out;
}

export async function getPoolsByIds(ids: string[]): Promise<Map<string, PoolInfo>> {
  const unique = [...new Set(ids.filter(Boolean))];
  const out = new Map<string, PoolInfo>();
  const missing: string[] = [];
  for (const id of unique) {
    const hit = cache.get<PoolInfo>(`gt:pool:${id}`);
    if (hit) out.set(id, hit);
    else missing.push(id);
  }

  for (let i = 0; i < missing.length; i += 30) {
    const chunk = missing.slice(i, i + 30);
    const url = `${onchainBase()}/networks/solana/pools/multi/${chunk.join(',')}`;
    let payload: { data?: GtPool[] } | null = null;
    let at = '';
    for (let attempt = 0; attempt < 3 && !payload; attempt++) {
      try {
        const response = await gtQueue.run(() =>
          fetchJson<{ data?: GtPool[] }>(url, {
            timeoutMs: 25_000,
            retries: 2,
            headers: onchainKeyed() ? coingeckoHeaders() : {},
          }),
        );
        payload = response.data;
        at = response.at;
      } catch {
        await sleep(5_000 + attempt * 4_000);
      }
    }
    if (!payload) continue;
    for (const pool of payload.data ?? []) {
      const a = pool.attributes;
      const dex = pool.relationships?.dex?.data?.id || 'unknown dex';
      const price = num(a.base_token_price_usd) || num(a.quote_token_price_usd);
      const feeRaw = a.pool_fee_percentage;
      const info: PoolInfo = {
        address: a.address,
        name: a.pool_name || a.name || 'Unnamed pool',
        dex,
        reserveUsd: num(a.reserve_in_usd),
        createdAt: a.pool_created_at || null,
        priceUsd: price || null,
        feePct: feeRaw === null || feeRaw === undefined ? null : num(feeRaw),
        model: poolModel(dex),
        volume24hUsd: a.volume_usd ? optionalNum(a.volume_usd.h24) : null,
        deepest: false,
        source: {
          label: 'CoinGecko: GeckoTerminal pool info',
          endpoint: onchainEndpoint('/networks/solana/pools/multi/{addresses}'),
          at,
          detail: `${a.pool_name || a.name || a.address}`,
          href: 'https://docs.coingecko.com/reference/onchain-pools-multi',
        },
      };
      cache.set(`gt:pool:${a.address}`, info, 600_000);
      out.set(a.address, info);
    }
  }
  return out;
}

export interface SolPrice {
  priceUsd: number;
  at: string;
  source: SourceRef;
}

export async function getSolPrice(): Promise<SolPrice | null> {
  const key = 'cg:sol-price';
  const hit = cache.get<SolPrice>(key);
  if (hit) return hit;
  try {
    const url = `${coingeckoBase()}/simple/price?ids=solana&vs_currencies=usd`;
    const { data, at } = await fetchJson<{ solana?: { usd?: number } }>(url, {
      headers: coingeckoHeaders(),
      timeoutMs: 12_000,
      retries: 3,
    });
    const priceUsd = Number(data.solana?.usd ?? 0);
    if (!priceUsd) return null;
    const value: SolPrice = {
      priceUsd,
      at,
      source: {
        label: 'CoinGecko: simple price',
        endpoint: 'GET /simple/price?ids=solana&vs_currencies=usd',
        at,
        detail: `SOL $${priceUsd.toFixed(2)}`,
        href: 'https://docs.coingecko.com/reference/simple-price',
      },
    };
    cache.set(key, value, 60_000);
    return value;
  } catch {
    return null;
  }
}

/** Fallback SOL mark from the public onchain token endpoint. */
export async function getSolPriceOnchain(): Promise<SolPrice | null> {
  const tokens = await getTokenInfo([WSOL_MINT]);
  const meta = tokens.get(WSOL_MINT);
  if (!meta || !meta.priceUsd) return null;
  return { priceUsd: meta.priceUsd, at: meta.at, source: meta.source };
}

export interface KeyedSecurity {
  mintAuthority: string | null;
  freezeAuthority: string | null;
  holders: number | null;
  honeypot: boolean | null;
  source: SourceRef;
}

/**
 * Keyed CoinGecko onchain token info. Only called when a key is present; the
 * public endpoint answers 401 without one. Fields absent from the plan's response
 * stay null and the caller keeps the onchain mint-account reading.
 */
export async function getKeyedSecurity(mint: string): Promise<KeyedSecurity | null> {
  if (!hasCoinGeckoKey()) return null;
  const key = `cg:security:${mint}`;
  const hit = cache.get<KeyedSecurity | null>(key);
  if (hit !== undefined) return hit;
  try {
    const url = `${coingeckoBase()}/onchain/networks/solana/tokens/${mint}/info`;
    const { data, at } = await fetchJson<{ data?: { attributes?: Record<string, unknown> } }>(
      url,
      { headers: coingeckoHeaders(), timeoutMs: 15_000, retries: 2 },
    );
    const a = data.data?.attributes ?? {};
    const holdersRaw = a.holders as { count?: number } | number | undefined;
    const holders =
      typeof holdersRaw === 'number' ? holdersRaw : (holdersRaw?.count ?? null);
    const honeypotRaw = a.is_honeypot ?? a.honeypot;
    const value: KeyedSecurity = {
      mintAuthority: (a.mint_authority as string | null) ?? null,
      freezeAuthority: (a.freeze_authority as string | null) ?? null,
      holders,
      honeypot: typeof honeypotRaw === 'boolean' ? honeypotRaw : null,
      source: {
        label: 'CoinGecko: onchain token info',
        endpoint: `GET /onchain/networks/solana/tokens/${mint}/info`,
        at,
        detail: 'keyed endpoint: holders and any security fields it returns',
        href: 'https://docs.coingecko.com/reference/token-info',
      },
    };
    cache.set(key, value, 180_000);
    return value;
  } catch {
    cache.set(key, null, 60_000);
    return null;
  }
}
