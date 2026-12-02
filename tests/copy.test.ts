import { describe, expect, it } from 'vitest';
import { cautionSentence, flagTone, gapSentence } from '../shared/copy.js';
import { summarize } from '../shared/exit.js';
import type { Totals } from '../shared/types.js';

function totals(overrides: Partial<Totals>): Totals {
  return { ...summarize([]), ...overrides };
}

describe('hero sentence', () => {
  it('names every nonzero part of the gap', () => {
    const text = gapSentence(
      totals({
        markedUsd: 1000,
        cashableUsd: 700,
        lostUsd: 300,
        lostToThinPoolsUsd: 120,
        unsellableUsd: 180,
        unpricedCount: 80,
      }),
    );
    expect(text).toBe(
      'Selling everything now would get you $300.00 less than your wallet shows: $120.00 lost to thin markets, $180.00 in tokens nobody will buy. 80 tokens have no price at all.',
    );
  });

  it('leaves out the parts that are zero', () => {
    const text = gapSentence(
      totals({ markedUsd: 1000, cashableUsd: 990, lostUsd: 10, lostToThinPoolsUsd: 10 }),
    );
    expect(text).toBe(
      'Selling everything now would get you $10.00 less than your wallet shows: $10.00 lost to thin markets.',
    );
    expect(text).not.toMatch(/nobody|no price/);
  });

  it('says so when nothing is lost', () => {
    expect(gapSentence(totals({ markedUsd: 50, cashableUsd: 50, unpricedCount: 1 }))).toBe(
      'Selling everything now would get you about what your wallet shows. 1 token has no price at all.',
    );
  });
});

describe('caution and flags', () => {
  it('mentions creator control only when there is some', () => {
    expect(cautionSentence(totals({}))).toBeNull();
    expect(cautionSentence(totals({ issuerRiskCount: 2, issuerRiskUsd: 13_576.64 }))).toMatch(
      /^2 tokens worth \$13,576\.64 have creators who can freeze or mint more/,
    );
  });

  it('keeps red for rows that get nothing', () => {
    expect(flagTone('no market found')).toBe('hard');
    expect(flagTone('creator can freeze it')).toBe('warn');
    expect(flagTone('sold on SOL/USDC, a major')).toBe('plain');
  });
});
