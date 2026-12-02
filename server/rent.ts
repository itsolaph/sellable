import { Connection, PublicKey, Transaction } from '@solana/web3.js';
import { createCloseAccountInstruction } from '@solana/spl-token';
import { config } from './config.js';
import {
  scanTokenAccounts,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from './solana.js';
import type { EmptyAccount } from '../shared/types.js';

const MAX_ACCOUNTS_PER_TX = 16;
const LAMPORTS_PER_SIGNATURE = 5_000;

export interface RentBuild {
  transaction: string | null;
  rentLamports: number;
  feeLamports: number;
  netLamports: number;
  emptyAccounts: number;
  closing: number;
  accounts: EmptyAccount[];
  simulation: {
    ok: boolean;
    error: string | null;
    unitsConsumed: number | null;
    logs: string[];
  } | null;
  note: string;
}

export function connection(): Connection {
  return new Connection(config.rpcUrl, 'confirmed');
}

/**
 * Build and simulate one closeAccount transaction for empty token accounts.
 * Nothing is signed here; the wallet signs the returned bytes.
 */
export async function buildRentTransaction(owner: string): Promise<RentBuild> {
  const scan = await scanTokenAccounts(owner);
  const closable = scan.empty
    .filter((a) => a.lamports > 0)
    .sort((a, b) => b.lamports - a.lamports)
    .slice(0, MAX_ACCOUNTS_PER_TX);

  const rentLamports = closable.reduce((sum, a) => sum + a.lamports, 0);
  const feeLamports = closable.length ? LAMPORTS_PER_SIGNATURE : 0;
  const netLamports = Math.max(0, rentLamports - feeLamports);

  if (!closable.length) {
    return {
      transaction: null,
      rentLamports: 0,
      feeLamports: 0,
      netLamports: 0,
      emptyAccounts: scan.empty.length,
      closing: 0,
      accounts: [],
      simulation: null,
      note: 'No empty token accounts with rent to reclaim.',
    };
  }

  const payer = new PublicKey(owner);
  const tx = new Transaction();
  for (const account of closable) {
    tx.add(
      createCloseAccountInstruction(
        new PublicKey(account.account),
        payer,
        payer,
        [],
        new PublicKey(
          account.program === 'token-2022' ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID,
        ),
      ),
    );
  }
  tx.feePayer = payer;

  const conn = connection();
  try {
    const { blockhash } = await conn.getLatestBlockhash('confirmed');
    tx.recentBlockhash = blockhash;
    const sim = await conn.simulateTransaction(tx);
    const serialized = tx.serialize({
      requireAllSignatures: false,
      verifySignatures: false,
    });
    return {
      transaction: serialized.toString('base64'),
      rentLamports,
      feeLamports,
      netLamports,
      emptyAccounts: scan.empty.length,
      closing: closable.length,
      accounts: closable,
      simulation: {
        ok: !sim.value.err,
        error: sim.value.err ? JSON.stringify(sim.value.err) : null,
        unitsConsumed: sim.value.unitsConsumed ?? null,
        logs: (sim.value.logs ?? []).slice(0, 14),
      },
      note: `Closing ${closable.length} account${closable.length === 1 ? '' : 's'}. Rent is exact; the network fee is the only deduction.`,
    };
  } catch (error) {
    // Still return an unsigned transaction so the wallet can try, but say the
    // simulation failed rather than pretending it passed.
    const serialized = tx.serialize({
      requireAllSignatures: false,
      verifySignatures: false,
    });
    return {
      transaction: serialized.toString('base64'),
      rentLamports,
      feeLamports,
      netLamports,
      emptyAccounts: scan.empty.length,
      closing: closable.length,
      accounts: closable,
      simulation: {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        unitsConsumed: null,
        logs: [],
      },
      note: 'Simulation could not run. The transaction is unsigned; check before signing.',
    };
  }
}

export async function sendSignedTransaction(transactionBase64: string): Promise<string> {
  const conn = connection();
  const tx = Transaction.from(Buffer.from(transactionBase64, 'base64'));
  const signature = await conn.sendRawTransaction(tx.serialize(), {
    skipPreflight: false,
    maxRetries: 3,
  });
  await conn.confirmTransaction(signature, 'confirmed');
  return signature;
}
