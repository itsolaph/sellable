import { describe, expect, it } from 'vitest';
import { mergeByMint, type ParsedTokenAccount } from '../server/solana.js';

function account(overrides: Partial<ParsedTokenAccount> = {}): ParsedTokenAccount {
  return {
    account: 'acct',
    mint: 'mint',
    owner: 'owner',
    rawAmount: '0',
    uiAmount: 0,
    decimals: 6,
    lamports: 2039280,
    program: 'spl-token',
    state: 'initialized',
    frozen: false,
    ...overrides,
  };
}

describe('mergeByMint', () => {
  it('keeps one row per mint and sums the raw balances', () => {
    const merged = mergeByMint([
      account({ account: 'a', rawAmount: '1000000' }),
      account({ account: 'b', rawAmount: '2500000' }),
      account({ account: 'c', mint: 'other', rawAmount: '5000000' }),
    ]);
    expect(merged).toHaveLength(2);
    const main = merged.find((row) => row.mint === 'mint');
    expect(main?.rawAmount).toBe('3500000');
    expect(main?.uiAmount).toBe(3.5);
    expect(main?.accountCount).toBe(2);
    expect(main?.lamports).toBe(4078560);
  });

  it('removes frozen balances from the sellable side but keeps them in the total', () => {
    const merged = mergeByMint([
      account({ account: 'a', rawAmount: '4000000' }),
      account({ account: 'b', rawAmount: '6000000', frozen: true, state: 'frozen' }),
    ]);
    const row = merged[0];
    expect(row.rawAmount).toBe('10000000');
    expect(row.uiAmount).toBe(10);
    expect(row.sellableRawAmount).toBe('4000000');
    expect(row.sellableAmount).toBe(4);
    expect(row.frozenRawAmount).toBe('6000000');
    expect(row.frozenShare).toBeCloseTo(0.6, 6);
    expect(row.state).toBe('frozen');
  });

  it('marks a single frozen account as fully unsellable', () => {
    const row = mergeByMint([account({ rawAmount: '9000000', frozen: true, state: 'frozen' })])[0];
    expect(row.sellableAmount).toBe(0);
    expect(row.frozenShare).toBe(1);
  });

  it('handles balances past the float safe integer without losing units', () => {
    const huge = '123456789012345678901234';
    const row = mergeByMint([account({ rawAmount: huge, decimals: 9 })])[0];
    expect(row.rawAmount).toBe(huge);
    expect(row.sellableRawAmount).toBe(huge);
  });

  it('adds an empty account without dividing by zero', () => {
    const row = mergeByMint([account({ rawAmount: '0' })])[0];
    expect(row.sellableAmount).toBe(0);
    expect(row.frozenShare).toBe(0);
  });
});
