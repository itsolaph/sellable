/** Public example wallets. Their last completed report is kept for an instant first paint. */
export const SAMPLE_WALLETS: { label: string; address: string }[] = [
  { label: 'Example wallet', address: 'FHpcNSe6tb2n15bAdq4BkeYWGyZKFD7yLYrH92ng7wCT' },
  { label: 'Second example', address: '6SCrr5c8U2jsxzDq4ASKUnjU214ihYi9DGjc317Jkusz' },
];

export const SAMPLE_ADDRESSES = SAMPLE_WALLETS.map((sample) => sample.address);

export function isSampleAddress(address: string): boolean {
  return SAMPLE_ADDRESSES.includes(address);
}
