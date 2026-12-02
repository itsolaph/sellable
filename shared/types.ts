export type Plan = 'demo' | 'pro';

export interface SourceRef {
  /** Human label, e.g. "CoinGecko · GeckoTerminal pool info". */
  label: string;
  /** The exact endpoint or method used. */
  endpoint: string;
  /** ISO timestamp of the response used. */
  at: string;
  /** Optional extra line, e.g. "12 pools scanned, deepest kept". */
  detail?: string;
  /** Public documentation link, never a keyed URL. */
  href?: string;
}

export type PoolModel = 'constant-product' | 'concentrated' | 'unknown';

export interface PoolInfo {
  address: string;
  name: string;
  dex: string;
  /** Total reserve on both sides, in USD, as reported by CoinGecko. */
  reserveUsd: number;
  createdAt: string | null;
  priceUsd: number | null;
  /** Pool fee in percent (0.3 means 0.3%). Null when CoinGecko does not report it. */
  feePct: number | null;
  model: PoolModel;
  /** 24h traded volume in USD from the same pools/multi payload. Null when absent. */
  volume24hUsd: number | null;
  /** True for the pool chosen as the deepest for this token. */
  deepest: boolean;
  source: SourceRef;
}

/**
 * ok: nothing found. issuer-control: a live mint or freeze authority, shown as a
 * caution and never subtracted. frozen / honeypot: the only hard zeros.
 */
export type SecurityVerdict =
  | 'ok'
  | 'issuer-control'
  | 'frozen'
  | 'honeypot'
  | 'unknown';

export interface SecurityInfo {
  mintAuthority: string | null;
  freezeAuthority: string | null;
  /** Fraction of the balance sitting in frozen token accounts, 0..1. */
  frozenShare: number;
  holders: number | null;
  verdict: SecurityVerdict;
  /** True only when every account is frozen or the token is a reported honeypot. */
  hardZero: boolean;
  /** True when the creator can still mint more or freeze accounts. A caution only. */
  issuerRisk: boolean;
  note: string | null;
  source: SourceRef;
}

/**
 * pool: priced against one indexed pool. cash: USDC or USDT, 1:1. major: SOL,
 * sold on the deep SOL/USDC market. blocked: every account frozen, or a honeypot.
 */
export type ExitStatus =
  | 'pool'
  | 'cash'
  | 'major'
  | 'no-pool'
  | 'blocked'
  | 'no-mark'
  | 'jup-fallback'
  | 'dust';

/** The CoinGecko-side estimate. This is the primary column. */
export interface CgExit {
  status: ExitStatus;
  /** USDC out for the whole balance, in USD. */
  outUsd: number;
  /** Price impact of selling the whole balance, percent. Null when not modelled. */
  impactPct: number | null;
  /** (marked - out) / marked, percent. */
  haircutPct: number;
  model: 'constant-product' | 'cash' | 'major' | 'jupiter' | 'none';
  /** USD value of the token side of the pool used for the estimate. */
  tokenSideUsd: number | null;
  feePct: number | null;
  pool: PoolInfo | null;
  source: SourceRef;
  note: string | null;
}

export type CheckStatus = 'ok' | 'no-route' | 'error' | 'skipped';

/** Jupiter quote, used only as an independent check on the CoinGecko estimate. */
export interface CheckQuote {
  status: CheckStatus;
  outUsd: number;
  outAmount: string | null;
  priceImpactPct: number | null;
  route: string[];
  quotedAt: string;
  error?: string;
  source: SourceRef;
}

