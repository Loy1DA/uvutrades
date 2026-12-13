'use strict';
/**
 * Wallet Mirror HTTP routes (spec §11.3) for the existing zero-dependency
 * server. Every data route is gated by the proof (P0): the address comes
 * from the proof, never from the query or body. No CoinGecko call happens
 * before a valid proof. Success is always 200; every non-2xx body is exactly
 * {error:{code,reason}}.
 *
 *   POST /api/mirror/challenge {address}                 → {message, expiresAt}
 *        (429 CHALLENGE_RATE_LIMITED past the per-IP budget: 120 per 10 min)
 *   POST /api/mirror/verify    {address, message, signature(base58)} → {address, expiresAt} + cookie
 *   GET  /api/mirror/session                             → {proven, address?, expiresAt?}  (always 200)
 *   POST /api/mirror/logout                              → {ok:true} + clearing cookie
 *   GET  /api/mirror/report                              → {analysis, meta}   (proof)
 *   GET  /api/mirror/progress                            → {fetching, pages, rows}   (proof)
 *   GET  /api/mirror/proof?signature=…                   → {signature, status, slot, blockTime, feeSol, instructionCount}   (proof)
 */
const net = require('net');
const { LOCKED } = require('./config');
const { MirrorError } = require('./errors');
const { createProofStore } = require('./proof');
const { createMirrorService, CancelledError } = require('./service');
const { createWalletClient } = require('./client');
const { createTxProofClient, isTxSignature } = require('./txproof');
const { ROUTES, COOKIE, BODY } = require('./api');
// §11.6. TOO_BUSY_CAP is not a wire code (the cap is meta.reason CAP_REACHED).
const STATUS = {
  NOT_PROVEN: 401, PROOF_EXPIRED: 401, INVALID_ADDRESS: 400, BAD_REQUEST: 400,
  CHALLENGE_UNKNOWN: 401, CHALLENGE_EXPIRED: 401, NONCE_REPLAYED: 401, ADDRESS_MISMATCH: 401,
  MESSAGE_ALTERED: 401, SIGNATURE_LENGTH: 400, SIGNATURE_INVALID: 401,
  PLAN_UNAVAILABLE: 503, RATE_LIMITED: 429, UPSTREAM_ERROR: 502,
  PROOF_UNAVAILABLE: 502, PROOF_NOT_FOUND: 404, CHALLENGE_RATE_LIMITED: 429,
};

// Challenge issuance is unauthenticated, so it carries a per-IP
// budget (Audit45 S7): CHALLENGE_IP_LIMIT requests per window per
// client IP. The proof store separately caps per-address and global
// challenge counts, so neither memory nor patience is unbounded.
const CHALLENGE_IP_LIMIT = 120;
const CHALLENGE_IP_WINDOW_MS = 10 * 60 * 1000;
const CHALLENGE_IP_MAP_CAP = 4096; // hard cap on live limiter keys
const challengeHits = new Map(); // ip -> { count, windowStart }

// Canonical limiter key: one budget per real client, however the
// address is spelled (Audit47 A1). An IPv4-mapped IPv6 loses its
// ::ffff: prefix, IPv6 is lowercased and expanded to full form, so
// 2001:DB8::1 and 2001:0db8::0001 share a budget.
function normalizeIp(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (s.startsWith('::ffff:')) s = s.slice('::ffff:'.length);
  const pct = s.indexOf('%');
  if (pct >= 0) s = s.slice(0, pct); // a zone id does not make a different client
  const v = net.isIP(s);
  if (v === 4) return s.split('.').map((o) => String(Number(o))).join('.');
  if (v === 6) {
    const halves = s.split('::');
    let groups;
    if (halves.length === 2) {
      const left = halves[0] ? halves[0].split(':') : [];
      const right = halves[1] ? halves[1].split(':') : [];
      groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
    } else {
      groups = s.split(':');
    }
    if (groups.length === 8) return groups.map((g) => g.padStart(4, '0')).join(':');
  }
  return s; // not a parseable IP — key on the literal string
}

