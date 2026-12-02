import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSampleAddress } from '../shared/samples.js';
import type { Report, SampleSnapshot } from '../shared/types.js';

/** Committed snapshot written by `npm run snapshot` from real report runs. */
export const SAMPLE_CACHE_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'sample-cache.json',
);

export interface SampleCacheFile {
  /** When the snapshot script finished, ISO. */
  writtenAt: string;
  snapshots: SampleSnapshot[];
}

const memory = new Map<string, SampleSnapshot>();

/** Parse a cache file body; anything malformed is ignored rather than served. */
export function parseSampleCache(text: string): SampleSnapshot[] {
  try {
    const data = JSON.parse(text) as Partial<SampleCacheFile>;
    if (!Array.isArray(data.snapshots)) return [];
    return data.snapshots.filter(
      (item): item is SampleSnapshot =>
        Boolean(item) &&
        typeof item.address === 'string' &&
        typeof item.savedAt === 'string' &&
        Boolean(item.report) &&
        Array.isArray(item.report.holdings) &&
        Boolean(item.report.totals) &&
        isSampleAddress(item.address),
    );
  } catch {
    return [];
  }
}

/** Load the committed snapshot into memory once, at server start. */
export function loadSampleCache(file = SAMPLE_CACHE_PATH): number {
  if (!existsSync(file)) return 0;
  const snapshots = parseSampleCache(readFileSync(file, 'utf8'));
  for (const snapshot of snapshots) remember(snapshot);
  return snapshots.length;
}

function remember(snapshot: SampleSnapshot): void {
  const current = memory.get(snapshot.address);
  if (!current || current.savedAt <= snapshot.savedAt) memory.set(snapshot.address, snapshot);
}

/** Keep the last completed report for an example wallet. Other wallets are not kept. */
export function rememberReport(report: Report): void {
  if (!isSampleAddress(report.address)) return;
  remember({ address: report.address, savedAt: report.finishedAt, report });
}

export function getSampleSnapshot(address: string): SampleSnapshot | null {
  return memory.get(address) ?? null;
}
