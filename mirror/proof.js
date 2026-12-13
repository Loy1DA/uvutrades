'use strict';
/**
 * TE-5 — server-side ownership proof (spec §12.2, v1.1).
 *
 * Challenge: server-issued message, valid MIRROR_CHALLENGE_TTL_SECONDS (300),
 * single-use nonce. Fields = union of WQ-09 + TQ-41: read-only purpose (no
 * transaction), wallet address, site domain, nonce, issue time.
 * Verify: ed25519 over the exact message bytes against the 32-byte pubkey
 * (Solana only). Every failure has its own reason code.
 * Proof: a random session token bound to ONE address, valid
 * MIRROR_PROOF_TTL_SECONDS (24 h), survives a tab close (persistent cookie),
 * cleared on disconnect / wallet switch (`revoke`). A new verify replaces
 * the session's previous proof (one wallet per player, TQ-41b).
 * State is in memory only (a server restart means re-sign, spec §10).
 */
const crypto = require('crypto');
const { LOCKED } = require('./config');
const { MirrorError } = require('./errors');
const { isSolanaAddress, base58Decode } = require('./address');

const PURPOSE = 'Read-only Wallet Mirror ownership proof. This signature does not authorise any transaction.';

// Challenge-store caps (Audit45 S7): per-address live challenges and
// a global ceiling, both enforced oldest-first in issueChallenge.
const MAX_CHALLENGES_PER_ADDRESS = 5;
const MAX_CHALLENGES_GLOBAL = 1000;

function messageFor({ address, domain, nonce, issuedAt }) {
  return [
    'UvU Trades — Wallet Mirror',
    PURPOSE,
    `Wallet: ${address}`,
    `Domain: ${domain}`,
    `Nonce: ${nonce}`,
    `Issued: ${new Date(issuedAt).toISOString()}`,
  ].join('\n');
}

function verifyEd25519(pubkey32, messageBytes, sig64) {
  const key = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(pubkey32).toString('base64url') }, format: 'jwk' });
  return crypto.verify(null, messageBytes, key, sig64);
}

function decodeSignature(sig) {
  if (typeof sig !== 'string' || !sig || sig.length > 200) return null;
  if (/^[1-9A-HJ-NP-Za-km-z]+$/.test(sig)) return base58Decode(sig); // Solana convention: base58
  return null;
}

