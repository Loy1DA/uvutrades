'use strict';
/**
 * Wallet Mirror proof-receipt tests — the Zilla client and the
 * GET /api/mirror/proof route. Zero dependencies, no network: the MCP
 * portal is a mock fetch, the route is driven over a real local HTTP
 * server with a stub Zilla. Run: npm run test:proof
 */
const http = require('http');
const crypto = require('crypto');
const { createZillaClient, isTxSignature, parseRpcBody } = require('../mirror/zilla');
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
const TX_VIEW = {
  signature: SIG, source: 'fleet RPC', status: 'success', error: null,
  slot: 478046833, blockTime: 1796531317, feeLamports: 33244, feeSol: 0.000033244,
  instructionCount: 5, accountKeys: ['A'.repeat(44), 'B'.repeat(44)],
};

// ---- mock MCP portal ----------------------------------------------------
function mockPortal({ sse = false, toolError = false } = {}) {
  const calls = [];
  const fn = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, body });
    const headers = { get: (n) => (n.toLowerCase() === 'mcp-session-id' && body.method === 'initialize' ? 'sess-1' : null) };
    if (body.method === 'initialize') {
      return { ok: true, status: 200, headers, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } }) };
    }
    if (body.method === 'notifications/initialized') {
      return { ok: true, status: 202, headers, text: async () => '' };
    }
    if (body.method === 'tools/call') {
      const result = toolError
        ? { isError: true, content: [{ type: 'text', text: 'upstream broke' }] }
        : { content: [{ type: 'text', text: JSON.stringify(TX_VIEW) }] };
      const payload = JSON.stringify({ jsonrpc: '2.0', id: 2, result });
      return { ok: true, status: 200, headers, text: async () => (sse ? `event: message\ndata: ${payload}\n\n` : payload) };
    }
    throw new Error(`unexpected method ${body.method}`);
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
  console.log('\nZilla client: handshake, trim, cache');
  {
    const portal = mockPortal();
    const z = createZillaClient({ fetchImpl: portal });
    const p = see(await z.getTransaction(SIG));
    check('proof carries the trimmed fields', p.signature === SIG && p.status === 'success' && p.slot === 478046833 && p.blockTime === 1796531317 && p.feeSol === 0.000033244 && p.instructionCount === 5);
    check('proof drops the bulky fields (no accountKeys, no lamports)', !('accountKeys' in p) && !('feeLamports' in p) && !('source' in p));
    const methods = portal.calls.map((c) => c.body.method);
    check('handshake runs initialize before tools/call', methods[0] === 'initialize' && methods[methods.length - 1] === 'tools/call');
    const callReq = portal.calls.find((c) => c.body.method === 'tools/call');
    check('tools/call names the Zilla tool and the signature, with the session header', callReq.body.params.name === 'zilla_zilla_get_transaction' && callReq.body.params.arguments.signature === SIG && callReq.init.headers['mcp-session-id'] === 'sess-1');
    const before = portal.calls.length;
    const p2 = await z.getTransaction(SIG);
    check('second read is a cache hit — no new portal calls', portal.calls.length === before && p2 === p);
  }
  {
    const z = createZillaClient({ fetchImpl: mockPortal({ sse: true }) });
    const p = await z.getTransaction(SIG);
    check('an SSE-framed answer parses to the same proof', p.slot === 478046833 && p.status === 'success');
    check('parseRpcBody takes the last data: line', parseRpcBody('data: {"a":1}\ndata: {"a":2}\n').a === 2);
  }
  {
    const z = createZillaClient({ fetchImpl: mockPortal({ toolError: true }) });
    let err = null;
    try { await z.getTransaction(SIG); } catch (e) { err = e; }
    check('a tool error becomes PROOF_UNAVAILABLE, never a raw leak', err instanceof MirrorError && err.code === 'PROOF_UNAVAILABLE' && !/upstream broke/.test(err.reason || '') && !/CoinGecko/.test(err.reason || ''));
  }
  {
    const portal = mockPortal();
    const z = createZillaClient({ fetchImpl: portal });
    let err = null;
    try { await z.getTransaction('not-a-signature'); } catch (e) { err = e; }
    check('a malformed signature is BAD_REQUEST before any fetch', err instanceof MirrorError && err.code === 'BAD_REQUEST' && portal.calls.length === 0);
    check('isTxSignature: a wallet address is not a signature', isTxSignature(SIG) === true && isTxSignature('So11111111111111111111111111111111111111112') === false && isTxSignature('') === false && isTxSignature(null) === false);
  }

  console.log('\nProof route: gated, validated, display-only');
  const ERR_SHAPE = (j) => Object.keys(j).length === 1 && j.error && Object.keys(j.error).sort().join() === 'code,reason';
  function startRoutes(zilla) {
    const routes = createMirrorRoutes({
      client: createWalletClient({ apiKey: 'CG-TESTKEY-proof', plan: 'pro', fetchImpl: async () => { throw new Error('CoinGecko must not be called by the proof route'); } }),
      zilla,
      domain: 'paper-desk.test',
    });
    const srv = http.createServer((req, res) => routes.handle(req, res, new URL(req.url, 'http://x')));
    return new Promise((r) => srv.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${srv.address().port}`;
      const req = async (method, p, { body, cookie } = {}) => {
        const res = await fetch(base + p, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
        const text = await res.text(); see(text);
        return { status: res.status, json: JSON.parse(text), setCookie: res.headers.get('set-cookie') };
      };
      const prove = async (kp) => {
        const ch = await req('POST', ROUTES.challenge, { body: { address: kp.address } });
        const v = await req('POST', ROUTES.verify, { body: { address: kp.address, message: ch.json.message, signature: kp.sign(ch.json.message) } });
        return v.setCookie.split(';')[0];
      };
      r({ srv, req, prove, close: () => srv.close() });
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
    check('proven + malformed signature → 400 BAD_REQUEST, Zilla untouched', bad.status === 400 && bad.json.error.code === 'BAD_REQUEST' && seen.length === 0);
    const good = await req('GET', `${ROUTES.txproof}?signature=${SIG}`, { cookie });
    check('proven + real signature → 200 with the trimmed proof', good.status === 200 && good.json.slot === 478046833 && good.json.status === 'success' && seen.join() === SIG);
    close();
  }
  {
    const stub = { getTransaction: async () => { throw new MirrorError('PROOF_UNAVAILABLE', 'proof source unreachable'); } };
    const { req, prove, close } = await startRoutes(stub);
    const cookie = await prove(keypair());
    const down = await req('GET', `${ROUTES.txproof}?signature=${SIG}`, { cookie });
    check('portal down → 502 PROOF_UNAVAILABLE in the standard shape (the flag itself is unaffected)', down.status === 502 && down.json.error.code === 'PROOF_UNAVAILABLE' && ERR_SHAPE(down.json) && !/CoinGecko/.test(down.json.error.reason));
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
