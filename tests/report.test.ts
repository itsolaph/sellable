import { describe, expect, it } from 'vitest';
import {
  applyCheck,
  cgEstimate,
  holdingFlags,
  majorExit,
  markLooksWrong,
  securityFor,
} from '../server/report.js';
import type { KeyedSecurity } from '../server/coingecko.js';
import type { MintAccount } from '../server/solana.js';
import type { CheckQuote, Holding, PoolInfo } from '../shared/types.js';

const AT = '2026-12-02T03:00:00.000Z';
const SRC = { label: 'test', endpoint: 'test', at: AT };
const CASH_MINT = 'CASHx9KJUStyftLFWGvEVf59SGeG9sh5FfcnZMVPCASH';

function pool(overrides: Partial<PoolInfo> = {}): PoolInfo {
  return {
    address: 'pool',
    name: 'CASH / USDC',
    dex: 'raydium',
    reserveUsd: 2_660_000,
    createdAt: null,
    priceUsd: 1,
    feePct: 0.25,
    model: 'constant-product',
    volume24hUsd: 400_000,
    deepest: true,
    source: SRC,
    ...overrides,
  };
}

function mintAccount(overrides: Partial<MintAccount> = {}): MintAccount {
  return {
    mint: CASH_MINT,
    mintAuthority: 'MintAuthority1111111111111111111111111111111',
    freezeAuthority: 'FreezeAuthority111111111111111111111111111111',
    supply: '1000000000',
    ...overrides,
  };
}

function keyed(overrides: Partial<KeyedSecurity> = {}): KeyedSecurity {
  return {
    mintAuthority: null,
    freezeAuthority: null,
    holders: 1000,
    honeypot: null,
    source: SRC,
    ...overrides,
  };
}

function holding(overrides: Partial<Holding> = {}): Holding {
  return {
    mint: CASH_MINT,
    symbol: 'CASH',
    name: 'CASH',
    image: null,
    decimals: 6,
    rawAmount: '558000000',
    amount: 558,
    sellableAmount: 558,
    program: 'token-2022',
    accountCount: 1,
    priceUsd: 1,
    hasMark: true,
    priceSource: SRC,
    markedUsd: 558,
    sellableUsd: 558,
    liquidityUsd: null,
    pool: null,
    cg: cgEstimate(558, 558, null, null, AT),
    check: null,
    divergencePct: null,
    divergenceFlag: false,
    security: null,
    flags: [],
    inScope: true,
    rank: 0,
    ...overrides,
  };
}

function okCheck(outUsd: number): CheckQuote {
  return {
    status: 'ok',
    outUsd,
    outAmount: String(Math.round(outUsd * 1e6)),
    priceImpactPct: 0.1,
    route: ['Raydium'],
    quotedAt: AT,
    source: SRC,
  };
}

describe('issuer authority is a warning, not a zero', () => {
  it('keeps a nonzero estimate for a token with mint and freeze authority and a healthy pool', () => {
    const security = securityFor(0, mintAccount(), null, AT);
    expect(security.hardZero).toBe(false);
    expect(security.issuerRisk).toBe(true);
    expect(security.verdict).toBe('issuer-control');

    const exit = cgEstimate(558, 558, pool(), security, AT);
    expect(exit.status).toBe('pool');
    expect(exit.outUsd).toBeGreaterThan(550);
    expect(exit.impactPct).toBeLessThan(0.1);
  });

  it('flags the authorities in plain words', () => {
    const security = securityFor(0, mintAccount(), null, AT);
    const flags = holdingFlags(
      holding({ security, pool: pool(), cg: cgEstimate(558, 558, pool(), security, AT) }),
    );
    expect(flags).toContain('creator can freeze it');
    expect(flags).toContain('creator can mint more');
  });

  it('flags only the authority that is live', () => {
    const security = securityFor(0, mintAccount({ mintAuthority: null }), null, AT);
    const flags = holdingFlags(holding({ security }));
    expect(flags).toContain('creator can freeze it');
    expect(flags).not.toContain('creator can mint more');
  });

  it('gives zero when every account of the mint is frozen', () => {
    const security = securityFor(1, mintAccount(), null, AT);
    expect(security.hardZero).toBe(true);
    expect(security.verdict).toBe('frozen');
    const exit = cgEstimate(558, 0, pool(), security, AT);
    expect(exit.status).toBe('blocked');
    expect(exit.outUsd).toBe(0);
    expect(holdingFlags(holding({ security, cg: exit }))).toContain('your accounts are frozen');
  });

  it('gives zero for a reported honeypot even with no authority', () => {
    const security = securityFor(
      0,
      mintAccount({ mintAuthority: null, freezeAuthority: null }),
      keyed({ honeypot: true }),
      AT,
    );
    expect(security.hardZero).toBe(true);
    expect(cgEstimate(558, 558, pool(), security, AT).outUsd).toBe(0);
  });

  it('sells only the unfrozen part of a partly frozen balance', () => {
    const security = securityFor(0.4, mintAccount({ mintAuthority: null }), null, AT);
    expect(security.hardZero).toBe(false);
    const exit = cgEstimate(1000, 600, pool(), security, AT);
    expect(exit.outUsd).toBeGreaterThan(590);
    expect(exit.outUsd).toBeLessThan(600);
  });
});

describe('SOL is a major', () => {
  it('sells at the mark with no price drop and says so', () => {
    const exit = majorExit(1500, 1500, AT);
    expect(exit.status).toBe('major');
    expect(exit.outUsd).toBe(1500);
    expect(exit.impactPct).toBe(0);
    expect(exit.note).toMatch(/major/);
    expect(exit.source.endpoint).toMatch(/SOL\/USDC/);
  });
});

describe('Jupiter check honesty', () => {
  it('does not compare a row the Jupiter fallback priced', () => {
    const row = holding({ cg: cgEstimate(558, 558, null, null, AT) });
    expect(row.cg.status).toBe('no-pool');
    applyCheck(row, okCheck(540));
    expect(row.cg.status).toBe('jup-fallback');
    expect(row.cg.outUsd).toBe(540);
    expect(row.divergencePct).toBeNull();
    expect(row.divergenceFlag).toBe(false);
  });

  it('compares a pool-priced row and flags a wide gap', () => {
    const row = holding({ cg: cgEstimate(558, 558, pool(), null, AT) });
    applyCheck(row, okCheck(300));
    expect(row.divergencePct).toBeGreaterThan(15);
    expect(row.divergenceFlag).toBe(true);
    expect(row.flags.some((flag) => flag.startsWith('Jupiter differs'))).toBe(true);
  });
});

describe('markLooksWrong', () => {
  it('rejects a holding worth more than the whole token', () => {
    expect(markLooksWrong(34_800_000_000, { fdvUsd: 79_000_000, marketCapUsd: null, liquidityUsd: 2 })).toBe(true);
  });
  it('rejects a holding worth 1000x its markets when no fdv is known', () => {
    expect(markLooksWrong(5_000_000, { fdvUsd: null, marketCapUsd: null, liquidityUsd: 1_000 })).toBe(true);
  });
  it('keeps a normal holding', () => {
    expect(markLooksWrong(8_968, { fdvUsd: 40_000_000, marketCapUsd: 30_000_000, liquidityUsd: 605_000 })).toBe(false);
  });
});
