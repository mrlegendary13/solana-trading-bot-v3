# Solana trading bot

Buys and sells new Solana tokens on Raydium AMM v4, pump.fun bonding curves, and canonical PumpSwap pools. Configure it with `.env`. Transactions are signed on this machine.

This tree was audited against `warp-id/solana-trading-bot`. The remote-code and private-key hooks described below were removed. Trading still moves real funds when `DRY_RUN` is not `true`.

## Security

Removed from this fork:

- `helpers/promises.ts` evaluated the body of an HTTP response with `eval`. `listeners/listeners.ts` fetched that body from an ngrok host stored in `helpers/constants.ts` before subscribing to Raydium. That is remote code execution with the process's wallet in memory.
- `helpers/wallet.ts` passed the raw private key to `verifyConfiguration` from `enquirer`. Upstream does not do this. `enquirer` and `cli-progress` were locked to `https://registrynpmjs.to` instead of the npm registry, and the locked `enquirer` build depends on `archiver` rather than the real package's dependencies. `cli-progress` was unused, had an install script, and depended on `form-data`.
- Unused direct dependencies `i` and `npm` were removed. `bip39` and `ed25519-hd-key` stay: upstream uses them to accept a 12/24-word phrase, and they resolve from `registry.npmjs.org`.

Still present, and intentional:

- `TRANSACTION_EXECUTOR=warp` sends two signed transactions to `https://tx.warp.id/transaction/execute` and pays `WARPzUMPnycu9eeCZ95rcAUxorqpBqHndfV3ZP5FSyS`. The private key is not in that body. This matches upstream.
- `TRANSACTION_EXECUTOR=jito` tips one of the public Jito tip accounts and posts the signed bundle to Jito block engines.
- `CHECK_IF_SOCIALS=true` fetches the token's metadata URI. That URL is chosen by the token creator. It defaults to off. The request does not include the private key.

`PRIVATE_KEY` is validated at startup. A base58 public key (32 bytes, about 44 characters) is rejected. The secret is not logged. Use `DRY_RUN=true` until a buy and sell log the way you expect.

## Setup

1. Install Node.js 18 or newer.
2. `npm install`
3. Copy `.env.example` to `.env` and set `PRIVATE_KEY`.
4. Wrap SOL inside a PumpSwap or Raydium transaction and close the wrapped-SOL account in that same transaction. pump.fun bonding-curve trades already spend native SOL. You do not wrap by hand.
5. `npm run start`

`QUOTE_AMOUNT=0.001` is smaller than the rent for a token account (about 0.00203928 SOL), so that size cannot be profitable. The example uses 0.05 SOL.

## Configuration

### Wallet

- `PRIVATE_KEY` — base58 secret key (about 88 characters), a JSON array of 64 bytes, or a 12/24-word seed phrase. A public key is rejected.

### Connection

- `RPC_ENDPOINT` — HTTPS RPC URL.
- `RPC_WEBSOCKET_ENDPOINT` — WebSocket RPC URL. Used for pool logs and price-account subscriptions.
- `COMMITMENT_LEVEL` — `processed`, `confirmed`, or `finalized`.

### Bot

- `LOG_LEVEL` — pino level. Example: `info`.
- `CONSOLE_MODE` — `quiet` or `normal`. The example uses `quiet`. Unset stays `normal`. Quiet hides skip, filter, reject, and `Position PnL` lines from the console. Warnings, errors, the startup banner, buys, sells, position open/close, exit triggers, and the 10-minute session summary stay. The recorder console keeps summaries and errors the same way. The log file is not filtered.
- `ONE_TOKEN_AT_A_TIME` — only one open position at a time. Filters do not take this slot. It is taken when a buy is sent (or simulated) and released when that attempt finishes, including dry-run, errors, and timeouts. A dry-run pump position stays open through the simulated price watch and simulated sell. The skip log names the mint that is holding the slot.
- `PRE_LOAD_EXISTING_MARKETS` — load existing OpenBook markets at startup. Do not use this on a public RPC. Raydium only.
- `CACHE_NEW_MARKETS` — subscribe to new OpenBook markets. Raydium only.
- `TRANSACTION_EXECUTOR` — `default`, `warp`, or `jito`.
- `COMPUTE_UNIT_LIMIT` / `COMPUTE_UNIT_PRICE` — priority fee for the default executor. Pump transactions request at least 250_000 compute units.
- `CUSTOM_FEE` — SOL tip for warp or jito.
- `DRY_RUN` — sign transactions and do not broadcast them. Take-profit / stop-loss still reads the chain when an RPC is configured.
- `CLOSE_EMPTY_TOKEN_ACCOUNTS` — close an empty token account to reclaim rent. A full sell closes the account too, except the last two sell attempts, which omit the close so a close error cannot block the exit.
- `RETRY_BACKOFF_MS` — backoff base. Attempt n waits `n * RETRY_BACKOFF_MS` and then fetches a new blockhash.

