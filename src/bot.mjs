import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  API_BASE_DEFAULT,
  ASSET_CLASS,
  CRYPTO_UNIVERSE,
  DEFAULT_CONFIG,
  KRAKEN_API_DEFAULT,
  RACE_WINDOW_END_ISO,
} from './config.mjs';
import {
  fetchKrakenOhlc,
  fetchKrakenSpotTickers,
  formatIncrementString,
  isAllowedSpotSymbol,
  normalizeSymbol,
  roundQtyToIncrement,
} from './market-data.mjs';
import { checkSpotOrderRisk, recordClosedTradeOutcome, updateDailyBreaker } from './risk.mjs';
import {
  acquireLock,
  allocateClientOrderId,
  loadState,
  reconcileOrdersFromHistory,
  saveState,
  TERMINAL_STATUSES,
  writeHeartbeat,
} from './state.mjs';
import { computeVolTargetOrderUsd, evaluateSpotExit, evaluateSpotSignal } from './strategy.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;

function requiredEnv(...names) {
  for (const n of names) {
    const v = process.env[n]?.trim();
    if (v) return v;
  }
  throw new Error(`Missing required env var: ${names.join(' or ')}`);
}

function parseStrictFinite(raw) {
  if (raw == null || typeof raw === 'boolean') return NaN;
  if (typeof raw === 'string' && raw.trim() === '') return NaN;
  const n = Number(raw);
  return Number.isFinite(n) ? n : NaN;
}

function isAmbiguousOrderError(err) {
  const status = err?.httpStatus;
  if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return false;
  }
  return true;
}

async function venueJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    signal: AbortSignal.timeout(25_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`Venue HTTP ${res.status} ${path}: ${text.slice(0, 400)}`);
    err.httpStatus = res.status;
    throw err;
  }
  return JSON.parse(text);
}

export async function fetchAllVenueItems(baseUrl, apiKey, pathPrefix, maxPages = 50) {
  const all = [];
  const seen = new Set();
  let cursor = null;
  for (let page = 0; page < maxPages; page += 1) {
    const sep = pathPrefix.includes('?') ? '&' : '?';
    const qs = cursor ? `${pathPrefix}${sep}cursor=${encodeURIComponent(cursor)}` : pathPrefix;
    const doc = await venueJson(baseUrl, apiKey, qs);
    if (!doc || !Array.isArray(doc.items)) throw new Error(`Malformed ${pathPrefix} page ${page}`);
    let added = 0;
    for (const item of doc.items) {
      const k = item?.id ?? item?.client_order_id ?? (item?.symbol ? `${item?.asset_class ?? ''}:${item?.instrument_type ?? ''}:${normalizeSymbol(item.symbol)}` : null);
      if (k && seen.has(k)) continue;
      if (k) seen.add(k);
      all.push(item);
      added += 1;
    }
    if (!doc.has_more) return all;
    if (added === 0) throw new Error(`${pathPrefix} returned has_more=true with 0 new items`);
    cursor = doc.next_cursor ?? doc.cursor ?? null;
    if (!cursor) throw new Error(`${pathPrefix} has_more=true without next_cursor`);
  }
  throw new Error(`${pathPrefix} exceeded ${maxPages * 100} items`);
}

export async function fetchAllVenueOrders(baseUrl, apiKey, maxPages = 50) {
  return fetchAllVenueItems(baseUrl, apiKey, '/v1/orders?limit=100', maxPages);
}

export async function fetchAllVenuePositions(baseUrl, apiKey, maxPages = 20) {
  return fetchAllVenueItems(baseUrl, apiKey, '/v1/positions?limit=100', maxPages);
}

function logEvent(level, msg, fields = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields }));
}

function buildSpotInstrumentMap(items) {
  const map = new Map();
  for (const item of items) {
    const sym = normalizeSymbol(item?.symbol);
    if (item?.asset_class !== ASSET_CLASS || item?.instrument_type !== 'spot' || !isAllowedSpotSymbol(sym)) continue;
    const active = item.status == null ? true : item.status === 'active';
    map.set(sym, {
      symbol: sym,
      tradable: item.tradable === true && active && item.close_only !== true,
      minQty: Number(item.min_qty ?? 0.0001),
      qtyIncrement: Number(item.qty_increment ?? 0.00000001),
    });
  }
  return map;
}

