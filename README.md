# Sellable

Paste a Solana wallet address and see what it would actually pay out if you sold
everything now, next to the value wallet apps show (price times balance).

**Live:** [sellable.onrender.com](https://sellable.onrender.com) (free tier: the first load after a quiet spell takes about a minute to wake).

![The hero: what wallets show, struck through, over what you'd actually get, with the share lost when selling](docs/hero.png)

Wallet apps multiply each balance by the last price. That assumes you can sell the
whole balance at that price, which is not true for a thin market. Sellable prices
every token against the market that would absorb the sale, says how much of the
gap is lost to thin markets and how much sits in tokens nobody will buy, and
cross-checks the biggest rows against a live Jupiter quote.

## The example wallet

`FHpcNSe6tb2n15bAdq4BkeYWGyZKFD7yLYrH92ng7wCT`, produced by `npm run snapshot`:

| | |
|---|---|
| Holdings | 118 = 25 priced one by one + 93 small or unpriced, of which 80 have no price at all |
| What wallets show (the 25) | **$20,458.35** |
| What you'd actually get | **$8,136.69** |
| Lost when selling | **$12,321.66** (60.2%) |
| of which lost to thin markets | $21.99 |
| of which in tokens nobody will buy | $12,299.67 (3 tokens) |
| Would sell, but drop the price 10% or more | 1 token, $1.01 shown |
| Creator can still freeze or mint (a caution, not subtracted) | 5 tokens, $13,512.73 shown |
| Jupiter check on the top 8 | 6 got a route, 2 had none; 3 compared (the rest were priced by Jupiter itself), largest gap 3.6% |

Snapshot taken 2026-12-02 14:15 UTC; prices move.

Most of the gap is two tokens. Frank ($8,968.43 shown) and BP ($3,331.21 shown)
each list one pool on GeckoTerminal that claims hundreds of thousands to millions
in reserves, while GeckoTerminal's own total of reserves across all of that
token's pools is thousands of times smaller. The pool figure does not add up, so
no pool is used and the row counts as unsellable. Jupiter agrees: it reports
Frank as not tradable and finds no route for BP. A wallet app still shows both
at their last price.

The example wallet is a public address chosen from GeckoTerminal trade and holder
data for its mix of outcomes, with no personal link to this project. Its last
completed report is committed in `server/sample-cache.json`, so the page opens on
it at once with a "snapshot from ..., refreshing" note while a live check runs.

## What it does

- **Reads both token programs.** SPL Token and Token-2022 balances, with frozen
  accounts removed from the part that can be sold and kept in the total.
- **Prices each holding** at the CoinGecko price for that mint, at the moment it was
  fetched. This is "what wallets show".
- **Prices the sale** with constant-product maths on the deepest believable pool
  CoinGecko lists for the mint: what selling this exact amount would return after
  the pool fee, and the price drop that implies.
- **Treats SOL as a major.** SOL sells on the SOL/USDC market, which is deep enough
  that a wallet-sized sale barely moves it, so SOL is counted at its price with no
  price drop modelled; the row says it is treated as a major, and the Jupiter
  check shows the live quote. USDC and USDT count as cash, 1:1.
- **Zeroes only what cannot be sold.** A balance is $0 when every account of that
  mint in the wallet is frozen, when CoinGecko reports a honeypot, or when there is
  no market and no swap route.
- **Warns about creator control.** A live mint or freeze authority does not zero a
  token (most stablecoins keep both). The row is flagged "creator can freeze it" or
  "creator can mint more", the total is shown as a caution, and nothing is
  subtracted.
- **Cross-checks with Jupiter** on the top 8 rows, flagging any row where the two
  disagree by more than 15%.
- **Makes a share card**: shown, lost, you'd get, row by row, printable to PDF.
- **Gets back SOL from empty token accounts.** With a connected wallet it builds one
  `closeAccount` batch, simulates it, and hands it to the wallet to sign.

## How the numbers are worked out

1. **Balances.** `getTokenAccountsByOwner` against the SPL Token program and again
   against Token-2022. Accounts are merged per mint; frozen accounts are subtracted
   from the amount that can be sold.
2. **Prices.** One batched GeckoTerminal `tokens/multi` call per 30 mints returns
   price, market cap, FDV, name and image. Mints the index does not know are
   reported as "no price found" rather than guessed at.
3. **Where it sells.** One batched `pools/multi` call returns each of the token's top
   three pools with `reserve_in_usd`, fee, dex and `volume_usd.h24`. A pool is
   ignored when its reserve is more than 50 times the token's market cap (the larger
   of market cap and FDV), or more than 1,000 times its own 24h volume; that catches
   index values no real pool could hold. A volume of zero counts as unknown. The
   deepest remaining pool is used.
4. **The sale.** For a 50/50 constant-product pool the token side holds half of
   `reserve_in_usd`. Selling `x` dollars into a token side of `s` dollars, with the
   pool's fee taken on the way in, as AMMs do:

   ```
   s    = reserve_in_usd / 2
   a    = (1 - fee) · x
   out  = s · a / (s + a)
   drop = a / (s + a)            so out = x · (1 - fee) · (1 - drop)
   lost = x - out
   ```

   Worked example: $9,000 into a pool with `reserve_in_usd` of $600,000 and a 0.3%
   fee. s = $300,000, a = $8,973, out = 300,000 × 8,973 / 308,973 = **$8,712.41**
   (that is what `cpOutUsd(9000, 300000, 0.3)` returns, and a test pins it). The
   price drops 2.90% and $287.59 (3.20%) is lost.
5. **The totals add up.** What you'd get is the sum of the rows. The gap,
   `lost = shown - you'd get`, splits exactly into *lost to thin markets* (price
   drop and fee on rows that sell) and *in tokens nobody will buy* (the shown value
   of rows that get nothing, plus frozen parts of rows that do sell). "Hard to sell"
   (a price drop of 10% or more) is a label with a count and the shown value, not a
   third pile of money.
6. **Scope.** The 25 biggest holdings by shown value are priced; the rest are listed
   as small or unpriced and left out of both numbers.
7. **Checks.** The top 8 rows get one Jupiter `quote` each. A row CoinGecko had no
   usable pool for is priced by that quote instead, and is then left out of the
   comparison, since it would agree with itself by construction.

Request discipline is deliberate: GeckoTerminal calls are serialised at one per
6.5s with retries, Jupiter at one per 1.15s, and every response is cached. A
118-holding wallet takes 30 to 60 seconds cold and under 10 seconds warm.

## Data sources

| What | Source | Endpoint | Auth |
|---|---|---|---|
| Balances, frozen state, rent | Solana JSON-RPC | `getTokenAccountsByOwner` (Token + Token-2022), `getMultipleAccounts` | none |
| Price, market cap, FDV, symbol, name, image | CoinGecko onchain (GeckoTerminal) | `GET /api/v3/onchain/networks/solana/tokens/multi/{addresses}` with a paid key, else the public `GET /api/v2/...` twin | paid key optional |
| Pools: reserves, fee, dex, 24h volume | CoinGecko onchain (GeckoTerminal) | `GET /api/v3/onchain/networks/solana/pools/multi/{addresses}` with a paid key, else the public `GET /api/v2/...` twin | paid key optional |
| SOL price | CoinGecko | `GET /api/v3/simple/price?ids=solana&vs_currencies=usd` | none |
| SOL price fallback | CoinGecko on GeckoTerminal | `GET /api/v2/networks/solana/tokens/multi/So11111111111111111111111111111111111111112` | none |
| Mint and freeze authority | Solana JSON-RPC mint account | `getMultipleAccounts` (parsed mint) | none |
| Holders, honeypot | CoinGecko onchain | `GET /api/v3/onchain/networks/solana/tokens/{mint}/info` | key |
| Cross-check | Jupiter | `GET https://lite-api.jup.ag/swap/v1/quote` (USDC out) | none |
| Rent per token account | Solana JSON-RPC | `getMinimumBalanceForRentExemption(165)` | none |

Every number on the page opens the endpoint that produced it and the time it
answered. The page also lists every call it made.

## How the CoinGecko API is used

- **Prices** come from GeckoTerminal's batched token endpoint, up to 30 mints per
  call, which keeps a 118-holding wallet inside the public rate limit. The same
  payload's market cap, FDV and total reserves feed the pool sanity check: a pool
  is ignored when its reserve is over 50x the token's market cap or FDV, over 3x
  the token's total reserves across all pools, or over 1000x its own 24h volume.
- **Market depth** comes from the batched pool endpoint. Each pool's
  `reserve_in_usd`, `pool_fee_percentage`, dex id and `volume_usd.h24` feed the
  model above. This is the primary number; Jupiter is only the check.
- **SOL** is priced through `simple/price`, with the GeckoTerminal SOL token as a
  fallback so one failing call cannot blank the rail.
- **Security** uses CoinGecko's onchain token info when a key is configured (it adds
  the honeypot flag and holder count). Without a key the mint and freeze authority
  are read from the mint account, and the wallet's own frozen accounts are checked.
