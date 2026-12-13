'use strict';
/**
 * Wallet Mirror proof-receipt tests — the direct Solana RPC proof
 * client and the GET /api/mirror/proof route. Zero dependencies, no
 * network: the RPC endpoints are mock fetches, the route is driven
 * over a real local HTTP server with a stub proof client.
 * Run: npm run test:proof
 */
const http = require('http');
const crypto = require('crypto');
const { createTxProofClient, isTxSignature } = require('../mirror/txproof');
const { createMirrorRoutes } = require('../mirror/routes');
const { createWalletClient } = require('../mirror/client');
const { MirrorError } = require('../mirror/errors');
const { ROUTES } = require('../mirror/api');

let passed = 0;
const failures = [];
const outputs = [];
function check(name, cond) {
  if (!cond) { failures.push(name); console.log(`  FAIL — ${name}`); return; }
  passed += 1;
  console.log(`  ok — ${name}`);
}
const see = (x) => { outputs.push(typeof x === 'string' ? x : JSON.stringify(x)); return x; };

const SIG = '4HGgerYVpAzFtHoyKLeCAFVXxHFbCtNN2j4pdG4yuqhtxmqi7hq3JB7MkHWrghQ4vZ4LACmDamkBurBmBZDBkFvy'; // a real signature (a launch tx)
// A realistic jsonParsed getTransaction result: fee 33244 lamports,
// 3 top-level instructions + 2 inner = 5, no error.
const TX_RESULT = {
  slot: 478046833,
  blockTime: 1796531317,
  version: 0,
  meta: {
    fee: 33244,
    err: null,
    innerInstructions: [{ index: 0, instructions: [{ programId: 'X' }, { programId: 'Y' }] }],
    logMessages: ['Program log: should never reach the proof'],
    preBalances: [1000000],
    postBalances: [966756],
  },
  transaction: {
    signatures: [SIG],
    message: {
      accountKeys: [{ pubkey: 'A'.repeat(32) }, { pubkey: 'B'.repeat(32) }],
      instructions: [{ programId: 'P1' }, { programId: 'P2' }, { programId: 'P3' }],
      recentBlockhash: 'C'.repeat(32),
    },
  },
};
const EP_A = { url: 'https://rpc-a.invalid', label: 'Solana RPC (A)' };
const EP_B = { url: 'https://rpc-b.invalid', label: 'Solana RPC (B)' };

// ---- mock Solana RPC endpoints -------------------------------------------
// behaviour per URL: { result } answers it, { http: N } answers that
// status, { rpcError: true } answers a JSON-RPC error, { down: true }
// throws like a network failure.
function mockRpc(behaviour) {
  const calls = [];
  const fn = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, body });
    const b = behaviour[url];
    if (!b) throw new Error(`no mock for ${url}`);
    if (b.down) throw new Error('socket hangup');
    if (b.http) return { ok: false, status: b.http, json: async () => ({}) };
    if (b.rpcError) return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'mock rpc error' } }) };
    return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result: 'result' in b ? b.result : TX_RESULT }) };
  };
  fn.calls = calls;
  return fn;
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58(bytes) {
  let n = BigInt('0x' + (Buffer.from(bytes).toString('hex') || '0'));
  let out = '';
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b === 0) out = '1' + out; else break; }
  return out;
}
function keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  return { address: b58(raw), sign: (msg) => b58(crypto.sign(null, Buffer.from(msg, 'utf8'), privateKey)) };
}

