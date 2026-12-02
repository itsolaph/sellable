import type {
  CheckQuote,
  CgExit,
  Holding,
  PoolInfo,
  Portfolio,
  Report,
  SecurityInfo,
  SourceRef,
} from '../shared/types.js';
import {
  cpImpactPct,
  cpOutUsd,
  DEFAULT_POOL_FEE_PCT,
  divergencePct,
  haircutPct,
  summarize,
} from '../shared/exit.js';
import { config, hasCoinGeckoKey } from './config.js';
import {
  getKeyedSecurity,
  getPoolsByIds,
  getSolPrice,
  getSolPriceOnchain,
  getTokenInfo,
  type KeyedSecurity,
  type TokenMeta,
} from './coingecko.js';
import { quoteToUsdc } from './jupiter.js';
import {
  getMintAccounts,
  getSolLamports,
  isValidAddress,
  mergeByMint,
  scanTokenAccounts,
  USDC_MINT,
  WSOL_MINT,
  type MergedTokenAccount,
  type MintAccount,
} from './solana.js';

/** Lamports kept for the fee of a swap; the rest of SOL is sellable. */
const FEE_RESERVE_LAMPORTS = 2_000_000;
const SOL_IMAGE = 'https://coin-images.coingecko.com/coins/images/4128/large/solana.png';
const DIVERGENCE_FLAG_PCT = 15;

function ref(at: string, label: string, endpoint: string, detail: string, href?: string): SourceRef {
  return { label, endpoint, at, detail, href };
}

function noExit(status: CgExit['status'], at: string, note: string, src?: SourceRef): CgExit {
  return {
    status,
    outUsd: 0,
    impactPct: null,
    haircutPct: status === 'no-pool' || status === 'blocked' ? 100 : 0,
    model: 'none',
    tokenSideUsd: null,
    feePct: null,
    pool: null,
    source: src ?? ref(at, 'Sellable estimate', 'No pool used', note),
    note,
  };
}

/** Token security: a hard zero only when the holder truly cannot exit. */
export function securityFor(
  frozenShare: number,
  mintAccount: MintAccount | undefined,
  keyed: KeyedSecurity | null,
  at: string,
): SecurityInfo {
  const hasData = Boolean(mintAccount || keyed);
  const mintAuthority = keyed?.mintAuthority ?? mintAccount?.mintAuthority ?? null;
  const freezeAuthority = keyed?.freezeAuthority ?? mintAccount?.freezeAuthority ?? null;
  const src =
    keyed?.source ??
    ref(
      at,
      'Solana RPC · mint account',
      'getMultipleAccounts(mint, jsonParsed)',
      'mintAuthority and freezeAuthority read from the mint',
      'https://solana.com/docs/rpc/http/getmultipleaccounts',
    );

  let verdict: SecurityInfo['verdict'] = 'ok';
  let hardZero = false;
  let note: string | null = null;

  if (frozenShare >= 0.999) {
    verdict = 'frozen';
    hardZero = true;
    note = 'Every token account for this mint is frozen; the balance cannot be transferred.';
  } else if (keyed?.honeypot === true) {
    verdict = 'honeypot';
    hardZero = true;
    note = 'CoinGecko reports this token as a honeypot.';
  } else if (mintAuthority && freezeAuthority) {
    verdict = 'issuer-control';
    hardZero = true;
    note = 'The issuer can mint new supply and freeze any account. Treated as $0 cashable.';
  } else if (freezeAuthority) {
    note = 'The issuer can freeze this balance, so the exit is not guaranteed by the token itself.';
  } else if (mintAuthority) {
    note = 'The issuer can mint more supply.';
  } else if (!hasData) {
    verdict = 'unknown';
    note = 'Mint authority data was unavailable for this token.';
  }

  if (frozenShare > 0 && frozenShare < 0.999) {
    note = `${(frozenShare * 100).toFixed(0)}% of the balance sits in frozen accounts and is excluded from the exit.`;
  }

  return {
    mintAuthority,
    freezeAuthority,
    frozenShare,
    holders: keyed?.holders ?? null,
    verdict,
    hardZero,
    note,
    source: src,
  };
}