function reconcilePendingOpens(state, livePosMap, ordersByClientId, nowMs, config) {
  const ttlMs = config.pendingAmbiguousTtlMs ?? 15 * 60 * 1000;
  for (const [sym, meta] of Object.entries(state.pendingOpens)) {
    const ord = meta?.clientOrderId ? ordersByClientId.get(meta.clientOrderId) : null;
    const status = String(ord?.status ?? '').toLowerCase();
    const orderTerminal = TERMINAL_STATUSES.has(status);
    if (orderTerminal || livePosMap.has(sym)) {
      delete state.pendingOpens[sym];
      continue;
    }
    const created = Number(meta?.createdAtMs);
    const ageMs = Number.isFinite(created) && created > 0 ? nowMs - created : Infinity;
    if (!ord && ageMs >= ttlMs) {
      logEvent('error', 'PENDING_OPEN_STUCK', { symbol: sym, client_order_id: meta?.clientOrderId, age_ms: Number.isFinite(ageMs) ? ageMs : -1 });
      delete state.pendingOpens[sym];
    }
  }
}

function reconcilePendingCloses(state, livePosMap, ordersByClientId, nowMs, config) {
  const ttlMs = config.pendingAmbiguousTtlMs ?? 15 * 60 * 1000;
  for (const [sym, meta] of Object.entries(state.pendingCloses)) {
    const stillOpen = livePosMap.has(sym);
    const ord = meta.clientOrderId ? ordersByClientId.get(meta.clientOrderId) : null;
    const status = String(ord?.status ?? '').toLowerCase();
    const orderTerminal = TERMINAL_STATUSES.has(status);
    if (!orderTerminal) {
      const created = Number(meta?.createdAtMs);
      const ageMs = Number.isFinite(created) && created > 0 ? nowMs - created : Infinity;
      if (!stillOpen) {
        meta.missingRetries = (meta.missingRetries ?? 0) + 1;
        if (meta.missingRetries < 3) continue;
      } else if (!ord && ageMs >= ttlMs) {
        logEvent('error', 'PENDING_CLOSE_STUCK', { symbol: sym, client_order_id: meta.clientOrderId, age_ms: Number.isFinite(ageMs) ? ageMs : -1, ambiguous: Boolean(meta.ambiguous) });
        delete state.pendingCloses[sym];
        continue;
      } else {
        continue;
      }
    }
    const filledQty = Number(ord?.filled_qty ?? 0);
    if (filledQty > 0) {
      const fillPx = Number(ord?.avg_fill_price ?? ord?.filled_avg_price ?? ord?.fill_price ?? ord?.avg_price ?? 0);
      if (!(fillPx > 0)) {
        logEvent('warn', 'close_reconcile_missing_fill_price', { symbol: sym, client_order_id: meta.clientOrderId });
      }
      if (!(meta.entryPrice > 0)) {
        logEvent('warn', 'close_reconcile_missing_entry_price', { symbol: sym, client_order_id: meta.clientOrderId });
      }
      const fees = Number(ord?.fees ?? 0);
      const realized = (fillPx > 0 && meta.entryPrice > 0)
        ? (fillPx - meta.entryPrice) * filledQty - (Number.isFinite(fees) ? fees : 0)
        : NaN;
      recordClosedTradeOutcome(state, realized, nowMs, config);
      state.coinCooldownUntil[sym] = nowMs + (meta.isStop ? config.stopCooldownMs : (meta.cooldownMs ?? config.coinCooldownMs));
      logEvent('info', 'close_reconciled', {
        symbol: sym,
        filled_qty: filledQty,
        realized_usd: Number.isFinite(realized) ? Number(realized.toFixed(2)) : null,
        consecutive_losses: state.consecutiveLosses,
      });
    }
    delete state.pendingCloses[sym];
  }
}

