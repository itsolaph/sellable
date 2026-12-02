# Sellable

A Solana wallet, weighed. Paste an address (or connect a wallet) and see what the
wallet would actually pay out if everything were sold now, which is not the same
number as price times balance.

**Live:** [sellable.onrender.com](https://sellable.onrender.com) (free tier: the first load after a quiet spell takes about a minute to wake).

![The weighbridge: marked value struck through, cashable value below it, and the beam scale tilted by the real haircut](docs/hero.png)

Most wallets show a portfolio value that assumes you can sell the whole balance at
the quoted price. For a long-tail wallet that is not true. A token with $9,000 of
balance against a $600,000 pool loses 3% on the way out; a token with a live pool but
a freeze authority is worth nothing; a token with no pool at all is worth nothing
today, whoever else might want it tomorrow. Sellable prices every row against the
pool that would actually absorb the sale, then cross-checks the biggest rows against
a live Jupiter quote.

Measured on a real wallet with 118 holdings (`FHpcNSe6tb2n15bAdq4BkeYWGyZKFD7yLYrH92ng7wCT`,
2 Dec 2026):

| | |
|---|---|
| Marked value | **$20,278.89** |
| Cashable now | **$19,390.85** |
| Haircut | **4.38%** |
| Holdings with no quote | **80** of 118 |
| Rows where issuer control zeroes the balance | 3 |

The headline gap on that wallet is modest because most of its value sits in deep
pools. The long tail is in the tail: 80 holdings could not be marked at all, 93 more
sit below the valued cut, and three holdings are marked but unsellable because the
mint can be frozen. That mix is the point of the tool.

## What it does

- **Reads both token programs.** SPL Token and Token-2022 balances, with frozen
  accounts removed from the sellable side and kept in the total.
- **Marks each holding** at the CoinGecko price for that mint, at the moment it was
  fetched.
- **Prices the exit** with constant-product maths on the deepest pool CoinGecko
  knows for that mint: what a sell of this exact size would return, after the pool
  fee, and the price impact that implies.
- **Zeroes the unsellable.** A freeze authority that can freeze this account, or a
  mint authority that can mint more at will, makes the cashable value $0. The row
  stays visible with the reason attached.
- **Cross-checks with Jupiter** on the top holdings only, side by side with the
  CoinGecko estimate, flagging any row where the two disagree by more than 15%.
- **Shows the arithmetic** as a printable, shareable cash-out receipt.
- **Reclaims rent.** In wallet mode it can list empty token accounts, build one
  `closeAccount` batch, simulate it, and hand it to the wallet to sign.

## How it works

```
address ──► Solana RPC ──► holdings (SPL + Token-2022, frozen state, rent)
                │
                ├──► CoinGecko / GeckoTerminal  ──► price, metadata, pools, reserves
                │                                   │
                │                                   ▼
                │                          constant-product exit model
                │                                   │
                └──► Jupiter quote (top 8 only) ──► check column
                                                    │
                                              totals + receipt
```

1. **Balances.** `getTokenAccountsByOwner` against the SPL Token program and the
   Token-2022 program, then `getTokenAccountsByOwner` again for the second program
   id. Accounts are merged per mint; frozen accounts are subtracted from the
   sellable amount.
2. **Marks.** One batched GeckoTerminal `tokens/multi` call per 30 mints returns
   price, name, symbol and image for every mint with a pool. Mints the index does
   not know are reported as unquoted rather than guessed at.
3. **Depth.** One batched `pools/multi` call per 25 pools returns each pool's
   reserve, fee, dex and 24h volume. The deepest pool with real reserves is the one
   used for the exit.
4. **Exit model.** For a sale of `x` dollars against a token side of `s` dollars:

   ```
   impact = x / (x + s)
   out    = (1 - fee) · s·x / (x + s)
   haircut = 1 - out / x
   ```

   A row is "locked" when that impact is 10% or more. A row with no pool, no price,
   or a live freeze/mint authority gets `out = 0` and a reason.
5. **The share that cannot exit.** The headline counts the marked value of every
   row whose impact is 10% or more, plus every row priced at zero by a pool or
   security verdict. Unquoted holdings are counted separately, never folded into
   the total.
6. **Scope.** The top 25 holdings by marked value are weighed; everything else is
   listed as dust and excluded from both sides of the headline. On the demo wallet
   that is 25 rows valued and 93 rows named.
7. **Checks.** The top 8 holdings by marked value get one Jupiter `quote` each,
   queued at one request per 1.15s and cached. The quote is displayed next to the
   CoinGecko estimate with the gap between them; above 15% the gap is flagged in
   red rather than hidden.

Request discipline is deliberate: GeckoTerminal calls are serialised at one per
6.5s with retries, Jupiter at one per 1.15s, and every response is cached. A
118-holding wallet weighs in 30–60 seconds cold and under 10 seconds warm.

## Data sources

| What | Source | Endpoint | Auth |
|---|---|---|---|
| Balances, frozen state, rent | Solana JSON-RPC | `getTokenAccountsByOwner` (Token + Token-2022), `getMultipleAccounts` | none |
| Price, symbol, name, image, market cap | CoinGecko on GeckoTerminal | `GET /api/v2/networks/solana/tokens/multi/{addresses}` | none (public tier) |
| Deepest pool, reserves, fee, dex | CoinGecko on GeckoTerminal | `GET /api/v2/networks/solana/pools/multi/{addresses}` | none (public tier) |
| SOL mark | CoinGecko | `GET /api/v3/simple/price?ids=solana&vs_currencies=usd` | none |
| SOL mark fallback, token price fallback | CoinGecko on GeckoTerminal | `GET /api/v2/networks/solana/tokens/multi/So11111111111111111111111111111111111111112` | none |
| Mint and freeze authority | Solana JSON-RPC mint account | `getMultipleAccounts` (parsed mint) | none |
| Holders, issuer flags, honeypot | CoinGecko onchain | `GET /api/v3/onchain/networks/solana/tokens/{mint}/info` | key |
| Exit cross-check | Jupiter | `GET https://lite-api.jup.ag/swap/v1/quote` (USDC out) | none |
| Rent per token account | Solana JSON-RPC | `getMinimumBalanceForRentExemption(165)` | none |

Every number on the page carries the endpoint that produced it and the time it
answered, in a popover on the number itself. The page also lists every call it made.

## How the CoinGecko API is used

CoinGecko does the pricing work, not just the display:

- **Marks** come from GeckoTerminal's batched token endpoint, which returns price,
  name, symbol, image and market cap for up to 30 mints per call. That keeps a
  118-holding wallet inside the public rate limit.
- **Pool depth** comes from the batched pool endpoint. Each pool's
  `reserve_in_usd`, `pool_fee_percentage` and dex id feed the constant-product
  model that produces every haircut and impact figure on the page. This is the
  primary number; Jupiter is only the check.
- **SOL** is priced through `simple/price`, with the GeckoTerminal SOL token as a
  fallback so one failing call cannot blank the rail.
- **Security** uses CoinGecko's onchain token info when a key is configured. Without
  a key that endpoint answers 401, so the keyless build falls back to reading the
  mint authority and freeze authority straight from the mint account and combines
  that with the frozen state of the wallet's own accounts. The row says which source
  it used.
- **Plan switching.** `COINGECKO_PLAN=demo` sends `x-cg-demo-api-key` to
  `api.coingecko.com`; `COINGECKO_PLAN=pro` sends `x-cg-pro-api-key` to
  `pro-api.coingecko.com`. With no key at all the public GeckoTerminal endpoints are
  used, rate-limited and cached, and everything still works.
- **Attribution** is visible in the rail, in the footer, in every source popover and
  on the shareable receipt, linked to `coingecko.com`.

## How Solana is used

- **Wallet input.** A pasted address is weighed read-only, no wallet needed. A
  connected wallet goes through the Wallet Standard (`@wallet-standard/app`), so
  Phantom, Solflare, Backpack or anything else that registers is discovered the same
  way, with no provider-specific code.
- **Both token programs.** `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` and
  `TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb`, queried separately and merged per
  mint. Token-2022 accounts are labelled as such.
- **Frozen accounts** are read from the account state and subtracted from the
  sellable amount; the total still shows them so the row is honest about what is
  stuck.
- **Mint accounts** are fetched in batches of 100 with `getMultipleAccounts` to read
  the mint and freeze authorities.
- **Rent reclaim.** Empty accounts are listed with their lamport balance. The server
  builds one transaction of up to 16 `closeAccount` instructions, simulates it
  against mainnet, and returns the exact SOL that would come back after the fee. The
  page shows that figure before the wallet is asked to sign, and the signed
  transaction is submitted through the server so the RPC URL stays off the client.
- **Rate limits.** The public RPC answers 429 under load; every RPC call is retried
  with backoff, and the app degrades to partial rows rather than failing.

## Run it

```bash
npm install
cp .env.example .env      # optional: add a CoinGecko key to unlock onchain security
npm run dev               # API on :8899, web on :5173
```

Open `http://localhost:5173`, paste a wallet, or use the sample. A cold weigh of a
118-holding wallet takes 30–60 seconds; the page fills in as rows are priced.

For a single-port build:

```bash
npm run build && npm start   # serves dist/ and the API on :8899
```

Other scripts:

```bash
npm test          # unit tests: exit maths, merging, totals
npm run build     # typecheck + production build
npm run smoke     # end-to-end on a real wallet (API if running, else direct)
```

`.env.example` defaults to the keyless public tier. A demo or Analyst key in
`COINGECKO_API_KEY` is picked up automatically and unlocks the onchain security
endpoint; nothing else changes.

## The demo wallet

`FHpcNSe6tb2n15bAdq4BkeYWGyZKFD7yLYrH92ng7wCT` was chosen from GeckoTerminal trade
and holder data on new Solana pools, then checked for a mix of outcomes rather than
for a headline: 118 holdings, four liquid positions that carry 97% of the value, a
long tail of thin memecoins, three rows where issuer control zeroes the balance
including a $558 position, and 80 holdings with no quote at all. It is a public
address with no personal link to this project, and it is reproducible: paste it and
you should see the same shape, with prices a little different.

## What this does not know

- Pool reserves come from CoinGecko's index, not from the pool account at this
  second. A pool that moved after the index was written is stale, and the popover
  says when.
- Concentrated pools (CLMM, DLMM) are modelled with a constant-product curve. That
  overstates impact on the way in and understates the depth available at range. Rows
  whose deepest pool is concentrated say so.
- Each row is priced independently. Selling everything at once shares liquidity
  between pairs and would return less than the sum of the rows.
- The 10% impact line is a convention, not a promise that a 9% exit fills.
- CoinGecko's multi-token endpoint only knows mints with an indexed pool. A token
  held privately, or on a dex the index missed, is unquoted here even if a buyer
  exists.
- Security without a key covers mint and freeze authority plus frozen accounts. It
  does not detect honeypots, transfer taxes or blacklists; those need the onchain
  endpoint, which needs a key.
- Token-2022 transfer fees and transfer hooks are not modelled: the estimate ignores
  a cut taken during the transfer itself.
- The Jupiter column is capped at the top 8 rows to stay inside the public rate
  limit, and "no route" is reported as no route rather than as zero.
- Bitcoin, staked SOL and LP tokens are not special-cased; they are weighed like any
  other token, which can understate or overstate them.

Prices move. Everything on the page is timestamped for that reason.

## License and credits

MIT, see [LICENSE](LICENSE).

- Price, pool, token and security data by [CoinGecko](https://www.coingecko.com/en/api)
  (GeckoTerminal endpoints). This project is not affiliated with CoinGecko.
- Swap quotes by [Jupiter](https://station.jup.ag/docs/apis/swap-api), lite API.
- Balances by the Solana JSON-RPC.
- Typefaces: Barlow, Barlow Condensed and IBM Plex Mono, all SIL Open Font License,
  via Fontsource.

Not financial advice. It is a scale, and scales can be wrong.

![The manifest: one row per holding, with the pool that would absorb the sale](docs/manifest.png)

![The cash-out receipt: screenshot-sized, every line linked to its data source](docs/receipt.png)

![On a phone: each holding becomes a data card, still with its pool and check](docs/mobile.png)

Built for the Long Tail hackathon, Consumer track.