/**
 * CoinGecko pool-reserve estimate for one holding.
 *
 * @param markedUsd   total marked value, including any frozen part
 * @param sellableUsd marked value of the part that can actually be transferred
 */
export function cgEstimate(
  markedUsd: number,
  sellableUsd: number,
  pool: PoolInfo | null,
  security: SecurityInfo | null,
  at: string,
): CgExit {
  if (security?.hardZero) {
    return {
      status: 'blocked',
      outUsd: 0,
      impactPct: null,
      haircutPct: 100,
      model: 'none',
      tokenSideUsd: null,
      feePct: null,
      pool,
      source: security.source,
      note: security.note,
    };
  }
  if (markedUsd <= 0) return noExit('no-mark', at, 'No CoinGecko mark for this mint.');
  if (!pool || pool.reserveUsd <= 0) {
    return noExit('no-pool', at, 'CoinGecko lists no pool with reserves for this mint.');
  }

  const tokenSideUsd = pool.reserveUsd / 2;
  const feePct = pool.feePct ?? DEFAULT_POOL_FEE_PCT;
  const outUsd = cpOutUsd(sellableUsd, tokenSideUsd, feePct);
  const impact = cpImpactPct(sellableUsd, tokenSideUsd);
  const note =
    pool.model === 'concentrated'
      ? 'Concentrated pool: constant-product impact is an upper bound on the real impact.'
      : pool.feePct === null
        ? `Pool fee not reported by CoinGecko; ${DEFAULT_POOL_FEE_PCT}% assumed.`
        : null;

  return {
    status: 'pool',
    outUsd,
    impactPct: impact,
    haircutPct: haircutPct(markedUsd, outUsd),
    model: 'constant-product',
    tokenSideUsd,
    feePct,
    pool,
    source: pool.source,
    note,
  };
}

function cashExit(amountUsd: number, at: string): CgExit {
  return {
    status: 'cash',
    outUsd: amountUsd,
    impactPct: 0,
    haircutPct: 0,
    model: 'cash',
    tokenSideUsd: null,
    feePct: 0,
    pool: null,
    source: ref(
      at,
      'Cash position',
      'USDC mint balance, 1:1 to USD',
      'No swap needed',
      'https://www.circle.com/usdc',
    ),
    note: null,
  };
}

function dustExit(at: string): CgExit {
  return noExit(
    'dust',
    at,
    'Below the top holdings cut; not valued.',
    ref(at, 'Sellable scope', 'Top holdings cut', 'Outside the valued set'),
  );
}

export function holdingFlags(holding: Holding): string[] {
  const flags: string[] = [];
  if (!holding.hasMark) flags.push('no mark');
  if (holding.security?.verdict === 'frozen') flags.push('accounts frozen');
  if (holding.security?.verdict === 'issuer-control') flags.push('issuer can mint and freeze');
  if (holding.security?.verdict === 'honeypot') flags.push('honeypot');
  if (holding.security?.verdict !== 'frozen' && (holding.security?.frozenShare ?? 0) > 0) {
    flags.push(`${Math.round((holding.security?.frozenShare ?? 0) * 100)}% frozen`);
  }
  if (
    holding.security?.verdict === 'ok' &&
    holding.security.freezeAuthority &&
    !holding.security.mintAuthority
  ) {
    flags.push('issuer can freeze');
  }
  if (holding.cg.status === 'no-pool') flags.push('no pool');
  if (holding.cg.status === 'jup-fallback') flags.push('CG pool missing');
  if (holding.cg.status === 'pool' && holding.cg.impactPct !== null && holding.cg.impactPct >= 10) {
    flags.push('over 10% impact');
  }
  if (holding.pool && holding.pool.reserveUsd > 0 && holding.pool.reserveUsd < 10_000) {
    flags.push('thin pool');
  }
  if (holding.pool && holding.pool.model === 'concentrated') flags.push('concentrated pool');
  if (holding.divergenceFlag) flags.push(`CG vs Jupiter ${Math.round(holding.divergencePct ?? 0)}%`);
  if (holding.check?.status === 'no-route') flags.push('Jupiter: no route');
  return flags;
}