// Client IP for the limiter (Audit47 A1). The production chain is
// client → Cloudflare → Render → this server, and Render appends its
// connecting peer — a Cloudflare edge IP drawn from a small rotating
// pool — as the LAST X-Forwarded-For hop. Keying on that last hop
// (the Audit46 fix) pooled every visitor behind an edge into one
// shared budget and handed a rotating attacker several budgets.
// Precedence:
//   1. CF-Connecting-IP — Cloudflare sets/overwrites it with the real
//      client IP; a client cannot forge it through Cloudflare.
//   2. The XFF entry just before the last hop — the address
//      Cloudflare appended for the real client, ahead of Render's
//      edge hop. Client-supplied entries sit earlier in the chain and
//      cannot reach this position.
//   3. The socket address (local / direct traffic, no proxy chain).
function clientIp(req) {
  const cf = String(req.headers['cf-connecting-ip'] || '').split(',')[0].trim();
  if (cf) return normalizeIp(cf);
  const hops = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (hops.length >= 2) return normalizeIp(hops[hops.length - 2]);
  return normalizeIp((req.socket && req.socket.remoteAddress) || 'unknown');
}
function challengeRateExceeded(ip, t) {
  const rec = challengeHits.get(ip);
  if (!rec || t - rec.windowStart >= CHALLENGE_IP_WINDOW_MS) {
    if (!rec) {
      // New key: sweep expired entries first (an IP is not held past
      // its window), then, if the map is still at its hard cap, evict
      // the oldest windows first — the map stays bounded even inside
      // a window (Audit47 A1 note), like the challenge store's caps.
      for (const [k, v] of challengeHits) if (t - v.windowStart >= CHALLENGE_IP_WINDOW_MS) challengeHits.delete(k);
      while (challengeHits.size >= CHALLENGE_IP_MAP_CAP) {
        let oldestKey = null; let oldestStart = Infinity;
        for (const [k, v] of challengeHits) if (v.windowStart < oldestStart) { oldestStart = v.windowStart; oldestKey = k; }
        if (oldestKey === null) break;
        challengeHits.delete(oldestKey);
      }
    }
    challengeHits.set(ip, { count: 1, windowStart: t });
    return false;
  }
  rec.count += 1;
  return rec.count > CHALLENGE_IP_LIMIT;
}

function readCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

function readJson(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    const ct = String(req.headers['content-type'] || '');
    if (!ct.startsWith('application/json')) { reject(new MirrorError('BAD_REQUEST', 'JSON body required')); return; }
    let size = 0; const chunks = []; let tooLarge = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        // Over the limit: keep draining (discarding) until the request
        // ends, so the 400 below is written on a live socket. Destroying
        // the request mid-body tore the socket down before the response
        // could be written (Audit46 A2 — clients saw a reset / 502
        // instead of the clean 400). A hard ceiling far above the limit
        // still destroys a runaway stream that never ends.
        tooLarge = true; chunks.length = 0;
        if (size > 1024 * 1024) req.destroy();
      } else if (!tooLarge) chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) { reject(new MirrorError('BAD_REQUEST', 'body too large')); return; }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (_) { reject(new MirrorError('BAD_REQUEST', 'invalid JSON')); }
    });
    req.on('error', () => reject(new MirrorError('BAD_REQUEST')));
    req.on('close', () => reject(new MirrorError('BAD_REQUEST')));
  });
}

