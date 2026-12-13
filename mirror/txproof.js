'use strict';
/**
 * On-chain proof client (server-side only) — Mirror proof receipts.
 *
 * Fetches the trimmed on-chain record for one transaction signature
 * directly from the Solana network, via the server's own Solana RPC
 * endpoints (the public mainnet RPC first, Helius when keyed — the
 * same SOLANA_ENDPOINTS failover the chain-status strip uses), so a
 * Mirror receipt can show the actual transaction behind a flag. Proof
 * is DISPLAY-ONLY: nothing here feeds judging, scoring or the
 * analysis.
 *
 * - Only the signature leaves the server — never a wallet address.
 * - Endpoint URLs (and any key inside them) stay server-side: no
 *   failure message ever contains a URL or a raw upstream body.
 * - A finished transaction never changes, so results are cached by
 *   signature for the life of the process.
 * - Every failure is a PROOF_UNAVAILABLE (or PROOF_NOT_FOUND) with a
 *   plain message in the proof path's own words — never the CoinGecko
 *   UPSTREAM_ERROR reason (Audit45 S3).
 */
const { MirrorError } = require('./errors');
const { base58Decode } = require('./address');

const DEFAULT_ENDPOINTS = [
  { url: 'https://api.mainnet-beta.solana.com', label: 'Solana RPC (public mainnet)' },
];

/** A transaction signature is base58 decoding to exactly 64 bytes. */
function isTxSignature(sig) {
  if (typeof sig !== 'string' || sig.length < 80 || sig.length > 95) return false;
  if (!/^[1-9A-HJ-NP-Za-km-z]+$/.test(sig)) return false;
  const b = base58Decode(sig);
  return Boolean(b) && b.length === 64;
}

function createTxProofClient({
  endpoints = DEFAULT_ENDPOINTS,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
} = {}) {
  const cache = new Map(); // signature -> trimmed proof (immutable once final)

  /** One getTransaction attempt against one endpoint. Throws on any failure. */
  async function fetchTx(ep, signature) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(ep.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'uvu-trades-mirror/1.0' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'getTransaction',
          // maxSupportedTransactionVersion is a ceiling, not a pin:
          // version-1 transactions already exist on mainnet, and a
          // wallet's recent swaps may use versions newer than this
          // client — ask for everything the chain can hand back.
          params: [signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 255, commitment: 'finalized' }],
        }),
        signal: ctrl.signal,
      });
    } catch (_err) {
      if (ctrl.signal.aborted) throw new MirrorError('PROOF_UNAVAILABLE', `Solana RPC did not respond within ${timeoutMs / 1000} s`);
      throw new MirrorError('PROOF_UNAVAILABLE', 'Solana RPC unreachable');
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) throw new MirrorError('PROOF_UNAVAILABLE', `Solana RPC answered HTTP ${res.status}`);
    let j;
    try { j = await res.json(); } catch (_e) { throw new MirrorError('PROOF_UNAVAILABLE', 'Solana RPC returned unreadable data'); }
    if (!j || typeof j !== 'object') throw new MirrorError('PROOF_UNAVAILABLE', 'Solana RPC returned unreadable data');
    if (j.error) throw new MirrorError('PROOF_UNAVAILABLE', 'Solana RPC returned an error');
    return j.result; // null when the chain has no such finalized transaction
  }

  /** The trimmed on-chain record for one signature. Throws MirrorError. */
  async function getTransaction(signature) {
    if (!isTxSignature(signature)) throw new MirrorError('BAD_REQUEST', 'a transaction signature is required');
    const hit = cache.get(signature);
    if (hit) return hit;
    let lastErr = null;
    for (const ep of endpoints) {
      let result;
      try {
        result = await fetchTx(ep, signature);
      } catch (err) {
        lastErr = err; // endpoint failed — try the next one
        continue;
      }
      // A healthy endpoint answering null is authoritative: with the
      // finalized commitment, the chain has no such transaction.
      if (result == null) throw new MirrorError('PROOF_NOT_FOUND');
      if (typeof result.slot !== 'number' || !result.transaction || !result.meta) {
        throw new MirrorError('PROOF_UNAVAILABLE', 'Solana RPC returned unreadable data');
      }
      const meta = result.meta;
      const msg = result.transaction.message || {};
      const top = Array.isArray(msg.instructions) ? msg.instructions.length : 0;
      const inner = Array.isArray(meta.innerInstructions)
        ? meta.innerInstructions.reduce((n, ix) => n + (ix && Array.isArray(ix.instructions) ? ix.instructions.length : 0), 0)
        : 0;
      const proof = {
        signature: typeof result.transaction.signatures?.[0] === 'string' ? result.transaction.signatures[0] : signature,
        status: meta.err ? 'failed' : 'success',
        slot: result.slot,
        blockTime: typeof result.blockTime === 'number' ? result.blockTime : null,
        feeSol: typeof meta.fee === 'number' ? meta.fee / 1e9 : null,
        instructionCount: top + inner,
      };
      cache.set(signature, proof);
      return proof;
    }
    throw lastErr || new MirrorError('PROOF_UNAVAILABLE', 'no Solana RPC endpoints configured');
  }

  return { getTransaction, _cache: cache };
}

module.exports = { createTxProofClient, isTxSignature };
