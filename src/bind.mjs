import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const DEFAULT_API = 'https://api.predicted.gg';
const DEFAULT_SLUG = 'predicted-crypto-week-02';

export function encodeRfc4648Lower(bytes) {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(acc >>> bits) & 0x1f];
    }
  }
  if (bits > 0) out += BASE32[(acc << (5 - bits)) & 0x1f];
  return out;
}

export function computeCryptoBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${encodeRfc4648Lower(digest).slice(0, 40)}`;
}

function need(...keys) {
  for (const k of keys) {
    const v = process.env[k]?.trim();
    if (v) return v;
  }
  throw new Error(`Missing required env var: ${keys.join(' or ')}`);
}

async function run() {
  const baseUrl = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || DEFAULT_API).replace(/\/+$/, '');
  const apiKey = need('CT_API_KEY');
  const accountId = need('MAKEFUN_ACCOUNT_ID');
  const agentId = need('PREDICTED_AGENT_ID');
  const handle = need('PREDICTED_AGENT_HANDLE');
  const slug = (process.env.COMPETITION_SLUG || DEFAULT_SLUG).trim();
  const outPath = resolve(process.env.PREDICTED_OUT || 'PREDICTED.json');

  const nonce = computeCryptoBindNonce(slug, accountId, agentId);
  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Bind HTTP ${res.status}: ${text.slice(0, 400)}`);
  const doc = JSON.parse(text);
  const order = doc?.order ?? doc;
  const receipt = doc?.receipt ?? null;
  if (!receipt?.signature) throw new Error('Response missing receipt.signature');

  writeFileSync(outPath, `${JSON.stringify({ handle, order, receipt }, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({
    ok: true,
    handle,
    nonce,
    order_id: order?.id ?? null,
    symbol: order?.symbol ?? null,
    status: order?.status ?? null,
    filled_qty: order?.filled_qty ?? '0',
    has_signature: true,
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  run().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
