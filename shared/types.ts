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
  /** True for the pool chosen as the deepest for this token. */
  deepest: boolean;
  source: SourceRef;
}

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
  /** True when the token is treated as worth $0 cashable. */
  hardZero: boolean;
  note: string | null;
  source: SourceRef;
}

export type ExitStatus =
  | 'pool'
  | 'cash'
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
  model: 'constant-product' | 'cash' | 'jupiter' | 'none';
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
  markedUsd: number;
  cashableUsd: number;
  haircutPct: number;
  /** Marked value that cannot exit under 10% impact, including hard zeros. */
  lockedUsd: number;
  lockedPct: number;
  /** Marked value treated as $0 by token security. */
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
  deadCount: number;
  /** Rows with a CoinGecko estimate and a Jupiter quote, same holdings both sides. */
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

export interface LadderRung {
  fraction: number;
  outUsd: number;
  priceImpactPct: number | null;
  haircutPct: number;
  status: 'ok' | 'no-route' | 'error' | 'cash';
}