async function submitSpotOrder({
  baseUrl,
  apiKey,
  state,
  statePath,
  commit8,
  symbol,
  side,
  qty,
  qtyTextOverride = null,
  maxQty = Infinity,
  qtyIncrement,
  reason,
  dryRun,
  nowMs,
  metadata = {},
}) {
  const safeQty = qtyTextOverride ? parseStrictFinite(qtyTextOverride) : roundQtyToIncrement(qty, qtyIncrement);
  const qtyStr = qtyTextOverride || formatIncrementString(safeQty, qtyIncrement);
  if (!(safeQty > 0) || safeQty > maxQty + 1e-9) {
    return { submitted: false, error: new Error(safeQty > maxQty + 1e-9 ? 'qty_exceeds_max' : 'qty_zero'), filledQty: 0, ambiguous: false };
  }

  if (dryRun) {
    logEvent('info', 'dry_run_order_skipped', { symbol, side, qty: qtyStr, reason, ...metadata });
    return { submitted: false, dryRun: true, filledQty: 0, plannedQty: safeQty, ambiguous: false };
  }

  const clientOrderId = allocateClientOrderId(state, commit8, null);
  state.lastOrderAtMs = nowMs;
  saveState(statePath, state);

  try {
    const accepted = await venueJson(baseUrl, apiKey, '/v1/orders', {
      method: 'POST',
      body: JSON.stringify({
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side,
        type: 'market',
        qty: qtyStr,
        time_in_force: 'gtc',
      }),
    });
    const order = accepted?.order ?? accepted;
    const filledQty = Number(order?.filled_qty ?? 0);
    state.recentOrders.push({
      ts: new Date(nowMs).toISOString(),
      client_order_id: clientOrderId,
      order_id: order?.id ?? null,
      symbol,
      side,
      qty: qtyStr,
      filled_qty: String(order?.filled_qty ?? '0'),
      status: String(order?.status ?? 'unknown'),
      reason,
      ...metadata,
    });
    if (state.recentOrders.length > 60) state.recentOrders = state.recentOrders.slice(-60);
    if (filledQty > 0) state.windowFills = (Number(state.windowFills) || 0) + 1;
    saveState(statePath, state);
    logEvent('info', 'order_accepted', {
      client_order_id: clientOrderId,
      order_id: order?.id ?? null,
      symbol,
      side,
      qty: qtyStr,
      filled_qty: String(order?.filled_qty ?? '0'),
      status: String(order?.status ?? 'unknown'),
      reason,
      ...metadata,
    });
    return { submitted: true, order, filledQty, plannedQty: safeQty, clientOrderId, ambiguous: false };
  } catch (err) {
    const ambiguous = isAmbiguousOrderError(err);
    state.recentOrders.push({
      ts: new Date(nowMs).toISOString(),
      client_order_id: clientOrderId,
      symbol,
      side,
      qty: qtyStr,
      status: ambiguous ? 'ambiguous_error' : 'error',
      error: String(err?.message ?? err).slice(0, 200),
      reason,
    });
    if (state.recentOrders.length > 60) state.recentOrders = state.recentOrders.slice(-60);
    saveState(statePath, state);
    logEvent('warn', ambiguous ? 'order_ambiguous_error' : 'order_rejected', {
      client_order_id: clientOrderId,
      symbol,
      side,
      qty: qtyStr,
      http_status: err?.httpStatus ?? null,
      error: String(err?.message ?? err),
    });
    return { submitted: false, error: err, filledQty: 0, plannedQty: safeQty, clientOrderId, ambiguous };
  }
}

