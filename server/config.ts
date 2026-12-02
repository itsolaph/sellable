import type { Plan } from '../shared/types.js';

try {
  // Node 20.12+ reads .env without adding a dependency.
  (process as unknown as { loadEnvFile?: (path: string) => void }).loadEnvFile?.('.env');
} catch {
  // No .env is a supported state.
}

const plan: Plan = process.env.COINGECKO_PLAN === 'pro' ? 'pro' : 'demo';

export const config = {
  plan,
  coingeckoKey: process.env.COINGECKO_API_KEY?.trim() || '',
  rpcUrl: process.env.SOLANA_RPC_URL?.trim() || 'https://api.mainnet-beta.solana.com',
  port: Number(process.env.PORT || 8899),
  /** How many holdings by marked value get a CoinGecko pool estimate. */
  scopeLimit: Math.max(1, Math.min(100, Number(process.env.SCOPE_LIMIT || 25))),
  /** How many of those also get a live Jupiter quote. Free tier: keep at 8. */
  checkLimit: Math.max(0, Math.min(20, Number(process.env.CHECK_LIMIT || 8))),
  coingecko: {
    demoBase: 'https://api.coingecko.com/api/v3',
    proBase: 'https://pro-api.coingecko.com/api/v3',
  },
  geckoterminalBase: 'https://api.geckoterminal.com/api/v2',
  jupiterBase: 'https://lite-api.jup.ag',
};

export function coingeckoBase(): string {
  return config.plan === 'pro' ? config.coingecko.proBase : config.coingecko.demoBase;
}

export function coingeckoHeaders(): Record<string, string> {
  if (!config.coingeckoKey) return {};
  const header = config.plan === 'pro' ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key';
  return { [header]: config.coingeckoKey };
}

/**
 * Onchain (GeckoTerminal) data. With a paid key it comes from the keyed CoinGecko
 * onchain API, which has far higher limits; without one, from the public host.
 */
export function onchainBase(): string {
  return config.plan === 'pro' && config.coingeckoKey
    ? `${config.coingecko.proBase}/onchain`
    : config.geckoterminalBase;
}

export function onchainKeyed(): boolean {
  return config.plan === 'pro' && config.coingeckoKey.length > 0;
}

export const hasCoinGeckoKey = (): boolean => config.coingeckoKey.length > 0;
