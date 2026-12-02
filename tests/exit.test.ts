import { describe, expect, it } from 'vitest';
import {
  cpImpactPct,
  cpOutUsd,
  divergencePct,
  exitUsd,
  haircutPct,
  isLocked,
  isPriced,
  summarize,
} from '../shared/exit.js';
import type { CgExit, Holding } from '../shared/types.js';

const POOL_SOURCE = {
  label: 'CoinGecko: GeckoTerminal pool info',
  endpoint: '/api/v2/networks/solana/pools/{address}',
  at: '2026-12-02T03:00:00.000Z',
};

function cg(overrides: Partial<CgExit> = {}): CgExit {
  return {
    status: 'pool',
    outUsd: 0,
    impactPct: null,
    haircutPct: 0,
    model: 'constant-product',
    tokenSideUsd: null,
    feePct: null,
    pool: null,
    source: POOL_SOURCE,
    note: null,
    ...overrides,
  };
}

let counter = 0;
function holding(overrides: Partial<Holding> = {}): Holding {
  counter += 1;
  return {
    mint: `mint${counter}`,
    symbol: `T${counter}`,
    name: `Token ${counter}`,
    image: null,
    decimals: 6,
    rawAmount: '1000000',
    amount: 1,
    sellableAmount: 1,
    program: 'spl-token',
    accountCount: 1,
    priceUsd: 1,
    hasMark: true,
    priceSource: null,
    markedUsd: 1,
    sellableUsd: 1,
    liquidityUsd: null,
    pool: null,
    cg: cg(),
    check: null,
    divergencePct: null,
    divergenceFlag: false,
    security: null,
    flags: [],
    inScope: true,
    rank: 1,
    ...overrides,
  };
}

describe('constant-product exit maths', () => {
  it('returns half the pool for a sell the size of the pool, minus the fee', () => {
    // Selling $1,000 against a $1,000 token side of a 0.3% pool.
    expect(cpOutUsd(1000, 1000, 0.3)).toBeCloseTo(0.997 * 500, 6);
  });

  it('agrees with the impact identity: out = fair * (1 - fee) * (1 - impact)', () => {
    const marked = 4321.5;
    const side = 9187.25;
    const fee = 0.25;
    const impact = cpImpactPct(marked, side);
    const out = cpOutUsd(marked, side, fee);
    expect(out).toBeCloseTo(marked * (1 - fee / 100) * (1 - impact / 100), 6);
  });

  it('is monotonic in the pool size', () => {
    const thin = cpOutUsd(5000, 5000, 0.3);
    const deep = cpOutUsd(5000, 500_000, 0.3);
    expect(deep).toBeGreaterThan(thin);
    expect(deep / 5000).toBeGreaterThan(0.95);
  });

  it('never returns more than the fee-adjusted fair value', () => {
    for (const side of [1, 10, 1000, 1e9]) {
      expect(cpOutUsd(100, side, 0.3)).toBeLessThanOrEqual(100);
    }
  });

  it('treats a missing or zero pool as no output', () => {
    expect(cpOutUsd(100, 0, 0.3)).toBe(0);
    expect(cpOutUsd(0, 100, 0.3)).toBe(0);
    expect(cpImpactPct(100, 0)).toBe(100);
  });

  it('clamps a fee above 50% instead of going negative', () => {
    expect(cpOutUsd(1000, 1000, 90)).toBeCloseTo(250, 6);
  });
});

describe('haircut and divergence', () => {
  it('is the share of the mark that does not come back', () => {
    expect(haircutPct(1000, 900)).toBeCloseTo(10, 9);
    expect(haircutPct(1000, 0)).toBe(100);
    expect(haircutPct(1000, 1200)).toBeCloseTo(-20, 9);
  });

  it('is zero when there is nothing marked', () => {
    expect(haircutPct(0, 0)).toBe(0);
    expect(haircutPct(Number.NaN, 10)).toBe(0);
  });

  it('measures divergence against the larger of the two quotes', () => {
    expect(divergencePct(100, 120)).toBeCloseTo((20 / 120) * 100, 9);
    expect(divergencePct(120, 100)).toBeCloseTo((20 / 120) * 100, 9);
    expect(divergencePct(0, 0)).toBe(0);
    expect(divergencePct(Number.NaN, 1)).toBeNull();
  });
});

