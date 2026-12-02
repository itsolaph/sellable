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
  isHardToSell,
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
import { pickDeepestPool } from './pools.js';
import {
  getMintAccounts,
  getSolLamports,
  isValidAddress,
  mergeByMint,
  scanTokenAccounts,
  USDC_MINT,
  USDT_MINT,
  WSOL_MINT,
  type MergedTokenAccount,
  type MintAccount,
} from './solana.js';

/** Lamports kept for the fee of a swap; the rest of SOL is sellable. */
const FEE_RESERVE_LAMPORTS = 2_000_000;
const SOL_IMAGE = 'https://coin-images.coingecko.com/coins/images/4128/large/solana.png';
const DIVERGENCE_FLAG_PCT = 15;

/** Stablecoins held as cash: no swap modelled, 1:1 to USD at the CoinGecko mark. */
const CASH_MINTS: Record<string, { name: string; href: string }> = {
  [USDC_MINT]: { name: 'USDC', href: 'https://www.circle.com/usdc' },
  [USDT_MINT]: { name: 'USDT', href: 'https://tether.to' },
};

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

/**
 * Token security. A hard zero only when the holder truly cannot sell: every
 * account of this mint in the wallet is frozen, or CoinGecko reports a honeypot.
 * A live mint or freeze authority is a caution shown on the row, never a zero:
 * most stablecoins keep both.
 */