- **Plan switching.** `COINGECKO_PLAN=demo` sends `x-cg-demo-api-key` to
  `api.coingecko.com`; `COINGECKO_PLAN=pro` sends `x-cg-pro-api-key` to
  `pro-api.coingecko.com`. With no key the public GeckoTerminal endpoints are used,
  rate-limited and cached, and everything still works.
- **Attribution** ("Data by CoinGecko") is visible in the source strip, the footer,
  every source popover and the share card, linked to `coingecko.com`.

## How Solana is used

- **Wallet input.** A pasted address is checked read-only. A connected wallet goes
  through the Wallet Standard (`@wallet-standard/app`), so any wallet that registers
  is found the same way.
- **Both token programs**, `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` and
  `TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb`, queried separately and merged per
  mint.
- **Frozen accounts** are read from the account state and left out of the sale; the
  shown value still includes them, so the gap is honest about what is stuck.
- **Mint accounts** are fetched in batches of 100 to read the mint and freeze
  authorities.
- **Empty accounts.** The server builds one transaction of up to 16 `closeAccount`
  instructions, simulates it against mainnet, and returns the SOL that would come
  back after the fee. The page shows that figure before the wallet is asked to sign.

## Run it

```bash
npm install
cp .env.example .env      # optional: add a CoinGecko key for the onchain security endpoint
npm run dev               # API on :8899, web on :5173
```