describe('priced and locked', () => {
  it('treats a pool estimate, a cash row and a jupiter fallback as priced', () => {
    for (const status of ['pool', 'cash', 'jup-fallback'] as const) {
      expect(isPriced({ cg: cg({ status }) })).toBe(true);
    }
    expect(isPriced({ cg: cg({ status: 'no-pool' }) })).toBe(false);
    expect(isPriced({ cg: cg({ status: 'blocked' }) })).toBe(false);
  });

  it('locks anything at or above a 10% impact', () => {
    expect(isLocked({ cg: cg({ status: 'pool', impactPct: 9.99 }) })).toBe(false);
    expect(isLocked({ cg: cg({ status: 'pool', impactPct: 10 }) })).toBe(true);
    expect(isLocked({ cg: cg({ status: 'blocked', impactPct: null }) })).toBe(true);
    expect(isLocked({ cg: cg({ status: 'no-pool', impactPct: null }) })).toBe(true);
  });

  it('pays nothing for an unpriced or unmodelled row', () => {
    expect(exitUsd({ cg: cg({ status: 'no-pool', outUsd: 44 }) })).toBe(0);
    expect(exitUsd({ cg: cg({ status: 'pool', outUsd: 44 }) })).toBe(44);
  });
});

describe('summarize', () => {
  const holdings: Holding[] = [
    holding({
      markedUsd: 1000,
      sellableUsd: 1000,
      cg: cg({ status: 'pool', outUsd: 900, impactPct: 5 }),
      check: {
        status: 'ok',
        outUsd: 950,
        outAmount: '950',
        priceImpactPct: 5,
        route: ['USDC'],
        quotedAt: '2026-12-02T03:00:00.000Z',
        source: POOL_SOURCE,
      },
      divergencePct: 5.26,
    }),
    holding({ markedUsd: 500, sellableUsd: 500, cg: cg({ status: 'no-pool', outUsd: 0 }) }),
    holding({ markedUsd: 200, sellableUsd: 200, cg: cg({ status: 'blocked', outUsd: 0 }) }),
    holding({ markedUsd: 50, sellableUsd: 50, inScope: false }),
    holding({ markedUsd: 0, sellableUsd: 0, hasMark: false, inScope: false }),
  ];

  const totals = summarize(holdings);

  it('adds the marked value of the scoped rows only', () => {
    expect(totals.markedUsd).toBe(1700);
    expect(totals.dustCount).toBe(1);
    expect(totals.dustMarkedUsd).toBe(50);
  });

  it('adds what the pools would actually pay', () => {
    expect(totals.cashableUsd).toBe(900);
    expect(totals.haircutPct).toBeCloseTo((800 / 1700) * 100, 9);
  });

  it('counts dead rows and the value they lock up', () => {
    expect(totals.deadCount).toBe(2);
    expect(totals.noPoolCount).toBe(1);
    expect(totals.blockedCount).toBe(1);
    expect(totals.blockedUsd).toBe(200);
    expect(totals.lockedUsd).toBe(700);
    expect(totals.lockedPct).toBeCloseTo((700 / 1700) * 100, 9);
  });

  it('counts unquoted holdings, including the unpriced tail', () => {
    expect(totals.unpricedCount).toBe(1);
    expect(totals.unquotedCount).toBe(2);
    expect(totals.weighedCount).toBe(3);
  });

  it('compares only rows that have both sides', () => {
    expect(totals.comparedCount).toBe(1);
    expect(totals.cgComparedUsd).toBe(900);
    expect(totals.jupComparedUsd).toBe(950);
    expect(totals.divergenceCount).toBe(0);
    expect(totals.maxDivergencePct).toBeCloseTo(5.26, 6);
  });

  it('is all zeroes for an empty wallet', () => {
    const empty = summarize([]);
    expect(empty.markedUsd).toBe(0);
    expect(empty.cashableUsd).toBe(0);
    expect(empty.haircutPct).toBe(0);
    expect(empty.unquotedCount).toBe(0);
  });
});