function attachFlags(holdings: Holding[]): void {
  for (const holding of holdings) holding.flags = holdingFlags(holding);
}

const now = (): string => new Date().toISOString();

export interface LoadOptions {
  scopeLimit?: number;
  checkLimit?: number;
}

function baseHolding(partial: Partial<Holding> & Pick<Holding, 'mint'>): Holding {
  return {
    symbol: partial.mint.slice(0, 4),
    name: 'Unlisted token',
    image: null,
    decimals: 0,
    rawAmount: '0',
    amount: 0,
    sellableAmount: 0,
    program: 'spl-token',
    accountCount: 1,
    priceUsd: 0,
    hasMark: false,
    priceSource: null,
    markedUsd: 0,
    sellableUsd: 0,
    liquidityUsd: null,
    pool: null,
    cg: noExit('no-mark', now(), 'Not weighed yet.'),
    check: null,
    divergencePct: null,
    divergenceFlag: false,
    security: null,
    flags: [],
    inScope: false,
    rank: 0,
    ...partial,
  };
}

function markedHolding(account: MergedTokenAccount, meta: TokenMeta | undefined, marketAt: string): Holding {
  const hasMark = Boolean(meta && meta.priceUsd > 0);
  const priceUsd = hasMark ? meta!.priceUsd : 0;
  return baseHolding({
    mint: account.mint,
    symbol: meta?.symbol || `${account.mint.slice(0, 4)}…`,
    name: meta?.name || 'Unlisted token',
    image: meta?.image ?? null,
    decimals: account.decimals,
    rawAmount: account.sellableRawAmount,
    amount: account.uiAmount,
    sellableAmount: account.sellableAmount,
    program: account.program,
    accountCount: account.accountCount,
    priceUsd,
    hasMark,
    priceSource: hasMark ? meta!.source : null,
    markedUsd: account.uiAmount * priceUsd,
    sellableUsd: account.sellableAmount * priceUsd,
    liquidityUsd: meta?.liquidityUsd ?? null,
    cg: noExit(
      'no-mark',
      marketAt,
      hasMark ? 'Not weighed yet.' : 'No CoinGecko mark for this mint.',
    ),
  });
}

/**
 * Stage 1: accounts, CoinGecko marks, pools, security and the CG estimate.
 * No Jupiter calls here, so the UI can paint the table before the check column.
 */
