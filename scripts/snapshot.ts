/**
 * Run the real report for each example wallet and commit the result as
 * server/sample-cache.json, so the first visit paints at once.
 *
 *   npm run snapshot
 *
 * Nothing is invented: a wallet whose report fails keeps its previous entry, and
 * when every wallet fails the file is left untouched.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { getReport } from '../server/report.js';
import { parseSampleCache, SAMPLE_CACHE_PATH, type SampleCacheFile } from '../server/samples.js';
import { SAMPLE_WALLETS } from '../shared/samples.js';
import type { Report, SampleSnapshot } from '../shared/types.js';

const usd = (n: number): string =>
  `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function describe(report: Report): string {
  const t = report.totals;
  const lines = [
    `  holdings              ${report.holdings.length} (${t.weighedCount} weighed, ${t.dustCount + t.unpricedCount} small or unpriced, ${t.unpricedCount} with no price)`,
    `  what wallets show     ${usd(t.markedUsd)}`,
    `  what you'd get        ${usd(t.cashableUsd)}`,
    `  lost when selling     ${usd(t.lostUsd)} (${t.haircutPct.toFixed(2)}%)`,
    `    to thin markets     ${usd(t.lostToThinPoolsUsd)}`,
    `    can't be sold       ${usd(t.unsellableUsd)} (${t.unsellableCount} rows)`,
    `  hard to sell (10%+)   ${t.hardToSellCount} rows, ${usd(t.hardToSellUsd)} shown`,
    `  creator can freeze/mint ${t.issuerRiskCount} rows, ${usd(t.issuerRiskUsd)} shown`,
    `  jupiter               ${t.routedCount} of ${t.checkedCount} checked got a route, ${t.comparedCount} compared`,
    `  finished              ${report.finishedAt}`,
    '',
    `  ${'token'.padEnd(10)}${'shown'.padStart(13)}${'you\'d get'.padStart(13)}${'drop'.padStart(8)}  status, where it sells, jupiter`,
  ];
  for (const h of report.holdings.filter((row) => row.inScope).slice(0, 10)) {
    const where = h.pool ? `${h.pool.name} (${h.pool.dex}, ${usd(h.pool.reserveUsd)})` : '-';
    const jup = h.check ? (h.check.status === 'ok' ? usd(h.check.outUsd) : h.check.status) : 'not checked';
    lines.push(
      `  ${h.symbol.slice(0, 9).padEnd(10)}${usd(h.markedUsd).padStart(13)}${usd(h.cg.outUsd).padStart(13)}${(h.cg.impactPct === null ? '-' : `${h.cg.impactPct.toFixed(2)}%`).padStart(8)}  ${h.cg.status}, ${where}, ${jup}`,
    );
  }
  return lines.join('\n');
}

async function main(): Promise<void> {
  const previous = existsSync(SAMPLE_CACHE_PATH)
    ? parseSampleCache(readFileSync(SAMPLE_CACHE_PATH, 'utf8'))
    : [];
  const byAddress = new Map(previous.map((snapshot) => [snapshot.address, snapshot]));
  let fresh = 0;

  for (const sample of SAMPLE_WALLETS) {
    console.log(`\n${sample.label}: ${sample.address}`);
    try {
      const report = await getReport(sample.address);
      if (report.holdings.length === 0 || report.totals.markedUsd <= 0) {
        throw new Error('the report came back empty; the data sources may be unreachable');
      }
      const snapshot: SampleSnapshot = {
        address: sample.address,
        savedAt: report.finishedAt,
        report,
      };
      byAddress.set(sample.address, snapshot);
      fresh++;
      console.log(describe(report));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.log(`  failed: ${message}`);
      console.log(byAddress.has(sample.address) ? '  keeping the previous entry' : '  no entry kept');
    }
  }

  if (fresh === 0) {
    console.log('\nNo report completed. server/sample-cache.json was not touched.');
    process.exit(1);
  }

  const file: SampleCacheFile = {
    writtenAt: new Date().toISOString(),
    snapshots: SAMPLE_WALLETS.map((sample) => byAddress.get(sample.address)).filter(
      (snapshot): snapshot is SampleSnapshot => Boolean(snapshot),
    ),
  };
  writeFileSync(SAMPLE_CACHE_PATH, `${JSON.stringify(file)}\n`);
  console.log(`\nWrote ${file.snapshots.length} snapshot(s) to server/sample-cache.json at ${file.writtenAt}.`);
}

main().catch((error) => {
  console.error(`snapshot failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
