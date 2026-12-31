import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { simulateCrypto } from '../src/backtest.mjs';
import { computeCryptoBindNonce } from '../src/bind.mjs';
import { fetchAllVenueItems, runTick } from '../src/bot.mjs';
import { DEFAULT_CONFIG } from '../src/config.mjs';
import { clearOhlcCache, fetchKrakenOhlc, fetchKrakenSpotTickers, isAllowedSpotSymbol } from '../src/market-data.mjs';
import { checkSpotOrderRisk, recordClosedTradeOutcome, updateDailyBreaker } from '../src/risk.mjs';
import { acquireLock, allocateClientOrderId, createInitialState, loadState, reconcileOrdersFromHistory, saveState } from '../src/state.mjs';
import { calcMppm, evaluateSpotExit, evaluateSpotSignal } from '../src/strategy.mjs';

function makeBars(count, startPx, stepPct, startMs = Date.parse('2026-12-01T00:00:00Z'), intervalMs = 3600_000) {
  const out = [];
  let px = startPx;
  for (let i = 0; i < count; i += 1) {
    const wobble = i % 2 === 0 ? 1.003 : 0.998;
    const open = px;
    const close = px * (1 + stepPct) * wobble;
    out.push({
      openMs: startMs + i * intervalMs,
      closeMs: startMs + (i + 1) * intervalMs,
      open,
      high: Math.max(open, close) * 1.002,
      low: Math.min(open, close) * 0.998,
      close,
    });
    px = close;
  }
  return out;
}

