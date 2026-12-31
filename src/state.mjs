import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { RACE_WINDOW_END_ISO, RACE_WINDOW_START_ISO } from './config.mjs';
import { isAllowedSpotSymbol, normalizeSymbol } from './market-data.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const TAG_RE = /^mf1\.([0-9a-f]{8})\.(\d+)$/i;
const OPEN_STATUSES = new Set(['new', 'accepted', 'pending', 'pending_new', 'partially_filled', 'pending_cancel', 'pending_replace', 'held']);
const ACCEPTED_STATUSES = new Set(['new', 'accepted', 'pending', 'pending_new', 'partially_filled', 'filled', 'canceled', 'expired', 'done_for_day', 'replaced']);
export const TERMINAL_STATUSES = new Set(['filled', 'canceled', 'expired', 'rejected', 'done_for_day', 'replaced', 'stopped']);

function isPlainObject(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

function parseStrictFinite(raw) {
  if (raw == null || typeof raw === 'boolean') return NaN;
  if (typeof raw === 'string' && raw.trim() === '') return NaN;
  const n = Number(raw);
  return Number.isFinite(n) ? n : NaN;
}

export function createInitialState(commit8 = '00000000') {
  const c8 = String(commit8 ?? '').trim().toLowerCase();
  if (!COMMIT8_RE.test(c8)) throw new Error(`Invalid commit8: ${commit8}`);
  return {
    version: 1,
    commit8: c8,
    orderCounter: 0,
    windowFills: 0,
    outOfClassFills: 0,
    outOfUniverseCryptoFills: 0,
    taggedAccepted: 0,
    totalAccepted: 0,
    utcDay: '',
    dayStartEquityUsd: 0,
    dailyHalted: false,
    consecutiveLosses: 0,
    globalCooldownUntilMs: 0,
    lastOrderAtMs: 0,
    positions: {},
    pendingCloses: {},
    pendingOpens: {},
    coinCooldownUntil: {},
    lastQuoteSnapshot: {},
    recentOrders: [],
  };
}

function fsyncDirSafe(dirPath) {
  let fd;
  try {
    fd = openSync(dirPath, 'r');
    fsyncSync(fd);
  } catch { /* ignore */ } finally {
    if (fd != null) closeSync(fd);
  }
}

function writeAtomicSync(filePath, content) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  const fd = openSync(tmpPath, 'w', 0o600);
  try {
    const buf = Buffer.from(content, 'utf8');
    let written = 0;
    while (written < buf.length) {
      written += writeSync(fd, buf, written, buf.length - written);
    }
    fsyncSync(fd);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, filePath);
  fsyncDirSafe(dir);
}

export function loadState(statePath, commit8) {
  const base = createInitialState(commit8);
  if (!existsSync(statePath)) return base;
  const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
  if (!isPlainObject(parsed)) {
    throw new Error(`Corrupt state file at ${statePath}`);
  }
  const gc = parsed.globalCooldownUntilMs;
  const oc = parsed.orderCounter;
  return {
    ...base,
    ...parsed,
    commit8: base.commit8,
    orderCounter: Number.isSafeInteger(oc) && oc >= 0 ? oc : 0,
    globalCooldownUntilMs: Number.isFinite(gc) && gc >= 0 ? gc : 0,
    positions: isPlainObject(parsed.positions) ? parsed.positions : {},
    pendingCloses: isPlainObject(parsed.pendingCloses) ? parsed.pendingCloses : {},
    pendingOpens: isPlainObject(parsed.pendingOpens) ? parsed.pendingOpens : {},
    coinCooldownUntil: isPlainObject(parsed.coinCooldownUntil) ? parsed.coinCooldownUntil : {},
    lastQuoteSnapshot: isPlainObject(parsed.lastQuoteSnapshot) ? parsed.lastQuoteSnapshot : {},
    recentOrders: Array.isArray(parsed.recentOrders) ? parsed.recentOrders : [],
  };
}

