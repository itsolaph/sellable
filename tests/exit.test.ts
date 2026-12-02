import { describe, expect, it } from 'vitest';
import {
  cpImpactPct,
  cpOutUsd,
  divergencePct,
  exitUsd,
  haircutPct,
  isComparable,
  isHardToSell,
  isPriced,
  summarize,
} from '../shared/exit.js';
import type { CgExit, CheckQuote, Holding, SecurityInfo } from '../shared/types.js';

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

function okCheck(outUsd: number): CheckQuote {
  return {
    status: 'ok',
    outUsd,
    outAmount: String(Math.round(outUsd * 1e6)),
    priceImpactPct: 1,
    route: ['USDC'],
    quotedAt: '2026-12-02T03:00:00.000Z',
    source: POOL_SOURCE,
  };
}

function security(overrides: Partial<SecurityInfo> = {}): SecurityInfo {
  return {
    mintAuthority: null,
    freezeAuthority: null,
    frozenShare: 0,
    holders: null,
    verdict: 'ok',
    hardZero: false,
    issuerRisk: false,
    note: null,
    source: POOL_SOURCE,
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

describe('constant-product exit maths, fee on the input side', () => {
  it('takes the fee before the curve: out = s*a/(s+a), a = (1-fee)*x', () => {
    // Selling $1,000 against a $1,000 token side of a 0.3% pool.
    const a = 0.997 * 1000;
    expect(cpOutUsd(1000, 1000, 0.3)).toBeCloseTo((1000 * a) / (1000 + a), 9);
  });

  it('prices the README example: $9,000 into a $600,000 pool', () => {
    // Token-side reserve is half of reserve_in_usd for a 50/50 constant-product pool.
    const out = cpOutUsd(9000, 600_000 / 2, 0.3);
    expect(out).toBeCloseTo(8712.41, 2);
    expect(cpImpactPct(9000, 300_000, 0.3)).toBeCloseTo(2.904, 3);
    expect(haircutPct(9000, out)).toBeCloseTo(3.195, 3);
  });

  it('agrees with the identity out = x * (1 - fee) * (1 - drop)', () => {
    const marked = 4321.5;
    const side = 9187.25;
    const fee = 0.25;
    const drop = cpImpactPct(marked, side, fee);
    const out = cpOutUsd(marked, side, fee);
    expect(out).toBeCloseTo(marked * (1 - fee / 100) * (1 - drop / 100), 9);
  });

  it('is monotonic in the pool size', () => {
    const thin = cpOutUsd(5000, 5000, 0.3);
    const deep = cpOutUsd(5000, 500_000, 0.3);
    expect(deep).toBeGreaterThan(thin);
    expect(deep / 5000).toBeGreaterThan(0.98);
  });

  it('never returns more than the fee-adjusted amount', () => {
    for (const side of [1, 10, 1000, 1e9]) {
      expect(cpOutUsd(100, side, 0.3)).toBeLessThanOrEqual(99.7);
    }
  });

  it('treats a missing or zero pool as no output', () => {
    expect(cpOutUsd(100, 0, 0.3)).toBe(0);
    expect(cpOutUsd(0, 100, 0.3)).toBe(0);
    expect(cpImpactPct(100, 0)).toBe(100);
  });

  it('clamps a fee above 50% instead of going negative', () => {
    // a = 500 after the clamped fee; 1000 * 500 / 1500.
    expect(cpOutUsd(1000, 1000, 90)).toBeCloseTo(1000 / 3, 6);
  });
});

describe('lost when selling and divergence', () => {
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

describe('priced, hard to sell, comparable', () => {
  it('treats pool, cash, major and jupiter fallback rows as priced', () => {
    for (const status of ['pool', 'cash', 'major', 'jup-fallback'] as const) {
      expect(isPriced({ cg: cg({ status }) })).toBe(true);
    }
    expect(isPriced({ cg: cg({ status: 'no-pool' }) })).toBe(false);
    expect(isPriced({ cg: cg({ status: 'blocked' }) })).toBe(false);
  });

  it('labels a sale that drops the price 10% or more as hard to sell', () => {
    expect(isHardToSell({ cg: cg({ outUsd: 5, impactPct: 9.99 }) })).toBe(false);
    expect(isHardToSell({ cg: cg({ outUsd: 5, impactPct: 10 }) })).toBe(true);
    expect(isHardToSell({ cg: cg({ status: 'no-pool', impactPct: 50 }) })).toBe(false);
  });

  it('pays nothing for an unpriced or unmodelled row', () => {
    expect(exitUsd({ cg: cg({ status: 'no-pool', outUsd: 44 }) })).toBe(0);
    expect(exitUsd({ cg: cg({ status: 'pool', outUsd: 44 }) })).toBe(44);
  });

  it('never compares a row Jupiter priced on its own', () => {
    expect(isComparable({ cg: cg({ status: 'pool' }), check: okCheck(1) })).toBe(true);
    expect(isComparable({ cg: cg({ status: 'major' }), check: okCheck(1) })).toBe(true);
    expect(isComparable({ cg: cg({ status: 'jup-fallback' }), check: okCheck(1) })).toBe(false);
    expect(isComparable({ cg: cg({ status: 'pool' }), check: null })).toBe(false);
  });
});

describe('summarize', () => {
  const holdings: Holding[] = [
    holding({
      markedUsd: 1000,
      sellableUsd: 1000,
      cg: cg({ status: 'pool', outUsd: 900, impactPct: 5 }),
      check: okCheck(950),
      divergencePct: 5.26,
    }),
    holding({ markedUsd: 500, sellableUsd: 500, cg: cg({ status: 'no-pool', outUsd: 0 }) }),
    holding({
      markedUsd: 200,
      sellableUsd: 0,
      cg: cg({ status: 'blocked', outUsd: 0 }),
      security: security({
        verdict: 'frozen',
        frozenShare: 1,
        hardZero: true,
        freezeAuthority: 'F',
        issuerRisk: true,
      }),
    }),
    holding({
      markedUsd: 400,
      sellableUsd: 400,
      cg: cg({ status: 'pool', outUsd: 250, impactPct: 30 }),
      security: security({
        verdict: 'issuer-control',
        mintAuthority: 'M',
        freezeAuthority: 'F',
        issuerRisk: true,
      }),
    }),
    holding({
      markedUsd: 300,
      sellableUsd: 300,
      cg: cg({ status: 'jup-fallback', outUsd: 280, model: 'jupiter' }),
      check: okCheck(280),
      divergencePct: 0,
    }),
    holding({ markedUsd: 50, sellableUsd: 50, inScope: false }),
    holding({ markedUsd: 0, sellableUsd: 0, hasMark: false, inScope: false }),
  ];

  const totals = summarize(holdings);

  it('adds the marked value of the scoped rows only', () => {
    expect(totals.markedUsd).toBe(2400);
    expect(totals.dustCount).toBe(1);
    expect(totals.dustMarkedUsd).toBe(50);
  });

  it('adds what the pools would actually pay', () => {
    expect(totals.cashableUsd).toBe(900 + 250 + 280);
    expect(totals.lostUsd).toBe(2400 - 1430);
    expect(totals.haircutPct).toBeCloseTo((970 / 2400) * 100, 9);
  });

  it('splits the gap into thin markets and unsellable rows', () => {
    expect(totals.lostToThinPoolsUsd).toBeCloseTo(100 + 150 + 20, 9);
    expect(totals.unsellableUsd).toBe(700);
    expect(totals.unsellableCount).toBe(2);
    expect(totals.lostToThinPoolsUsd + totals.unsellableUsd).toBeCloseTo(totals.lostUsd, 2);
  });

  it('labels hard-to-sell rows without counting them as lost money', () => {
    expect(totals.hardToSellCount).toBe(1);
    expect(totals.hardToSellUsd).toBe(400);
  });

  it('counts creator control as a caution, not a deduction', () => {
    expect(totals.issuerRiskCount).toBe(1);
    expect(totals.issuerRiskUsd).toBe(400);
    expect(totals.blockedCount).toBe(1);
    expect(totals.blockedUsd).toBe(200);
  });

  it('counts unquoted holdings, including the unpriced tail', () => {
    expect(totals.unpricedCount).toBe(1);
    expect(totals.noPoolCount).toBe(1);
    expect(totals.unquotedCount).toBe(2);
    expect(totals.weighedCount).toBe(5);
  });

  it('compares only rows priced without Jupiter', () => {
    expect(totals.checkedCount).toBe(2);
    expect(totals.routedCount).toBe(2);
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
    expect(empty.lostUsd).toBe(0);
    expect(empty.haircutPct).toBe(0);
    expect(empty.unquotedCount).toBe(0);
  });

  it('keeps thin + unsellable equal to lost over random mixes', () => {
    let seed = 7;
    const rand = (): number => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const statuses = ['pool', 'cash', 'major', 'no-pool', 'blocked', 'jup-fallback', 'no-mark'] as const;
    for (let run = 0; run < 200; run++) {
      const rows: Holding[] = [];
      const count = 1 + Math.floor(rand() * 12);
      for (let i = 0; i < count; i++) {
        const marked = Math.round(rand() * 1e7) / 100;
        const frozen = rand() < 0.2 ? rand() : 0;
        const sellable = marked * (1 - frozen);
        const status = statuses[Math.floor(rand() * statuses.length)];
        const out =
          status === 'jup-fallback'
            ? sellable * (0.5 + rand())
            : status === 'pool'
              ? cpOutUsd(sellable, rand() * 1e5, 0.3)
              : status === 'cash' || status === 'major'
                ? sellable
                : rand() * 50;
        rows.push(
          holding({
            markedUsd: marked,
            sellableUsd: sellable,
            hasMark: rand() > 0.15,
            inScope: rand() > 0.15,
            cg: cg({ status, outUsd: out, impactPct: rand() * 40 }),
          }),
        );
      }
      const t = summarize(rows);
      expect(Math.abs(t.lostToThinPoolsUsd + t.unsellableUsd - t.lostUsd)).toBeLessThan(0.01);
      expect(Math.abs(t.markedUsd - t.cashableUsd - t.lostUsd)).toBeLessThan(0.01);
    }
  });
});
