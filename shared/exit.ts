import type { Holding, Totals } from './types.js';

/** Default pool fee when CoinGecko does not report one for the pool. */
export const DEFAULT_POOL_FEE_PCT = 0.3;

/** Hard-zero is counted as locked, so the 10% rule and the zero agree. */
export const IMPACT_LIMIT_PCT = 10;

/** Exit value as a percentage haircut from the marked value. */
export function haircutPct(markedUsd: number, exitUsd: number): number {
  if (!Number.isFinite(markedUsd) || markedUsd <= 0) return 0;
  if (!Number.isFinite(exitUsd) || exitUsd < 0) exitUsd = 0;
  return ((markedUsd - exitUsd) / markedUsd) * 100;
}

/**
 * Constant-product output for selling `markedUsd` of the token into one pool.
 *
 * x is the token-side reserve in token units, y the quote-side reserve. Selling
 * `a` tokens returns y*a/(x+a); at spot price p = y/x the fair value is p*a, so
 * out/fair = x/(x+a). Working in USD, with X = p*x, that is S*X/(X+S).
 */
export function cpOutUsd(markedUsd: number, tokenSideUsd: number, feePct: number): number {
  if (!Number.isFinite(markedUsd) || markedUsd <= 0) return 0;
  if (!Number.isFinite(tokenSideUsd) || tokenSideUsd <= 0) return 0;
  const fee = Math.min(50, Math.max(0, Number.isFinite(feePct) ? feePct : DEFAULT_POOL_FEE_PCT)) / 100;
  return (1 - fee) * ((markedUsd * tokenSideUsd) / (tokenSideUsd + markedUsd));
}

/** Price impact of selling the whole balance into the pool, in percent. */
export function cpImpactPct(markedUsd: number, tokenSideUsd: number): number {
  if (!Number.isFinite(markedUsd) || markedUsd <= 0) return 0;
  if (!Number.isFinite(tokenSideUsd) || tokenSideUsd <= 0) return 100;
  return (100 * markedUsd) / (tokenSideUsd + markedUsd);
}

/**
 * A CoinGecko estimate is usable when the token was modelled from a real pool and
 * cleared token security.
 */
export function isPriced(holding: Pick<Holding, 'cg'>): boolean {
  return (
    holding.cg.status === 'pool' ||
    holding.cg.status === 'cash' ||
    holding.cg.status === 'jup-fallback'
  );
}

/** Cannot exit under the impact limit: no pool, hard zero, or impact >= 10%. */
export function isLocked(holding: Pick<Holding, 'cg'>): boolean {
  const cg = holding.cg;
  if (cg.status === 'blocked' || cg.status === 'no-pool' || cg.status === 'no-mark') return true;
  if (!isPriced(holding)) return true;
  return cg.impactPct !== null && cg.impactPct >= IMPACT_LIMIT_PCT;
}

/** Cash actually received for this position. */
export function exitUsd(holding: Pick<Holding, 'cg'>): number {
  return isPriced(holding) ? holding.cg.outUsd : 0;
}

/** Absolute disagreement between the two sides, as a percentage of the larger. */
export function divergencePct(cgOutUsd: number, jupOutUsd: number): number | null {
  if (!Number.isFinite(cgOutUsd) || !Number.isFinite(jupOutUsd)) return null;
  const larger = Math.max(Math.abs(cgOutUsd), Math.abs(jupOutUsd));
  if (larger <= 0) return 0;
  return (Math.abs(cgOutUsd - jupOutUsd) / larger) * 100;
}

export function summarize(holdings: Holding[]): Totals {
  let markedUsd = 0;
  let cashableUsd = 0;
  let lockedUsd = 0;
  let blockedUsd = 0;
  let blockedCount = 0;
  let unquotedCount = 0;
  let unpricedCount = 0;
  let noPoolCount = 0;
  let dustCount = 0;
  let dustMarkedUsd = 0;
  let weighedCount = 0;
  let deadCount = 0;
  let comparedCount = 0;
  let cgComparedUsd = 0;
  let jupComparedUsd = 0;
  let divergenceCount = 0;
  let maxDivergencePct: number | null = null;

  for (const h of holdings) {
    if (!h.hasMark) {
      unpricedCount++;
      continue;
    }
    if (!h.inScope) {
      dustCount++;
      dustMarkedUsd += h.markedUsd;
      continue;
    }
    markedUsd += h.markedUsd;
    weighedCount++;
    if (h.cg.status === 'no-pool') noPoolCount++;
    if (h.cg.status === 'blocked') {
      blockedUsd += h.markedUsd;
      blockedCount++;
    }
    if (h.cg.status === 'no-pool' || h.cg.status === 'blocked') deadCount++;

    cashableUsd += exitUsd(h);
    if (isLocked(h)) lockedUsd += h.markedUsd;

    if (h.check && h.check.status === 'ok' && isPriced(h)) {
      comparedCount++;
      cgComparedUsd += h.cg.outUsd;
      jupComparedUsd += h.check.outUsd;
      if (h.divergenceFlag) divergenceCount++;
      if (h.divergencePct !== null) {
        maxDivergencePct = Math.max(maxDivergencePct ?? 0, h.divergencePct);
      }
    }
  }

  return {
    markedUsd,
    cashableUsd,
    haircutPct: haircutPct(markedUsd, cashableUsd),
    lockedUsd,
    lockedPct: markedUsd > 0 ? (lockedUsd / markedUsd) * 100 : 0,
    blockedUsd,
    blockedCount,
    unquotedCount: unpricedCount + noPoolCount,
    unpricedCount,
    noPoolCount,
    dustCount,
    dustMarkedUsd,
    weighedCount,
    deadCount,
    comparedCount,
    cgComparedUsd,
    jupComparedUsd,
    divergenceCount,
    maxDivergencePct,
  };
}
