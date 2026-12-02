import { describe, expect, it } from 'vitest';
import { pickDeepestPool, poolRejection } from '../server/pools.js';
import type { PoolInfo } from '../shared/types.js';

const SRC = { label: 'test', endpoint: 'test', at: '2026-12-02T03:00:00.000Z' };

function pool(name: string, reserveUsd: number, volume24hUsd: number | null): PoolInfo {
  return {
    address: name,
    name,
    dex: 'raydium',
    reserveUsd,
    createdAt: null,
    priceUsd: 1,
    feePct: 0.25,
    model: 'constant-product',
    volume24hUsd,
    deepest: false,
    source: SRC,
  };
}

describe('deepest-pool sanity filter', () => {
  it('drops a pool whose reserve is more than 50x the token cap', () => {
    const junk = pool('MONERO / X', 2_330_000_000, 5_000_000);
    const real = pool('X / USDC', 400_000, 90_000);
    const pick = pickDeepestPool([junk, real], { marketCapUsd: 3_000_000, fdvUsd: null });
    expect(pick.pool?.name).toBe('X / USDC');
    expect(pick.pool?.deepest).toBe(true);
    expect(pick.rejected).toHaveLength(1);
    expect(pick.rejected[0].reason).toMatch(/market cap/);
  });

  it('uses the larger of market cap and FDV, so a low float is not punished', () => {
    const big = pool('X / SOL', 80_000_000, 2_000_000);
    expect(poolRejection(big, { marketCapUsd: 1_000_000, fdvUsd: 10_000_000 })).toBeNull();
    expect(poolRejection(big, { marketCapUsd: 1_000_000, fdvUsd: null })).not.toBeNull();
  });

  it('drops a pool holding more than 1000x its own 24h volume', () => {
    const stale = pool('X / SOL', 50_000_000, 10_000);
    const real = pool('X / USDC', 200_000, 5_000);
    const pick = pickDeepestPool([stale, real], { marketCapUsd: null, fdvUsd: null });
    expect(pick.pool?.name).toBe('X / USDC');
    expect(pick.rejected[0].reason).toMatch(/24h volume/);
  });

  it('keeps a pool at exactly the limits', () => {
    expect(poolRejection(pool('A', 50_000, 50), { marketCapUsd: 1000, fdvUsd: null })).toBeNull();
  });

  it('treats unknown or zero volume and unknown cap as no evidence', () => {
    expect(poolRejection(pool('A', 1_000_000, null), { marketCapUsd: null, fdvUsd: null })).toBeNull();
    expect(poolRejection(pool('A', 1_000_000, 0), { marketCapUsd: null, fdvUsd: null })).toBeNull();
  });

  it('takes the deepest of the pools that pass', () => {
    const pick = pickDeepestPool(
      [pool('small', 10_000, 1_000), pool('deep', 900_000, 50_000), pool('mid', 90_000, 8_000)],
      { marketCapUsd: 5_000_000, fdvUsd: 6_000_000 },
    );
    expect(pick.pool?.name).toBe('deep');
    expect(pick.rejected).toHaveLength(0);
  });

  it('returns no pool when every pool fails', () => {
    const pick = pickDeepestPool([pool('junk', 1e9, 10)], { marketCapUsd: 1e5, fdvUsd: null });
    expect(pick.pool).toBeNull();
    expect(pick.rejected).toHaveLength(1);
  });

  it('ignores pools with no reserves', () => {
    expect(pickDeepestPool([pool('empty', 0, 100)], { marketCapUsd: null, fdvUsd: null }).pool).toBeNull();
  });
});

describe('total reserve check', () => {
  it('drops a pool that reports far more than the token holds across all pools', () => {
    const junk = { reserveUsd: 8_820_000, volume24hUsd: null } as unknown as PoolInfo;
    expect(poolRejection(junk, { marketCapUsd: null, fdvUsd: 2_166_000_000, totalReserveUsd: 0.56 })).toMatch(/total reserves/);
  });
  it('keeps a pool when the total is consistent', () => {
    const real = { reserveUsd: 600_000, volume24hUsd: null } as unknown as PoolInfo;
    expect(poolRejection(real, { marketCapUsd: null, fdvUsd: 40_000_000, totalReserveUsd: 610_000 })).toBeNull();
  });
});