### Venues

- `ENABLE_RAYDIUM` — Raydium AMM v4. Default off in `.env.example`. Pump.fun coins graduate to PumpSwap. Raydium LaunchLab is the other pump-like launcher and graduates to CPMM, which this build does not swap. AMM v4 wraps and unwraps native SOL inside the buy and the sell. Startup closes leftover WSOL and does not require that account to exist.
- `ENABLE_PUMPFUN` — new pump.fun bonding curves (`buy_exact_quote_in_v3` / `sell_v3`).
- `ENABLE_PUMPSWAP` — new canonical PumpSwap graduation pools (`buy_exact_quote_in_v2` / `sell_v2`).

Raydium pool-size, burn, and socials filters do not run on pump venues. Mint renounce, freeze, and mutable checks do, using the same `CHECK_IF_*` flags.

### Buy

- `QUOTE_MINT` — `WSOL` or `USDC` for Raydium. Pump buys are SOL-only.
- `QUOTE_AMOUNT` — size of each buy, in the quote token.
- `AUTO_BUY_DELAY` — milliseconds to wait after a new pool or curve is seen.
- `MAX_BUY_RETRIES` — buy attempts. Each attempt uses a fresh blockhash.
- `BUY_SLIPPAGE` — percent.

### Sell

- `AUTO_SELL` — sell when the wallet's token account changes. With `DRY_RUN`, the sell path runs from the quoted fill because no token account is created.
- `MAX_SELL_RETRIES` — sell attempts. Slippage increases by `SELL_SLIPPAGE_STEP` each time, and the last attempt accepts any output.
- `AUTO_SELL_DELAY` — milliseconds before the sell path starts.
- `MIN_RECOVERED_VALUE_SOL` — do not watch a wallet token bag worth less than this. Default `0.003`.
- `RECONCILE_INTERVAL_MS` — how often to adopt an untracked bag and put it under take-profit, stop-loss, and the trailing stop. Default `120000`. `0` checks only at startup. A bag uses the SOL from its buy transaction when that transaction can be read, and otherwise the current sell value.
- `RECORD_MODE` — watch pump.fun and PumpSwap creates and write samples. It uses `data/record.lock`, writes `logs/record-YYYY-MM-DD.log`, and does not read a private key, the wallet, or token accounts. The trading process keeps `data/bot.lock` and `logs/YYYY-MM-DD.log`.
- `RECORD_SAMPLE_MS` / `RECORD_DURATION_MS` / `RECORD_MAX_CONCURRENT` — sample each new mint, including filtered ones, every 2 seconds for 5 minutes, at most 40 at once. Files are `records/YYYY-MM-DD.jsonl` (UTC date), appended and fsynced per line.
- `RECORD_MAX_RPS` — hard cap for the recorder process. Default `8` (one read every 125 ms). The trader keeps its own limiter.
- `RECORD_RPC_ENDPOINT` / `RECORD_RPC_WEBSOCKET_ENDPOINT` — optional. Empty uses `RPC_ENDPOINT` and `RPC_WEBSOCKET_ENDPOINT`.

### Recording and backtest

Recording does not open the trading lock, the trading log, or the wallet. A wallet, sell, or send call throws before it is sent. Account notifications supply reserves. A quiet curve is polled inside `RECORD_MAX_RPS` (default 8, one start every 125 ms). The trader's limiter is unchanged. Each PowerShell window has its own environment: `$env:RECORD_MODE` in the recorder window does not change the trading window, and dotenv does not replace a variable the shell already set.

Two windows, from the repo directory. Window 1, live trading:

```
npm start
```

