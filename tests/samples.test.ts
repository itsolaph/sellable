import { describe, expect, it } from 'vitest';
import { getSampleSnapshot, parseSampleCache, rememberReport } from '../server/samples.js';
import { SAMPLE_ADDRESSES } from '../shared/samples.js';
import { summarize } from '../shared/exit.js';
import type { Report } from '../shared/types.js';

function report(address: string, finishedAt: string): Report {
  return {
    address,
    fetchedAt: finishedAt,
    solLamports: 0,
    solPriceUsd: null,
    totalTokenAccounts: 0,
    emptyAccounts: [],
    holdings: [],
    sources: [],
    scopeLimit: 25,
    checkLimit: 8,
    plan: 'demo',
    hasKey: false,
    totals: summarize([]),
    finishedAt,
  };
}

describe('example wallet snapshots', () => {
  it('keeps the last completed report for an example wallet only', () => {
    const sample = SAMPLE_ADDRESSES[0];
    rememberReport(report(sample, '2026-12-02T01:00:00.000Z'));
    rememberReport(report(sample, '2026-12-02T02:00:00.000Z'));
    expect(getSampleSnapshot(sample)?.savedAt).toBe('2026-12-02T02:00:00.000Z');

    const other = '11111111111111111111111111111111';
    rememberReport(report(other, '2026-12-02T02:00:00.000Z'));
    expect(getSampleSnapshot(other)).toBeNull();
  });

  it('ignores a malformed or foreign cache file', () => {
    expect(parseSampleCache('not json')).toEqual([]);
    expect(parseSampleCache('{"snapshots": 4}')).toEqual([]);
    const foreign = JSON.stringify({
      writtenAt: 'x',
      snapshots: [{ address: 'nope', savedAt: 'x', report: report('nope', 'x') }],
    });
    expect(parseSampleCache(foreign)).toEqual([]);
    const good = JSON.stringify({
      writtenAt: 'x',
      snapshots: [{ address: SAMPLE_ADDRESSES[1], savedAt: 'x', report: report(SAMPLE_ADDRESSES[1], 'x') }],
    });
    expect(parseSampleCache(good)).toHaveLength(1);
  });
});