export async function loadPortfolio(address: string, options: LoadOptions = {}): Promise<Portfolio> {
  if (!isValidAddress(address)) throw new Error('That is not a valid Solana address.');
  const scopeLimit = Math.max(1, Math.min(100, options.scopeLimit ?? config.scopeLimit));
  const checkLimit = Math.max(0, Math.min(20, options.checkLimit ?? config.checkLimit));
  const startedAt = now();

  const [solLamports, scan] = await Promise.all([getSolLamports(address), scanTokenAccounts(address)]);
  const merged = mergeByMint(scan.accounts);
  const mints = [...new Set([...merged.map((a) => a.mint), WSOL_MINT])];

  const [tokenInfo, solPrice] = await Promise.all([getTokenInfo(mints), getSolPrice()]);
  const solFallback = solPrice ?? (await getSolPriceOnchain());

  const holdings: Holding[] = [];
  if (solLamports > 0) {
    const amount = Math.max(0, solLamports - FEE_RESERVE_LAMPORTS) / 1e9;
    if (amount > 0) {
      const priceUsd = solFallback?.priceUsd ?? 0;
      holdings.push(
        baseHolding({
          mint: WSOL_MINT,
          symbol: 'SOL',
          name: 'Solana',
          image: SOL_IMAGE,
          decimals: 9,
          rawAmount: String(Math.max(0, solLamports - FEE_RESERVE_LAMPORTS)),
          amount,
          sellableAmount: amount,
          priceUsd,
          hasMark: priceUsd > 0,
          priceSource: solFallback?.source ?? null,
          markedUsd: amount * priceUsd,
          sellableUsd: amount * priceUsd,
          liquidityUsd: tokenInfo.get(WSOL_MINT)?.liquidityUsd ?? null,
          cg: noExit('no-mark', startedAt, priceUsd > 0 ? 'Not weighed yet.' : 'No SOL mark.'),
        }),
      );
    }
  }

  for (const account of merged) {
    if (account.uiAmount <= 0) continue;
    holdings.push(markedHolding(account, tokenInfo.get(account.mint), startedAt));
  }

  holdings.sort((a, b) => b.markedUsd - a.markedUsd || a.symbol.localeCompare(b.symbol));
  holdings.forEach((h, index) => {
    h.rank = index;
  });

  const scope = holdings.filter((h) => h.hasMark).slice(0, scopeLimit);
  const scopeMints = new Set(scope.map((h) => h.mint));
  for (const holding of holdings) holding.inScope = scopeMints.has(holding.mint);

  const poolIds: string[] = [];
  for (const holding of scope) {
    const meta = tokenInfo.get(holding.mint);
    poolIds.push(...(meta?.topPoolIds ?? []).slice(0, 3));
  }
  const pools = await getPoolsByIds(poolIds);

  const mintAccounts = await getMintAccounts(
    scope.filter((h) => h.mint !== WSOL_MINT).map((h) => h.mint),
  );

  const keyedSecurity = new Map<string, KeyedSecurity | null>();
  if (hasCoinGeckoKey()) {
    for (const holding of scope.slice(0, 12)) {
      if (holding.mint === WSOL_MINT) continue;
      keyedSecurity.set(holding.mint, await getKeyedSecurity(holding.mint));
    }
  }

  const sources: SourceRef[] = [...scan.sources];
  if (solFallback) sources.push(solFallback.source);

  for (const holding of holdings) {
    const meta = tokenInfo.get(holding.mint);
    if (meta) sources.push(meta.source);

    if (!holding.inScope) {
      holding.cg = dustExit(startedAt);
      continue;
    }
    if (holding.mint === USDC_MINT) {
      holding.cg = cashExit(holding.sellableUsd, startedAt);
      continue;
    }

    let deepest: PoolInfo | null = null;
    for (const id of (meta?.topPoolIds ?? []).slice(0, 3)) {
      const pool = pools.get(id);
      if (pool && pool.reserveUsd > (deepest?.reserveUsd ?? 0)) deepest = pool;
    }
    if (deepest) {
      deepest = { ...deepest, deepest: true };
      sources.push(deepest.source);
    }
    holding.pool = deepest;

    const account = merged.find((a) => a.mint === holding.mint);
    const security =
      holding.mint === WSOL_MINT
        ? null
        : securityFor(
            account?.frozenShare ?? 0,
            mintAccounts.get(holding.mint),
            keyedSecurity.get(holding.mint) ?? null,
            startedAt,
          );
    if (security) sources.push(security.source);
    holding.security = security;

    holding.cg = cgEstimate(holding.markedUsd, holding.sellableUsd, deepest, security, startedAt);
    if (holding.cg.source) sources.push(holding.cg.source);
  }

  attachFlags(holdings);

  const uniqueSources = new Map<string, SourceRef>();
  for (const item of sources) {
    if (!item.at) continue;
    uniqueSources.set(`${item.label}|${item.endpoint}|${item.at}`, item);
  }

  return {
    address,
    fetchedAt: startedAt,
    solLamports,
    solPriceUsd: solFallback?.priceUsd ?? null,
    totalTokenAccounts: scan.totalTokenAccounts,
    emptyAccounts: scan.empty,
    holdings,
    sources: [...uniqueSources.values()],
    scopeLimit,
    checkLimit,
    plan: config.plan,
    hasKey: hasCoinGeckoKey(),
  };
}