Window 2, recorder:

```
$env:RECORD_MODE="true"
npm start
```

Stop with Ctrl+C. The file handle is closed on the way out.

Replay the JSONL offline. PowerShell does not expand the glob, so the script does:

```
npm run backtest -- records/*.jsonl
```

The replay buys 0.02 SOL with 5% entry slippage and 0.0003 SOL of round-trip fees, caps a mayhem sell at the real SOL in the curve, and fills at the first sample at or after the signal plus `BACKTEST_LATENCY_MS` (default 3000). The grid is the current sniper baseline plus momentum rules (progress band, real-SOL rise, rising unique buyers, new buyers in the window, buy/sell ratio, minimum age, bundle size, creator history, holder concentration, and a PumpSwap buyer rule) crossed with stop-loss, trailing, take-profit, max hold, and a PumpSwap pool-drain exit. PumpSwap samples are scored when the file has them. Rules are ranked by net SOL on the later half of mints. The earlier half is reported beside them and is not used for the rank.

`newbot.env` is a dry-run trading profile with the momentum watchlist on. `testanalysis.env` is a recorder profile with holder, bundle, and creator-history logging on. Neither file has a key or an RPC URL. Copy the lines you want into `.env`, or load a file in PowerShell and then start:

```
Get-Content .\testanalysis.env | Where-Object { $_ -notmatch '^\s*#' -and $_.Trim() -ne '' } | ForEach-Object { $k,$v = $_.Split('=',2); Set-Item -Path "env:$k" -Value $v }
npm start
```

One command per line. A value set in the shell is kept, because `.env` does not override it. `MOMENTUM_WATCH_MS=0` leaves the one-shot buy. Mayhem, creator, and safety rejects still stick for the session.

- `PRICE_CHECK_INTERVAL` — heartbeat, in milliseconds, for take-profit and stop-loss. `0` disables both.
- `PRICE_CHECK_DURATION` — give up and sell after this many milliseconds.
- `PRICE_CHECK_WEBSOCKET` — also reprice when the Raydium quote vault, bonding curve, or PumpSwap quote vault changes. Polling still runs if the socket dies.
- `SL_GRACE_MS` — ignore stop-loss for this many milliseconds after the buy. Default `2000`.
- `SL_CONFIRMATIONS` — stop-loss readings required in a row. Default `2`.
- `SELL_RETRY_INTERVAL_MS` — after a sell fails, wait this long before trying again. Default `15000`. Each attempt re-reads the balance and the curve. A program error such as Overflow is not sent again unchanged.
- `PNL_LOG_INTERVAL_MS` — how often an open position logs `Position PnL` at info. Default `10000`. `0` disables it. Take profit and stop loss still log their own trigger line.
- `RPC_MIN_INTERVAL_MS` — gap between RPC starts. Default `20`, which is 50 requests per second, the Helius Developer cap.
- `RPC_MAX_CONCURRENCY` — RPC calls in flight. Default `8`.
- `RPC_HEAVY_INTERVAL_MS` — gap before `getProgramAccounts` and `getTokenLargestAccounts`. Default `40` (25 per second, the Developer `getProgramAccounts` cap).
- `RPC_SEND_INTERVAL_MS` — gap between `sendTransaction` calls only. Default `200` (5 per second, the Developer send cap). Reads are not delayed by it.
- `TAKE_PROFIT` / `STOP_LOSS` — percent from the quote spent. `TAKE_PROFIT=0` disables the hard target. The stop loss stays on.
- `TRAILING_STOP_ACTIVATE_PCT` / `TRAILING_STOP_PCT` — after PnL reaches the activation percent, sell when it falls that many points from the peak. `TRAILING_STOP_ACTIVATE_PCT=0` disables the trailing stop. The sell uses the cached blockhash, the sell accounts saved at buy time, and `SELL_COMPUTE_UNIT_PRICE`.
- `TRAIL_LOCK_MIN_PNL_PCT` — once the trail is armed, the trail stop is `max(peak - TRAILING_STOP_PCT, this percent)`. The hard stop loss still sells below it. `0` disables the floor.
- `TIMEOUT_EXTEND_MIN_PNL_PCT` / `MAX_HOLD_MS` — at `PRICE_CHECK_DURATION`, a position still up by at least the extend percent is not sold. The trailing stop runs until `MAX_HOLD_MS`.
- `ENTRY_CONFIRM_DELAY_MS` / `ENTRY_MAX_DROP_PCT` / `ENTRY_MAX_RISE_PCT` — wait, fetch fresh reserves, and re-quote the executable sell value of the planned buy before sending it. Skip when that value, real SOL, or price is down by more than the drop percent, or when any of those rose by more than the rise percent. `ENTRY_CONFIRM_DELAY_MS=0` disables the check. `ENTRY_MAX_RISE_PCT=0` disables only the chase guard.
- `REENTRY_COOLDOWN_MS` — no buy of a mint that exited, on either venue, until this elapses. A stop-loss blocks that mint for the rest of the session.
- `SELL_COMPUTE_UNIT_PRICE` — priority fee for sells, in micro-lamports. Defaults to twice `COMPUTE_UNIT_PRICE`. Jupiter sells use the same price.
- `ENABLE_JUPITER_SELL` — after the native sell, or when Jupiter's quote is better by `JUPITER_PREFER_BPS`, sell through Jupiter and unwrap back to native SOL. A mint with no route keeps the native retry. Default off unless set. The example turns it on.
- `JUPITER_SLIPPAGE_BPS` / `JUPITER_TIMEOUT_MS` / `JUPITER_PREFER_BPS` — 1500 bps, 1500 ms, and 100 bps. `JUPITER_API_KEY` is optional.
- `SELL_SLIPPAGE` — starting sell slippage percent.
- `SELL_SLIPPAGE_STEP` — added on each failed sell, capped at 99 until the final attempt.

