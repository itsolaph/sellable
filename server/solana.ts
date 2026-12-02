import { PublicKey } from '@solana/web3.js';
import type { EmptyAccount, SourceRef } from '../shared/types.js';
import { Queue, sleep, TtlCache } from './cache.js';
import { config } from './config.js';

export const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
export const WSOL_MINT = 'So11111111111111111111111111111111111111112';

export type TokenProgram = 'spl-token' | 'token-2022';

export interface ParsedTokenAccount {
  account: string;
  mint: string;
  owner: string;
  rawAmount: string;
  uiAmount: number;
  decimals: number;
  lamports: number;
  program: TokenProgram;
  state: 'initialized' | 'frozen' | 'uninitialized';
  frozen: boolean;
}

const rpcQueue = new Queue(350);

interface RpcResponse<T> {
  jsonrpc: string;
  id: number;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
}

export async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  return rpcQueue.run(async () => {
    let lastError: unknown;
    for (let attempt = 0; attempt < 7; attempt++) {
      try {
        const response = await fetch(config.rpcUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          signal: AbortSignal.timeout(35_000),
        });
        const body = (await response.json()) as RpcResponse<T>;
        if (body.error) {
          if (body.error.code === 429) {
            await sleep(Math.min(8000, 1200 * (attempt + 1)));
            lastError = body.error;
            continue;
          }
          throw new Error(`RPC ${method}: ${body.error.message}`);
        }
        if (!response.ok) {
          await sleep(Math.min(8000, 1200 * (attempt + 1)));
          lastError = new Error(`RPC HTTP ${response.status}`);
          continue;
        }
        return body.result as T;
      } catch (error) {
        lastError = error;
        await sleep(Math.min(8000, 1200 * (attempt + 1)));
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  });
}

export function isValidAddress(address: string): boolean {
  try {
    return new PublicKey(address).toBase58() === address;
  } catch {
    return false;
  }
}

export function parseTokenAccounts(value: unknown, program: TokenProgram): ParsedTokenAccount[] {
  if (!Array.isArray(value)) return [];
  const out: ParsedTokenAccount[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const account = record.account as Record<string, unknown> | undefined;
    const data = account?.data as Record<string, unknown> | undefined;
    const parsed = data?.parsed as Record<string, unknown> | undefined;
    const info = parsed?.info as Record<string, unknown> | undefined;
    const tokenAmount = info?.tokenAmount as Record<string, unknown> | undefined;
    if (!info || !tokenAmount) continue;
    const mint = String(info.mint ?? '');
    if (!mint) continue;
    const rawAmount = String(tokenAmount.amount ?? '0');
    const decimals = Number(tokenAmount.decimals ?? 0);
    const uiAmount = Number(
      tokenAmount.uiAmount ?? Number(rawAmount) / 10 ** decimals,
    );
    const stateRaw = String(info.state ?? 'initialized');
    const state: ParsedTokenAccount['state'] =
      stateRaw === 'frozen' ? 'frozen' : stateRaw === 'uninitialized' ? 'uninitialized' : 'initialized';
    out.push({
      account: String(record.pubkey ?? ''),
      mint,
      owner: String(info.owner ?? ''),
      rawAmount,
      uiAmount: Number.isFinite(uiAmount) ? uiAmount : 0,
      decimals,
      lamports: Number(account?.lamports ?? 0),
      program,
      state,
      frozen: state === 'frozen',
    });
  }
  return out;
}

export interface TokenScan {
  accounts: ParsedTokenAccount[];
  empty: EmptyAccount[];
  totalTokenAccounts: number;
  sources: SourceRef[];
}

const scanCache = new TtlCache();

export function scanTokenAccounts(owner: string): Promise<TokenScan> {
  return scanCache.wrap(`scan:${owner}`, 25_000, () => scanTokenAccountsUncached(owner));
}

