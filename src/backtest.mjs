import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CRYPTO_UNIVERSE, DEFAULT_CONFIG } from './config.mjs';
import { fetchKrakenOhlc } from './market-data.mjs';
import { recordClosedTradeOutcome } from './risk.mjs';
import { calcMaxDrawdown, calcMppm, computeVolTargetOrderUsd, evaluateSpotExit, evaluateSpotSignal } from './strategy.mjs';

const INITIAL_EQUITY = 100_000;
const WARMUP_BARS_4H = 120; // ~20 days warmup excluded from active dailyClose

export function buildCloseToCloseReturns(dailyCloseMap, startEquity) {
  const days = [...dailyCloseMap.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const rets = [];
  let prev = startEquity;
  for (const [, eq] of days) {
    if (prev > 0) rets.push((eq - prev) / prev);
    prev = eq;
  }
  return rets;
}

function computeEqualWeightBuyHoldPct(data, startMs, endMs) {
  const rets = [];
  for (const item of data) {
    const bars = item.bars4h.filter((b) => b.closeMs >= startMs && b.closeMs <= endMs);
    if (bars.length >= 2 && bars[0].close > 0) {
      rets.push((bars.at(-1).close - bars[0].close) / bars[0].close);
    }
  }
  if (rets.length === 0) return 0;
  return Number(((rets.reduce((a, b) => a + b, 0) / rets.length) * 100).toFixed(4));
}

export function simulateCrypto({
  data,
  startMs,
  endMs,
  config,
  oneWayCostBps = 10.0, // ~2bps half-spread + 3bps slippage + ~5bps taker fee
  useWickStops = false,
  stopLossOverride = null,
  initialFills = 0,
}) {
  const cfg = stopLossOverride != null ? { ...config, stopLossMoveFrac: stopLossOverride } : config;
  const tsSet = new Set();
  for (const item of data) {
    for (const b of item.bars4h) {
      if (b.closeMs >= startMs && b.closeMs <= endMs) tsSet.add(b.closeMs);
    }
  }
  const timeline = [...tsSet].sort((a, b) => a - b);
  let cash = INITIAL_EQUITY;
  let equity = INITIAL_EQUITY;
  let totalCostsUsd = 0;
  let fills = initialFills;
  let closedTrades = 0;
  let wins = 0;
  const open = new Map();
  const coinCooldown = new Map();
  const state = { consecutiveLosses: 0, globalCooldownUntilMs: 0 };
  const dailyClose = new Map();
  const equityCurve = [INITIAL_EQUITY];
  let curDay = '';
  let dayStartEq = INITIAL_EQUITY;
  let dailyHalted = false;
  let firstActiveTs = null;
  const idxMap = data.map((d) => new Map(d.bars4h.map((b, i) => [b.closeMs, i])));

  function markEquity(tsMs) {
    let val = 0;
    for (const pos of open.values()) {
      const bi = idxMap[pos.dIdx].get(tsMs);
      const px = bi != null ? data[pos.dIdx].bars4h[bi].close : pos.lastPrice;
      pos.lastPrice = px;
      val += pos.qty * px;
    }
    return cash + val;
  }

  for (const tsMs of timeline) {
    const anyWarmed = data.some((d, i) => {
      const bi = idxMap[i].get(tsMs);
      return bi != null && bi >= WARMUP_BARS_4H;
    });
    if (!anyWarmed) continue;
    if (firstActiveTs == null) firstActiveTs = tsMs;

    const utcDay = new Date(tsMs).toISOString().slice(0, 10);
    equity = markEquity(tsMs);
    if (utcDay !== curDay) {
      curDay = utcDay;
      dayStartEq = equity;
      dailyHalted = false;
    }
    if ((equity - dayStartEq) / dayStartEq <= -cfg.dailyLossHaltFrac) dailyHalted = true;

    const bootstrapMode = fills < cfg.minTargetFills;
    const slip = oneWayCostBps / 10000;

    // 1. Exits (exact 4h closed-bar cadence matching live; symmetric close-mark base case).
    for (const [sym, pos] of [...open.entries()]) {
      const bi = idxMap[pos.dIdx].get(tsMs);
      if (bi == null) continue;
      const item = data[pos.dIdx];
      const bar = item.bars4h[bi];
      const slice4h = item.bars4h.slice(Math.max(0, bi - (WARMUP_BARS_4H - 1)), bi + 1);
      const sig = evaluateSpotSignal({ candles4h: slice4h, config: cfg, bootstrapMode });

      let dec = evaluateSpotExit({
        position: pos,
        markBid: bar.close,
        highMark: useWickStops ? bar.high : bar.close,
        equityUsd: equity,
        signalAction: sig.action,
        config: cfg,
        bootstrapMode,
        nowMs: tsMs,
        windowFills: fills,
      });
      pos.peakPrice = dec.nextPeak;
      let execMid = bar.close;
      if (useWickStops) {
        const wickDec = evaluateSpotExit({
          position: pos,
          markBid: bar.low,
          highMark: bar.high,
          equityUsd: equity,
          signalAction: 'flat',
          config: cfg,
          bootstrapMode,
          nowMs: tsMs,
          windowFills: fills,
        });
        if (wickDec.isStop) {
          dec = wickDec;
          execMid = bar.low;
        }
      }
      if (!dec.shouldClose) continue;

      const trimFrac = dec.trimQtyFrac > 0 && dec.trimQtyFrac < 1 ? dec.trimQtyFrac : 1;
      const sellQty = pos.qty * trimFrac;
      const exitPx = execMid * (1 - slip);
      const proceeds = sellQty * exitPx;
      cash += proceeds;
      totalCostsUsd += sellQty * execMid * slip;
      const pnlUsd = (exitPx - pos.entryPrice) * sellQty;
      fills += 1;
      closedTrades += 1;
      if (pnlUsd > 0) wins += 1;
      recordClosedTradeOutcome(state, pnlUsd, tsMs, cfg);
      coinCooldown.set(sym, tsMs + (dec.isStop ? cfg.stopCooldownMs : (bootstrapMode ? cfg.bootCooldownMs : cfg.coinCooldownMs)));
      if (trimFrac < 1) {
        pos.qty -= sellQty;
        pos.deadlineTrimmed = true;
      } else {
        open.delete(sym);
      }
    }

    // 2. Long-only entries (100% cash-backed, closed 4h bars only).
    let grossUsd = 0;
    for (const pos of open.values()) grossUsd += pos.qty * pos.lastPrice;

    for (let i = 0; i < data.length; i += 1) {
      if (dailyHalted || open.size >= cfg.maxOpenCoins || tsMs < state.globalCooldownUntilMs) break;
      const item = data[i];
      const sym = item.spec.symbol;
      if (open.has(sym) || tsMs < (coinCooldown.get(sym) ?? 0)) continue;
      const bi = idxMap[i].get(tsMs);
      if (bi == null || bi < WARMUP_BARS_4H) continue;
      const slice4h = item.bars4h.slice(Math.max(0, bi - (WARMUP_BARS_4H - 1)), bi + 1);
      const sig = evaluateSpotSignal({ candles4h: slice4h, config: cfg, bootstrapMode });
      if (sig.action !== 'buy') continue;

      const spot = item.bars4h[bi].close;
      const targetUsd = Math.min(
        computeVolTargetOrderUsd({ equityUsd: equity, vol4h: sig.vol4h, config: cfg, bootstrapMode }),
        equity * cfg.maxCoinFrac,
        Math.max(0, equity * cfg.maxGrossFrac - grossUsd),
        cash,
      );
      if (targetUsd < cfg.minOrderUsd) continue;
      const entryPx = spot * (1 + slip);
      const qty = targetUsd / entryPx;
      cash -= targetUsd;
      totalCostsUsd += targetUsd * slip;
      fills += 1;
      grossUsd += targetUsd;
      open.set(sym, { dIdx: i, qty, entryPrice: entryPx, peakPrice: entryPx, lastPrice: spot });
    }

    equity = markEquity(tsMs);
    equityCurve.push(equity);
    dailyClose.set(utcDay, equity);
  }

  const dailyReturns = buildCloseToCloseReturns(dailyClose, INITIAL_EQUITY);
  const endEquity = equityCurve.at(-1) ?? INITIAL_EQUITY;
  const netPnlUsd = endEquity - INITIAL_EQUITY;
  return {
    trades: closedTrades,
    fills: fills - initialFills,
    winRatePct: closedTrades > 0 ? Number(((wins / closedTrades) * 100).toFixed(2)) : 0,
    totalReturnPct: Number(((netPnlUsd / INITIAL_EQUITY) * 100).toFixed(4)),
    maxDrawdownPct: Number((calcMaxDrawdown(equityCurve) * 100).toFixed(4)),
    mppmGamma10: Number(calcMppm(dailyReturns, { gamma: 10, periodsPerYear: 365 }).toFixed(4)),
    mppmGamma3: Number(calcMppm(dailyReturns, { gamma: 3, periodsPerYear: 365 }).toFixed(4)),
    grossPnlUsd: Number((netPnlUsd + totalCostsUsd).toFixed(2)),
    totalCostsUsd: Number(totalCostsUsd.toFixed(2)),
    endEquityUsd: Number(endEquity.toFixed(2)),
    activeDays: dailyReturns.length,
    buyAndHoldPct: firstActiveTs != null ? computeEqualWeightBuyHoldPct(data, firstActiveTs, endMs) : 0,
  };
}

async function run() {
  const nowMs = Date.now();
  const data = [];
  for (const spec of CRYPTO_UNIVERSE) {
    const bars4h = await fetchKrakenOhlc({ pair: spec.pair, intervalMin: 240, nowMs });
    data.push({ spec, bars4h });
  }
  const minTs = Math.max(...data.map((d) => d.bars4h[0]?.closeMs ?? 0));
  const activeStartMs = minTs + WARMUP_BARS_4H * 4 * 3600 * 1000;
  const splitDay = new Date(Math.floor(activeStartMs + (nowMs - activeStartMs) * 0.65));
  splitDay.setUTCHours(0, 0, 0, 0);
  const splitMs = splitDay.getTime();

  const isOnly = simulateCrypto({ data, startMs: minTs, endMs: splitMs - 1, config: DEFAULT_CONFIG, initialFills: 0 });
  // OOS and sensitivities start with initialFills = minTargetFills so they measure steady-state standard mode cleanly.
  const oosOnly = simulateCrypto({ data, startMs: splitMs, endMs: nowMs, config: DEFAULT_CONFIG, initialFills: DEFAULT_CONFIG.minTargetFills });
  const fullRes = simulateCrypto({ data, startMs: minTs, endMs: nowMs, config: DEFAULT_CONFIG, initialFills: 0 });

  const sensitivityOos = [
    { label: 'base_10bps', oneWayCostBps: 10.0, useWickStops: false },
    { label: 'higher_cost_20bps', oneWayCostBps: 20.0, useWickStops: false },
    { label: 'wick_stop_conservative', oneWayCostBps: 10.0, useWickStops: true },
    { label: 'tighter_sl_1.5pct', oneWayCostBps: 10.0, useWickStops: false, stopLossOverride: 0.015 },
  ].map((v) => ({
    label: v.label,
    ...simulateCrypto({ data, startMs: splitMs, endMs: nowMs, config: DEFAULT_CONFIG, oneWayCostBps: v.oneWayCostBps, useWickStops: v.useWickStops, stopLossOverride: v.stopLossOverride ?? null, initialFills: DEFAULT_CONFIG.minTargetFills }),
  }));

  const report = {
    generatedAt: new Date(nowMs).toISOString(),
    splitUtcMidnight: splitDay.toISOString(),
    methodology: 'Exact 1:1 live cadence match: pure closed Kraken public 4h OHLC (~120d) across BTC/ETH/SOL/LINK/AVAX. First 120 4h bars (~20d) warmup excluded from dailyClose (active days only). UTC midnight IS/OOS split (~65%/35%), close-to-close UTC daily returns (365 annualization), symmetric close-mark base case, single-counted 10 bps one-way friction.',
    dataSources: data.map((d) => ({ symbol: d.spec.symbol, pair: d.spec.pair, bars4h: d.bars4h.length })),
    windows: { inSample: isOnly, outOfSample: oosOnly, full: fullRes },
    sensitivityOos,
  };
  const outPath = resolve('results/backtest.json');
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({ ok: true, outPath, windows: report.windows, sensitivityOos }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  run().catch((err) => { console.error(err); process.exit(1); });
}
