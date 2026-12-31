import { ASSET_CLASS } from './config.mjs';
import { isAllowedSpotSymbol } from './market-data.mjs';

function isFinitePos(x) {
  return Number.isFinite(x) && x > 0;
}

function isValidEntryAge(ageMs, maxAgeMs) {
  return Number.isFinite(ageMs) && ageMs >= -60_000 && ageMs <= maxAgeMs;
}

export function checkSpotOrderRisk({
  symbol,
  assetClass,
  side,
  qty,
  spot,
  heldQty = 0,
  equityUsd,
  cashUsd,
  existingCoinUsd = 0,
  totalGrossUsd = 0,
  exposureIncomplete = false,
  openCoinsCount = 0,
  spreadPct = 0,
  quoteAgeMs = 0,
  dailyHalted = false,
  outOfClassFills = 0,
  globalCooldownUntilMs = 0,
  coinCooldownUntilMs = 0,
  windowEnded = false,
  nowMs = Date.now(),
  config,
}) {
  if (assetClass !== ASSET_CLASS) {
    return { allowed: false, reason: `purity_reject_class:${assetClass}` };
  }
  if (!isAllowedSpotSymbol(symbol)) {
    return { allowed: false, reason: `purity_reject_symbol:${symbol}` };
  }
  if (!isFinitePos(qty)) {
    return { allowed: false, reason: 'invalid_qty' };
  }

  // Long-only spot: sells strictly reduce held positive qty (net of pending sells); never blocked by quoteAgeMs/dailyHalted.
  if (side === 'sell') {
    if (!isFinitePos(heldQty)) {
      return { allowed: false, reason: 'short_forbidden_no_long' };
    }
    if (qty > heldQty + 1e-9) {
      return { allowed: false, reason: 'short_forbidden_exceeds_held' };
    }
    return { allowed: true, reason: 'exit_approved' };
  }
  if (side !== 'buy') {
    return { allowed: false, reason: `invalid_side:${side}` };
  }

  if (windowEnded) return { allowed: false, reason: 'window_ended' };
  if (outOfClassFills > 0) return { allowed: false, reason: 'out_of_class_halt' };
  if (exposureIncomplete) return { allowed: false, reason: 'exposure_incomplete_fail_closed' };
  if (dailyHalted) return { allowed: false, reason: 'daily_loss_halt' };
  if (!Number.isFinite(nowMs)) return { allowed: false, reason: 'invalid_clock' };
  if (!Number.isFinite(globalCooldownUntilMs) || (globalCooldownUntilMs > 0 && nowMs < globalCooldownUntilMs)) {
    return { allowed: false, reason: Number.isFinite(globalCooldownUntilMs) ? 'global_loss_cooldown' : 'invalid_global_cooldown' };
  }
  if (!Number.isFinite(coinCooldownUntilMs) || (coinCooldownUntilMs > 0 && nowMs < coinCooldownUntilMs)) {
    return { allowed: false, reason: Number.isFinite(coinCooldownUntilMs) ? 'coin_cooldown_active' : 'invalid_coin_cooldown' };
  }
  if (!isFinitePos(equityUsd) || !isFinitePos(spot)) {
    return { allowed: false, reason: 'invalid_equity_or_spot' };
  }
  if (!Number.isFinite(cashUsd) || cashUsd <= 0) {
    return { allowed: false, reason: 'insufficient_cash' };
  }
  if (!Number.isFinite(existingCoinUsd) || existingCoinUsd < 0 || !Number.isFinite(totalGrossUsd) || totalGrossUsd < 0) {
    return { allowed: false, reason: 'invalid_exposure' };
  }
  if (!Number.isFinite(openCoinsCount) || openCoinsCount < 0 || openCoinsCount >= config.maxOpenCoins) {
    return { allowed: false, reason: 'max_open_coins' };
  }
  if (!Number.isFinite(spreadPct) || spreadPct < 0 || spreadPct > config.maxSpreadPct) {
    return { allowed: false, reason: `spread_too_wide:${Number.isFinite(spreadPct) ? (spreadPct * 10000).toFixed(1) : 'inf'}bps` };
  }
  if (!isValidEntryAge(quoteAgeMs, config.maxQuoteAgeMs)) {
    return { allowed: false, reason: `stale_quote:${Number.isFinite(quoteAgeMs) ? Math.round(quoteAgeMs / 1000) : 'invalid'}s` };
  }

  const orderUsd = qty * spot;
  if (orderUsd < config.minOrderUsd) return { allowed: false, reason: 'below_min_order_usd' };
  if (orderUsd > cashUsd) return { allowed: false, reason: 'exceeds_cash_no_leverage' };
  if (orderUsd > equityUsd * config.maxOrderFrac + 1e-6) return { allowed: false, reason: 'order_cap_exceeded' };
  if (existingCoinUsd + orderUsd > equityUsd * config.maxCoinFrac + 1e-6) return { allowed: false, reason: 'coin_cap_exceeded' };
  if (totalGrossUsd + orderUsd > equityUsd * config.maxGrossFrac + 1e-6) return { allowed: false, reason: 'gross_cap_exceeded' };

  return { allowed: true, reason: 'entry_approved', orderUsd };
}

export function updateDailyBreaker(state, equityUsd, nowMs, config) {
  if (!isFinitePos(equityUsd) || !Number.isFinite(nowMs)) {
    return { utcDay: state.utcDay || '', dayRet: 0, dailyHalted: Boolean(state.dailyHalted) };
  }
  const utcDay = new Date(nowMs).toISOString().slice(0, 10);
  if (state.utcDay !== utcDay) {
    state.utcDay = utcDay;
    state.dayStartEquityUsd = equityUsd;
    state.dailyHalted = false;
  }
  if (!(state.dayStartEquityUsd > 0)) {
    state.dayStartEquityUsd = equityUsd;
  }
  const dayRet = (equityUsd - state.dayStartEquityUsd) / state.dayStartEquityUsd;
  if (dayRet <= -config.dailyLossHaltFrac) {
    state.dailyHalted = true;
  }
  return { utcDay, dayRet, dailyHalted: state.dailyHalted };
}

export function recordClosedTradeOutcome(state, pnlUsd, nowMs, config) {
  if (!Number.isFinite(pnlUsd) || !Number.isFinite(nowMs)) return;
  if (pnlUsd < 0) {
    state.consecutiveLosses = (Number(state.consecutiveLosses) || 0) + 1;
    if (state.consecutiveLosses >= config.consecutiveLossTrigger) {
      state.globalCooldownUntilMs = nowMs + config.globalLossCooldownMs;
      state.consecutiveLosses = 0;
    }
  } else if (pnlUsd > 0) {
    state.consecutiveLosses = 0;
  }
}
