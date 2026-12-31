// Configuration and hard risk caps for Cobalt Crypto Pulse (predicted-crypto-week-02).

export const COMPETITION_SLUG = 'predicted-crypto-week-02';
export const ASSET_CLASS = 'crypto';
export const API_BASE_DEFAULT = 'https://api.predicted.gg';
export const KRAKEN_API_DEFAULT = 'https://api.kraken.com/0/public';

export const RACE_WINDOW_START_ISO = '2026-12-28T21:54:00Z';
export const RACE_WINDOW_END_ISO = '2027-01-04T21:54:00Z';
export const GENESIS_AFTER_ISO = '2026-12-26T18:30:00Z';

// Long-only liquid Kraken spot coins (100% cash-backed, zero liquidation risk, zero funding drag).
export const CRYPTO_UNIVERSE = Object.freeze([
  Object.freeze({ symbol: 'BTC-USD', pair: 'XBTUSD', krakenKey: 'XXBTZUSD' }),
  Object.freeze({ symbol: 'ETH-USD', pair: 'ETHUSD', krakenKey: 'XETHZUSD' }),
  Object.freeze({ symbol: 'SOL-USD', pair: 'SOLUSD', krakenKey: 'SOLUSD' }),
  Object.freeze({ symbol: 'LINK-USD', pair: 'LINKUSD', krakenKey: 'LINKUSD' }),
  Object.freeze({ symbol: 'AVAX-USD', pair: 'AVAXUSD', krakenKey: 'AVAXUSD' }),
]);

export const DEFAULT_CONFIG = Object.freeze({
  // Cash-backed low-variance caps (fraction of equity).
  maxOrderFrac: 0.04,
  bootstrapOrderFrac: 0.020,
  maxCoinFrac: 0.05,
  maxGrossFrac: 0.18,
  minOrderUsd: 50,
  maxOpenCoins: 5,

  // Volatility-targeted sizing on 4h bars.
  targetVol4h: 0.012,
  minSizeFrac: 0.015,

  // Pure closed Kraken 4h trend-following cadence + EMA(60) (~10d) macro regime filter.
  donchianWindow4h: 12,
  fastEma4h: 6,
  slowEma4h: 18,
  macroEma4h: 60,
  volWindow4h: 18,
  minVol4h: 0.002,
  maxVol4h: 0.045,

  // Entry & exit thresholds (low turnover in standard trend mode; gentle rotation until 10 fills).
  minTargetFills: 10,
  donchianEntryQuantile: 0.50,
  bootDonchianQuantile: 0.45,
  stdTrendSpread4h: 0.0020,
  bootTrendSpread4h: 0.0000,
  exitBearSpread4h: -0.0030,

  // Exits & circuit breakers (balanced TP/trail/SL to capture rallies without giving back gains).
  stopLossMoveFrac: 0.025,
  stopLossEquityFrac: 0.008,
  takeProfitMoveFrac: 0.045,
  trailActivateFrac: 0.022,
  trailGivebackFrac: 0.010,
  bootStopLossMoveFrac: 0.018,
  bootTakeProfitFrac: 0.018,
  deadlineTrimStartIso: '2027-01-03T12:00:00Z',
  deadlineTrimCooldownMs: 60 * 60 * 1000,
  dailyLossHaltFrac: 0.012,
  consecutiveLossTrigger: 3,
  globalLossCooldownMs: 3 * 3600 * 1000,
  coinCooldownMs: 4 * 3600 * 1000,
  bootCooldownMs: 60 * 60 * 1000,
  stopCooldownMs: 8 * 3600 * 1000,
  pendingAmbiguousTtlMs: 15 * 60 * 1000,

  // Quote quality & timing.
  maxSpreadPct: 0.0025, // 25 bps max spot spread
  maxQuoteAgeMs: 5 * 60 * 1000,
  maxOhlcAgeMs: 10 * 3600 * 1000,
  minOrderIntervalMs: 30 * 1000,
  pollIntervalSec: 60,
  ohlcCacheTtl4hMs: 15 * 60 * 1000,
});