(async () => {
  console.log('\nRPC proof client: lookup, trim, failover, cache');
  {
    const rpc = mockRpc({ [EP_A.url]: {} });
    const z = createTxProofClient({ endpoints: [EP_A], fetchImpl: rpc });
    const p = see(await z.getTransaction(SIG));
    check('proof carries the trimmed fields', p.signature === SIG && p.status === 'success' && p.slot === 478046833 && p.blockTime === 1796531317 && p.feeSol === 0.000033244 && p.instructionCount === 5);
    check('proof drops the bulky fields (no transaction/meta/logMessages)', !('transaction' in p) && !('meta' in p) && !('logMessages' in p) && !('accountKeys' in p));
    const call = rpc.calls[0];
    check('the lookup is a getTransaction for the signature, jsonParsed, open to current tx versions', call.url === EP_A.url && call.body.method === 'getTransaction' && call.body.params[0] === SIG && call.body.params[1].encoding === 'jsonParsed' && call.body.params[1].maxSupportedTransactionVersion >= 1);
    const before = rpc.calls.length;
    const p2 = await z.getTransaction(SIG);
    check('second read is a cache hit — no new RPC calls', rpc.calls.length === before && p2 === p);
  }
  {
    const failedTx = JSON.parse(JSON.stringify(TX_RESULT));
    failedTx.meta.err = { InstructionError: [0, 'Custom'] };
    const z = createTxProofClient({ endpoints: [EP_A], fetchImpl: mockRpc({ [EP_A.url]: { result: failedTx } }) });
    const p = await z.getTransaction(SIG);
    check('a transaction with meta.err reads as status "failed"', p.status === 'failed' && p.slot === 478046833);
  }
  {
    const rpc = mockRpc({ [EP_A.url]: { result: null }, [EP_B.url]: {} });
    const z = createTxProofClient({ endpoints: [EP_A, EP_B], fetchImpl: rpc });
    let err = null;
    try { await z.getTransaction(SIG); } catch (e) { err = e; }
    check('a null result is PROOF_NOT_FOUND', err instanceof MirrorError && err.code === 'PROOF_NOT_FOUND');
    check('a healthy endpoint\'s null is authoritative — no failover on not-found', rpc.calls.length === 1 && rpc.calls[0].url === EP_A.url);
  }
  {
    const rpc = mockRpc({ [EP_A.url]: { http: 500 }, [EP_B.url]: {} });
    const z = createTxProofClient({ endpoints: [EP_A, EP_B], fetchImpl: rpc });
    const p = await z.getTransaction(SIG);
    check('an HTTP failure on the first endpoint fails over to the second', p.slot === 478046833 && rpc.calls.map((c) => c.url).join() === `${EP_A.url},${EP_B.url}`);
  }
  {
    const rpc = mockRpc({ [EP_A.url]: { down: true }, [EP_B.url]: {} });
    const z = createTxProofClient({ endpoints: [EP_A, EP_B], fetchImpl: rpc });
    const p = await z.getTransaction(SIG);
    check('a network failure on the first endpoint fails over to the second', p.status === 'success' && rpc.calls.length === 2);
  }
  {
    const rpc = mockRpc({ [EP_A.url]: { rpcError: true }, [EP_B.url]: { rpcError: true } });
    const z = createTxProofClient({ endpoints: [EP_A, EP_B], fetchImpl: rpc });
    let err = null;
    try { await z.getTransaction(SIG); } catch (e) { err = e; }
    check('RPC errors on every endpoint become PROOF_UNAVAILABLE with a clean reason', err instanceof MirrorError && err.code === 'PROOF_UNAVAILABLE' && !/rpc-[ab]\.invalid/.test(err.reason || '') && !/CoinGecko/.test(err.reason || '') && !/mock rpc error/.test(err.reason || ''));
  }
  {
    const z = createTxProofClient({ endpoints: [EP_A, EP_B], fetchImpl: mockRpc({ [EP_A.url]: { down: true }, [EP_B.url]: { http: 503 } }) });
    let err = null;
    try { await z.getTransaction(SIG); } catch (e) { err = e; }
    check('all endpoints down → PROOF_UNAVAILABLE, never a raw leak', err instanceof MirrorError && err.code === 'PROOF_UNAVAILABLE' && !/socket hangup/.test(err.reason || ''));
  }
  {
    const rpc = mockRpc({ [EP_A.url]: {} });
    const z = createTxProofClient({ endpoints: [EP_A], fetchImpl: rpc });
    let err = null;
    try { await z.getTransaction('not-a-signature'); } catch (e) { err = e; }
    check('a malformed signature is BAD_REQUEST before any fetch', err instanceof MirrorError && err.code === 'BAD_REQUEST' && rpc.calls.length === 0);
    check('isTxSignature: a wallet address is not a signature', isTxSignature(SIG) === true && isTxSignature('So11111111111111111111111111111111111111112') === false && isTxSignature('') === false && isTxSignature(null) === false);
  }

  console.log('\nProof route: gated, validated, display-only');
  const ERR_SHAPE = (j) => Object.keys(j).length === 1 && j.error && Object.keys(j.error).sort().join() === 'code,reason';
  function startRoutes(txproof, factory = createMirrorRoutes) {
    const routes = factory({
      client: createWalletClient({ apiKey: 'CG-TESTKEY-proof', plan: 'pro', fetchImpl: async () => { throw new Error('CoinGecko must not be called by the proof route'); } }),
      txproof,
      domain: 'paper-desk.test',
    });
    const srv = http.createServer((req, res) => routes.handle(req, res, new URL(req.url, 'http://x')));
    return new Promise((r) => srv.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${srv.address().port}`;
      const req = async (method, p, { body, cookie, headers } = {}) => {
        const res = await fetch(base + p, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...(headers || {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
        const text = await res.text(); see(text);
        return { status: res.status, json: JSON.parse(text), setCookie: res.headers.get('set-cookie') };
      };
      const prove = async (kp) => {
        const ch = await req('POST', ROUTES.challenge, { body: { address: kp.address } });
        const v = await req('POST', ROUTES.verify, { body: { address: kp.address, message: ch.json.message, signature: kp.sign(ch.json.message) } });
        return v.setCookie.split(';')[0];
      };
      r({ srv, req, prove, routes, close: () => srv.close() });
    }));
  }
  {
    const seen = [];
    const stub = { getTransaction: async (sig) => { seen.push(sig); return { signature: sig, status: 'success', slot: 478046833, blockTime: 1796531317, feeSol: 0.000033244, instructionCount: 5 }; } };
    const { req, prove, close } = await startRoutes(stub);
    const noAuth = await req('GET', `${ROUTES.txproof}?signature=${SIG}`);
    check('no proof cookie → 401 NOT_PROVEN in the standard error shape', noAuth.status === 401 && noAuth.json.error.code === 'NOT_PROVEN' && ERR_SHAPE(noAuth.json) && seen.length === 0);
    const cookie = await prove(keypair());
    const bad = await req('GET', `${ROUTES.txproof}?signature=nope`, { cookie });
    check('proven + malformed signature → 400 BAD_REQUEST, proof client untouched', bad.status === 400 && bad.json.error.code === 'BAD_REQUEST' && seen.length === 0);
    const good = await req('GET', `${ROUTES.txproof}?signature=${SIG}`, { cookie });
    check('proven + real signature → 200 with the trimmed proof', good.status === 200 && good.json.slot === 478046833 && good.json.status === 'success' && seen.join() === SIG);
    close();
  }
  {
    const stub = { getTransaction: async () => { throw new MirrorError('PROOF_NOT_FOUND'); } };
    const { req, prove, close } = await startRoutes(stub);
    const cookie = await prove(keypair());
    const missing = await req('GET', `${ROUTES.txproof}?signature=${SIG}`, { cookie });
    check('unknown signature → 404 PROOF_NOT_FOUND in the standard shape', missing.status === 404 && missing.json.error.code === 'PROOF_NOT_FOUND' && ERR_SHAPE(missing.json));
    close();
  }
  {
    const stub = { getTransaction: async () => { throw new MirrorError('PROOF_UNAVAILABLE', 'Solana RPC unreachable'); } };
    const { req, prove, close } = await startRoutes(stub);
    const cookie = await prove(keypair());
    const down = await req('GET', `${ROUTES.txproof}?signature=${SIG}`, { cookie });
    check('RPC down → 502 PROOF_UNAVAILABLE in the standard shape (the flag itself is unaffected)', down.status === 502 && down.json.error.code === 'PROOF_UNAVAILABLE' && ERR_SHAPE(down.json) && !/CoinGecko/.test(down.json.error.reason));
    close();
  }

  console.log('\nChallenge limiter keys on the real client (Audit47 A1); oversized bodies get a clean 400 (A2)');
  const flood = async (req, headers, n = 250) => {
    let okCount = 0;
    let limited = null;
    for (let i = 0; i < n && !limited; i++) {
      const r = await req('POST', ROUTES.challenge, {
        body: { address: b58(crypto.randomBytes(32)) },
        headers: typeof headers === 'function' ? headers(i) : headers,
      });
      if (r.status === 200) okCount += 1;
      else if (r.status === 429 && r.json.error && r.json.error.code === 'CHALLENGE_RATE_LIMITED') limited = r;
    }
    return { okCount, limited };
  };
  {
    const stub = { getTransaction: async () => { throw new MirrorError('PROOF_UNAVAILABLE'); } };
    const { req, close } = await startRoutes(stub);
    // The REAL production chain: [client-supplied junk…, the real
    // client IP Cloudflare appended, Render's rotating edge hop].
    // Rotating the junk AND the edge hop must not reset the budget —
    // the key is the entry just before the last hop.
    const REAL = '198.51.100.23';
    const { okCount, limited } = await flood(req, (i) => ({
      'x-forwarded-for': `10.0.0.${i % 250}, ${REAL}, 172.16.0.${i % 250}`,
    }));
    check('challenge limiter: the real chain (rotating junk + rotating edge hop) still limits on the CF-appended IP (429 after exactly 120)',
      Boolean(limited) && okCount === 120);
    const other = await req('POST', ROUTES.challenge, {
      body: { address: b58(crypto.randomBytes(32)) },
      headers: { 'x-forwarded-for': '10.9.9.9, 198.51.100.24, 172.16.0.99' },
    });
    check('challenge limiter: a different real client behind the same edge keeps its own budget', other.status === 200);
    close();
  }
  {
    const stub = { getTransaction: async () => { throw new MirrorError('PROOF_UNAVAILABLE'); } };
    const { req, close } = await startRoutes(stub);
    // CF-Connecting-IP wins over the whole XFF chain: rotate the
    // second-to-last XFF entry freely — the budget follows the CF
    // header, which Cloudflare overwrites and a client cannot forge.
    const { okCount, limited } = await flood(req, (i) => ({
      'cf-connecting-ip': '203.0.113.10',
      'x-forwarded-for': `10.1.0.${i % 250}, 192.0.2.${i % 250}, 172.16.1.1`,
    }));
    check('challenge limiter: CF-Connecting-IP takes precedence over XFF (429 after exactly 120 despite rotating XFF)',
      Boolean(limited) && okCount === 120);
    const other = await req('POST', ROUTES.challenge, {
      body: { address: b58(crypto.randomBytes(32)) },
      headers: { 'cf-connecting-ip': '203.0.113.11', 'x-forwarded-for': '192.0.2.1, 172.16.1.1' },
    });
    check('challenge limiter: a different CF-Connecting-IP keeps its own budget', other.status === 200);
    close();
  }
  {
    // No proxy headers at all: the key is the socket address. A fresh
    // module instance gives this block its own limiter map, so the
    // shared socket budget used by the flood test below is untouched.
    const stub = { getTransaction: async () => { throw new MirrorError('PROOF_UNAVAILABLE'); } };
    delete require.cache[require.resolve('../mirror/routes')];
    const { createMirrorRoutes: freshRoutes } = require('../mirror/routes');
    const { req, close } = await startRoutes(stub, freshRoutes);
    const { okCount, limited } = await flood(req, undefined);
    check('challenge limiter: headerless traffic keys on the socket address (429 after exactly 120)',
      Boolean(limited) && okCount === 120);
    close();
  }
  {
    const stub = { getTransaction: async () => { throw new MirrorError('PROOF_UNAVAILABLE'); } };
    const { req, close } = await startRoutes(stub);
    // Normalisation: the IPv4-mapped spelling and the plain spelling
    // of one address are one budget.
    const a = await flood(req, { 'cf-connecting-ip': '::ffff:198.51.100.77' });
    const mapped = await req('POST', ROUTES.challenge, {
      body: { address: b58(crypto.randomBytes(32)) },
      headers: { 'cf-connecting-ip': '198.51.100.77' },
    });
    check('challenge limiter: ::ffff:198.51.100.77 and 198.51.100.77 share one budget',
      Boolean(a.limited) && a.okCount === 120 && mapped.status === 429);
    // IPv6 case and compression are one budget too.
    const b = await flood(req, { 'cf-connecting-ip': '2001:DB8::1' });
    const expanded = await req('POST', ROUTES.challenge, {
      body: { address: b58(crypto.randomBytes(32)) },
      headers: { 'cf-connecting-ip': '2001:0db8:0000:0000:0000:0000:0000:0001' },
    });
    check('challenge limiter: 2001:DB8::1 and its expanded lowercase form share one budget',
      Boolean(b.limited) && b.okCount === 120 && expanded.status === 429);
    close();
  }
  {
    const stub = { getTransaction: async () => { throw new MirrorError('PROOF_UNAVAILABLE'); } };
    const { req, routes, close } = await startRoutes(stub);
    // The limiter map is hard-capped inside a window: seed it past the
    // cap with live (unexpired) keys, then a brand-new client must
    // still be served — the oldest windows are evicted to make room.
    const t0 = Date.now();
    for (let i = 0; i < 5000; i++) routes._challengeHits.set(`2001:0db9:0000:0000:0000:0000:0000:${i.toString(16).padStart(4, '0')}`, { count: 1, windowStart: t0 + i });
    const fresh = await req('POST', ROUTES.challenge, {
      body: { address: b58(crypto.randomBytes(32)) },
      headers: { 'cf-connecting-ip': '203.0.113.200' },
    });
    check('challenge limiter: the key map stays at its hard cap and still serves a new client (oldest evicted)',
      fresh.status === 200 && routes._challengeHits.size <= 4096);
    close();
  }
  {
    const stub = { getTransaction: async () => { throw new MirrorError('PROOF_UNAVAILABLE'); } };
    const { req, close } = await startRoutes(stub);
    const big = await req('POST', ROUTES.verify, { body: { address: b58(crypto.randomBytes(32)), pad: 'x'.repeat(8192) } });
    check('oversized body → a clean 400 BAD_REQUEST (response written, socket intact)',
      big.status === 400 && big.json.error && big.json.error.code === 'BAD_REQUEST' && /too large/.test(big.json.error.reason));
    close();
  }

  console.log('\nChallenge caps (Audit45 S7): the store and the route are bounded');
  {
    const { createProofStore, MAX_CHALLENGES_PER_ADDRESS, MAX_CHALLENGES_GLOBAL } = require('../mirror/proof');
    const store = createProofStore({ domain: 'cap.test' });
    const addr = b58(crypto.randomBytes(32));
    for (let i = 0; i < MAX_CHALLENGES_PER_ADDRESS + 3; i++) store.issueChallenge(addr);
    check('challenge store: one address holds at most the per-address cap (oldest evicted)',
      store._sizes().challenges === MAX_CHALLENGES_PER_ADDRESS);
    for (let i = 0; i < MAX_CHALLENGES_GLOBAL + 25; i++) store.issueChallenge(b58(crypto.randomBytes(32)));
    check('challenge store: the global cap bounds the Map no matter how many addresses ask',
      store._sizes().challenges <= MAX_CHALLENGES_GLOBAL);
  }
  {
    const stub = { getTransaction: async () => { throw new MirrorError('PROOF_UNAVAILABLE'); } };
    const { req, close } = await startRoutes(stub);
    let okCount = 0;
    let limited = null;
    for (let i = 0; i < 250 && !limited; i++) {
      const r = await req('POST', ROUTES.challenge, { body: { address: b58(crypto.randomBytes(32)) } });
      if (r.status === 200) okCount += 1;
      else if (r.status === 429 && r.json.error && r.json.error.code === 'CHALLENGE_RATE_LIMITED') limited = r;
    }
    check('challenge route: a flooding connection is rate-limited (429 CHALLENGE_RATE_LIMITED)',
      Boolean(limited) && okCount > 0);
    close();
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) { console.log('FAILURES:', failures.join(' | ')); process.exit(1); }
})().catch((e) => { console.error(e); process.exit(1); });
