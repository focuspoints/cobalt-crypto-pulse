// Pure 4h Donchian midpoint + EMA trend-following + vol-targeted sizing + trailing profit lock (long-only spot).

export function computeEma(closes, period) {
  if (!Array.isArray(closes) || closes.length === 0 || period <= 0) return [];
  const k = 2 / (period + 1);
  const out = new Array(closes.length);
  out[0] = closes[0];
  for (let i = 1; i < closes.length; i += 1) {
    out[i] = closes[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}

export function computeRealizedVol(closes, window = 18) {
  if (!Array.isArray(closes) || closes.length < window + 1) return 0;
  const rets = [];
  const start = closes.length - window;
  for (let i = start; i < closes.length; i += 1) {
    if (closes[i - 1] > 0 && closes[i] > 0) {
      rets.push(Math.log(closes[i] / closes[i - 1]));
    }
  }
  if (rets.length < Math.floor(window / 2)) return 0;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

export function computeDonchianLevel(candles, window = 12, quantile = 0.5) {
  if (!Array.isArray(candles) || candles.length < window + 1) return null;
  const slice = candles.slice(-(window + 1), -1);
  let high = -Infinity;
  let low = Infinity;
  for (const b of slice) {
    if (b.high > high) high = b.high;
    if (b.low < low) low = b.low;
  }
  if (!Number.isFinite(high) || !Number.isFinite(low) || high < low) return null;
  return low + quantile * (high - low);
}

export function computeDonchianMid(candles, window = 12) {
  return computeDonchianLevel(candles, window, 0.5);
}

export function evaluateSpotSignal({ candles4h, config, bootstrapMode = false }) {
  const macroPeriod = config.macroEma4h ?? 60;
  const min4h = Math.max(macroPeriod, config.slowEma4h, config.donchianWindow4h, config.volWindow4h) + 2;
  if (!Array.isArray(candles4h) || candles4h.length < min4h) {
    return { action: 'flat', vol4h: 0, spread4h: 0, rationale: 'insufficient_4h' };
  }

  const c4h = candles4h.map((b) => b.close);
  const f4h = computeEma(c4h, config.fastEma4h).at(-1);
  const s4h = computeEma(c4h, config.slowEma4h).at(-1);
  const macro4h = computeEma(c4h, macroPeriod).at(-1);
  const spread4h = s4h > 0 ? (f4h - s4h) / s4h : 0;
  const vol4h = computeRealizedVol(c4h, config.volWindow4h);
  const exit4h = config.exitBearSpread4h ?? -0.0030;
  if (spread4h <= exit4h) {
    return {
      action: 'bear_exit',
      vol4h,
      spread4h,
      macro4h,
      rationale: `trend_break_4h(sp=${(spread4h * 100).toFixed(2)}%)`,
    };
  }
  if (vol4h < config.minVol4h || vol4h > config.maxVol4h) {
    return { action: 'flat', vol4h, spread4h, macro4h, rationale: `vol_out_of_band(${(vol4h * 100).toFixed(3)}%)` };
  }

  const quantile = bootstrapMode ? (config.bootDonchianQuantile ?? 0.45) : (config.donchianEntryQuantile ?? 0.5);
  const donLevel = computeDonchianLevel(candles4h, config.donchianWindow4h, quantile);
  const lastClose4h = c4h.at(-1);

  const req4h = bootstrapMode ? config.bootTrendSpread4h : config.stdTrendSpread4h;
  const tag = bootstrapMode ? 'boot' : 'std';
  const macroPass = bootstrapMode || lastClose4h > macro4h;

  if (spread4h >= req4h && macroPass && donLevel != null && lastClose4h > donLevel) {
    return {
      action: 'buy',
      vol4h,
      spread4h,
      macro4h,
      rationale: `${tag}_trend_4h(sp=${(spread4h * 100).toFixed(2)}%,vol=${(vol4h * 100).toFixed(2)}%,m60=${lastClose4h > macro4h ? 'above' : 'below'})`,
    };
  }
  return {
    action: 'flat',
    vol4h,
    spread4h,
    macro4h,
    rationale: `flat_${tag}_4h(sp=${(spread4h * 100).toFixed(2)}%,vol=${(vol4h * 100).toFixed(2)}%,m60=${lastClose4h > macro4h ? 'above' : 'below'})`,
  };
}

export function computeVolTargetOrderUsd({ equityUsd, vol4h, config, bootstrapMode = false }) {
  if (!(equityUsd > 0)) return 0;
  if (bootstrapMode) {
    return equityUsd * config.bootstrapOrderFrac;
  }
  const scaled = vol4h > 0 ? (config.targetVol4h / vol4h) * config.maxOrderFrac : config.minSizeFrac;
  const frac = Math.max(config.minSizeFrac, Math.min(config.maxOrderFrac, scaled));
  return equityUsd * frac;
}

export function evaluateSpotExit({
  position,
  markBid,
  highMark,
  equityUsd,
  signalAction,
  config,
  bootstrapMode = false,
  nowMs = Date.now(),
  windowFills = 0,
}) {
  const entry = Number(position.entryPrice);
  const qty = Number(position.qty);
  if (!(entry > 0) || !(qty > 0) || !(markBid > 0)) {
    return { shouldClose: false, reason: 'invalid_pos', isStop: false, trimQtyFrac: 0, nextPeak: position.peakPrice ?? entry };
  }
  const prevPeak = Number(position.peakPrice) > entry ? Number(position.peakPrice) : entry;
  const peak = Math.max(prevPeak, highMark > 0 ? highMark : markBid, markBid);
  const moveFromEntry = (markBid - entry) / entry;
  const pnlUsd = (markBid - entry) * qty;

  const slFrac = bootstrapMode ? (config.bootStopLossMoveFrac ?? 0.020) : config.stopLossMoveFrac;
  if (moveFromEntry <= -slFrac) {
    return { shouldClose: true, reason: `${bootstrapMode ? 'boot_' : ''}sl_price(${(moveFromEntry * 100).toFixed(2)}%)`, isStop: true, trimQtyFrac: 1, nextPeak: peak };
  }
  if (equityUsd > 0 && pnlUsd / equityUsd <= -config.stopLossEquityFrac) {
    return { shouldClose: true, reason: `sl_equity(${((pnlUsd / equityUsd) * 100).toFixed(2)}%)`, isStop: true, trimQtyFrac: 1, nextPeak: peak };
  }
  if (bootstrapMode && config.bootTakeProfitFrac > 0 && moveFromEntry >= config.bootTakeProfitFrac) {
    return { shouldClose: true, reason: `boot_tp(+${(moveFromEntry * 100).toFixed(2)}%)`, isStop: false, trimQtyFrac: 1, nextPeak: peak };
  }
  if (!bootstrapMode && config.takeProfitMoveFrac > 0 && moveFromEntry >= config.takeProfitMoveFrac) {
    return { shouldClose: true, reason: `tp_price(+${(moveFromEntry * 100).toFixed(2)}%)`, isStop: false, trimQtyFrac: 1, nextPeak: peak };
  }
  const peakGain = (peak - entry) / entry;
  if (peakGain >= config.trailActivateFrac) {
    const giveback = (peak - markBid) / peak;
    if (giveback >= config.trailGivebackFrac) {
      return { shouldClose: true, reason: `trail_lock(peak=+${(peakGain * 100).toFixed(2)}%,gb=${(giveback * 100).toFixed(2)}%)`, isStop: false, trimQtyFrac: 1, nextPeak: peak };
    }
  }
  if (signalAction === 'bear_exit') {
    return { shouldClose: true, reason: 'trend_breakdown_4h', isStop: false, trimQtyFrac: 1, nextPeak: peak };
  }
  const trimStartMs = config.deadlineTrimStartIso ? Date.parse(config.deadlineTrimStartIso) : NaN;
  if (
    bootstrapMode &&
    windowFills < config.minTargetFills &&
    Number.isFinite(trimStartMs) &&
    Number.isFinite(nowMs) &&
    nowMs >= trimStartMs &&
    !position.deadlineTrimmed
  ) {
    return { shouldClose: true, reason: 'deadline_safety_trim_50pct', isStop: false, trimQtyFrac: 0.5, isDeadlineTrim: true, nextPeak: peak };
  }
  return { shouldClose: false, reason: 'hold', isStop: false, trimQtyFrac: 0, nextPeak: peak };
}

export function calcMppm(dailyReturns, { gamma = 10, periodsPerYear = 365, rfPerPeriod = 0 } = {}) {
  if (!Array.isArray(dailyReturns) || dailyReturns.length === 0) return 0;
  let sum = 0;
  for (const r of dailyReturns) {
    const ratio = (1 + r) / (1 + rfPerPeriod);
    if (!(ratio > 0) || !Number.isFinite(ratio)) return -100;
    sum += Math.pow(ratio, 1 - gamma);
  }
  const avg = sum / dailyReturns.length;
  if (!(avg > 0) || !Number.isFinite(avg)) return -100;
  return Math.max(-100, (periodsPerYear / (1 - gamma)) * Math.log(avg));
}

export function calcMaxDrawdown(equityCurve) {
  let peak = -Infinity;
  let maxDd = 0;
  for (const eq of equityCurve) {
    if (eq > peak) peak = eq;
    if (peak > 0) {
      const dd = (peak - eq) / peak;
      if (dd > maxDd) maxDd = dd;
    }
  }
  return maxDd;
}