/** Which rows get the independent Jupiter check: top value plus any CG pool gap. */
export function pickCheckTargets(portfolio: Portfolio): Holding[] {
  const scope = portfolio.holdings.filter((h) => h.inScope && h.hasMark);
  const chosen = new Map<string, Holding>();
  const byValue = [...scope].sort((a, b) => b.markedUsd - a.markedUsd);
  for (const holding of byValue.slice(0, Math.max(0, portfolio.checkLimit - 2))) {
    chosen.set(holding.mint, holding);
  }
  for (const holding of byValue) {
    if (chosen.size >= portfolio.checkLimit) break;
    if (holding.cg.status === 'no-pool') chosen.set(holding.mint, holding);
  }
  for (const holding of byValue) {
    if (chosen.size >= portfolio.checkLimit) break;
    if (!chosen.has(holding.mint)) chosen.set(holding.mint, holding);
  }
  return [...chosen.values()].filter((h) => h.cg.status !== 'blocked' && h.mint !== USDC_MINT);
}

function applyCheck(holding: Holding, check: CheckQuote): void {
  holding.check = check;
  if (check.status === 'ok') {
    if (holding.cg.status === 'no-pool') {
      holding.cg = {
        ...holding.cg,
        status: 'jup-fallback',
        outUsd: check.outUsd,
        impactPct: check.priceImpactPct,
        haircutPct: haircutPct(holding.markedUsd, check.outUsd),
        model: 'jupiter',
        source: check.source,
        note: 'No pool in CoinGecko’s index for this mint; the Jupiter route is used.',
      };
    }
    if (holding.cg.status === 'pool' || holding.cg.status === 'jup-fallback') {
      holding.divergencePct = divergencePct(holding.cg.outUsd, check.outUsd);
      holding.divergenceFlag =
        holding.divergencePct !== null && holding.divergencePct > DIVERGENCE_FLAG_PCT;
    }
  }
  attachFlags([holding]);
}

export type StreamEvent =
  | { event: 'phase'; data: { stage: string; detail: string } }
  | { event: 'portfolio'; data: Portfolio }
  | { event: 'estimate'; data: { mint: string; cg: CgExit; pool: PoolInfo | null } }
  | {
      event: 'check';
      data: { mint: string; check: CheckQuote; totals: ReturnType<typeof summarize> };
    }
  | { event: 'done'; data: { totals: ReturnType<typeof summarize>; finishedAt: string } }
  | { event: 'error'; data: { message: string } };

export async function getReport(address: string, options: LoadOptions = {}): Promise<Report> {
  const portfolio = await loadPortfolio(address, options);
  for (const holding of pickCheckTargets(portfolio)) {
    const check = await quoteToUsdc(holding.mint, holding.rawAmount);
    applyCheck(holding, check);
    if (check.status === 'ok') portfolio.sources.push(check.source);
  }
  attachFlags(portfolio.holdings);
  return {
    ...portfolio,
    totals: summarize(portfolio.holdings),
    finishedAt: now(),
  };
}

export async function streamReport(
  address: string,
  send: (event: StreamEvent['event'], data: unknown) => void,
  signal?: AbortSignal,
): Promise<void> {
  try {
    send('phase', { stage: 'accounts', detail: 'Reading SPL and Token-2022 accounts from mainnet' });
    const portfolio = await loadPortfolio(address);
    if (signal?.aborted) return;
    send('portfolio', portfolio);
    for (const holding of portfolio.holdings) {
      send('estimate', { mint: holding.mint, cg: holding.cg, pool: holding.pool });
    }

    const targets = pickCheckTargets(portfolio);
    send('phase', {
      stage: 'checks',
      detail: `Checking ${targets.length} CoinGecko estimates against a live Jupiter quote`,
    });
    for (const holding of targets) {
      if (signal?.aborted) return;
      const check = await quoteToUsdc(holding.mint, holding.rawAmount);
      applyCheck(holding, check);
      if (check.status === 'ok') portfolio.sources.push(check.source);
      send('check', { mint: holding.mint, check, totals: summarize(portfolio.holdings) });
    }

    attachFlags(portfolio.holdings);
    if (signal?.aborted) return;
    send('done', { totals: summarize(portfolio.holdings), finishedAt: now() });
  } catch (error) {
    send('error', {
      message: error instanceof Error ? error.message : 'The weigh failed.',
    });
  }
}
