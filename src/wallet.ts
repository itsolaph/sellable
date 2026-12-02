/**
 * Wallet Standard access, no provider-specific code. Phantom, Solflare, Backpack
 * and anything else that registers itself is discovered the same way.
 */
import { getWallets } from '@wallet-standard/app';

export interface WalletAccountLike {
  address: string;
  publicKey: Uint8Array;
  chains?: readonly string[];
  label?: string;
}

export interface WalletLike {
  name: string;
  icon: string;
  chains: readonly string[];
  features: Record<string, unknown>;
  accounts?: readonly WalletAccountLike[];
}

interface ConnectFeature {
  connect: (input?: { silent?: boolean }) => Promise<{ accounts: readonly WalletAccountLike[] }>;
}

interface DisconnectFeature {
  disconnect: () => Promise<void>;
}

interface SignTransactionFeature {
  signTransaction: (input: {
    account: WalletAccountLike;
    transaction: Uint8Array;
    chain?: string;
  }) => Promise<readonly { signedTransaction: Uint8Array }[]>;
}

const registry = getWallets();

export function solanaWallets(): WalletLike[] {
  return (registry.get() as unknown as WalletLike[]).filter((wallet) =>
    wallet.chains.some((chain) => chain.startsWith('solana:')),
  );
}

export function onWalletsChanged(callback: () => void): void {
  registry.on('register', callback);
  registry.on('unregister', callback);
}

export async function connectWallet(
  wallet: WalletLike,
): Promise<WalletAccountLike> {
  const feature = wallet.features['standard:connect'] as ConnectFeature | undefined;
  if (!feature) throw new Error(`${wallet.name} does not expose a connect feature.`);
  const { accounts } = await feature.connect();
  const account = accounts[0];
  if (!account) throw new Error(`${wallet.name} returned no account.`);
  return account;
}

export async function disconnectWallet(wallet: WalletLike): Promise<void> {
  const feature = wallet.features['standard:disconnect'] as DisconnectFeature | undefined;
  if (feature) await feature.disconnect();
}

export function canSign(wallet: WalletLike): boolean {
  return Boolean(wallet.features['solana:signTransaction']);
}

export async function signTransaction(
  wallet: WalletLike,
  account: WalletAccountLike,
  transaction: Uint8Array,
): Promise<Uint8Array> {
  const feature = wallet.features['solana:signTransaction'] as
    | SignTransactionFeature
    | undefined;
  if (!feature) throw new Error(`${wallet.name} cannot sign transactions.`);
  const [signed] = await feature.signTransaction({
    account,
    transaction,
    chain: 'solana:mainnet',
  });
  if (!signed?.signedTransaction) throw new Error('The wallet returned no signature.');
  return signed.signedTransaction;
}

export function bytesFromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function base64FromBytes(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
