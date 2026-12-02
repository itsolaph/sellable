/**
 * End-to-end smoke test on a real public wallet with a long tail.
 *
 * It prefers the running API (so the HTTP layer and the stream are covered) and
 * falls back to calling the report builder directly when no server is up.
 *
 *   npm run smoke
 *   SMOKE_URL=http://127.0.0.1:8899 npm run smoke
 */
import { getReport } from '../server/report.js';
import type { Report } from '../shared/types.js';

const DEMO_WALLET = 'FHpcNSe6tb2n15bAdq4BkeYWGyZKFD7yLYrH92ng7wCT';
const BASE = (process.env.SMOKE_URL ?? 'http://127.0.0.1:8899').replace(/\/$/, '');
const TIMEOUT_MS = 240_000;

interface Failure {
  check: string;
  detail: string;
}

const failures: Failure[] = [];

function check(name: string, condition: boolean, detail: string): void {
  const mark = condition ? 'ok  ' : 'FAIL';
  console.log(`  ${mark} ${name.padEnd(38)} ${detail}`);
  if (!condition) failures.push({ check: name, detail });
}

async function loadReport(): Promise<{ report: Report; via: string }> {
  const url = `${BASE}/api/report/${DEMO_WALLET}?limit=25`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    const response = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return { report: (await response.json()) as Report, via: `${BASE}/api/report` };
  } catch (error) {
    console.log(
      `  ..   API not answering (${error instanceof Error ? error.message : String(error)}), calling the report builder directly`,
    );
    const report = await getReport(DEMO_WALLET, { scopeLimit: 25, checkLimit: 8 });
    return { report, via: 'getReport()' };
  }
}

async function main(): Promise<void> {
  console.log(`\nSellable smoke test\n  wallet ${DEMO_WALLET}\n  via    ${BASE}\n`);
  const started = Date.now();
  const { report, via } = await loadReport();
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const { totals } = report;
  const scoped = report.holdings.filter((holding) => holding.inScope);
  const priced = scoped.filter((holding) => holding.cg.status === 'pool');
  const dead = scoped.filter(
    (holding) => holding.cg.status === 'no-pool' || holding.cg.status === 'blocked',
  );

  console.log(`\n  source ${via} in ${seconds}s`);
  console.log(
    `  shown $${totals.markedUsd.toFixed(2)}  you'd get $${totals.cashableUsd.toFixed(2)}  lost ${totals.haircutPct.toFixed(2)}%`,
  );
  console.log(
    `  ${scoped.length} weighed, ${dead.length} can't be sold, ${totals.unpricedCount} with no price, ${totals.blockedCount} blocked\n`,
  );

  check('wallet has a long tail', report.holdings.length >= 40, `${report.holdings.length} holdings`);
  check('marked value is real money', totals.markedUsd > 100, `$${totals.markedUsd.toFixed(2)}`);
  check('cash is below the mark', totals.cashableUsd < totals.markedUsd, `$${totals.cashableUsd.toFixed(2)}`);
  check('cashable is positive', totals.cashableUsd > 0, `$${totals.cashableUsd.toFixed(2)}`);
  check('scope is capped at 25', scoped.length <= 25, `${scoped.length} rows`);
  check('at least one pool was modelled', priced.length >= 3, `${priced.length} rows`);
  check(
    'some holdings cannot be priced',
    dead.length + totals.unpricedCount >= 1,
    `${dead.length} rows can't be sold, ${totals.unpricedCount} with no price`,
  );

  const noPool = priced.find((holding) => holding.cg.status === 'pool' && !holding.pool);
  check('every modelled row names a pool', !noPool, noPool ? `${noPool.symbol} has none` : 'all named');

  const badImpact = priced.find(
    (holding) => holding.cg.impactPct === null || !Number.isFinite(holding.cg.impactPct),
  );
  check('every modelled row has an impact', !badImpact, badImpact ? `${badImpact.symbol}` : 'all present');

  const missingSource = report.holdings.find(
    (holding) => holding.hasMark && (!holding.priceSource || !holding.priceSource.at),
  );
  check(
    'every price carries a source and time',
    !missingSource,
    missingSource ? `${missingSource.symbol} has none` : `${report.sources.length} sources logged`,
  );

  const missingPoolSource = priced.find((holding) => !holding.pool?.source?.at);
  check(
    'every pool carries a source and time',
    !missingPoolSource,
    missingPoolSource ? `${missingPoolSource.symbol} has none` : 'all present',
  );

  const compared = scoped.filter((holding) => holding.check?.status === 'ok');
  check('jupiter checked the top rows', compared.length >= 1, `${compared.length} compared`);

  const cgSide = scoped
    .filter(
      (holding) =>
        holding.check?.status === 'ok' &&
        (holding.cg.status === 'pool' || holding.cg.status === 'major'),
    )
    .reduce((sum, holding) => sum + holding.cg.outUsd, 0);
  const sumOk = Math.abs(cgSide - totals.cgComparedUsd) < 0.01;
  check('compared sums match the rows', sumOk, `$${cgSide.toFixed(2)} vs $${totals.cgComparedUsd.toFixed(2)}`);

  const gapOk = Math.abs(totals.lostToThinPoolsUsd + totals.unsellableUsd - totals.lostUsd) < 0.01;
  check(
    'thin + unsellable add up to lost',
    gapOk,
    `$${totals.lostToThinPoolsUsd.toFixed(2)} + $${totals.unsellableUsd.toFixed(2)} vs $${totals.lostUsd.toFixed(2)}`,
  );

  console.log('\n  top rows');
  console.log(
    `  ${'token'.padEnd(12)}${'marked'.padStart(12)}${'cash'.padStart(12)}${'cut'.padStart(9)}  depth`,
  );
  for (const holding of scoped.slice(0, 8)) {
    const cash =
      holding.cg.status === 'pool' || holding.cg.status === 'cash' || holding.cg.status === 'major'
        ? `$${holding.cg.outUsd.toFixed(2)}`
        : holding.cg.status;
    const pool = holding.pool ? holding.pool.name : '-';
    console.log(
      `  ${holding.symbol.slice(0, 11).padEnd(12)}${`$${holding.markedUsd.toFixed(2)}`.padStart(12)}${cash.padStart(12)}${`${holding.cg.haircutPct.toFixed(1)}%`.padStart(9)}  ${pool}`,
    );
  }

  console.log('');
  if (failures.length) {
    console.log(`  ${failures.length} check(s) failed`);
    for (const failure of failures) console.log(`   - ${failure.check}: ${failure.detail}`);
    process.exit(1);
  }
  console.log('  all checks passed\n');
}

main().catch((error) => {
  console.error(`smoke failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