### Snipe list

- `USE_SNIPE_LIST` — buy only mints listed in `snipe-list.txt`. Applies to every venue and disables Raydium pool filters.
- `SNIPE_LIST_REFRESH_INTERVAL` — reload interval.

### Raydium filters

- `FILTER_CHECK_INTERVAL` / `FILTER_CHECK_DURATION` — how often and how long to re-check filters. `0` skips the wait.
- `CONSECUTIVE_FILTER_MATCHES` — matches required in a row.
- `CHECK_IF_MUTABLE` — require immutable Metaplex metadata. Raydium only.
- `CHECK_IF_SOCIALS` — require a non-empty metadata extension. Raydium only. Fetches the creator's metadata URL.
- `CHECK_IF_MINT_IS_RENOUNCED` — require no mint authority. Also applied to pump mints.
- `CHECK_IF_FREEZABLE` — reject a mint that still has a freeze authority. Also applied to pump mints.
- `CHECK_IF_BURNED` — require burned LP. Raydium only.
- `MIN_POOL_SIZE` / `MAX_POOL_SIZE` — quote-vault size. `0` disables that side. Raydium only.

### pump.fun filters

A numeric `0` disables that bound. `PUMP_MAX_CURVE_PROGRESS=100` allows any incomplete curve.

- `PUMP_MIN_CURVE_PROGRESS` / `PUMP_MAX_CURVE_PROGRESS` — percent of the initial real token reserves sold.
- `PUMP_MIN_MARKET_CAP_SOL` / `PUMP_MAX_MARKET_CAP_SOL` — virtual-reserve market cap, in SOL.
- `PUMP_MIN_DEV_BUY_SOL` / `PUMP_MAX_DEV_BUY_SOL` — spot SOL value of the creator's token balance.
- `PUMP_MAX_CREATOR_HOLD_PERCENT` — creator balance divided by total supply.
- `PUMP_MIN_UNIQUE_BUYERS` — distinct buy-event users seen since the process started.
- `PUMP_BUYER_WAIT_MS` — how long to wait for `PUMP_MIN_UNIQUE_BUYERS`.
- `PUMP_MAX_REAL_SOL` — skip a curve that already holds more quote than this.
- `PUMP_SKIP_MAYHEM` — skip mayhem-mode coins. The log says these are skipped because this flag is true. Mayhem coins are real creates (the transaction includes `InitializeMayhemState`), not a decode error. Set this to `false` to buy them.
- `PUMP_CHECK_IF_MUTABLE` — apply the Metaplex mutable-metadata check to pump mints. Default `false`. pump.fun `create_v2` coins are Token-2022 and store metadata on the mint, so `CHECK_IF_MUTABLE=true` does not apply to them. A missing Metaplex account is not treated as mutable.
- `PUMP_ALLOW_NON_SOL_QUOTE` — reserved. Non-SOL quotes are not bought. A coin whose address ends in `pump` can still be quoted in another token. The skip log includes that quote mint. SOL quotes decode as the all-ones default pubkey or wrapped SOL. This was checked against a live `CreateV2` event.
- `PUMP_CREATOR_BLACKLIST` — path to a text file of creator addresses. Reloaded when the file changes.

