import { money } from './format.js';
import type { Totals } from './types.js';

const CENT = 0.005;

function tokens(n: number): string {
  return `${n} token${n === 1 ? '' : 's'}`;
}

/**
 * The hero line, built from the final totals. Only the parts that are nonzero
 * are named, so the sentence never says "$0.00 lost to thin markets".
 */
export function gapSentence(t: Totals): string {
  if (t.markedUsd <= 0) return 'Nothing in this wallet has a price to sell at.';
  const parts: string[] = [];
  if (t.lostToThinPoolsUsd >= CENT) parts.push(`${money(t.lostToThinPoolsUsd)} lost to thin markets`);
  if (t.unsellableUsd >= CENT) parts.push(`${money(t.unsellableUsd)} in tokens nobody will buy`);

  let sentence =
    t.lostUsd >= CENT
      ? `Selling everything now would get you ${money(t.lostUsd)} less than your wallet shows${parts.length ? `: ${parts.join(', ')}` : ''}.`
      : 'Selling everything now would get you about what your wallet shows.';
  if (t.unpricedCount > 0) {
    sentence += ` ${tokens(t.unpricedCount)} ${t.unpricedCount === 1 ? 'has' : 'have'} no price at all.`;
  }
  return sentence;
}

/** The creator-control caution. Null when no weighed row has a live authority. */
export function cautionSentence(t: Totals): string | null {
  if (t.issuerRiskCount <= 0) return null;
  return `${tokens(t.issuerRiskCount)} worth ${money(t.issuerRiskUsd)} ${t.issuerRiskCount === 1 ? 'has a creator' : 'have creators'} who can freeze or mint more. They are counted in full above; treat it as a caution.`;
}

export type FlagTone = 'hard' | 'warn' | 'plain';

/** Red for a row that gets nothing, brass for a caution, ink for a fact. */
export function flagTone(flag: string): FlagTone {
  if (
    flag === 'your accounts are frozen' ||
    flag === 'reported honeypot' ||
    flag === 'no market found'
  ) {
    return 'hard';
  }
  if (
    flag.startsWith('creator can') ||
    flag.endsWith('% frozen') ||
    flag === 'price drops 10%+ if sold' ||
    flag === 'thin market' ||
    flag === 'no swap route' ||
    flag.startsWith('Jupiter differs')
  ) {
    return 'warn';
  }
  return 'plain';
}