export function saveState(statePath, state) {
  writeAtomicSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

export function writeHeartbeat(heartbeatPath, payload) {
  writeAtomicSync(heartbeatPath, `${JSON.stringify(payload, null, 2)}\n`);
}

export function allocateClientOrderId(state, commit8, statePath) {
  const c8 = String(commit8 ?? '').trim().toLowerCase();
  if (!COMMIT8_RE.test(c8)) throw new Error(`Invalid RACE_COMMIT8: ${commit8}`);
  state.commit8 = c8;
  state.orderCounter = Math.max(0, Number(state.orderCounter) || 0) + 1;
  if (statePath) saveState(statePath, state);
  return `mf1.${c8}.${state.orderCounter}`;
}

export function reconcileOrdersFromHistory(state, orders) {
  if (!Array.isArray(orders)) throw new Error('reconcileOrdersFromHistory expected orders array');
  const winStartMs = Date.parse(RACE_WINDOW_START_ISO);
  const winEndMs = Date.parse(RACE_WINDOW_END_ISO);
  let maxCounter = Math.max(0, Number(state.orderCounter) || 0);
  let cryptoFills = 0;
  let outOfClassFills = 0;
  let outOfUniverseCryptoFills = 0;
  let taggedAccepted = 0;
  let totalAccepted = 0;
  const pendingOrders = [];
  const ordersByClientId = new Map();

  let hasUntrackedOrders = false;
  for (const ord of orders) {
    const cid = String(ord?.client_order_id ?? '');
    const sym = normalizeSymbol(ord?.symbol);
    const filledQty = ord?.filled_qty == null ? 0 : parseStrictFinite(ord.filled_qty);
    const totalQty = ord?.qty == null ? NaN : parseStrictFinite(ord.qty);
    const notionalRaw = ord?.notional == null ? 0 : parseStrictFinite(ord.notional);
    const status = String(ord?.status ?? '').toLowerCase();
    const isBindOrder = cid.startsWith('mf1:');
    if (isBindOrder) {
      if (Number.isFinite(filledQty) && filledQty > 0 && ord?.asset_class !== 'crypto') outOfClassFills += 1;
      continue;
    }
    if (cid) ordersByClientId.set(cid, ord);

    const match = cid.match(TAG_RE);
    if (match) {
      const n = Number(match[2]);
      if (Number.isFinite(n) && n > maxCounter) maxCounter = n;
    }

    const tsRaw = ord?.accepted_at ?? ord?.created_at ?? '';
    const tsMs = tsRaw ? Date.parse(tsRaw) : NaN;
    const inWindow = Number.isFinite(tsMs) && tsMs >= winStartMs && tsMs <= winEndMs;

    if (inWindow && ACCEPTED_STATUSES.has(status)) {
      totalAccepted += 1;
      if (match && match[1].toLowerCase() === state.commit8) taggedAccepted += 1;
    }

    const isCryptoClass = ord?.asset_class === 'crypto';
    const isAllowedCrypto = isCryptoClass && isAllowedSpotSymbol(sym);
    if (Number.isFinite(filledQty) && filledQty > 0) {
      if (isAllowedCrypto && inWindow) cryptoFills += 1;
      else if (isCryptoClass && !isAllowedSpotSymbol(sym) && inWindow) outOfUniverseCryptoFills += 1;
      else if (!isCryptoClass) outOfClassFills += 1;
    }

    if (OPEN_STATUSES.has(status)) {
      const badQty = (ord?.qty != null && !Number.isFinite(totalQty)) || (ord?.filled_qty != null && !Number.isFinite(filledQty));
      const badNotional = ord?.notional != null && !Number.isFinite(notionalRaw);
      const hasRemainingQty = Number.isFinite(totalQty) && Number.isFinite(filledQty) && totalQty > filledQty + 1e-9;
      const isNotionalOnly = Number.isFinite(notionalRaw) && notionalRaw > 0 && !hasRemainingQty;
      if (badQty || badNotional || isNotionalOnly || !isAllowedCrypto) {
        hasUntrackedOrders = true;
      } else if (hasRemainingQty) {
        pendingOrders.push({
          id: ord?.id ?? null,
          client_order_id: cid,
          symbol: sym,
          side: String(ord?.side ?? '').toLowerCase(),
          remainingQty: Math.max(0, totalQty - filledQty),
          status,
        });
      }
    }
  }

  state.orderCounter = maxCounter;
  state.windowFills = cryptoFills;
  state.outOfClassFills = outOfClassFills;
  state.outOfUniverseCryptoFills = outOfUniverseCryptoFills;
  state.taggedAccepted = taggedAccepted;
  state.totalAccepted = totalAccepted;
  return { state, pendingOrders, ordersByClientId, hasUntrackedOrders };
}

export function acquireLock(lockPath) {
  mkdirSync(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeSync(fd, `${process.pid}\n`, 0, 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          const cur = Number(readFileSync(lockPath, 'utf8').trim());
          if (cur === process.pid) unlinkSync(lockPath);
        } catch { /* ignore */ }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let raw = '';
      let mtimeMs = Date.now();
      try {
        raw = readFileSync(lockPath, 'utf8').trim();
        mtimeMs = statSync(lockPath).mtimeMs;
      } catch {
        continue;
      }
      if (!raw) {
        if (Date.now() - mtimeMs < 5000) {
          throw new Error(`Lockfile ${lockPath} initializing`);
        }
      } else {
        const pid = Number(raw);
        if (Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(pid, 0);
            throw new Error(`Another bot instance running with PID ${pid}`);
          } catch (kErr) {
            if (kErr?.code !== 'ESRCH') throw kErr;
          }
        }
      }
      try { unlinkSync(lockPath); } catch { /* ignore */ }
    }
  }
  throw new Error(`Failed to acquire lock ${lockPath}`);
}