export interface Holding {
  mint: string;
  symbol: string;
  name: string;
  image: string | null;
  decimals: number;
  /** Sellable raw amount (total minus frozen accounts), as an integer string. */
  rawAmount: string;
  /** Total UI amount, including frozen balances. */
  amount: number;
  /** UI amount that is not frozen, i.e. what can be sold. */
  sellableAmount: number;
  program: 'spl-token' | 'token-2022';
  accountCount: number;
  /** CoinGecko USD mark per token. 0 when CoinGecko has no price. */
  priceUsd: number;
  hasMark: boolean;
  priceSource: SourceRef | null;
  /** priceUsd * amount. What a price-times-balance portfolio view shows. */
  markedUsd: number;
  /** priceUsd * sellableAmount, the side that can actually reach a pool. */
  sellableUsd: number;
  /** Total reserve across every pool CoinGecko lists for the token. */
  liquidityUsd: number | null;
  pool: PoolInfo | null;
  cg: CgExit;
  check: CheckQuote | null;
  /** Absolute difference between the CG estimate and the Jupiter quote, percent. */
  divergencePct: number | null;
  /** True when the two sides disagree by more than 15%. */
  divergenceFlag: boolean;
  security: SecurityInfo | null;
  flags: string[];
  /** True when the holding is inside the top-25 scope. */
  inScope: boolean;
  rank: number;
}

export interface EmptyAccount {
  account: string;
  mint: string;
  program: 'spl-token' | 'token-2022';
  lamports: number;
}

export interface Totals {
  /** What wallets show: price times balance over the weighed rows. */
  markedUsd: number;
  /** What you'd actually get if every weighed row were sold now. */
  cashableUsd: number;
  /** lostUsd as a share of markedUsd, percent. */
  haircutPct: number;
  /** markedUsd - cashableUsd. Always lostToThinPoolsUsd + unsellableUsd. */
  lostUsd: number;
  /** Price drop and pool fee on rows that do sell. */
  lostToThinPoolsUsd: number;
  /** Marked value of rows, or frozen parts of rows, that get nothing. */
  unsellableUsd: number;
  unsellableCount: number;
  /** Rows that would sell but drop the price 10% or more. A label, not a loss. */
  hardToSellCount: number;
  /** Marked value of those rows. */
  hardToSellUsd: number;
  /** Rows whose creator can still mint more or freeze. A caution, never subtracted. */
  issuerRiskCount: number;
  issuerRiskUsd: number;
  /** Marked value treated as $0 by token security (all frozen, or honeypot). */
  blockedUsd: number;
  blockedCount: number;
  /** Scope rows CoinGecko could not mark, or could not find a pool for. */
  unquotedCount: number;
  unpricedCount: number;
  noPoolCount: number;
  dustCount: number;
  /** Marked value of the dust rows, at last mark. Not counted in markedUsd. */
  dustMarkedUsd: number;
  weighedCount: number;
  /** Rows Jupiter quoted successfully, including those it priced on its own. */
  routedCount: number;
  /** Rows that got a Jupiter check at all. */
  checkedCount: number;
  /**
   * Rows with an independent CoinGecko-side estimate and a Jupiter quote. Rows
   * priced by the Jupiter fallback are left out: they agree by construction.
   */
  comparedCount: number;
  cgComparedUsd: number;
  jupComparedUsd: number;
  divergenceCount: number;
  maxDivergencePct: number | null;
}

export interface Portfolio {
  address: string;
  fetchedAt: string;
  solLamports: number;
  solPriceUsd: number | null;
  totalTokenAccounts: number;
  emptyAccounts: EmptyAccount[];
  holdings: Holding[];
  sources: SourceRef[];
  scopeLimit: number;
  checkLimit: number;
  plan: Plan;
  hasKey: boolean;
}

export interface Report extends Portfolio {
  totals: Totals;
  finishedAt: string;
}

/** The last completed report for an example wallet, served while a live one runs. */
export interface SampleSnapshot {
  address: string;
  /** When that report finished, ISO. */
  savedAt: string;
  report: Report;
}

export interface LadderRung {
  fraction: number;
  outUsd: number;
  priceImpactPct: number | null;
  haircutPct: number;
  status: 'ok' | 'no-route' | 'error' | 'cash';
}