Open `http://localhost:5173`. The example wallet opens first; paste your own with
"Try your own".

For a single-port build:

```bash
npm run build && npm start   # serves dist/ and the API on :8899
```

Other scripts:

```bash
npm test           # unit tests: sale maths, totals, pool filter, security policy, copy
npm run typecheck  # tsc --noEmit
npm run smoke      # end-to-end on the example wallet (API if running, else direct)
npm run snapshot   # rerun the real report for the example wallets into server/sample-cache.json
```

`npm run snapshot` never invents a number: a wallet whose report fails keeps its
previous entry, and if every wallet fails the file is left untouched.

## What this does not know

- `npm audit` reports `bigint-buffer` (via `@solana/spl-token`) with no
  non-breaking fix. It only parses account data returned by the RPC node.
- Pool reserves come from CoinGecko's index, not from the pool account at this
  second. The popover says when the index answered.
- Concentrated pools (CLMM, DLMM) are modelled with a constant-product curve, which
  overstates the price drop. Rows whose pool is concentrated say so.
- SOL's price drop is taken as zero. For a wallet-sized sale on SOL/USDC that is
  close; for a whale it is not.
- Each row is priced on its own. Selling everything at once into shared markets
  would return a little less than the sum.
- A creator who can freeze or mint could make a token unsellable later. That risk is
  shown, not priced.
- The 10% line is a convention, not a promise that a 9% drop fills.
- A token held privately, or on a dex the index missed, shows "no price found" here
  even if a buyer exists.
- Without a key, honeypots, transfer taxes and blacklists are not detected.
- Token-2022 transfer fees and hooks are not modelled.
- The Jupiter column covers the top 8 rows only, and "no swap route" is reported as
  such rather than as zero.

## License and credits

MIT, see [LICENSE](LICENSE).

- Price, pool, token and security data by [CoinGecko](https://www.coingecko.com/en/api)
  (GeckoTerminal endpoints). This project is not affiliated with CoinGecko.
- Swap quotes by [Jupiter](https://station.jup.ag/docs/apis/swap-api), lite API.
- Balances by the Solana JSON-RPC.
- Typefaces: Inter and Inter Display by Rasmus Andersson, SIL Open Font License,
  self-hosted (license in `public/fonts/`).
- Photos in `public/photos/` are AI-generated for this project; no real people.

Not financial advice.

![Token by token: one row per holding, with an expandable detail for where it sells](docs/manifest.png)

![The share card: shown, lost, you'd get, token by token](docs/receipt.png)

![On a phone: the photo, then the numbers in two cards](docs/mobile.png)

Built for the Long Tail hackathon, Consumer track.
