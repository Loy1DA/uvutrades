'use strict';
/**
 * Wallet Mirror error taxonomy (TE-10). One code per failure, each with a
 * user-safe reason string. Reasons never contain the API key, a URL, or a
 * request header; upstream detail is at most "CoinGecko responded NNN".
 */
const CODES = Object.freeze({
  NOT_PROVEN: 'Wallet Mirror needs a signed ownership proof first.',
  PROOF_EXPIRED: 'Your ownership proof has expired. Sign again to continue.',
  PLAN_UNAVAILABLE: 'Wallet Mirror unavailable',
  RATE_LIMITED: 'CoinGecko rate limit reached. Try again in a minute.',
  UPSTREAM_ERROR: 'CoinGecko did not return wallet trades.',
  // Proof-receipt failures (Audit45 S3): the proof path is not
  // CoinGecko, so its errors must not wear the CoinGecko reason.
  PROOF_UNAVAILABLE: 'The on-chain proof service did not answer.',
  PROOF_NOT_FOUND: 'That transaction was not found on-chain.',
  CHALLENGE_RATE_LIMITED: 'Too many sign-in challenges from this connection. Wait a few minutes and try again.',
  INVALID_ADDRESS: 'That is not a valid Solana address.',
  // Proof-verify failures (TE-5): each has its own reason.
  CHALLENGE_UNKNOWN: 'That sign-in challenge was not issued by this server. Request a new one.',
  CHALLENGE_EXPIRED: 'The sign-in challenge expired (5 minutes). Request a new one.',
  NONCE_REPLAYED: 'That sign-in challenge was already used. Request a new one.',
  ADDRESS_MISMATCH: 'The challenge was issued for a different wallet address.',
  MESSAGE_ALTERED: 'The signed message does not match the challenge.',
  SIGNATURE_LENGTH: 'The signature is not a 64-byte ed25519 signature.',
  SIGNATURE_INVALID: 'The signature does not verify for this wallet.',
  BAD_REQUEST: 'Bad request.',
});

/**
 * Non-error states (spec §10 wins over the TE-10 list, Designer 11:39 PM):
 * WALLET_EMPTY rides on a READY result, never on an error.
 */
const STATES = Object.freeze({
  WALLET_EMPTY: 'No trades in this window',
});

class MirrorError extends Error {
  constructor(code, detail) {
    if (!CODES[code]) throw new Error(`unknown Mirror error code ${code}`);
    // §11.6: PLAN_UNAVAILABLE reads exactly "Wallet Mirror unavailable" (no detail on the wire).
    super(detail && code !== 'PLAN_UNAVAILABLE' ? `${CODES[code]}: ${detail}` : CODES[code]);
    this.name = 'MirrorError';
    this.code = code;
    this.reason = this.message;
  }
  toJSON() { return { code: this.code, reason: this.reason }; }
  /** Rebuild from a wire object {code, reason} (reason kept verbatim). */
  static from(obj) {
    const e = new MirrorError(obj.code);
    e.message = e.reason = obj.reason;
    return e;
  }
}

/** Map an upstream HTTP status to a taxonomy error. */
function fromStatus(status) {
  const detail = `CoinGecko responded ${status}`;
  if (status === 401 || status === 403) return new MirrorError('PLAN_UNAVAILABLE', detail);
  if (status === 429) return new MirrorError('RATE_LIMITED', detail);
  return new MirrorError('UPSTREAM_ERROR', detail);
}

module.exports = { CODES, STATES, MirrorError, fromStatus };