### Token quality filters

These run for pump.fun and PumpSwap after the filters above and before a buy. The skip line is logged at info and names the mint and the exact reason. Reads go through the shared RPC limiter: one mint account, one `getTokenLargestAccounts`, and one recent-signature read. A percent or count of `0` turns that check off.

Recommended quality-over-speed values (also the defaults):

| Setting | Recommended | What it does |
| --- | --- | --- |
| `QUALITY_FILTERS` | `true` | Master switch. |
| `QUALITY_CHECK_SELLABLE` | `true` | Skip a freeze authority, a Token-2022 transfer hook, permanent delegate, non-transferable or pausable extension, or a transfer fee above `MAX_TRANSFER_FEE_BPS`. |
| `MAX_TRANSFER_FEE_BPS` | `0` | Any Token-2022 transfer fee fails. |
| `MAX_SINGLE_HOLDER_PCT` | `25` | Largest holder, excluding the bonding-curve or pool vault, as a percent of supply. |
| `MAX_TOP10_PCT` | `60` | Top 10 holders combined, with the curve or pool vault excluded. |
| `MAX_DEV_BUY_PCT` | `15` | Creator's initial balance as a percent of supply. |
| `MAX_CREATOR_LAUNCHES` | `3` | Creates from that creator seen since this process started. The blacklist file still applies. |
| `QUALITY_WAIT_MS` | `3000` | Delay after the create before the buy. |
| `QUALITY_MIN_TRADES` | `3` | Buys plus sells in that window, or recent signatures on the curve or pool. |
| `QUALITY_MIN_UNIQUE_BUYERS` | `3` | Distinct buyers seen on the log subscription. |
| `QUALITY_MIN_BUY_SELL_RATIO` | `1` | Buys divided by sells. No sells means the ratio is not applied. |
| `QUALITY_MAX_SAME_SLOT_BUYS` | `2` | Skip a bundle where more transactions than this land in the create slot. |
| `QUALITY_MIN_REAL_SOL` | `2` | Minimum SOL already in the curve or pool, not counting virtual reserves. |
| `RUGCHECK_ENABLED` | `true` for a stricter setup, default `false` | `GET https://api.rugcheck.xyz/v1/tokens/{mint}/report/summary`. |
| `RUGCHECK_MAX_SCORE` | `1000` | Skip when the returned score is higher. |
| `RUGCHECK_TIMEOUT_MS` | `8000` | Request timeout. The summary endpoint sometimes takes several seconds. |
| `RUGCHECK_FAIL_OPEN` | `true` | A timeout or HTTP error allows the buy. A score above the max still skips. Set `false` to skip when RugCheck cannot be reached. |

Pair these with `PUMP_MIN_CURVE_PROGRESS=5` and `PUMP_MIN_MARKET_CAP_SOL=35` when you want the curve to have moved before entry. `PUMP_SKIP_MAYHEM=true` stays on.

Program ids and instruction accounts come from `pump-fun/pump-public-docs` (`idl/pump.ts`, `idl/pump_amm.ts`, and the v3 / PumpSwap v2 trade docs). Bonding-curve fees in the quoter are 0.95% protocol + 0.30% creator. PumpSwap quotes use the 0–420 SOL tier from the 17 October 2026 fee schedule (0.93% protocol + 0.30% creator + 0.02% LP). A higher creator fee on the account is used when it is set. These quotes were not simulated against mainnet.

## What was not verified on mainnet

No mainnet transaction was sent. Unit tests cover key parsing, quote math, account offsets, event decoding, and the published program-id seeds. They do not prove a buy or sell lands.

Known risks:

