import { CRYPTO_UNIVERSE, KRAKEN_API_DEFAULT } from './config.mjs';

const SPOT_ALLOWLIST = new Set(CRYPTO_UNIVERSE.map((c) => c.symbol));
const ohlcCache = new Map();

export function normalizeSymbol(symbol) {
  return typeof symbol === 'string' ? symbol.trim().toUpperCase() : '';
}

export function isAllowedSpotSymbol(symbol) {
  return SPOT_ALLOWLIST.has(normalizeSymbol(symbol));
}

export function getCoinConfig(symbol) {
  const norm = normalizeSymbol(symbol);
  return CRYPTO_UNIVERSE.find((c) => c.symbol === norm) ?? null;
}

export function clearOhlcCache() {
  ohlcCache.clear();
}

export async function fetchKrakenOhlc({
  apiBase = KRAKEN_API_DEFAULT,
  pair,
  intervalMin,
  nowMs = Date.now(),
  cacheTtlMs = 0,
  maxBarAgeMs = 0,
}) {
  const base = apiBase.replace(/\/+$/, '');
  const key = `${base}:${pair}:${intervalMin}`;
  if (cacheTtlMs > 0) {
    const hit = ohlcCache.get(key);
    if (hit && nowMs - hit.fetchedAtMs < cacheTtlMs) return hit.data;
  }
  const url = `${base}/OHLC?pair=${encodeURIComponent(pair)}&interval=${intervalMin}`;
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Kraken OHLC HTTP ${res.status} for ${pair}`);
  const doc = await res.json();
  if (Array.isArray(doc?.error) && doc.error.length > 0) {
    throw new Error(`Kraken OHLC error for ${pair}: ${doc.error.join(',')}`);
  }
  const result = doc?.result ?? {};
  const dataKey = Object.keys(result).find((k) => k !== 'last');
  if (!dataKey || !Array.isArray(result[dataKey])) {
    throw new Error(`Malformed Kraken OHLC for ${pair}`);
  }
  const barMs = intervalMin * 60 * 1000;
  const dedup = new Map();
  for (const row of result[dataKey]) {
    if (!Array.isArray(row) || row.length < 5) continue;
    const openMs = Number(row[0]) * 1000;
    const closeMs = openMs + barMs;
    const open = Number(row[1]);
    const high = Number(row[2]);
    const low = Number(row[3]);
    const close = Number(row[4]);
    if (
      !Number.isFinite(openMs) || openMs <= 0 ||
      !(open > 0) || !(high > 0) || !(low > 0) || !(close > 0) ||
      high < Math.max(open, close) || low > Math.min(open, close) || high < low ||
      closeMs > nowMs
    ) continue;
    dedup.set(openMs, { openMs, closeMs, open, high, low, close });
  }
  const candles = [...dedup.values()].sort((a, b) => a.openMs - b.openMs);
  if (maxBarAgeMs > 0 && candles.length > 0 && nowMs - candles.at(-1).closeMs > maxBarAgeMs) {
    throw new Error(`Stale Kraken OHLC for ${pair} (${intervalMin}m)`);
  }
  if (cacheTtlMs > 0) ohlcCache.set(key, { fetchedAtMs: nowMs, data: candles });
  return candles;
}

function parseTicker(spec, entry, serverMs, receiptMs) {
  const ask = Number(entry?.a?.[0]);
  const bid = Number(entry?.b?.[0]);
  const last = Number(entry?.c?.[0]);
  if (!(bid > 0) || !(ask >= bid)) return null;
  const mid = (bid + ask) / 2;
  const spreadPct = mid > 0 ? (ask - bid) / mid : Infinity;
  const clockSkewMs = Number.isFinite(serverMs) && serverMs > 0 ? receiptMs - serverMs : NaN;
  return {
    symbol: spec.symbol,
    bid,
    ask,
    mid,
    last: last > 0 ? last : mid,
    spreadPct,
    clockSkewMs,
    fetchedAtMs: receiptMs,
  };
}

async function fetchSingleTicker(base, spec) {
  try {
    const res = await fetch(`${base}/Ticker?pair=${encodeURIComponent(spec.pair)}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    const receiptMs = Date.now();
    if (!res.ok) return null;
    const doc = await res.json();
    if (Array.isArray(doc?.error) && doc.error.length > 0) return null;
    const result = doc?.result ?? {};
    const key = result[spec.krakenKey] ? spec.krakenKey : Object.keys(result)[0];
    const dateHdr = res.headers.get('date');
    const serverMs = dateHdr ? Date.parse(dateHdr) : NaN;
    return key ? parseTicker(spec, result[key], serverMs, receiptMs) : null;
  } catch {
    return null;
  }
}

export async function fetchKrakenSpotTickers({ apiBase = KRAKEN_API_DEFAULT }) {
  const base = apiBase.replace(/\/+$/, '');
  const out = new Map();
  const pairs = CRYPTO_UNIVERSE.map((c) => c.pair);
  try {
    const res = await fetch(`${base}/Ticker?pair=${encodeURIComponent(pairs.join(','))}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    const receiptMs = Date.now();
    if (!res.ok) throw new Error(`Kraken Ticker HTTP ${res.status}`);
    const doc = await res.json();
    if (Array.isArray(doc?.error) && doc.error.length > 0) {
      throw new Error(`Kraken Ticker error: ${doc.error.join(',')}`);
    }
    const result = doc?.result ?? {};
    const dateHdr = res.headers.get('date');
    const serverMs = dateHdr ? Date.parse(dateHdr) : NaN;
    for (const spec of CRYPTO_UNIVERSE) {
      const entry = result[spec.krakenKey] ?? result[spec.pair];
      const parsed = entry ? parseTicker(spec, entry, serverMs, receiptMs) : null;
      if (parsed) out.set(spec.symbol, parsed);
    }
  } catch {
    // Fallback below fetches all missing pairs individually.
  }

  for (const spec of CRYPTO_UNIVERSE) {
    if (out.has(spec.symbol)) continue;
    const parsed = await fetchSingleTicker(base, spec);
    if (parsed) out.set(spec.symbol, parsed);
  }
  return out;
}

export function roundQtyToIncrement(qty, step) {
  const s = Number(step);
  if (!(qty > 0) || !(s > 0)) return 0;
  const dec = Math.max(0, Math.min(8, (s.toFixed(10).replace(/0+$/, '').split('.')[1] ?? '').length));
  const floored = Math.floor((qty + 1e-12) / s) * s;
  return Number(Math.max(0, floored).toFixed(dec));
}

export function formatIncrementString(value, step) {
  const s = Number(step);
  const dec = s > 0 ? Math.max(0, Math.min(8, (s.toFixed(10).replace(/0+$/, '').split('.')[1] ?? '').length)) : 8;
  return Number(value).toFixed(dec);
}
