import type { PoolInfo } from '../shared/types.js';

/** A pool may hold at most this multiple of the token's market cap or FDV. */
export const MAX_RESERVE_TO_CAP = 50;
/** A pool may hold at most this multiple of its own 24h volume. */
export const MAX_RESERVE_TO_VOLUME = 1000;

export interface TokenSize {
  /** Market cap in USD, when the index reports it. */
  marketCapUsd: number | null;
  /** Fully diluted valuation in USD, when the index reports it. */
  fdvUsd: number | null;
  /** The index's own total of reserves across every pool for the token. */
  totalReserveUsd?: number | null;
}

/** A single pool may report at most this multiple of the token's total reserves. */
export const MAX_RESERVE_TO_TOTAL = 3;

export interface PoolPick {
  pool: PoolInfo | null;
  /** Pools with reserves that were thrown out, each with the reason. */
  rejected: { pool: PoolInfo; reason: string }[];
}

function positive(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Why a pool's reported reserve cannot be trusted, or null when it passes.
 *
 * The index sometimes reports a reserve that no real pool for the token could
 * hold, such as a $2B pool for a token worth a few million. Two checks catch it:
 * the reserve against the token's size (the larger of market cap and FDV, so a
 * low float does not trip it), and the reserve against the pool's own 24h volume.
 * A volume of zero is treated as unknown, so a quiet but real pool is kept.
 */
export function poolRejection(pool: PoolInfo, size: TokenSize): string | null {
  const reserve = pool.reserveUsd;
  if (!Number.isFinite(reserve) || reserve <= 0) return 'no reserves';
  const caps = [positive(size.marketCapUsd), positive(size.fdvUsd)].filter(
    (value): value is number => value !== null,
  );
  if (caps.length) {
    const cap = Math.max(...caps);
    if (reserve > MAX_RESERVE_TO_CAP * cap) {
      return `reserve is ${Math.round(reserve / cap)}x the token's market cap`;
    }
  }
  const total = positive(size.totalReserveUsd);
  if (total !== null && reserve > MAX_RESERVE_TO_TOTAL * total) {
    return `reserve is ${Math.round(reserve / total)}x the token's total reserves across all pools`;
  }
  const volume = positive(pool.volume24hUsd);
  if (volume !== null && reserve > MAX_RESERVE_TO_VOLUME * volume) {
    return `reserve is ${Math.round(reserve / volume)}x the pool's 24h volume`;
  }
  return null;
}

/** The deepest pool whose reserve passes the sanity checks. */
export function pickDeepestPool(pools: PoolInfo[], size: TokenSize): PoolPick {
  let best: PoolInfo | null = null;
  const rejected: PoolPick['rejected'] = [];
  for (const pool of pools) {
    if (!(pool.reserveUsd > 0)) continue;
    const reason = poolRejection(pool, size);
    if (reason) {
      rejected.push({ pool, reason });
      continue;
    }
    if (!best || pool.reserveUsd > best.reserveUsd) best = pool;
  }
  return { pool: best ? { ...best, deepest: true } : null, rejected };
}