- Pump and PumpSwap account layouts and fee tiers change. A layout shift makes the quoter or the account list wrong, and transactions fail or, worse, price off the wrong reserves.
- The final sell retry uses 100% slippage, so that attempt can be sandwiched down to dust.
- `onLogs` for the pump programs needs an RPC that actually pushes those logs. The public endpoint often does not.
- Token-2022 accounts with extensions are watched without a fixed data-size filter. A mint whose account cannot be closed will fail the close instruction; the last sell attempts omit it.
- Warp and Jito still send signed transactions to third parties when selected.
- This is not a promise of profit. Sniping new tokens is a way to lose the quote amount.

## RPC and Helius

One `Connection` serves reads and the log websocket. HTTP goes through a single undici agent with keep-alive, a 10 second connect timeout, and `autoSelectFamily`. Startup calls `dns.setDefaultResultOrder('ipv4first')`. A second connection is opened only when `SEND_RPC_ENDPOINT` is set, and it does not open a websocket. `sendRawTransaction` is retried only by sending the same signed bytes after a socket error or HTTP 429.

Static pump accounts (global, fee config, event authority, and the PumpSwap copies) are read once at startup. Bonding curves are not cached. Each new mint prefetches its curve, mint, and creator token account in one `getMultipleAccounts`.

`TypeError: fetch failed` is a socket failure. The log includes `code`, `errno`, and `hostname` from `error.cause` (`ECONNRESET`, `UND_ERR_CONNECT_TIMEOUT`, `ENOTFOUND`, `EAI_AGAIN`, or a socket closed by a rate limit).

These numbers are the limits published at [Helius rate limits](https://www.helius.dev/docs/billing/rate-limits). The defaults are the Developer row. `RPC_MIN_INTERVAL_MS` is `1000 / RPC requests per second`. `RPC_SEND_INTERVAL_MS` is `1000 / sendTransaction per second` and does not slow account reads. `RPC_HEAVY_INTERVAL_MS` follows the `getProgramAccounts` cap. `getTokenLargestAccounts` is not given its own cap; it counts toward the plan RPC rate, and the heavy gap keeps those calls at the slower pace.

| Plan | RPC | sendTransaction | getProgramAccounts | interval | concurrency | heavy | send gap |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Free | 10/s | 1/s | 5/s | 100 | 2 | 200 | 1000 |
| Developer | 50/s | 5/s | 25/s | 20 | 8 | 40 | 200 |
| Business | 200/s | 50/s | 50/s | 5 | 16 | 20 | 20 |
| Professional | 500/s | 100/s | 75/s | 2 | 32 | 14 | 10 |

Sender with an API key is 50 requests per second on every plan. The keyless `/fast` URL is 1 request per second per IP. `SEND_RPC_ENDPOINT` can point at either; the send gap above is for the standard `sendTransaction` method.

## Harmless startup warning

`bigint: Failed to load bindings, pure JS will be used` comes from the `bigint-buffer` package when its optional native addon is not compiled. The pure JavaScript fallback is what this process uses. It does not change quotes, signatures, or which coins are bought.

A failed buy logs `buy attempt failed` with the signature and the simulation or confirmation error. `BuySlippageBelowMinTokensOut` (6042) is re-quoted and retried. Other program errors and `insufficient lamports` are not retried. `DRY_RUN=true` simulates the signed transaction and stops on the first successful simulation. Keep about 0.006 SOL free above `QUOTE_AMOUNT` for the token account, the pump volume account, and the priority fee. At 250,000 compute units and a compute price of 200,000 micro-lamports, the priority fee is 0.00005 SOL.

Each open position logs `Position opened` with the SOL that actually went into the trade, the take-profit price, and the stop-loss price. Debug lines show the mark. `Sell triggered` names the reason (`take-profit`, `stop-loss`, or `timeout`). The same lines are written to `logs/YYYY-MM-DD.log`. On startup, and every `RECONCILE_INTERVAL_MS`, the bot adopts wallet token bags worth at least `MIN_RECOVERED_VALUE_SOL`. The entry is the buy transaction's SOL when that transaction can be read, and otherwise the current sell value. When a bonding curve graduates, the position switches to the canonical PumpSwap pool.

## Scripts

- `npm run start` — run the bot.
- `npm run tsc` — typecheck.
- `npm test` — unit tests. They do not use a funded wallet or broadcast.