describe('bind nonce, tags, locks, and reconciliation', () => {
  it('computes deterministic golden 44-char mf1 nonce matching SHA-256 base32 formula', async () => {
    const { createHash } = await import('node:crypto');
    const slug = 'predicted-crypto-week-02';
    const acct = '11111111-2222-3333-4444-555555555555';
    const agent = 'agt_example123';
    const digest = createHash('sha256').update(`makefun predicted bind v1\n${slug}\n${acct}\n${agent}`).digest();
    const alpha = 'abcdefghijklmnopqrstuvwxyz234567';
    let bits = 0; let val = 0; let b32 = '';
    for (const byte of digest) { val = (val << 8) | byte; bits += 8; while (bits >= 5) { bits -= 5; b32 += alpha[(val >>> bits) & 31]; } }
    const expected = `mf1:${b32.slice(0, 40)}`;
    assert.equal(computeCryptoBindNonce(slug, acct, agent), expected);
    assert.equal(computeCryptoBindNonce(slug, acct, agent).length, 44);
  });

  it('persists monotonic counter, rejects array-corrupted state, tracks outOfClass/outOfUniverse/notional/NaN orders', () => {
    const dir = mkdtempSync(join(tmpdir(), 'crypto-state-'));
    try {
      const sp = join(dir, 'state.json');
      const s = createInitialState('1a2b3c4d');
      assert.equal(allocateClientOrderId(s, '1a2b3c4d', sp), 'mf1.1a2b3c4d.1');
      const reloaded = loadState(sp, '1a2b3c4d');
      assert.equal(allocateClientOrderId(reloaded, '1a2b3c4d', sp), 'mf1.1a2b3c4d.2');

      writeFileSync(sp, JSON.stringify({ positions: [], pendingCloses: [], pendingOpens: [], coinCooldownUntil: [], globalCooldownUntilMs: 'bad' }));
      const clean = loadState(sp, '1a2b3c4d');
      assert.equal(Array.isArray(clean.positions), false);
      assert.equal(Array.isArray(clean.pendingOpens), false);
      assert.equal(clean.globalCooldownUntilMs, 0);

      const { pendingOrders, hasUntrackedOrders } = reconcileOrdersFromHistory(reloaded, [
        { id: '1', client_order_id: 'mf1:abc', asset_class: 'crypto', symbol: 'BTC-USD', qty: '0.0001', filled_qty: '0', status: 'accepted', accepted_at: '2026-12-29T00:00:00Z' },
        { id: 'b', client_order_id: 'mf1:bad', asset_class: 'fx', symbol: 'EUR-USD.KRAKEN', qty: '100', filled_qty: '10', status: 'filled', accepted_at: '2026-12-29T00:00:00Z' },
        { id: '2', client_order_id: 'mf1.1a2b3c4d.7', asset_class: 'crypto', symbol: 'btc-usd', qty: '0.05', filled_qty: '0.05', status: 'filled', accepted_at: '2026-12-29T01:00:00Z' },
        { id: '3', client_order_id: 'mf1.1a2b3c4d.8', asset_class: 'crypto', symbol: 'DOGE-USD', qty: '10', filled_qty: '10', status: 'filled', accepted_at: '2026-12-29T02:00:00Z' },
        { id: '4', client_order_id: 'mf1.1a2b3c4d.9', asset_class: 'crypto', symbol: 'ETH-USD', qty: '0.5', filled_qty: '0.1', status: 'partially_filled', side: 'buy', accepted_at: '2026-12-29T03:00:00Z' },
        { id: '5', client_order_id: 'mf1.1a2b3c4d.10', asset_class: 'crypto', symbol: 'SOL-USD', qty: '0', notional: '1000', filled_qty: '0', status: 'accepted', side: 'buy', accepted_at: '2026-12-29T04:00:00Z' },
      ]);
      assert.equal(reloaded.orderCounter, 10);
      assert.equal(reloaded.windowFills, 2);
      assert.equal(reloaded.outOfClassFills, 1);
      assert.equal(reloaded.outOfUniverseCryptoFills, 1);
      assert.equal(pendingOrders.length, 1);
      assert.equal(pendingOrders[0].symbol, 'ETH-USD');
      assert.equal(hasUntrackedOrders, true);

      const nanCheck = reconcileOrdersFromHistory(createInitialState('1a2b3c4d'), [
        { id: 'n1', client_order_id: 'mf1.1a2b3c4d.1', asset_class: 'crypto', symbol: 'BTC-USD', qty: 'abc', filled_qty: '0', status: 'accepted' },
      ]);
      assert.equal(nanCheck.hasUntrackedOrders, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cleans dead-PID lockfile atomically', () => {
    const dir = mkdtempSync(join(tmpdir(), 'crypto-lock-'));
    try {
      const lp = join(dir, 'bot.lock');
      writeFileSync(lp, '999999\n');
      const release = acquireLock(lp);
      assert.equal(existsSync(lp), true);
      release();
      assert.equal(existsSync(lp), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('crypto purity, risk caps, 4h strategy, and backtest invariants', () => {
  it('enforces spot allowlist, long-only sells, NaN cooldowns, spread, open-coins, minOrder, and caps', () => {
    assert.equal(isAllowedSpotSymbol('BTC-USD'), true);
    assert.equal(isAllowedSpotSymbol('BTC-PERP.HYPERLIQUID'), false);
    const base = { symbol: 'BTC-USD', assetClass: 'crypto', side: 'buy', qty: 0.04, spot: 50_000, equityUsd: 100_000, cashUsd: 100_000, nowMs: 10_000, config: DEFAULT_CONFIG };
    assert.equal(checkSpotOrderRisk(base).allowed, true);
    assert.equal(checkSpotOrderRisk({ ...base, side: 'sell', heldQty: 0 }).allowed, false);
    assert.equal(checkSpotOrderRisk({ ...base, side: 'sell', heldQty: 0.02, qty: 0.04 }).reason, 'short_forbidden_exceeds_held');
    assert.equal(checkSpotOrderRisk({ ...base, side: 'sell', heldQty: 0.04, quoteAgeMs: 999_999, dailyHalted: true }).allowed, true);
    assert.equal(checkSpotOrderRisk({ ...base, windowEnded: true }).reason, 'window_ended');
    assert.equal(checkSpotOrderRisk({ ...base, globalCooldownUntilMs: NaN }).reason, 'invalid_global_cooldown');
    assert.equal(checkSpotOrderRisk({ ...base, coinCooldownUntilMs: NaN }).reason, 'invalid_coin_cooldown');
    assert.equal(checkSpotOrderRisk({ ...base, spreadPct: 0.01 }).allowed, false);
    assert.equal(checkSpotOrderRisk({ ...base, openCoinsCount: DEFAULT_CONFIG.maxOpenCoins }).reason, 'max_open_coins');
    assert.equal(checkSpotOrderRisk({ ...base, qty: 0.0005 }).reason, 'below_min_order_usd');
    assert.equal(checkSpotOrderRisk({ ...base, existingCoinUsd: 4_000 }).reason, 'coin_cap_exceeded');
    assert.equal(checkSpotOrderRisk({ ...base, totalGrossUsd: 17_000 }).reason, 'gross_cap_exceeded');
    assert.equal(checkSpotOrderRisk({ ...base, cashUsd: 1_000 }).reason, 'exceeds_cash_no_leverage');
    assert.equal(checkSpotOrderRisk({ ...base, exposureIncomplete: true }).allowed, false);
    assert.equal(checkSpotOrderRisk({ ...base, outOfClassFills: 1 }).allowed, false);
  });

  it('evaluates 4h macro-filtered signal, standard TP/trail/SL vs bootstrap TP/SL, deadline trim, daily halt, 3-loss cooldown, and MPPM (365)', () => {
    const c4h = makeBars(70, 45_000, 0.010, Date.parse('2026-12-01T00:00:00Z'), 14400_000);
    const sig = evaluateSpotSignal({ candles4h: c4h, config: DEFAULT_CONFIG, bootstrapMode: false });
    assert.equal(sig.action, 'buy');
    // Dead-cat bounce below EMA(60) macro filter must stay flat in standard mode, allowed only in bootstrap.
    const downThenBounce = [
      ...makeBars(55, 80_000, -0.012, Date.parse('2026-11-20T00:00:00Z'), 14400_000),
      ...makeBars(15, 42_000, 0.008, Date.parse('2026-11-29T04:00:00Z'), 14400_000),
    ];
    assert.equal(evaluateSpotSignal({ candles4h: downThenBounce, config: DEFAULT_CONFIG, bootstrapMode: false }).action, 'flat');
    assert.equal(evaluateSpotSignal({ candles4h: downThenBounce, config: DEFAULT_CONFIG, bootstrapMode: true }).action, 'buy');

    assert.equal(evaluateSpotExit({ position: { entryPrice: 100, qty: 10, peakPrice: 100 }, markBid: 97, highMark: 97, equityUsd: 100_000, signalAction: 'flat', config: DEFAULT_CONFIG, bootstrapMode: false }).isStop, true);
    assert.equal(evaluateSpotExit({ position: { entryPrice: 100, qty: 10, peakPrice: 100 }, markBid: 98.5, highMark: 98.5, equityUsd: 100_000, signalAction: 'flat', config: DEFAULT_CONFIG, bootstrapMode: false }).shouldClose, false);
    assert.equal(evaluateSpotExit({ position: { entryPrice: 100, qty: 10, peakPrice: 100 }, markBid: 104.8, highMark: 104.8, equityUsd: 100_000, signalAction: 'flat', config: DEFAULT_CONFIG, bootstrapMode: false }).reason, 'tp_price(+4.80%)');
    assert.equal(evaluateSpotExit({ position: { entryPrice: 100, qty: 10, peakPrice: 102.5 }, markBid: 101.2, highMark: 101.2, equityUsd: 100_000, signalAction: 'flat', config: DEFAULT_CONFIG, bootstrapMode: false }).shouldClose, true);
    assert.equal(evaluateSpotExit({ position: { entryPrice: 100, qty: 10, peakPrice: 100 }, markBid: 102.0, highMark: 102.0, equityUsd: 100_000, signalAction: 'flat', config: DEFAULT_CONFIG, bootstrapMode: true }).reason, 'boot_tp(+2.00%)');
    assert.equal(evaluateSpotExit({ position: { entryPrice: 100, qty: 10, peakPrice: 100 }, markBid: 98.0, highMark: 98.0, equityUsd: 100_000, signalAction: 'flat', config: DEFAULT_CONFIG, bootstrapMode: true }).isStop, true);
    const trim = evaluateSpotExit({ position: { entryPrice: 100, qty: 10, peakPrice: 100 }, markBid: 100.5, highMark: 100.5, equityUsd: 100_000, signalAction: 'flat', config: DEFAULT_CONFIG, bootstrapMode: true, nowMs: Date.parse('2027-01-03T13:00:00Z'), windowFills: 4 });
    assert.equal(trim.isDeadlineTrim, true);
    assert.equal(trim.trimQtyFrac, 0.5);

    const st = createInitialState('1a2b3c4d');
    const t0 = Date.parse('2026-12-29T12:00:00Z');
    updateDailyBreaker(st, 100_000, t0, DEFAULT_CONFIG);
    assert.equal(updateDailyBreaker(st, 98_500, t0 + 1000, DEFAULT_CONFIG).dailyHalted, true);
    recordClosedTradeOutcome(st, -50, t0, DEFAULT_CONFIG);
    recordClosedTradeOutcome(st, -50, t0, DEFAULT_CONFIG);
    recordClosedTradeOutcome(st, -50, t0, DEFAULT_CONFIG);
    assert.equal(st.globalCooldownUntilMs, t0 + DEFAULT_CONFIG.globalLossCooldownMs);
    assert.equal(calcMppm([-1], { gamma: 10, periodsPerYear: 365 }), -100);
  });

  it('excludes 120-bar 4h warmup from activeDays and single-counts friction linearly', () => {
    const start = Date.parse('2026-09-01T00:00:00Z');
    const bars4h = makeBars(260, 45_000, 0.004, start, 14400_000);
    const data = [{ spec: { symbol: 'BTC-USD', pair: 'XBTUSD', krakenKey: 'XXBTZUSD' }, bars4h }];
    const r10 = simulateCrypto({ data, startMs: start, endMs: bars4h.at(-1).closeMs, config: DEFAULT_CONFIG, oneWayCostBps: 10 });
    const r20 = simulateCrypto({ data, startMs: start, endMs: bars4h.at(-1).closeMs, config: DEFAULT_CONFIG, oneWayCostBps: 20 });
    assert.ok(r10.activeDays > 15 && r10.activeDays <= 26);
    assert.ok(r10.fills > 0 && Math.abs(r20.totalCostsUsd / r10.totalCostsUsd - 2) < 0.05);
  });
});

describe('mocked-fetch integration: pagination, market data, and runTick guards', () => {
  it('paginates multi-page venue lists, validates OHLC bars, and falls back per-pair on tickers', async () => {
    const origFetch = globalThis.fetch;
    try {
      clearOhlcCache();
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.includes('/v1/test')) {
          if (u.includes('cursor=p2')) return new Response(JSON.stringify({ items: [{ id: 'b' }], has_more: false }));
          return new Response(JSON.stringify({ items: [{ id: 'a' }], has_more: true, next_cursor: 'p2' }));
        }
        if (u.includes('/OHLC')) {
          const base = 1_767_000_000;
          return new Response(JSON.stringify({
            error: [],
            result: {
              XXBTZUSD: [
                [base, '100', '90', '80', '95'], // invalid high < open
                [base + 3600, '100', '105', '99', '102'],
                [base + 3600, '100', '106', '99', '103'], // duplicate openMs
                [base + 7200, '103', '107', '101', '104'], // unclosed if nowMs < base+10800
              ],
            },
          }));
        }
        if (u.includes('/Ticker?pair=XBTUSD%2C')) {
          return new Response(JSON.stringify({ error: [], result: { XXBTZUSD: { a: ['50001'], b: ['49999'], c: ['50000'] } } }), {
            headers: { date: new Date().toUTCString() },
          });
        }
        if (u.includes('/Ticker?pair=')) {
          return new Response(JSON.stringify({ error: [], result: { P: { a: ['101'], b: ['99'], c: ['100'] } } }), {
            headers: { date: new Date().toUTCString() },
          });
        }
        return new Response('not found', { status: 404 });
      };

      const paged = await fetchAllVenueItems('https://mock', 'k', '/v1/test?limit=1');
      assert.deepEqual(paged.map((x) => x.id), ['a', 'b']);

      const bars = await fetchKrakenOhlc({ apiBase: 'https://mock', pair: 'XBTUSD', intervalMin: 60, nowMs: (1_767_000_000 + 8000) * 1000 });
      assert.equal(bars.length, 1);
      assert.equal(bars[0].close, 103);

      const tickers = await fetchKrakenSpotTickers({ apiBase: 'https://mock' });
      assert.equal(tickers.size, 5);
      assert.ok(tickers.get('BTC-USD').mid === 50000 && tickers.get('ETH-USD').mid === 100);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('records ambiguous POST close timeout in pendingCloses, avoids duplicate sell, fails closed on "" qty, and skips state save on DRY_RUN', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crypto-tick-'));
    const origFetch = globalThis.fetch;
    let postCount = 0;
    try {
      clearOhlcCache();
      const sp = join(dir, 'state.json');
      const hb = join(dir, 'hb.json');
      const st = createInitialState('1a2b3c4d');
      st.positions['BTC-USD'] = { symbol: 'BTC-USD', qty: 0.05, qtyText: '0.05', entryPrice: 55_000, peakPrice: 55_000 };
      saveState(sp, st);
      const beforeText = readFileSync(sp, 'utf8');

      globalThis.fetch = async (url, init = {}) => {
        const u = String(url);
        if (u.includes('/v1/account')) return new Response(JSON.stringify({ equity: '100000', cash: '97000' }));
        if (u.includes('/v1/positions')) return new Response(JSON.stringify({ items: [{ symbol: 'BTC-USD', asset_class: 'crypto', qty: '0.05', avg_cost: '55000', mark_price: '50000' }], has_more: false }));
        if (u.includes('/v1/orders') && (!init.method || init.method === 'GET')) return new Response(JSON.stringify({ items: [], has_more: false }));
        if (u.includes('/v1/instruments')) return new Response(JSON.stringify({ items: [{ symbol: 'BTC-USD', asset_class: 'crypto', instrument_type: 'spot', tradable: true, min_qty: '0.0001', qty_increment: '0.0001' }], has_more: false }));
        if (u.includes('/Ticker')) return new Response(JSON.stringify({ error: [], result: { XXBTZUSD: { a: ['50001'], b: ['49999'], c: ['50000'] } } }), { headers: { date: new Date().toUTCString() } });
        if (u.includes('/OHLC')) return new Response(JSON.stringify({ error: [], result: { XXBTZUSD: [] } }));
        if (u.includes('/v1/orders') && init.method === 'POST') {
          postCount += 1;
          throw new Error('network timeout');
        }
        return new Response('err', { status: 404 });
      };

      // DRY_RUN must NOT overwrite state file.
      await runTick({ baseUrl: 'https://mock', apiKey: 'k', krakenBase: 'https://mock', commit8: '1a2b3c4d', state: createInitialState('1a2b3c4d'), statePath: sp, heartbeatPath: hb, dryRun: true });
      assert.equal(readFileSync(sp, 'utf8'), beforeText);

      // Live tick triggers SL exit -> ambiguous network error records pendingCloses -> second tick must NOT resend POST.
      const sentBodies = [];
      const prevFetch = globalThis.fetch;
      globalThis.fetch = async (url, init = {}) => {
        if (String(url).includes('/v1/orders') && init.method === 'POST') sentBodies.push(JSON.parse(init.body));
        return prevFetch(url, init);
      };
      await runTick({ baseUrl: 'https://mock', apiKey: 'k', krakenBase: 'https://mock', commit8: '1a2b3c4d', state: st, statePath: sp, heartbeatPath: hb, dryRun: false });
      assert.equal(postCount, 1);
      assert.equal(sentBodies[0].qty, '0.05'); // preserves raw venue string (never rounds up via toFixed)
      assert.ok(st.pendingCloses['BTC-USD']?.ambiguous === true);
      await runTick({ baseUrl: 'https://mock', apiKey: 'k', krakenBase: 'https://mock', commit8: '1a2b3c4d', state: st, statePath: sp, heartbeatPath: hb, dryRun: false });
      assert.equal(postCount, 1);

      // Corrupt missing createdAtMs must immediately expire stuck pendingCloses instead of looping forever.
      st.pendingCloses['BTC-USD'] = { clientOrderId: 'mf1.missing', entryPrice: 55_000, isStop: true, createdAtMs: 0 };
      globalThis.fetch = async (url, init = {}) => {
        const u = String(url);
        if (u.includes('/v1/orders') && init.method === 'POST') return new Response(JSON.stringify({ order: { id: 'o2', status: 'accepted', filled_qty: '0' } }));
        if (u.includes('/v1/account')) return new Response(JSON.stringify({ equity: '100000', cash: '97000' }));
        if (u.includes('/v1/positions')) return new Response(JSON.stringify({ items: [{ symbol: 'BTC-USD', asset_class: 'crypto', qty: '0.05', avg_cost: '55000', mark_price: '50000' }], has_more: false }));
        if (u.includes('/v1/orders')) return new Response(JSON.stringify({ items: [], has_more: false }));
        if (u.includes('/v1/instruments')) return new Response(JSON.stringify({ items: [{ symbol: 'BTC-USD', asset_class: 'crypto', instrument_type: 'spot', tradable: true, min_qty: '0.0001', qty_increment: '0.0001' }], has_more: false }));
        if (u.includes('/Ticker')) return new Response(JSON.stringify({ error: [], result: { XXBTZUSD: { a: ['50001'], b: ['49999'], c: ['50000'] } } }), { headers: { date: new Date().toUTCString() } });
        return new Response(JSON.stringify({ error: [], result: { XXBTZUSD: [] } }));
      };
      await runTick({ baseUrl: 'https://mock', apiKey: 'k', krakenBase: 'https://mock', commit8: '1a2b3c4d', state: st, statePath: sp, heartbeatPath: hb, dryRun: false });
      assert.equal(st.pendingCloses['BTC-USD']?.clientOrderId, 'mf1.1a2b3c4d.2');

      // Terminal status done_for_day must release pendingCloses cleanly so a new SL can be sent.
      st.pendingCloses['BTC-USD'] = { clientOrderId: 'mf1.old', entryPrice: 55_000, isStop: true, createdAtMs: Date.now() };
      globalThis.fetch = async (url, init = {}) => {
        const u = String(url);
        if (u.includes('/v1/orders') && init.method === 'POST') return new Response(JSON.stringify({ order: { id: 'o3', status: 'accepted', filled_qty: '0' } }));
        if (u.includes('/v1/account')) return new Response(JSON.stringify({ equity: '100000', cash: '97000' }));
        if (u.includes('/v1/positions')) return new Response(JSON.stringify({ items: [{ symbol: 'BTC-USD', asset_class: 'crypto', qty: '0.05', avg_cost: '55000', mark_price: '50000' }], has_more: false }));
        if (u.includes('/v1/orders')) return new Response(JSON.stringify({ items: [{ id: 'old', client_order_id: 'mf1.old', asset_class: 'crypto', symbol: 'BTC-USD', qty: '0.05', filled_qty: '0', status: 'done_for_day' }], has_more: false }));
        if (u.includes('/v1/instruments')) return new Response(JSON.stringify({ items: [{ symbol: 'BTC-USD', asset_class: 'crypto', instrument_type: 'spot', tradable: true, min_qty: '0.0001', qty_increment: '0.0001' }], has_more: false }));
        if (u.includes('/Ticker')) return new Response(JSON.stringify({ error: [], result: { XXBTZUSD: { a: ['50001'], b: ['49999'], c: ['50000'] } } }), { headers: { date: new Date().toUTCString() } });
        return new Response(JSON.stringify({ error: [], result: { XXBTZUSD: [] } }));
      };
      await runTick({ baseUrl: 'https://mock', apiKey: 'k', krakenBase: 'https://mock', commit8: '1a2b3c4d', state: st, statePath: sp, heartbeatPath: hb, dryRun: false });
      assert.equal(st.pendingCloses['BTC-USD']?.clientOrderId, 'mf1.1a2b3c4d.3');

      // Blank string pos.qty must set exposureIncomplete = true.
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.includes('/v1/account')) return new Response(JSON.stringify({ equity: '100000', cash: '100000' }));
        if (u.includes('/v1/positions')) return new Response(JSON.stringify({ items: [{ symbol: 'BTC-USD', asset_class: 'crypto', qty: '' }], has_more: false }));
        if (u.includes('/v1/orders')) return new Response(JSON.stringify({ items: [], has_more: false }));
        if (u.includes('/v1/instruments')) return new Response(JSON.stringify({ items: [], has_more: false }));
        if (u.includes('/Ticker')) return new Response(JSON.stringify({ error: [], result: {} }));
        return new Response(JSON.stringify({ error: [], result: { XXBTZUSD: [] } }));
      };
      const hb2 = await runTick({ baseUrl: 'https://mock', apiKey: 'k', krakenBase: 'https://mock', commit8: '1a2b3c4d', state: createInitialState('1a2b3c4d'), statePath: sp, heartbeatPath: hb, dryRun: true });
      assert.equal(hb2.exposureIncomplete, true);
    } finally {
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('sandbox main.ts determinism', () => {
  it('writes byte-identical PREDICTED.json across two runs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'crypto-main-'));
    try {
      const out1 = join(dir, 'out1');
      const out2 = join(dir, 'out2');
      mkdirSync(out1); mkdirSync(out2);
      const repoRoot = resolve('.');
      execFileSync(process.execPath, [join(repoRoot, 'main.ts')], { env: { ...process.env, MAKEFUN_BOT_DIR: repoRoot, MAKEFUN_OUTPUT_DIR: out1 } });
      execFileSync(process.execPath, [join(repoRoot, 'main.ts')], { env: { ...process.env, MAKEFUN_BOT_DIR: repoRoot, MAKEFUN_OUTPUT_DIR: out2 } });
      assert.deepEqual(readFileSync(join(out1, 'PREDICTED.json')), readFileSync(join(out2, 'PREDICTED.json')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
