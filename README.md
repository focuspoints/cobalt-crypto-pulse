# Cobalt Crypto Pulse

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/focuspoints/cobalt-crypto-pulse/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/focuspoints/cobalt-crypto-pulse/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Macro-filtered 4-hour Donchian trend-following, volatility-targeted, long-only crypto spot engine built for [make.fun `predicted-crypto-week-02`](https://make.fun/bounty/predicted-crypto-week-02) on [predicted.gg](https://predicted.gg/).

## Strategy & Risk Architecture

`MPPM(gamma = 10)` penalizes daily volatility heavily and places any liquidation or ruin split at `-100`. Cobalt Crypto Pulse trades **100% cash-backed spot crypto only** (`asset_class: "crypto"`, `out_of_class_fills = 0`), with zero leverage, zero shorting, and zero funding drag:

- **Universe**: Liquid Kraken USD spot pairs (`BTC-USD`, `ETH-USD`, `SOL-USD`, `LINK-USD`, `AVAX-USD`), verified live against `/v1/instruments?asset_class=crypto` with strict symbol normalization and allowlisting.
- **Signal (`src/strategy.mjs` — exact 1:1 live & backtest cadence on closed Kraken `4h` bars)**:
  - `EMA(6)` vs `EMA(18)` trend spread on closed `4h` bars, `Donchian(12)` midpoint breakout, `EMA(60)` (~10-day) macro regime filter, and `volWindow4h = 18` realized-volatility band (`0.2%` to `4.5%`).
  - Standard entries require `spread4h >= 0.20%`, `close > EMA(60)`, and `close > Donchian(12)` midpoint — staying in cash during secular bear crashes.
  - Gentle `bootstrap` mode applies only while `window_fills < 10` (`2.0%` order size, `EMA(6) >= EMA(18)`, `0.45` Donchian level, `+1.8%` TP / `-1.8%` SL) plus a one-shot 50% deadline safety trim starting `2027-01-03T12:00:00Z` if fills remain below 10.
- **Risk & Execution Controls (`src/risk.mjs`, `src/state.mjs`, `src/bot.mjs`)**:
  - Caps: single order `<= 4%` equity (`2%` bootstrap), single coin `<= 5%` equity, total gross `<= 18%` equity, max 5 open coins, `25 bps` max spread, `5 min` quote staleness / clock-skew guard, `10h` OHLC staleness check.
  - Standard exits: `-2.5%` price SL, `-0.8%` equity SL, `+4.5%` TP, trailing profit lock (activates `+2.2%`, `1.0%` giveback), and `spread4h <= -0.30%` trend breakdown.
  - Circuit breakers: `-1.2%` UTC daily loss halt, 3 consecutive losing closes trigger a `3h` global cooldown, per-coin cooldowns (`4h` standard / `8h` stop / `1h` bootstrap).
  - Safety: fail-closed `exposureIncomplete` on malformed/untracked/negative/`NaN`/notional-only positions or orders, paginated `/v1/orders`, `/v1/positions`, and `/v1/instruments`, ambiguous POST timeout/5xx tracking in `pendingCloses` and `pendingOpens` with `15m` stuck-order TTL alerts, `isPlainObject` state validation, `NaN`-safe cooldown checks, `fsync`'d monotonic `mf1.<commit8>.<n>` tagging, atomic `wx` PID lockfile, and `DRY_RUN=1` state immutability.

## Historical Backtest Results (`results/backtest.json`)

Backtested on **101 active days** of real **Kraken public `4h` OHLC** (`~120d` total; first 120 `4h` warmup bars excluded from `dailyClose`), exact 1:1 signal cadence with live trading, UTC midnight IS/OOS split (`~65% / 35%`), close-to-close UTC daily returns annualized at `365`, symmetric close-mark base case, and single-counted `10 bps` one-way friction baked into fill prices. The 101-day sample spans a **-44.42% secular crypto bear market** (`IS: -35.79%`, `OOS: -13.64%`).

| Window | Active Days | Trades (Fills) | Win Rate | Total Return | Equal-Wt B&H | Max Drawdown | MPPM (`γ=10`) | MPPM (`γ=3`) | Gross PnL | Costs |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **In-Sample** | 65 | 56 (112) | `19.64%` | `-4.3559%` | `-35.788%` | `4.4364%` | `-0.2556` | `-0.2513` | `-$4,023.67` | `$332.24` |
| **Out-of-Sample** | 36 | 38 (78) | `26.32%` | `-1.7392%` | `-13.6354%` | `1.968%` | `-0.1819` | `-0.1788` | `-$1,496.55` | `$242.68` |
| **Full Window** | 101 | 94 (190) | `22.34%` | `-6.0194%` | `-44.4225%` | `6.1789%` | `-0.2293` | `-0.2255` | `-$5,455.03` | `$564.35` |

OOS and sensitivity runs start with `initialFills = 10` so they measure steady-state **standard mode** (`56 + 38 = 94` trades, `112 + 78 = 190` fills matching `full`). OOS sensitivity (`base_10bps`, `higher_cost_20bps`, `wick_stop_conservative`, `tighter_sl_1.5pct`) stays tightly bounded: total return `-1.7357%` to `-1.9011%`, MaxDD `1.9645%` to `2.1137%`, and `MPPM(γ=10)` `-0.1809` to `-0.1985` (with `wick_stop_conservative` at `36.73%` win rate / `-1.7391%` / `-0.1814`). Standard mode drove the bulk of trades and losses during short-lived bear-market rallies above `EMA(60)`; across the `-44.42%` crash, the 100% cash-backed engine capped full-window drawdown at `6.18%` with zero liquidation risk.

## Run it

```sh
# Run unit & mocked-fetch integration tests (9/9)
npm test

# Re-run real Kraken 4h historical backtest
npm run backtest

# Dry-run single live evaluation cycle (no orders sent, state untouched)
CT_API_KEY=... RACE_COMMIT8=<commit8> DRY_RUN=1 ONCE=1 npm run bot

# Run live bot
CT_API_KEY=... RACE_COMMIT8=<commit8> npm run bot
```

## Layout

- `main.ts` — Node 22 offline sandbox entrypoint (copies `PREDICTED.json` to `/output/PREDICTED.json`)
- `PREDICTED.json` — Signed bind-by-receipt proof for `@cobalt-crypto-pulse`
- `src/config.mjs` — Spot universe, `4h` strategy parameters, `EMA(60)` macro filter, and hard risk caps
- `src/market-data.mjs` — Kraken `4h` OHLC & Ticker client (per-pair fallback, `receiptMs` skew tracking, bar validation & dedup)
- `src/strategy.mjs` — Pure `4h` Donchian/EMA/`EMA(60)` signal, vol-targeted sizing, TP/SL/trail/deadline-trim exits, MPPM & MaxDD
- `src/risk.mjs` — Spot purity, exposure caps, fail-closed `exposureIncomplete`, `NaN`-safe cooldowns, UTC daily breaker
- `src/state.mjs` — Atomic `wx` PID lockfile, `fsync`'d monotonic counter, strict finite order reconciliation, `pendingCloses`/`pendingOpens`
- `src/bot.mjs` — Live execution loop with pagination, ambiguous POST tracking, stuck-order TTL alerts, and heartbeats
- `src/backtest.mjs` & `results/backtest.json` — Causal 120-day Kraken `4h` backtest & OOS sensitivity
- `test/engine.test.mjs` — 9 unit & mocked-fetch integration tests (including golden nonce vector and `main.ts` determinism)

---

<sub>Entered on [make.fun](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