async function scanTokenAccountsUncached(owner: string): Promise<TokenScan> {
  const accounts: ParsedTokenAccount[] = [];
  const sources: SourceRef[] = [];
  let totalTokenAccounts = 0;

  for (const [programId, program] of [
    [TOKEN_PROGRAM_ID, 'spl-token'],
    [TOKEN_2022_PROGRAM_ID, 'token-2022'],
  ] as const) {
    const result = await rpc<{ value: unknown[]; context: { slot: number } }>(
      'getTokenAccountsByOwner',
      [owner, { programId }, { encoding: 'jsonParsed', commitment: 'confirmed' }],
    );
    const parsed = parseTokenAccounts(result.value, program);
    totalTokenAccounts += parsed.length;
    accounts.push(...parsed);
    sources.push({
      label: `Solana RPC: ${program === 'spl-token' ? 'SPL Token' : 'Token-2022'}`,
      endpoint: `getTokenAccountsByOwner(${programId})`,
      at: new Date().toISOString(),
      detail: `${parsed.length} accounts returned`,
      href: 'https://solana.com/docs/rpc/http/gettokenaccountsbyowner',
    });
    await sleep(250);
  }

  const empty: EmptyAccount[] = accounts
    .filter((a) => a.rawAmount === '0' || a.rawAmount === '')
    .map((a) => ({
      account: a.account,
      mint: a.mint,
      program: a.program,
      lamports: a.lamports,
    }));

  return { accounts, empty, totalTokenAccounts, sources };
}

export async function getSolLamports(owner: string): Promise<number> {
  const result = await rpc<{ value: number }>('getBalance', [
    owner,
    { commitment: 'confirmed' },
  ]);
  return result.value;
}

export interface MergedTokenAccount extends ParsedTokenAccount {
  accountCount: number;
  /** Raw amount that is not frozen. */
  sellableRawAmount: string;
  /** UI amount that is not frozen. */
  sellableAmount: number;
  frozenRawAmount: string;
  frozenShare: number;
}

function toUi(raw: string, decimals: number): number {
  try {
    const n = Number(raw) / 10 ** decimals;
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

/** Merge duplicate token accounts for the same mint and track frozen balances. */
export function mergeByMint(accounts: ParsedTokenAccount[]): MergedTokenAccount[] {
  const map = new Map<string, MergedTokenAccount>();
  for (const account of accounts) {
    const existing = map.get(account.mint);
    if (!existing) {
      const frozenRaw = account.frozen ? account.rawAmount : '0';
      const sellable = (BigInt(account.rawAmount) - BigInt(frozenRaw)).toString();
      map.set(account.mint, {
        ...account,
        accountCount: 1,
        uiAmount: toUi(account.rawAmount, account.decimals),
        sellableRawAmount: sellable,
        sellableAmount: toUi(sellable, account.decimals),
        frozenRawAmount: frozenRaw,
        frozenShare: account.frozen ? 1 : 0,
      });
      continue;
    }
    const total = BigInt(existing.rawAmount) + BigInt(account.rawAmount);
    const frozenRaw =
      BigInt(existing.frozenRawAmount) + BigInt(account.frozen ? account.rawAmount : '0');
    const sellable = total - frozenRaw;
    existing.rawAmount = total.toString();
    existing.uiAmount = toUi(existing.rawAmount, existing.decimals);
    existing.sellableRawAmount = sellable.toString();
    existing.sellableAmount = toUi(existing.sellableRawAmount, existing.decimals);
    existing.frozenRawAmount = frozenRaw.toString();
    existing.frozenShare =
      total > 0n ? Number((frozenRaw * 10_000n) / total) / 10_000 : 0;
    existing.accountCount += 1;
    existing.lamports += account.lamports;
    if (account.frozen) existing.state = 'frozen';
  }
  return [...map.values()];
}

export interface MintAccount {
  mint: string;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  supply: string | null;
}

/** Read mint authorities straight from the Solana mint accounts. */
export async function getMintAccounts(mints: string[]): Promise<Map<string, MintAccount>> {
  const out = new Map<string, MintAccount>();
  const unique = [...new Set(mints)];
  for (let i = 0; i < unique.length; i += 100) {
    const chunk = unique.slice(i, i + 100);
    const result = await rpc<{
      value: ({
        data?: { parsed?: { info?: Record<string, unknown> } };
      } | null)[];
    }>('getMultipleAccounts', [chunk, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    chunk.forEach((mint, index) => {
      const info = result.value[index]?.data?.parsed?.info;
      if (!info) return;
      out.set(mint, {
        mint,
        mintAuthority: (info.mintAuthority as string | null) ?? null,
        freezeAuthority: (info.freezeAuthority as string | null) ?? null,
        supply: info.supply === undefined ? null : String(info.supply),
      });
    });
  }
  return out;
}