function createMirrorRoutes({ client = createWalletClient(), heliusClient = null, txproof = null, solanaEndpoints = undefined, now = () => Date.now(), domain = process.env.MIRROR_SITE_DOMAIN || '' } = {}) {
  // Proof receipts read the chain directly through the server's own
  // Solana RPC endpoints (server.js passes SOLANA_ENDPOINTS, incl. the
  // keyed Helius fallback); the client defaults to the public mainnet
  // RPC when no endpoints are handed in.
  const txProof = txproof || createTxProofClient(solanaEndpoints ? { endpoints: solanaEndpoints } : {});
  const service = createMirrorService({ client, fallbackClient: heliusClient, now });
  // Expiry: last-disconnect only. Wallet switch: always clear the old wallet's
  // cache, abort its walk only when no other live proof remains (§11.17 V-2).
  const proofs = createProofStore({
    now,
    onRevoke: (address, { last, clearCache } = {}) => {
      if (clearCache || last) service.forget(address, { abort: Boolean(last) });
    },
  });

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  };
  const fail = (res, err, headers = {}) => {
    if (!(err instanceof MirrorError)) err = new MirrorError('UPSTREAM_ERROR', 'internal error');
    send(res, STATUS[err.code] || 500, { [BODY.error]: err.toJSON() }, headers);
  };
  // §11.7: HttpOnly; SameSite=Strict; Path=/api/mirror; Max-Age; Secure on every HTTPS response,
  // left off only for plain http on localhost / 127.0.0.1 (browsers will not store it there).
  const cookie = (req, value, maxAge) => {
    const https = req.headers['x-forwarded-proto'] === 'https' || Boolean(req.socket && req.socket.encrypted);
    const host = String(req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
    const local = host === 'localhost' || host === '127.0.0.1' || host === '::1';
    const secure = https || !local ? '; Secure' : '';
    return `${COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/api/mirror; Max-Age=${maxAge}${secure}`;
  };

  /** P0 gate. Returns the proven address, or answers 401 itself and returns null. */
  function gate(req, res) {
    try {
      return proofs.check(readCookie(req, COOKIE));
    } catch (err) {
      fail(res, err, err.code === 'PROOF_EXPIRED' ? { 'set-cookie': cookie(req, '', 0) } : {}); // dead cookie is cleared
      return null;
    }
  }

  async function handle(req, res, url) {
    try {
      const p = url.pathname;
      const post = req.method === 'POST';
      const get = req.method === 'GET';
      if (p === ROUTES.challenge && post) {
        const ip = clientIp(req);
        if (challengeRateExceeded(ip, now())) throw new MirrorError('CHALLENGE_RATE_LIMITED');
        const body = await readJson(req);
        const siteDomain = domain || String(req.headers.host || 'localhost');
        return send(res, 200, proofs.issueChallenge(body.address, siteDomain));
      }
      if (p === ROUTES.verify && post) {
        const body = await readJson(req);
        const r = proofs.verify({ address: body.address, message: body.message, signature: body.signature, previousToken: readCookie(req, COOKIE) });
        return send(res, 200, { address: r.address, expiresAt: r.expiresAt }, { 'set-cookie': cookie(req, r.token, LOCKED.MIRROR_PROOF_TTL_SECONDS) });
      }
      if (p === ROUTES.session && get) { // never an error, never CoinGecko
        const token = readCookie(req, COOKIE);
        const s = proofs.session(token);
        if (s) return send(res, 200, { proven: true, address: s.address, expiresAt: s.expiresAt });
        return send(res, 200, { proven: false }, token ? { 'set-cookie': cookie(req, '', 0) } : {});
      }
      if (p === ROUTES.logout && post) { // idempotent; §11.17 V-2
        const dropped = proofs.revoke(readCookie(req, COOKIE));
        if (dropped) service.forget(dropped.address, { abort: dropped.last });
        return send(res, 200, { ok: true }, { 'set-cookie': cookie(req, '', 0) });
      }
      if (p === ROUTES.progress && get) { // never CoinGecko
        const address = gate(req, res);
        if (!address) return undefined;
        return send(res, 200, service.progress(address));
      }
      if (p === ROUTES.txproof && get) { // display-only corroboration; never feeds the analysis
        const address = gate(req, res);
        if (!address) return undefined;
        const sig = url.searchParams.get('signature');
        if (!isTxSignature(sig)) return fail(res, new MirrorError('BAD_REQUEST', 'a transaction signature is required'));
        try {
          return send(res, 200, await txProof.getTransaction(sig));
        } catch (err) {
          return fail(res, err);
        }
      }
      if (p === ROUTES.report && get) {
        const address = gate(req, res); // address from the proof only
        if (!address) return undefined;
        // Cancel (§11.8): the client aborting this request leaves the walk; the last one out stops it.
        const ctrl = new AbortController();
        res.on('close', () => { if (!res.writableEnded) ctrl.abort(); });
        try {
          const r = await service.get(address, { signal: ctrl.signal });
          return send(res, 200, { [BODY.analysis]: r.analysis, [BODY.meta]: r.meta });
        } catch (err) {
          if (err instanceof CancelledError) {
            // Client gone: nothing to send. Proof cleared mid-walk: the data is gone, so 401.
            if (!res.writableEnded && !res.destroyed) return fail(res, new MirrorError('NOT_PROVEN'));
            return undefined;
          }
          return fail(res, err);
        }
      }
      return send(res, 404, { [BODY.error]: { code: 'BAD_REQUEST', reason: 'Unknown Wallet Mirror route.' } });
    } catch (err) {
      return fail(res, err);
    }
  }

  return { handle, _proofs: proofs, _service: service, _challengeHits: challengeHits };
}

module.exports = { createMirrorRoutes, COOKIE };