function createProofStore({
  now = () => Date.now(),
  domain = 'localhost',
  challengeTtlMs = LOCKED.MIRROR_CHALLENGE_TTL_SECONDS * 1000,
  proofTtlMs = LOCKED.MIRROR_PROOF_TTL_SECONDS * 1000,
  onRevoke = () => {},
} = {}) {
  const challenges = new Map(); // nonce → { address, message, expiresAt, used }
  const proofs = new Map();     // token → { address, expiresAt }

  function sweep() {
    const t = now();
    for (const [k, c] of challenges) if (c.expiresAt + challengeTtlMs < t) challenges.delete(k);
    for (const [k, p] of proofs) if (p.expiresAt < t) proofs.delete(k);
  }

  function issueChallenge(address, siteDomain = domain) {
    if (!isSolanaAddress(address)) throw new MirrorError('INVALID_ADDRESS');
    sweep();
    // Store caps (Audit45 S7): the challenge Map must not grow
    // without bound — one address holds at most
    // MAX_CHALLENGES_PER_ADDRESS live challenges (its oldest is
    // evicted) and the whole store is capped oldest-first. Eviction
    // only ever costs the evicted caller a fresh challenge request.
    const mine = [...challenges.entries()].filter(([, c]) => c.address === address);
    while (mine.length >= MAX_CHALLENGES_PER_ADDRESS) challenges.delete(mine.shift()[0]);
    while (challenges.size >= MAX_CHALLENGES_GLOBAL) challenges.delete(challenges.keys().next().value);
    const nonce = crypto.randomBytes(16).toString('hex');
    const issuedAt = now();
    const message = messageFor({ address, domain: String(siteDomain).slice(0, 253), nonce, issuedAt });
    const expiresAt = issuedAt + challengeTtlMs;
    challenges.set(nonce, { address, message, expiresAt, used: false });
    return { message, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** Returns { token, address, expiresAt } or throws a MirrorError with its own code. */
  function verify({ address, message, signature, previousToken } = {}) {
    if (!isSolanaAddress(address)) throw new MirrorError('INVALID_ADDRESS');
    const sig = decodeSignature(signature);
    if (!sig || sig.length !== 64) throw new MirrorError('SIGNATURE_LENGTH');
    if (typeof message !== 'string') throw new MirrorError('MESSAGE_ALTERED');
    const m = message.match(/^Nonce: ([0-9a-f]{32})$/m);
    const ch = m && challenges.get(m[1]);
    if (!ch) throw new MirrorError('CHALLENGE_UNKNOWN');
    if (ch.used) throw new MirrorError('NONCE_REPLAYED');
    ch.used = true; // single use: consumed by the first verify attempt, pass or fail
    if (now() > ch.expiresAt) throw new MirrorError('CHALLENGE_EXPIRED');
    if (address !== ch.address) throw new MirrorError('ADDRESS_MISMATCH');
    if (message !== ch.message) throw new MirrorError('MESSAGE_ALTERED');
    let ok = false;
    try { ok = verifyEd25519(base58Decode(address), Buffer.from(message, 'utf8'), Buffer.from(sig)); } catch (_) { ok = false; }
    if (!ok) throw new MirrorError('SIGNATURE_INVALID');
    const previous = previousToken ? drop(previousToken) : null;
    const token = crypto.randomBytes(32).toString('base64url');
    const expiresAt = now() + proofTtlMs;
    proofs.set(token, { address, expiresAt });
    // A verify for another wallet (§11.7): the old wallet's cache is cleared;
    // its in-flight walk is aborted only when no other live proof remains (V-2).
    if (previous && previous.address !== address) onRevoke(previous.address, { last: !hasLive(previous.address), clearCache: true });
    return { token, address, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** The proven address for a token, or a NOT_PROVEN / PROOF_EXPIRED error. */
  function check(token) {
    const p = token && proofs.get(token);
    if (!p) throw new MirrorError('NOT_PROVEN');
    if (now() >= p.expiresAt) { proofs.delete(token); onRevoke(p.address, { last: !hasLive(p.address) }); throw new MirrorError('PROOF_EXPIRED'); }
    return p.address;
  }

  /** Resume probe (§11.3 GET /session): {address, expiresAt ISO} for a live proof, else null. Never throws. */
  function session(token) {
    const p = token && proofs.get(token);
    if (!p) return null;
    if (now() >= p.expiresAt) { proofs.delete(token); onRevoke(p.address, { last: !hasLive(p.address) }); return null; }
    return { address: p.address, expiresAt: new Date(p.expiresAt).toISOString() };
  }

  /** True if at least one unexpired proof is bound to this address. */
  function hasLive(address) {
    const t = now();
    return [...proofs.values()].some((x) => x.address === address && x.expiresAt > t);
  }

  /** Drop this token only. Returns {address, last} or null. No cache/walk side effects. */
  function drop(token) {
    const p = token && proofs.get(token);
    if (!p) return null;
    proofs.delete(token);
    return { address: p.address, last: !hasLive(p.address) };
  }

  /**
   * Logout (§11.17 V-2 / §11.3): ends only THIS token. The caller clears the
   * wallet's cached result and aborts the in-flight walk only when `last`.
   */
  function revoke(token) {
    return drop(token);
  }

  return { issueChallenge, verify, check, session, revoke, hasLive, _sizes: () => ({ challenges: challenges.size, proofs: proofs.size }) };
}

module.exports = { createProofStore, messageFor, PURPOSE, MAX_CHALLENGES_PER_ADDRESS, MAX_CHALLENGES_GLOBAL };
