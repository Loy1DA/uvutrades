'use strict';
/**
 * Zilla on-chain proof client (server-side only) — Mirror proof receipts.
 *
 * Fetches the trimmed on-chain record for one transaction signature from
 * Zilla, reached through the keyless Clawd Compute MCP portal, so a Mirror
 * receipt can show the actual transaction behind a flag. Proof is
 * DISPLAY-ONLY: nothing here feeds judging, scoring or the analysis.
 *
 * - No credential exists for the portal and none is sent.
 * - Only the signature leaves the server — never a wallet address.
 * - A finished transaction never changes, so results are cached by
 *   signature for the life of the process.
 * - Every failure is a PROOF_UNAVAILABLE (or PROOF_NOT_FOUND) with a
 *   plain message in the proof path's own words — never the CoinGecko
 *   UPSTREAM_ERROR reason (Audit45 S3); raw upstream bodies are never
 *   surfaced (they may echo request details).
 */
const { MirrorError } = require('./errors');
const { base58Decode } = require('./address');

const PORTAL = 'https://mcp.clawdcompute.us/mcp';
const TOOL = 'zilla_zilla_get_transaction';
const CLIENT_INFO = { name: 'uvu-trades-mirror', version: '1.0.0' };

/** A transaction signature is base58 decoding to exactly 64 bytes. */
function isTxSignature(sig) {
  if (typeof sig !== 'string' || sig.length < 80 || sig.length > 95) return false;
  if (!/^[1-9A-HJ-NP-Za-km-z]+$/.test(sig)) return false;
  const b = base58Decode(sig);
  return Boolean(b) && b.length === 64;
}

/** An MCP response body may be plain JSON or an SSE stream of data: lines. */
function parseRpcBody(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  if (t.startsWith('{')) { try { return JSON.parse(t); } catch (_e) { return null; } }
  let last = null;
  for (const line of t.split('\n')) {
    const s = line.trim();
    if (s.startsWith('data:')) {
      try { last = JSON.parse(s.slice(5).trim()); } catch (_e) { /* keep the last good one */ }
    }
  }
  return last;
}

function createZillaClient({
  fetchImpl = globalThis.fetch,
  timeoutMs = 20000,
  endpoint = PORTAL,
} = {}) {
  const cache = new Map(); // signature -> trimmed proof (immutable once final)

  async function rpc(method, params, sessionId, id) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'user-agent': 'uvu-trades-mirror/1.0',
          ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', ...(id != null ? { id } : {}), method, ...(params !== undefined ? { params } : {}) }),
        signal: ctrl.signal,
      });
    } catch (_err) {
      if (ctrl.signal.aborted) throw new MirrorError('PROOF_UNAVAILABLE', `proof source did not respond within ${timeoutMs / 1000} s`);
      throw new MirrorError('PROOF_UNAVAILABLE', 'proof source unreachable');
    } finally {
      clearTimeout(timer);
    }
    let text = '';
    try { text = await res.text(); } catch (_e) { /* handled below as unreadable */ }
    const sid = (res.headers && typeof res.headers.get === 'function' && res.headers.get('mcp-session-id')) || sessionId || null;
    if (!res.ok) throw new MirrorError('PROOF_UNAVAILABLE', `proof source answered HTTP ${res.status}`);
    return { body: parseRpcBody(text), sessionId: sid };
  }

  async function callTool(name, args) {
    const init = await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: CLIENT_INFO,
    }, null, 1);
    const sid = init.sessionId;
    if (sid) {
      // Best-effort: some servers want the notification, none may require it.
      try { await rpc('notifications/initialized', undefined, sid, null); } catch (_e) { /* ignore */ }
    }
    const r = await rpc('tools/call', { name, arguments: args }, sid, 2);
    const result = r.body && r.body.result;
    if (!result || result.isError) throw new MirrorError('PROOF_UNAVAILABLE', 'proof source returned an error');
    const textPart = Array.isArray(result.content) ? result.content.find((c) => c && c.type === 'text') : null;
    if (!textPart || typeof textPart.text !== 'string') throw new MirrorError('PROOF_UNAVAILABLE', 'proof source returned unreadable data');
    try { return JSON.parse(textPart.text); } catch (_e) { throw new MirrorError('PROOF_UNAVAILABLE', 'proof source returned unreadable data'); }
  }

  /** The trimmed on-chain record for one signature. Throws MirrorError. */
  async function getTransaction(signature) {
    if (!isTxSignature(signature)) throw new MirrorError('BAD_REQUEST', 'a transaction signature is required');
    const hit = cache.get(signature);
    if (hit) return hit;
    const tx = await callTool(TOOL, { signature });
    if (!tx || typeof tx !== 'object' || typeof tx.slot !== 'number') {
      throw new MirrorError('PROOF_NOT_FOUND');
    }
    const proof = {
      signature: typeof tx.signature === 'string' ? tx.signature : signature,
      status: typeof tx.status === 'string' ? tx.status : 'unknown',
      slot: tx.slot,
      blockTime: typeof tx.blockTime === 'number' ? tx.blockTime : null,
      feeSol: typeof tx.feeSol === 'number' ? tx.feeSol : null,
      instructionCount: typeof tx.instructionCount === 'number' ? tx.instructionCount : null,
    };
    cache.set(signature, proof);
    return proof;
  }

  return { getTransaction, _cache: cache };
}

module.exports = { createZillaClient, isTxSignature, parseRpcBody };