export function securityFor(
  frozenShare: number,
  mintAccount: MintAccount | undefined,
  keyed: KeyedSecurity | null,
  at: string,
): SecurityInfo {
  const hasData = Boolean(mintAccount || keyed);
  const mintAuthority = keyed?.mintAuthority ?? mintAccount?.mintAuthority ?? null;
  const freezeAuthority = keyed?.freezeAuthority ?? mintAccount?.freezeAuthority ?? null;
  const issuerRisk = Boolean(mintAuthority || freezeAuthority);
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
  const notes: string[] = [];

  if (frozenShare >= 0.999) {
    verdict = 'frozen';
    hardZero = true;
    notes.push('Every token account for this mint in the wallet is frozen, so it cannot be sold.');
  } else if (keyed?.honeypot === true) {
    verdict = 'honeypot';
    hardZero = true;
    notes.push('CoinGecko reports this token as a honeypot: it can be bought but not sold.');
  } else if (issuerRisk) {
    verdict = 'issuer-control';
    const can =
      mintAuthority && freezeAuthority
        ? 'The creator can freeze accounts and mint more.'
        : freezeAuthority
          ? 'The creator can freeze this token in any account.'
          : 'The creator can mint more of this token.';
    notes.push(`${can} The estimate still uses the market price; this is a caution, not a deduction.`);
  } else if (!hasData) {
    verdict = 'unknown';
    notes.push('Mint authority data was unavailable for this token.');
  }

  if (frozenShare > 0 && frozenShare < 0.999) {
    notes.push(
      `${(frozenShare * 100).toFixed(0)}% of the balance sits in frozen accounts and is left out of the sale.`,
    );
  }

  return {
    mintAuthority,
    freezeAuthority,
    frozenShare,
    holders: keyed?.holders ?? null,
    verdict,
    hardZero,
    issuerRisk,
    note: notes.length ? notes.join(' ') : null,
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
  if (markedUsd <= 0) return noExit('no-mark', at, 'No CoinGecko price for this mint.');
  if (!pool || pool.reserveUsd <= 0) {
    return noExit('no-pool', at, 'CoinGecko lists no pool with reserves for this mint.');
  }

  const tokenSideUsd = pool.reserveUsd / 2;
  const feePct = pool.feePct ?? DEFAULT_POOL_FEE_PCT;
  const outUsd = cpOutUsd(sellableUsd, tokenSideUsd, feePct);
  const impact = cpImpactPct(sellableUsd, tokenSideUsd, feePct);
  const note =
    pool.model === 'concentrated'
      ? 'Concentrated pool: the constant-product price drop is an upper bound on the real one.'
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

export function cashExit(mint: string, markedUsd: number, sellableUsd: number, at: string): CgExit {
  const cash = CASH_MINTS[mint] ?? { name: 'Stablecoin', href: undefined };
  return {
    status: 'cash',
    outUsd: sellableUsd,
    impactPct: 0,
    haircutPct: haircutPct(markedUsd, sellableUsd),
    model: 'cash',
    tokenSideUsd: null,
    feePct: 0,
    pool: null,
    source: ref(at, 'Cash position', `${cash.name} balance, 1:1 to USD`, 'No swap needed', cash.href),
    note: `${cash.name} is counted as cash at its CoinGecko mark. No swap is modelled.`,
  };
}

/**
 * SOL sells on the SOL/USDC market, which is deep enough that a wallet-sized sale
 * barely moves the price. It is treated as a major rather than priced against one
 * indexed pool, whose reported reserve can be wrong for the busiest pairs.
 */
export function majorExit(markedUsd: number, sellableUsd: number, at: string): CgExit {
  return {
    status: 'major',
    outUsd: sellableUsd,
    impactPct: 0,
    haircutPct: haircutPct(markedUsd, sellableUsd),
    model: 'major',
    tokenSideUsd: null,
    feePct: null,
    pool: null,
    source: ref(
      at,
      'Sellable estimate',
      'SOL treated as a major: sold on the SOL/USDC market',
      'Deep market; no price drop or fee modelled. The Jupiter check shows the live quote.',
    ),
    note:
      'Treated as a major: sold on the SOL/USDC market at the CoinGecko price, with no price drop modelled. The Jupiter check is the live quote.',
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

/** Short, plain flags shown under the token name. */
export function holdingFlags(holding: Holding): string[] {
  const flags: string[] = [];
  const security = holding.security;
  if (!holding.hasMark) flags.push(holding.flags.includes('price looks wrong') ? 'price looks wrong' : 'no price found');
  if (security?.verdict === 'frozen') flags.push('your accounts are frozen');
  if (security?.verdict === 'honeypot') flags.push('reported honeypot');
  if (security && security.verdict !== 'frozen' && security.frozenShare > 0) {
    flags.push(`${Math.round(security.frozenShare * 100)}% frozen`);
  }
  if (security && !security.hardZero && security.freezeAuthority) flags.push('creator can freeze it');
  if (security && !security.hardZero && security.mintAuthority) flags.push('creator can mint more');
  if (holding.cg.status === 'major') flags.push('sold on SOL/USDC, a major');
  if (holding.cg.status === 'no-pool') flags.push('no market found');
  if (holding.cg.status === 'jup-fallback') flags.push('priced by Jupiter only');
  if (isHardToSell(holding)) flags.push('price drops 10%+ if sold');
  if (
    holding.cg.status === 'pool' &&
    holding.pool &&
    holding.pool.reserveUsd > 0 &&
    holding.pool.reserveUsd < 10_000
  ) {
    flags.push('thin market');
  }
  if (holding.divergenceFlag) {
    flags.push(`Jupiter differs by ${Math.round(holding.divergencePct ?? 0)}%`);
  }
  if (holding.check?.status === 'no-route') flags.push('no swap route');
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
    cg: noExit('no-mark', now(), 'Not priced yet.'),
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

/**
 * A mark is not trusted when the holding is worth more than the whole token
 * (fdv or market cap), or more than 1000x every pool it trades in. Both happen
 * when a stray trade in a dust pool sets the price: one wallet then "shows"
 * billions. Such a holding is treated as having no price.
 */
export function markLooksWrong(
  holdingUsd: number,
  meta: Pick<TokenMeta, 'fdvUsd' | 'marketCapUsd' | 'liquidityUsd'>,
): boolean {
  if (!(holdingUsd > 0)) return false;
  const whole = Math.max(meta.fdvUsd ?? 0, meta.marketCapUsd ?? 0);
  if (whole > 0 && holdingUsd > whole * 1.05) return true;
  if (meta.liquidityUsd != null && holdingUsd > 1_000 * Math.max(meta.liquidityUsd, 1)) return true;
  return false;
}

function markedHolding(account: MergedTokenAccount, meta: TokenMeta | undefined, marketAt: string): Holding {
  const priced = Boolean(meta && meta.priceUsd > 0);
  const suspect = priced && markLooksWrong(account.uiAmount * meta!.priceUsd, meta!);
  const hasMark = priced && !suspect;
  const priceUsd = hasMark ? meta!.priceUsd : 0;
  if (suspect) {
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
      liquidityUsd: meta?.liquidityUsd ?? null,
      flags: ['price looks wrong'],
      cg: noExit(
        'no-mark',
        marketAt,
        'CoinGecko lists a price, but at that price this holding would be worth more than the whole token or its markets, so it is not counted.',
      ),
    });
  }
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
    cg: noExit('no-mark', marketAt, hasMark ? 'Not priced yet.' : 'No CoinGecko price for this mint.'),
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
          cg: noExit('no-mark', startedAt, priceUsd > 0 ? 'Not priced yet.' : 'No SOL price.'),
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

  // SOL and stablecoins are not priced against a pool, so their pools are not fetched.
  const pooled = scope.filter((h) => h.mint !== WSOL_MINT && !CASH_MINTS[h.mint]);
  const poolIds: string[] = [];
  for (const holding of pooled) {
    const meta = tokenInfo.get(holding.mint);
    poolIds.push(...(meta?.topPoolIds ?? []).slice(0, 3));
  }
  const pools = await getPoolsByIds(poolIds);

  const mintAccounts = await getMintAccounts(pooled.map((h) => h.mint));

  const keyedSecurity = new Map<string, KeyedSecurity | null>();
  if (hasCoinGeckoKey()) {
    for (const holding of pooled.slice(0, 12)) {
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
    if (CASH_MINTS[holding.mint]) {
      holding.cg = cashExit(holding.mint, holding.markedUsd, holding.sellableUsd, startedAt);
      continue;
    }
    if (holding.mint === WSOL_MINT) {
      holding.cg = majorExit(holding.markedUsd, holding.sellableUsd, startedAt);
      continue;
    }

    const candidates = (meta?.topPoolIds ?? [])
      .slice(0, 3)
      .map((id) => pools.get(id))
      .filter((pool): pool is PoolInfo => Boolean(pool));
    const pick = pickDeepestPool(candidates, {
      marketCapUsd: meta?.marketCapUsd ?? null,
      fdvUsd: meta?.fdvUsd ?? null,
    });
    if (pick.pool) sources.push(pick.pool.source);
    holding.pool = pick.pool;

    const account = merged.find((a) => a.mint === holding.mint);
    const security = securityFor(
      account?.frozenShare ?? 0,
      mintAccounts.get(holding.mint),
      keyedSecurity.get(holding.mint) ?? null,
      startedAt,
    );
    sources.push(security.source);
    holding.security = security;

    holding.cg = cgEstimate(holding.markedUsd, holding.sellableUsd, pick.pool, security, startedAt);
    if (holding.cg.status === 'no-pool' && pick.rejected.length) {
      const first = pick.rejected[0];
      holding.cg = {
        ...holding.cg,
        note: `CoinGecko's pools for this mint failed a sanity check (${first.pool.name}: ${first.reason}), so none is used.`,
      };
    }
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

/** Which rows get the independent Jupiter check: top value plus any row with no pool. */
export function pickCheckTargets(portfolio: Portfolio): Holding[] {
  const scope = portfolio.holdings.filter(
    (h) => h.inScope && h.hasMark && h.cg.status !== 'blocked' && !CASH_MINTS[h.mint],
  );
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
  return [...chosen.values()];
}

export function applyCheck(holding: Holding, check: CheckQuote): void {
  holding.check = check;
  holding.divergencePct = null;
  holding.divergenceFlag = false;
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
        note: 'No usable pool in CoinGecko’s index for this mint; the Jupiter quote is used, so there is nothing to check it against.',
      };
    }
    // A Jupiter-priced row agrees with its own check by construction; only rows
    // priced without Jupiter are compared.
    if (holding.cg.status === 'pool' || holding.cg.status === 'major') {
      holding.divergencePct = divergencePct(holding.cg.outUsd, check.outUsd);
      holding.divergenceFlag =
        holding.divergencePct !== null && holding.divergencePct > DIVERGENCE_FLAG_PCT;
    }
  }
  attachFlags([holding]);
}

export interface CheckUpdate {
  mint: string;
  check: CheckQuote;
  cg: CgExit;
  divergencePct: number | null;
  divergenceFlag: boolean;
  flags: string[];
  totals: ReturnType<typeof summarize>;
}

export type StreamEvent =
  | { event: 'snapshot'; data: { savedAt: string; report: Report } }
  | { event: 'phase'; data: { stage: string; detail: string } }
  | { event: 'portfolio'; data: Portfolio }
  | { event: 'estimate'; data: { mint: string; cg: CgExit; pool: PoolInfo | null } }
  | { event: 'check'; data: CheckUpdate }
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
  onReport?: (report: Report) => void,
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
      detail: `Checking ${targets.length} estimates against a live Jupiter quote`,
    });
    for (const holding of targets) {
      if (signal?.aborted) return;
      const check = await quoteToUsdc(holding.mint, holding.rawAmount);
      applyCheck(holding, check);
      if (check.status === 'ok') portfolio.sources.push(check.source);
      const update: CheckUpdate = {
        mint: holding.mint,
        check,
        cg: holding.cg,
        divergencePct: holding.divergencePct,
        divergenceFlag: holding.divergenceFlag,
        flags: holding.flags,
        totals: summarize(portfolio.holdings),
      };
      send('check', update);
    }

    attachFlags(portfolio.holdings);
    const totals = summarize(portfolio.holdings);
    const finishedAt = now();
    onReport?.({ ...portfolio, totals, finishedAt });
    if (signal?.aborted) return;
    send('done', { totals, finishedAt });
  } catch (error) {
    send('error', {
      message: error instanceof Error ? error.message : 'The check failed.',
    });
  }
}
