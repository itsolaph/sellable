import type { Holding, Totals } from './types.js';

/** Default pool fee when CoinGecko does not report one for the pool. */
export const DEFAULT_POOL_FEE_PCT = 0.3;

/** A sale that drops the price this much or more is labelled hard to sell. */
export const IMPACT_LIMIT_PCT = 10;

/** Exit value as a percentage lost from the marked value. */
export function haircutPct(markedUsd: number, exitUsd: number): number {
  if (!Number.isFinite(markedUsd) || markedUsd <= 0) return 0;
  if (!Number.isFinite(exitUsd) || exitUsd < 0) exitUsd = 0;
  return ((markedUsd - exitUsd) / markedUsd) * 100;
}

function feeFraction(feePct: number): number {
  return Math.min(50, Math.max(0, Number.isFinite(feePct) ? feePct : DEFAULT_POOL_FEE_PCT)) / 100;
}

/**
 * Constant-product output for selling `markedUsd` of the token into one pool.
 *
 * s is the token-side reserve in USD (half of reserve_in_usd for a 50/50 pool).
 * The pool keeps its fee from the input, as AMMs do: a = (1 - fee) * x reaches the
 * curve, and the curve pays out s * a / (s + a).
 */
export function cpOutUsd(markedUsd: number, tokenSideUsd: number, feePct: number): number {
  if (!Number.isFinite(markedUsd) || markedUsd <= 0) return 0;
  if (!Number.isFinite(tokenSideUsd) || tokenSideUsd <= 0) return 0;
  const a = (1 - feeFraction(feePct)) * markedUsd;
  return (tokenSideUsd * a) / (tokenSideUsd + a);
}

/**
 * Price drop from selling the whole balance, in percent: a / (s + a), where a is
 * the amount left after the fee. With it, out = x * (1 - fee) * (1 - drop).
 */
export function cpImpactPct(markedUsd: number, tokenSideUsd: number, feePct = 0): number {
  if (!Number.isFinite(markedUsd) || markedUsd <= 0) return 0;
  if (!Number.isFinite(tokenSideUsd) || tokenSideUsd <= 0) return 100;
  const a = (1 - feeFraction(feePct)) * markedUsd;
  return (100 * a) / (tokenSideUsd + a);
}

/** The row was priced by a pool, as cash, as a major, or by the Jupiter fallback. */
export function isPriced(holding: Pick<Holding, 'cg'>): boolean {
  return (
    holding.cg.status === 'pool' ||
    holding.cg.status === 'cash' ||
    holding.cg.status === 'major' ||
    holding.cg.status === 'jup-fallback'
  );
}

/** Cash actually received for this position. */
export function exitUsd(holding: Pick<Holding, 'cg'>): number {
  if (!isPriced(holding)) return 0;
  const out = holding.cg.outUsd;
  return Number.isFinite(out) && out > 0 ? out : 0;
}

/** Sells, but drops the price 10% or more. A label for the reader, not a loss. */
export function isHardToSell(holding: Pick<Holding, 'cg'>): boolean {
  if (exitUsd(holding) <= 0) return false;
  const impact = holding.cg.impactPct;
  return impact !== null && impact >= IMPACT_LIMIT_PCT;
}

/** Absolute disagreement between the two sides, as a percentage of the larger. */
export function divergencePct(cgOutUsd: number, jupOutUsd: number): number | null {
  if (!Number.isFinite(cgOutUsd) || !Number.isFinite(jupOutUsd)) return null;
  const larger = Math.max(Math.abs(cgOutUsd), Math.abs(jupOutUsd));
  if (larger <= 0) return 0;
  return (Math.abs(cgOutUsd - jupOutUsd) / larger) * 100;
}

/** A Jupiter quote checks a row only when the row was priced without it. */
export function isComparable(holding: Pick<Holding, 'cg' | 'check'>): boolean {
  return (
    holding.check?.status === 'ok' &&
    (holding.cg.status === 'pool' || holding.cg.status === 'major')
  );
}

export function summarize(holdings: Holding[]): Totals {
  let markedUsd = 0;
  let cashableUsd = 0;
  let lostToThinPoolsUsd = 0;
  let unsellableUsd = 0;
  let unsellableCount = 0;
  let hardToSellCount = 0;
  let hardToSellUsd = 0;
  let issuerRiskCount = 0;
  let issuerRiskUsd = 0;
  let blockedUsd = 0;
  let blockedCount = 0;
  let unpricedCount = 0;
  let noPoolCount = 0;
  let dustCount = 0;
  let dustMarkedUsd = 0;
  let weighedCount = 0;
  let routedCount = 0;
  let checkedCount = 0;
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

    const out = exitUsd(h);
    cashableUsd += out;
    if (out > 0) {
      // The frozen part of a row that sells gets nothing; the rest pays the pool.
      const sellable = Math.min(h.sellableUsd, h.markedUsd);
      lostToThinPoolsUsd += sellable - out;
      unsellableUsd += h.markedUsd - sellable;
    } else {
      unsellableUsd += h.markedUsd;
      unsellableCount++;
    }

    if (isHardToSell(h)) {
      hardToSellCount++;
      hardToSellUsd += h.markedUsd;
    }
    if (h.security?.issuerRisk && !h.security.hardZero) {
      issuerRiskCount++;
      issuerRiskUsd += h.markedUsd;
    }

    if (h.check && h.check.status !== 'skipped') checkedCount++;
    if (h.check?.status === 'ok') routedCount++;
    if (isComparable(h)) {
      comparedCount++;
      cgComparedUsd += h.cg.outUsd;
      jupComparedUsd += h.check!.outUsd;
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
    lostUsd: markedUsd - cashableUsd,
    lostToThinPoolsUsd,
    unsellableUsd,
    unsellableCount,
    hardToSellCount,
    hardToSellUsd,
    issuerRiskCount,
    issuerRiskUsd,
    blockedUsd,
    blockedCount,
    unquotedCount: unpricedCount + noPoolCount,
    unpricedCount,
    noPoolCount,
    dustCount,
    dustMarkedUsd,
    weighedCount,
    routedCount,
    checkedCount,
    comparedCount,
    cgComparedUsd,
    jupComparedUsd,
    divergenceCount,
    maxDivergencePct,
  };
}
