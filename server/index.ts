import express from 'express';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { config, hasCoinGeckoKey } from './config.js';
import { getReport, streamReport, type StreamEvent } from './report.js';
import { quoteToUsdc } from './jupiter.js';
import { isValidAddress, USDC_MINT } from './solana.js';
import { buildRentTransaction, sendSignedTransaction } from './rent.js';
import { getSampleSnapshot, loadSampleCache, rememberReport } from './samples.js';
import { haircutPct } from '../shared/exit.js';
import type { LadderRung } from '../shared/types.js';

const app = express();
app.use(express.json({ limit: '64kb' }));

const loadedSamples = loadSampleCache();

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    plan: config.plan,
    hasKey: hasCoinGeckoKey(),
    scopeLimit: config.scopeLimit,
    checkLimit: config.checkLimit,
    time: new Date().toISOString(),
  });
});

app.get('/api/report/:address', async (req, res) => {
  const address = String(req.params.address || '').trim();
  if (!isValidAddress(address)) {
    res.status(400).json({ error: 'That is not a valid Solana address.' });
    return;
  }
  const limit = req.query.limit ? Number(req.query.limit) : undefined;
  try {
    const report = await getReport(address, { scopeLimit: limit });
    if (limit === undefined) rememberReport(report);
    res.json(report);
  } catch (error) {
    res.status(502).json({
      error: error instanceof Error ? error.message : 'The check failed.',
    });
  }
});

app.get('/api/stream/:address', (req, res) => {
  const address = String(req.params.address || '').trim();
  if (!isValidAddress(address)) {
    res.status(400).json({ error: 'That is not a valid Solana address.' });
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  const controller = new AbortController();
  const send = (event: StreamEvent['event'], data: unknown): void => {
    if (controller.signal.aborted) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const ping = setInterval(() => {
    if (!controller.signal.aborted) res.write(': ping\n\n');
  }, 15_000);

  req.on('close', () => {
    controller.abort();
    clearInterval(ping);
  });

  // An example wallet paints at once from its last completed report, then refreshes.
  const snapshot = getSampleSnapshot(address);
  if (snapshot) send('snapshot', snapshot);

  void streamReport(address, send, controller.signal, rememberReport).finally(() => {
    clearInterval(ping);
    if (!controller.signal.aborted) res.end();
  });
});

app.get('/api/ladder', async (req, res) => {
  const mint = String(req.query.mint || '').trim();
  const amount = String(req.query.amount || '').trim();
  const marked = Number(req.query.marked || 0);
  if (!mint || !/^\d+$/.test(amount)) {
    res.status(400).json({ error: 'mint and an integer amount are required.' });
    return;
  }
  if (mint === USDC_MINT) {
    const rungs: LadderRung[] = [0.25, 0.5, 1].map((fraction) => ({
      fraction,
      outUsd: marked * fraction,
      priceImpactPct: 0,
      haircutPct: 0,
      status: 'cash',
    }));
    res.json({ mint, rungs });
    return;
  }
  try {
    const rungs: LadderRung[] = [];
    for (const fraction of [0.25, 0.5, 1]) {
      const raw = (BigInt(amount) * BigInt(Math.round(fraction * 100))) / 100n;
      const quote = await quoteToUsdc(mint, raw.toString());
      rungs.push({
        fraction,
        outUsd: quote.outUsd,
        priceImpactPct: quote.priceImpactPct,
        haircutPct: haircutPct(marked * fraction, quote.outUsd),
        status: quote.status === 'ok' ? 'ok' : quote.status === 'no-route' ? 'no-route' : 'error',
      });
    }
    res.json({ mint, rungs });
  } catch (error) {
    res.status(502).json({
      error: error instanceof Error ? error.message : 'Quote failed.',
    });
  }
});

app.post('/api/rent/build', async (req, res) => {
  const owner = String(req.body?.owner || '').trim();
  if (!isValidAddress(owner)) {
    res.status(400).json({ error: 'That is not a valid Solana address.' });
    return;
  }
  try {
    res.json(await buildRentTransaction(owner));
  } catch (error) {
    res.status(502).json({
      error: error instanceof Error ? error.message : 'Could not build the transaction.',
    });
  }
});

app.post('/api/rent/send', async (req, res) => {
  const transaction = String(req.body?.transaction || '');
  if (!transaction || transaction.length > 400_000) {
    res.status(400).json({ error: 'A signed transaction is required.' });
    return;
  }
  try {
    const signature = await sendSignedTransaction(transaction);
    res.json({
      signature,
      explorer: `https://solscan.io/tx/${signature}`,
    });
  } catch (error) {
    res.status(502).json({
      error: error instanceof Error ? error.message : 'The network rejected the transaction.',
    });
  }
});

if (process.env.NODE_ENV === 'production') {
  const dist = path.resolve(process.cwd(), 'dist');
  if (existsSync(dist)) {
    app.use(express.static(dist, { maxAge: '1h', index: false }));
    app.use((req, res, next) => {
      if (req.method !== 'GET' || req.path.startsWith('/api')) {
        next();
        return;
      }
      res.sendFile(path.join(dist, 'index.html'));
    });
  }
}

app.listen(config.port, () => {
  console.log(
    `sellable api on http://127.0.0.1:${config.port} (plan ${config.plan}, ${loadedSamples} example snapshot${loadedSamples === 1 ? '' : 's'} loaded)`,
  );
});