export async function runTick({
  baseUrl,
  apiKey,
  krakenBase,
  commit8,
  state,
  statePath,
  heartbeatPath,
  config = DEFAULT_CONFIG,
  dryRun = false,
  tickCount = 1,
}) {
  const fetchStartMs = Date.now();
  const [account, rawPositions, venueOrders, instItems] = await Promise.all([
    venueJson(baseUrl, apiKey, '/v1/account'),
    fetchAllVenuePositions(baseUrl, apiKey),
    fetchAllVenueOrders(baseUrl, apiKey),
    fetchAllVenueItems(baseUrl, apiKey, '/v1/instruments?asset_class=crypto&limit=100'),
  ]);

  const nowMs = Date.now();
  const equityUsd = Number(account?.equity ?? 0);
  const cashUsd = Number(account?.cash ?? 0);
  if (!Number.isFinite(equityUsd) || equityUsd <= 0) throw new Error(`Invalid account equity: ${account?.equity}`);

  const instMap = buildSpotInstrumentMap(instItems);
  const { pendingOrders, ordersByClientId, hasUntrackedOrders } = reconcileOrdersFromHistory(state, venueOrders);
  if (state.outOfClassFills > 0) {
    logEvent('error', 'OUT_OF_CLASS_FILL_ALERT', { outOfClassFills: state.outOfClassFills });
  }
  if (state.outOfUniverseCryptoFills > 0) {
    logEvent('warn', 'OUT_OF_UNIVERSE_CRYPTO_FILL_ALERT', { outOfUniverseCryptoFills: state.outOfUniverseCryptoFills });
  }

  let exposureIncomplete = hasUntrackedOrders;
  const livePosMap = new Map();
  for (const pos of rawPositions) {
    const qty = parseStrictFinite(pos?.qty);
    if (!Number.isFinite(qty)) {
      exposureIncomplete = true;
      continue;
    }
    if (Math.abs(qty) <= 1e-12) continue;
    const sym = normalizeSymbol(pos?.symbol);
    if (pos?.asset_class !== ASSET_CLASS || !isAllowedSpotSymbol(sym)) {
      exposureIncomplete = true;
      logEvent('error', 'UNTRACKED_POSITION_ALERT', { symbol: sym || pos?.symbol, asset_class: pos?.asset_class, qty });
      continue;
    }
    if (qty < 0) {
      exposureIncomplete = true;
      logEvent('error', 'UNEXPECTED_SHORT_SPOT_ALERT', { symbol: sym, qty });
      continue;
    }
    livePosMap.set(sym, { ...pos, rawQty: pos.qty, symbol: sym, qty });
  }
  for (const sym of Object.keys(state.positions)) {
    if (!livePosMap.has(sym)) delete state.positions[sym];
  }
  for (const [sym, pos] of livePosMap.entries()) {
    const existing = state.positions[sym] ?? {};
    const avg = Number(pos.avg_cost ?? 0);
    const entryPrice = avg > 0 ? avg : (Number(existing.entryPrice) > 0 ? Number(existing.entryPrice) : Number(pos.mark_price ?? 0));
    const inst = instMap.get(sym);
    const rawStr = typeof pos.rawQty === 'string' ? pos.rawQty.trim() : '';
    const qtyText = rawStr !== '' && !/[eE]/.test(rawStr) && parseStrictFinite(rawStr) > 0
      ? rawStr
      : formatIncrementString(pos.qty, inst?.qtyIncrement ?? 0.00000001);
    state.positions[sym] = {
      symbol: sym,
      qty: Number(pos.qty),
      qtyText,
      entryPrice,
      peakPrice: Math.max(Number(existing.peakPrice) || 0, entryPrice),
      openedAtMs: Number(existing.openedAtMs ?? nowMs),
      deadlineTrimmed: Boolean(existing.deadlineTrimmed),
      rationale: existing.rationale ?? 'reconciled_from_venue',
    };
  }

  reconcilePendingCloses(state, livePosMap, ordersByClientId, nowMs, config);
  reconcilePendingOpens(state, livePosMap, ordersByClientId, nowMs, config);

  const tickers = await fetchKrakenSpotTickers({ apiBase: krakenBase });
  for (const [sym, tk] of tickers.entries()) {
    const prev = state.lastQuoteSnapshot[sym];
    if (prev && prev.bid === tk.bid && prev.ask === tk.ask) {
      tk.unchangedForMs = Math.max(0, nowMs - prev.changedAtMs);
    } else {
      state.lastQuoteSnapshot[sym] = { bid: tk.bid, ask: tk.ask, changedAtMs: nowMs };
      tk.unchangedForMs = 0;
    }
  }

  let totalGrossUsd = 0;
  const coinUsd = new Map();
  const pendingBuyQty = new Map();
  const pendingSellQty = new Map();
  // Seed pendingSymbols with both pendingCloses and pendingOpens to survive API eventual-consistency lag / timeouts.
  const pendingSymbols = new Set([...Object.keys(state.pendingCloses), ...Object.keys(state.pendingOpens)]);

  for (const p of pendingOrders) {
    pendingSymbols.add(p.symbol);
    if (p.side === 'buy') pendingBuyQty.set(p.symbol, (pendingBuyQty.get(p.symbol) ?? 0) + p.remainingQty);
    else if (p.side === 'sell') pendingSellQty.set(p.symbol, (pendingSellQty.get(p.symbol) ?? 0) + p.remainingQty);
    else exposureIncomplete = true;
  }

  const allSyms = new Set([...livePosMap.keys(), ...pendingBuyQty.keys(), ...pendingSellQty.keys()]);
  let reservedBuyUsd = 0;
  for (const [sym, meta] of Object.entries(state.pendingOpens)) {
    const est = Number(meta?.orderUsd ?? 0);
    if (est > 0 && !livePosMap.has(sym) && !pendingBuyQty.has(sym)) {
      reservedBuyUsd += est;
      totalGrossUsd += est;
    }
  }
  const availableCashUsd = Math.max(0, cashUsd - reservedBuyUsd);
  for (const sym of allSyms) {
    const pos = livePosMap.get(sym);
    const posQty = pos ? Number(pos.qty) : 0;
    const buyQ = pendingBuyQty.get(sym) ?? 0;
    const worstQty = Math.max(posQty, posQty + buyQ);
    const tk = tickers.get(sym);
    const spot = tk?.mid ?? Number(pos?.mark_price ?? 0);
    let usd = spot > 0 ? worstQty * spot : NaN;
    if (!Number.isFinite(usd) && pos && worstQty <= posQty + 1e-9) {
      const mv = Math.abs(Number(pos.market_value ?? 0));
      if (Number.isFinite(mv) && mv > 0) usd = mv;
    }
    if (!Number.isFinite(usd)) {
      exposureIncomplete = true;
      continue;
    }
    coinUsd.set(sym, usd);
    totalGrossUsd += usd;
  }

  let breaker = updateDailyBreaker(state, equityUsd, nowMs, config);
  const windowEnded = nowMs >= Date.parse(RACE_WINDOW_END_ISO);
  const bootstrapMode = state.windowFills < config.minTargetFills;

  const signals = new Map();
  for (const spec of CRYPTO_UNIVERSE) {
    try {
      const c4h = await fetchKrakenOhlc({
        apiBase: krakenBase,
        pair: spec.pair,
        intervalMin: 240,
        nowMs,
        cacheTtlMs: config.ohlcCacheTtl4hMs,
        maxBarAgeMs: config.maxOhlcAgeMs,
      });
      signals.set(spec.symbol, evaluateSpotSignal({ candles4h: c4h, config, bootstrapMode }));
    } catch (err) {
      logEvent('warn', 'ohlc_failed', { symbol: spec.symbol, error: String(err?.message ?? err) });
    }
  }

  // 1. Exits first (net of pending sells; updates trailing peakPrice continuously).
  let ordersSentThisTick = 0;
  for (const [sym, pos] of Object.entries(state.positions)) {
    const sellPending = pendingSellQty.get(sym) ?? 0;
    const sellableQty = Math.max(0, pos.qty - sellPending);
    if (!(sellableQty > 0)) continue;
    const tk = tickers.get(sym);
    if (!tk) continue;
    const sig = signals.get(sym) ?? { action: 'flat' };
    const exitDec = evaluateSpotExit({
      position: { ...pos, qty: sellableQty },
      markBid: tk.bid,
      highMark: tk.bid,
      equityUsd,
      signalAction: sig.action,
      config,
      bootstrapMode,
      nowMs,
      windowFills: state.windowFills,
    });
    pos.peakPrice = exitDec.nextPeak;
    if (!exitDec.shouldClose || pendingSymbols.has(sym)) continue;
    if (exitDec.isDeadlineTrim && nowMs < (state.coinCooldownUntil[sym] ?? 0)) continue;

    const inst = instMap.get(sym);
    const step = inst?.qtyIncrement ?? 0.00000001;
    const isPartial = exitDec.trimQtyFrac > 0 && exitDec.trimQtyFrac < 1;
    const orderQty = isPartial ? roundQtyToIncrement(sellableQty * exitDec.trimQtyFrac, step) : sellableQty;
    if (isPartial && inst && !(orderQty >= inst.minQty)) continue;

    const check = checkSpotOrderRisk({
      symbol: sym,
      assetClass: ASSET_CLASS,
      side: 'sell',
      qty: orderQty,
      spot: tk.mid,
      heldQty: sellableQty,
      equityUsd,
      cashUsd,
      nowMs: Date.now(),
      config,
    });
    if (!check.allowed) {
      logEvent('info', 'exit_blocked', { symbol: sym, reason: check.reason });
      continue;
    }

    const res = await submitSpotOrder({
      baseUrl,
      apiKey,
      state,
      statePath,
      commit8,
      symbol: sym,
      side: 'sell',
      qty: orderQty,
      qtyTextOverride: (!isPartial && sellPending === 0) ? pos.qtyText : null,
      maxQty: sellableQty,
      qtyIncrement: step,
      reason: exitDec.reason,
      dryRun,
      nowMs: Date.now(),
      metadata: { mark_bid: tk.bid },
    });
    if (res.dryRun || res.submitted || res.ambiguous) {
      ordersSentThisTick += 1;
      pendingSymbols.add(sym);
      if (!res.dryRun) {
        if (exitDec.isDeadlineTrim) pos.deadlineTrimmed = true;
        state.pendingCloses[sym] = {
          clientOrderId: res.clientOrderId,
          entryPrice: pos.entryPrice,
          isStop: exitDec.isStop,
          cooldownMs: exitDec.isDeadlineTrim
            ? (config.deadlineTrimCooldownMs ?? config.bootCooldownMs)
            : (bootstrapMode ? config.bootCooldownMs : config.coinCooldownMs),
          createdAtMs: Date.now(),
          ambiguous: Boolean(res.ambiguous),
        };
        saveState(statePath, state);
      }
    }
  }

  breaker = updateDailyBreaker(state, equityUsd, Date.now(), config);

  // 2. Long-only cash spot entries (at most 1 per tick).
  let effectiveOpenCoins = new Set([...livePosMap.keys(), ...pendingSymbols]).size;
  if (!windowEnded && !state.dailyHalted && state.outOfClassFills === 0 && !exposureIncomplete) {
    for (const spec of CRYPTO_UNIVERSE) {
      if (ordersSentThisTick >= 1) break;
      if (!dryRun && state.lastOrderAtMs > 0 && Date.now() - state.lastOrderAtMs < config.minOrderIntervalMs) break;
      if (livePosMap.has(spec.symbol) || pendingSymbols.has(spec.symbol)) continue;
      if (effectiveOpenCoins >= config.maxOpenCoins) break;

      const inst = instMap.get(spec.symbol);
      if (!inst || !inst.tradable) continue;
      const sig = signals.get(spec.symbol);
      const tk = tickers.get(spec.symbol);
      if (!sig || sig.action !== 'buy' || !tk) continue;

      const targetUsd = Math.min(
        computeVolTargetOrderUsd({ equityUsd, vol4h: sig.vol4h, config, bootstrapMode }),
        equityUsd * config.maxCoinFrac,
        Math.max(0, equityUsd * config.maxGrossFrac - totalGrossUsd),
        availableCashUsd,
      );
      const qty = roundQtyToIncrement(targetUsd / tk.ask, inst.qtyIncrement);
      if (!(qty >= inst.minQty)) continue;

      const quoteAgeMs = Number.isFinite(tk.clockSkewMs)
        ? (tk.clockSkewMs < -60_000 ? tk.clockSkewMs : Math.max(tk.clockSkewMs, tk.unchangedForMs ?? 0))
        : Infinity;
      const check = checkSpotOrderRisk({
        symbol: spec.symbol,
        assetClass: ASSET_CLASS,
        side: 'buy',
        qty,
        spot: tk.ask,
        equityUsd,
        cashUsd: availableCashUsd,
        existingCoinUsd: coinUsd.get(spec.symbol) ?? 0,
        totalGrossUsd,
        exposureIncomplete,
        openCoinsCount: effectiveOpenCoins,
        spreadPct: tk.spreadPct,
        quoteAgeMs,
        dailyHalted: state.dailyHalted,
        outOfClassFills: state.outOfClassFills,
        globalCooldownUntilMs: state.globalCooldownUntilMs,
        coinCooldownUntilMs: state.coinCooldownUntil[spec.symbol] ?? 0,
        windowEnded,
        nowMs: Date.now(),
        config,
      });
      if (!check.allowed) {
        logEvent('info', 'entry_blocked', { symbol: spec.symbol, reason: check.reason });
        continue;
      }

      const res = await submitSpotOrder({
        baseUrl,
        apiKey,
        state,
        statePath,
        commit8,
        symbol: spec.symbol,
        side: 'buy',
        qty,
        qtyIncrement: inst.qtyIncrement,
        reason: `${sig.rationale}:${check.reason}`,
        dryRun,
        nowMs: Date.now(),
        metadata: { order_usd: Number(check.orderUsd.toFixed(2)), spread_bps: Number((tk.spreadPct * 10000).toFixed(2)), ask: tk.ask },
      });
      if (res.dryRun || res.submitted || res.ambiguous) {
        ordersSentThisTick += 1;
        effectiveOpenCoins += 1;
        totalGrossUsd += check.orderUsd;
        pendingSymbols.add(spec.symbol);
        if (!res.dryRun && res.ambiguous) {
          state.pendingOpens[spec.symbol] = {
            clientOrderId: res.clientOrderId,
            orderUsd: check.orderUsd,
            createdAtMs: Date.now(),
            ambiguous: true,
          };
          saveState(statePath, state);
        }
      }
    }
  }

  const hb = {
    timestamp: new Date().toISOString(),
    durationMs: Date.now() - fetchStartMs,
    tick: tickCount,
    status: 'ok',
    dryRun,
    commit8,
    equityUsd: Number(equityUsd.toFixed(2)),
    cashUsd: Number(cashUsd.toFixed(2)),
    dayStartEquityUsd: Number(state.dayStartEquityUsd.toFixed(2)),
    dailyReturnPct: Number((breaker.dayRet * 100).toFixed(4)),
    dailyHalted: state.dailyHalted,
    consecutiveLosses: state.consecutiveLosses,
    globalCooldownActive: Date.now() < (state.globalCooldownUntilMs || 0),
    exposureIncomplete,
    outOfClassFills: state.outOfClassFills,
    outOfUniverseCryptoFills: state.outOfUniverseCryptoFills,
    bootstrapMode,
    windowEnded,
    openCoins: livePosMap.size,
    pendingOrdersCount: pendingOrders.length,
    totalGrossUsd: Number(totalGrossUsd.toFixed(2)),
    grossExposureFrac: Number((totalGrossUsd / equityUsd).toFixed(4)),
    orderCounter: state.orderCounter,
    windowFills: state.windowFills,
    taggedAccepted: state.taggedAccepted,
    totalAccepted: state.totalAccepted,
    signals: Object.fromEntries([...signals.entries()].map(([k, v]) => [k, { a: v.action, r: v.rationale }])),
  };
  writeHeartbeat(heartbeatPath, hb);
  if (!dryRun) saveState(statePath, state);
  logEvent('info', 'tick_complete', hb);
  return hb;
}

