import type { CheckQuote } from '../shared/types.js';
import { Queue, TtlCache } from './cache.js';
import { config } from './config.js';
import { fetchJson } from './http.js';
import { USDC_MINT } from './solana.js';

const cache = new TtlCache();
/** Jupiter's free lite API allows about one request a second. */
const queue = new Queue(1150);

interface JupiterQuote {
  inputMint?: string;
  inAmount?: string;
  outputMint?: string;
  outAmount?: string;
  priceImpactPct?: string;
  routePlan?: {
    swapInfo?: { label?: string; ammKey?: string };
    percent?: number;
  }[];
  error?: string;
  errorCode?: string;
}

function source(at: string, detail: string): CheckQuote['source'] {
  return {
    label: 'Jupiter: quote',
    endpoint: 'GET /swap/v1/quote → USDC',
    at,
    detail,
    href: 'https://station.jup.ag/docs/apis/swap-api',
  };
}

/**
 * Sell the whole balance to USDC through Jupiter. Used only as an independent
 * check on the CoinGecko pool estimate, never as the headline number.
 */
export async function quoteToUsdc(mint: string, rawAmount: string): Promise<CheckQuote> {
  if (!rawAmount || rawAmount === '0') {
    return {
      status: 'skipped',
      outUsd: 0,
      outAmount: null,
      priceImpactPct: null,
      route: [],
      quotedAt: new Date().toISOString(),
      error: 'Nothing to sell',
      source: source(new Date().toISOString(), 'Skipped: zero balance'),
    };
  }

  const key = `jup:q:${mint}:${rawAmount}`;
  const hit = cache.get<CheckQuote>(key);
  if (hit) return hit;

  const params = new URLSearchParams({
    inputMint: mint,
    outputMint: USDC_MINT,
    amount: rawAmount,
    slippageBps: '50',
    restrictIntermediateTokens: 'true',
  });
  const url = `${config.jupiterBase}/swap/v1/quote?${params.toString()}`;
  const requestedAt = new Date().toISOString();

  try {
    const { data, at } = await queue.run(() =>
      fetchJson<JupiterQuote>(url, { timeoutMs: 20_000, retries: 2 }),
    );
    const outAmount = data.outAmount;
    if (!outAmount || data.error) {
      const value: CheckQuote = {
        status: 'no-route',
        outUsd: 0,
        outAmount: null,
        priceImpactPct: null,
        route: [],
        quotedAt: at,
        error: data.error || data.errorCode || 'No route to USDC',
        source: source(at, data.error || 'No route'),
      };
      cache.set(key, value, 30_000);
      return value;
    }

    const impact = Number(data.priceImpactPct);
    const priceImpactPct = Number.isFinite(impact) ? impact * 100 : null;
    const route = [...new Set((data.routePlan ?? []).map((r) => r.swapInfo?.label || 'DEX'))];
    const value: CheckQuote = {
      status: 'ok',
      outUsd: Number(outAmount) / 1e6,
      outAmount,
      priceImpactPct,
      route,
      quotedAt: at,
      source: source(
        at,
        `${outAmount} USDC base units, impact ${
          priceImpactPct === null ? '—' : priceImpactPct.toFixed(2) + '%'
        }, via ${route.join(', ')}`,
      ),
    };
    cache.set(key, value, 60_000);
    return value;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const noRoute = /no route|route not found|not tradable|could not find/i.test(message);
    const value: CheckQuote = {
      status: noRoute ? 'no-route' : 'error',
      outUsd: 0,
      outAmount: null,
      priceImpactPct: null,
      route: [],
      quotedAt: new Date().toISOString(),
      error: message.slice(0, 180),
      source: source(requestedAt, 'Request failed'),
    };
    cache.set(key, value, 20_000);
    return value;
  }
}