async function main() {
  const baseUrl = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || API_BASE_DEFAULT).trim();
  const krakenBase = (process.env.KRAKEN_API_URL || KRAKEN_API_DEFAULT).trim();
  const apiKey = requiredEnv('CT_API_KEY');
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!COMMIT8_RE.test(commit8)) throw new Error(`RACE_COMMIT8 must be 8 hex chars: ${commit8}`);

  const statePath = resolve(process.env.STATE_PATH || './state/bot-state.json');
  const heartbeatPath = resolve(process.env.HEARTBEAT_PATH || './state/heartbeat.json');
  const lockPath = resolve(process.env.LOCK_PATH || './state/bot.lock');
  const rawPoll = Number(process.env.POLL_INTERVAL_SEC);
  const pollSec = Number.isFinite(rawPoll) && rawPoll > 0 ? Math.max(15, rawPoll) : DEFAULT_CONFIG.pollIntervalSec;
  const dryRun = process.env.DRY_RUN === '1';
  const once = process.env.ONCE === '1';

  const releaseLock = acquireLock(lockPath);
  let shuttingDown = false;
  let wakeup = null;
  const onSig = () => { shuttingDown = true; if (wakeup) wakeup(); };
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);
  process.on('exit', () => releaseLock());

  const state = loadState(statePath, commit8);
  let tickCount = 0;
  let backoffSec = 0;
  while (!shuttingDown) {
    tickCount += 1;
    try {
      await runTick({ baseUrl, apiKey, krakenBase, commit8, state, statePath, heartbeatPath, config: DEFAULT_CONFIG, dryRun, tickCount });
      backoffSec = 0;
    } catch (err) {
      backoffSec = backoffSec === 0 ? 30 : Math.min(300, backoffSec * 2);
      logEvent('error', 'tick_error', { tick: tickCount, backoffSec, error: String(err?.message ?? err) });
      try {
        writeHeartbeat(heartbeatPath, { timestamp: new Date().toISOString(), tick: tickCount, status: 'error', commit8, error: String(err?.message ?? err).slice(0, 200) });
      } catch { /* ignore */ }
    }
    if (once || shuttingDown) break;
    await new Promise((res) => {
      const t = setTimeout(res, (backoffSec > 0 ? backoffSec : pollSec) * 1000);
      wakeup = () => { clearTimeout(t); res(); };
    });
    wakeup = null;
  }
  releaseLock();
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(String(err?.message ?? err)); process.exit(1); });
}
