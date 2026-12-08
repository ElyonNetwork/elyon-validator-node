// node --test "dashboard/test/*.test.js"       (needs the packages of package.json: run it inside the node image)
// What visitors may send to a node, and what they get back.
'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), http = require('node:http'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const express = require('express'), { Wallet } = require('ethers'), { Web3 } = require('web3');
const D = path.join(__dirname, '..'), guard = require(path.join(D, 'guard.js')), { mountDesk, signInText, cleanText } = require(path.join(D, 'desk.js')), lb = require(path.join(D, 'leaderboard.js'));
const sum = (a) => Web3.utils.toChecksumAddress(a.toLowerCase());
const serve = async (app) => { const s = app.listen(0, '127.0.0.1'); await new Promise((r) => s.once('listening', r)); s.unref(); const port = s.address().port; return { port, close: () => s.close(), async call(method, p, body, headers = {}) { const r = await new Promise((ok, no) => { const q = http.request({ host: '127.0.0.1', port, method, path: p, headers: { 'Content-Type': 'application/json', ...headers } }, (x) => { let t = ''; x.on('data', (d) => { t += d; }); x.on('end', () => ok({ status: x.statusCode, text: t })); }); q.on('error', no); q.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)); }); let json = null; try { json = JSON.parse(r.text); } catch {} return { ...r, json }; } }; };
const req = (peer, headers = {}) => ({ socket: { remoteAddress: peer }, headers });

test('the visitor address cannot be chosen by the visitor', () => {
  const ip = (peer, h) => guard.clientIp(req(peer, h));
  // straight to the port: no header counts
  assert.equal(ip('203.0.113.9', { 'cf-connecting-ip': '10.0.0.1', 'x-real-ip': '10.0.0.1', 'x-forwarded-for': '1.2.3.4' }), '203.0.113.9');
  assert.equal(ip('::ffff:203.0.113.9', { 'x-forwarded-for': '1.2.3.4' }), '203.0.113.9');
  // behind our proxy, which writes X-Real-IP itself and appends to X-Forwarded-For
  assert.equal(ip('172.18.0.30', { 'x-real-ip': '198.51.100.7', 'x-forwarded-for': '1.2.3.4, 198.51.100.7' }), '198.51.100.7');
  assert.equal(ip('172.18.0.30', { 'x-forwarded-for': '6.6.6.6, 198.51.100.7' }), '198.51.100.7');
  assert.equal(ip('172.18.0.30', { 'x-real-ip': '198.51.100.7', 'cf-connecting-ip': '6.6.6.6' }), '198.51.100.7', 'Cloudflare header without Cloudflare');
  // Cloudflare in front of the proxy, proxy without real-ip set-up
  assert.equal(ip('172.18.0.30', { 'x-real-ip': '162.158.1.1', 'cf-connecting-ip': '198.51.100.7' }), '198.51.100.7');
  assert.equal(ip('162.158.1.1', { 'cf-connecting-ip': '2001:db8::7' }), '2001:db8::7');
  // internal services, nonsense values
  assert.equal(ip('172.18.0.12', {}), '172.18.0.12');
  assert.equal(ip('172.18.0.12', { 'x-real-ip': 'x'.repeat(9000), 'x-forwarded-for': 'a, b' }), '172.18.0.12');
  for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fc00::1', 'fe80::1', '', 'abc']) assert.ok(guard.isPrivate(a), a);
  for (const a of ['8.8.8.8', '172.15.0.1', '172.32.0.1', '2606:4700::1']) assert.ok(!guard.isPrivate(a), a);
  // one line is one visitor, whatever address it picks inside its /64
  assert.equal(guard.visitorKey('2001:db8:1:2:3:4:5:6'), guard.visitorKey('2001:db8:1:2::9')); assert.notEqual(guard.visitorKey('2001:db8:1:2::1'), guard.visitorKey('2001:db8:1:3::1'));
  assert.equal(guard.visitorKey('8.8.8.8'), '8.8.8.8');
});

test('limits count and forget', () => {
  let t = 0; const h = guard.hitLimit(3, 1000, () => t);
  assert.deepEqual([h.take('a'), h.take('a'), h.take('a'), h.take('a'), h.take('b')], [true, true, true, false, true]);
  t = 1001; assert.equal(h.take('a'), true);
  for (let i = 0; i < 70000; i++) h.take('x' + i); assert.ok(h.size() <= 60001, String(h.size()));
});

function app(opts = {}) {
  const a = express(); a.use(express.json()); const logged = [];
  guard.installParams(a, sum);
  const rules = { isPublicNode: () => opts.public !== false, isSignedIn: (q) => q.headers.authorization === 'Bearer admin', log: (x) => logged.push(x) };
  a.use('/api', guard.publicErrors(rules)); a.use(guard.refuseKeys(rules));
  a.get('/api/balance/:address', (q, r) => r.json({ address: q.params.address })); a.get('/api/tx/:hash', (q, r) => r.json({ hash: q.params.hash })); a.get('/api/block/:blockId', (q, r) => r.json({ id: q.params.blockId }));
  a.get('/api/lb/nodes/:month', (q, r) => r.json({ month: q.params.month })); a.get('/api/apos/vpackages/:validator', (q, r) => r.json({ v: q.params.validator }));
  a.post('/api/apos/delegate', (q, r) => r.json({ got: 'key' })); a.post('/api/auth/key-login', (q, r) => r.json({ login: 1 })); a.post('/api/fail', (q, r) => r.status(q.body.status || 500).json({ error: q.body.error, reason: q.body.reason }));
  a.logged = logged; return a;
}

test('malformed addresses, hashes, blocks and months are a 400', async () => {
  const s = await serve(app()), A = '0x3e1101d5b8273394c7b0b5b25bd9628cf03da86e';
  for (const p of ['/api/balance/abc', '/api/balance/0x123', '/api/balance/%00', "/api/balance/0x'%20OR%201=1--", '/api/balance/' + A + 'ff', '/api/tx/0x12', '/api/tx/latest', '/api/block/abc', '/api/block/-1', '/api/block/1e99', '/api/block/0x' + 'f'.repeat(80), '/api/lb/nodes/9999999', '/api/lb/nodes/1;drop', '/api/apos/vpackages/0xzz', '/api/apos/vpackages/' + 'a'.repeat(65), '/api/apos/vpackages/a%0ab'])
    assert.equal((await s.call('GET', p)).status, 400, p);
  assert.equal((await s.call('GET', '/api/balance/' + A)).json.address, '0x3E1101D5b8273394C7b0B5B25bD9628cf03dA86E');
  assert.equal((await s.call('GET', '/api/balance/0x3E1101d5B8273394C7b0B5B25bD9628cf03dA86e')).json.address, '0x3E1101D5b8273394C7b0B5B25bD9628cf03dA86E', 'a wrong checksum is not an error');
  for (const b of ['latest', '0', '6983697', '0x6a8f51', '0x' + 'a'.repeat(64)]) assert.equal((await s.call('GET', '/api/block/' + b)).status, 200, b);
  assert.equal((await s.call('GET', '/api/lb/nodes/current')).status, 200); assert.equal((await s.call('GET', '/api/apos/vpackages/ELYON-7')).json.v, 'ELYON-7');
  s.close();
});

test('a public node takes no private keys; the admin and an operator\'s own node still work', async () => {
  const s = await serve(app()), o = await serve(app({ public: false })), key = { privateKey: '0x' + '11'.repeat(32) };
  for (const b of [key, { PrivateKey: 'x' }, { private_key: 'x' }, { mnemonic: 'a b c' }, { seedPhrase: 'a b c' }]) { const r = await s.call('POST', '/api/apos/delegate', b); assert.equal(r.status, 403); assert.equal(r.json.code, 'no-keys'); }
  assert.equal((await s.call('POST', '/API/APOS/Delegate/', key)).status, 403, 'other spelling of the path');
  assert.equal((await s.call('POST', '/api/apos/delegate', key, { Authorization: 'Bearer admin' })).status, 200);
  assert.equal((await s.call('POST', '/api/auth/key-login', key)).status, 200);
  assert.equal((await s.call('POST', '/api/apos/delegate', {})).status, 200);
  assert.equal((await o.call('POST', '/api/apos/delegate', key)).status, 200);
  s.close(); o.close();
});

test('internal error texts stay in the log', async () => {
  const a = app(), s = await serve(a), o = await serve(app({ public: false }));
  const ask = async (body, h) => { const r = await s.call('POST', '/api/fail', body, h); return [r.status, r.json.error]; };
  assert.deepEqual(await ask({ error: "ENOENT: no such file or directory, open '/data/feedback/index.json'" }), [500, 'This node could not complete the request. Please try again later.']);
  assert.ok(a.logged.some((x) => /ENOENT/.test(x)));
  assert.deepEqual(await ask({ error: 'request to http://127.0.0.1:8540/ failed, reason: connect ECONNREFUSED' }), [500, 'This node could not complete the request. Please try again later.']);
  assert.deepEqual(await ask({ error: 'Web3 validator found 1 error[s]:\nvalue "abc" at "/0" must pass "address" validation' }), [400, 'invalid request']);
  assert.deepEqual(await ask({ error: 'address.toLowerCase is not a function' }), [400, 'invalid request']);
  assert.deepEqual(await ask({ error: 'execution reverted: UNP: below minimum\n at /dashboard/node_modules/x.js' }), [400, 'execution reverted: UNP: below minimum']);
  assert.deepEqual(await ask({ error: "Returned values aren't valid, did it run Out of Gas?" }), [503, 'Not available right now. Please try again later.']);
  assert.deepEqual(await ask({ error: 'The faucet is out of test ELN for the moment.', reason: 'faucet_empty', status: 503 }), [503, 'The faucet is out of test ELN for the moment.']);
  assert.deepEqual(await ask({ error: 'ENOENT /data/x' }, { Authorization: 'Bearer admin' }), [500, 'ENOENT /data/x'], 'the signed-in admin sees the cause');
  assert.equal((await o.call('POST', '/api/fail', { error: 'ENOENT /data/x' })).json.error, 'ENOENT /data/x', "and so does an operator on the own node");
  s.close(); o.close();
});

test('a picture is what its bytes say', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]);
  assert.equal(guard.imageType(png), 'image/png'); assert.equal(guard.imageType(Buffer.from('ffd8ffe000104a46494600010100', 'hex')), 'image/jpeg');
  assert.equal(guard.imageType(Buffer.from('GIF89a..........')), 'image/gif'); assert.equal(guard.imageType(Buffer.from('RIFF....WEBPVP8 ')), 'image/webp');
  for (const b of ['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', '<html><script>1</script>', '%PDF-1.7 ........', 'RIFF....WAVEfmt ', '', 'GIF87']) assert.equal(guard.imageType(Buffer.from(b)), null, b.slice(0, 20));
  const f = path.join(os.tmpdir(), 'pic-' + process.pid); fs.writeFileSync(f, png); assert.equal(guard.imageFileType(f), 'image/png'); fs.writeFileSync(f, 'x'); assert.equal(guard.imageFileType(f), null); fs.unlinkSync(f);
});

test('an address typed in by the admin never leads into the host\'s own network', async () => {
  for (const u of ['http://127.0.0.1:8540', 'http://2130706433/', 'http://0x7f.1/', 'http://[::1]:3000', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:7f00:1]/', 'http://169.254.169.254/latest', 'http://localhost/', 'http://localhost./', 'http://x.internal', 'http://10.0.0.5', 'http://0.0.0.0:3000', 'http://[fd00::1]', 'ftp://example.com', 'file:///etc/passwd', 'http://a:b@example.com', 'nonsense', '', null])
    assert.throws(() => guard.checkPublicUrl(u), undefined, String(u));
  for (const u of ['https://mainnet.elyon.network', 'http://72.144.161.171:3000', 'https://example.com/x']) assert.ok(guard.checkPublicUrl(u));
  const l = await serve(express().get('/x', (q, r) => r.json({ secret: 1 })));
  // a name that leads to a private address is refused at connection time
  await new Promise((done) => guard.publicLookup('localhost', { all: true }, (e) => { assert.equal(e && e.code, 'EPRIVATE'); done(); }));
  await assert.rejects(guard.getPublicJson('http://127.0.0.1:' + l.port + '/x'));
  process.env.ALLOW_LOOPBACK_FETCH = '1'; assert.deepEqual(await guard.getPublicJson('http://127.0.0.1:' + l.port + '/x'), { secret: 1 }); delete process.env.ALLOW_LOOPBACK_FETCH;
  l.close();
});

test('one visitor cannot use up the node through JSON-RPC', async () => {
  let t = 1e6; const b = guard.rpcBudget({ msPerMinute: 1000, wideLogs: 1, waiting: 1, waitMs: 60, now: () => t });
  const spend = (ms) => async () => { t += ms; return 'ok'; };
  assert.deepEqual(await b.run('a', { method: 'eth_call' }, 0, spend(600)), { out: 'ok' }); assert.deepEqual(await b.run('a', { method: 'eth_call' }, 0, spend(600)), { out: 'ok' });
  assert.deepEqual(await b.run('a', { method: 'eth_chainId' }, 0, spend(1)), { over: true }, 'budget used up'); assert.deepEqual(await b.run('b', { method: 'eth_chainId' }, 0, spend(1)), { out: 'ok' }, 'others are not affected');
  t += 61_000; assert.deepEqual(await b.run('a', { method: 'eth_call' }, 0, spend(1)), { out: 'ok' }, 'a minute later');
  // how many blocks a filter covers
  const head = 7_000_000, span = (f) => b.span([f], head);
  assert.equal(span({ fromBlock: '0x0', toBlock: 'latest' }), head + 1); assert.equal(span({ fromBlock: 'earliest' }), head + 1); assert.equal(span({}), 1); assert.equal(span({ fromBlock: 'latest' }), 1); assert.equal(span({ fromBlock: '0x10', toBlock: '0x1f' }), 16);
  assert.equal(span({ fromBlock: 'junk' }), head + 1, 'unreadable counts as everything'); assert.equal(span({ blockHash: '0x' + 'a'.repeat(64) }), 1); assert.equal(span({ fromBlock: '0x0', toBlock: '0xffffffffffff' }), head + 1); assert.equal(b.span(undefined, head), 1);
  // wide searches take turns; the line is short
  const wide = { method: 'eth_getLogs', params: [{ fromBlock: '0x0' }] }; let open; const gate = new Promise((r) => { open = r; });
  const first = b.run('c', wide, head, () => gate), second = b.run('d', wide, head, async () => 2), third = await b.run('e', wide, head, async () => 3);
  assert.deepEqual(third, { busy: true }); assert.deepEqual(await b.run('f', { method: 'eth_getLogs', params: [{ fromBlock: '0x6acfc0', toBlock: 'latest' }] }, 7_000_000, async () => 'small'), { out: 'small' }, 'narrow searches are not held up');
  open('done'); assert.deepEqual([await first, await second], [{ out: 'done' }, { out: 2 }]);
  // one visitor's costly calls run a few at a time, in order; cheap calls and other visitors do not wait for them
  const c = guard.rpcBudget({ perVisitor: 2, visitorLine: 3 }), hold = [], ran = [], costly = (i) => c.run('v', { method: 'eth_call' }, 0, () => new Promise((r) => { ran.push(i); hold.push(r); })), jobs = [0, 1, 2, 3, 4].map(costly); await new Promise(setImmediate);
  assert.deepEqual(ran, [0, 1]); assert.deepEqual(await costly(5), { over: true }, 'the line is full'); assert.deepEqual(await c.run('v', { method: 'eth_chainId' }, 0, async () => 1), { out: 1 }); assert.deepEqual(await c.run('w', { method: 'eth_call' }, 0, async () => 1), { out: 1 });
  while (ran.length < 5 || hold.length) { hold.shift()('x'); await new Promise(setImmediate); await new Promise(setImmediate); } assert.deepEqual(ran, [0, 1, 2, 3, 4]); assert.deepEqual(await Promise.all(jobs), Array(5).fill({ out: 'x' })); assert.deepEqual(await Promise.all([6, 7].map((i) => c.run('v', { method: 'eth_estimateGas' }, 0, async () => i))), [{ out: 6 }, { out: 7 }], 'places are free again');
  await assert.rejects(c.run('v', { method: 'eth_call' }, 0, async () => { throw new Error('x'); })); await assert.rejects(c.run('v', { method: 'eth_call' }, 0, async () => { throw new Error('x'); })); await assert.rejects(c.run('v', { method: 'eth_call' }, 0, async () => { throw new Error('x'); })); assert.deepEqual(await c.run('v', { method: 'eth_call' }, 0, async () => 8), { out: 8 });
  const slow = b.run('g', wide, head, () => new Promise((r) => setTimeout(r, 200, 1))); assert.deepEqual(await b.run('h', wide, head, async () => 1), { busy: true }, 'waits only so long'); await slow;
  await assert.rejects(b.run('i', wide, head, async () => { throw new Error('x'); })); assert.deepEqual(await b.run('j', wide, head, async () => 1), { out: 1 }, 'a failed search gives its slot back');
});

const registry = (o = {}) => { const call = (v) => ({ call: async () => { if (v instanceof Error) throw v; return v; } }); const low = (a) => String(a).toLowerCase(), act = new Set((o.active || []).map(low)); return { methods: {
  isValidatorActive: (a) => call(act.has(low(a))), admin: () => call(o.admin), codeToValidator: (c) => call((o.codes || {})[c] || '0x' + '0'.repeat(40)), getValidatorInfo: (a) => call({ status: act.has(low(a)) || low(a) === low(o.admin) ? 2 : 0 }),
  validatorPackages: (v, i) => call(i === 0 ? { id: 1, name: 'Gold', lockSeconds: 86400 * 30, rateBps: 1200, penaltyBps: 500, minAmountWei: 10n ** 18n } : { id: 0 }) } }; };
const VAL = new Wallet('0x' + '21'.repeat(32)), DEL = new Wallet('0x' + '22'.repeat(32)), EVIL = new Wallet('0x' + '23'.repeat(32)), ADM = new Wallet('0x' + '24'.repeat(32));

test('only validators of the chain count as validators', async () => {
  let reads = 0, t = 0; const reg = registry({ active: [VAL.address] }), k = guard.validatorLookup({ now: () => t, getRegistry: () => { reads++; return reg; }, getStaking: () => ({ methods: { validators: (a) => ({ call: async () => ({ active: a === ADM.address.toLowerCase() }) }) } }) });
  assert.equal(await k(VAL.address), 'relayer'); assert.equal(await k(ADM.address), 'producer'); assert.equal(await k(EVIL.address), null); for (const x of ['x', null, [VAL.address], {}]) assert.equal(await k(x), null);
  const n = reads; await k(VAL.address); await k(VAL.address.toLowerCase()); assert.equal(reads, n, 'kept for a minute'); t = 61_000; await k(VAL.address); assert.equal(reads, n + 1);
  await assert.rejects(guard.validatorLookup({ getRegistry: () => ({ methods: { isValidatorActive: () => ({ call: async () => { throw new Error('node down'); } }) } }), getStaking: () => null })(VAL.address));
});

test('heartbeats: strangers are not counted, and a signing node cannot be impersonated', async () => {
  process.env.DATA_DIR = os.tmpdir();
  const a = express(); a.use(express.json()); const web3 = new Web3('http://127.0.0.1:1');
  lb.mountLeaderboard(a, { web3, requireAuth: (q, r) => r.status(401).end(), getAdminWallet: () => null, getConfig: () => ({ chainId: 55452773 }), validatorKind: async (x) => [VAL.address, DEL.address].map((y) => y.toLowerCase()).includes(x.toLowerCase()) ? 'relayer' : null });
  const s = await serve(a), beat = async (b) => { const r = await s.call('POST', '/api/lb/heartbeat', b); return [r.status, r.json && r.json.counted]; };
  assert.deepEqual(await beat({ address: EVIL.address }), [200, false]);
  for (const b of [{}, { address: 'x' }, { address: [VAL.address] }, { address: { a: 1 } }, { address: 7 }]) assert.equal((await beat(b))[0], 400, JSON.stringify(b));
  assert.deepEqual(await beat({ address: DEL.address }), [200, true], 'nodes of earlier versions do not sign');
  const at = Date.now(), sig = await VAL.signMessage(lb.beatText(55452773, VAL.address, at));
  assert.deepEqual(await beat({ address: VAL.address, at, sig }), [200, true]);
  assert.deepEqual(await beat({ address: VAL.address }), [200, false], 'from now on only signed beats count for it');
  assert.equal((await beat({ address: VAL.address, at, sig: await EVIL.signMessage(lb.beatText(55452773, VAL.address, at)) }))[0], 403); assert.equal((await beat({ address: VAL.address, at: at - 3_600_000, sig }))[0], 403); assert.equal((await beat({ address: VAL.address, at, sig: 'junk' }))[0], 403);
  assert.deepEqual((await s.call('GET', '/api/lb/uptime-status')).json, { nodes: [] });
  s.close();
});

// ── Delegation desk
async function deskNode(cfg, extra = {}) {
  const a = express(); a.use(express.json()); guard.installParams(a, sum); const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-'));
  mountDesk(a, { dataDir: dir, getConfig: () => cfg, getRegistry: () => registry({ active: [VAL.address], admin: ADM.address, codes: { GOLD: VAL.address } }), isSignedIn: (q) => q.headers.authorization === 'Bearer operator', log: () => {}, ...extra });
  const s = await serve(a); s.dir = dir; s.host = '127.0.0.1:' + s.port;
  s.login = async (w, as = w.address, host) => { const c = (await s.call('GET', '/api/desk/challenge?address=' + as)).json; const text = host ? c.message.replaceAll(s.host, host) : c.message; return s.call('POST', '/api/desk/session', { address: as, nonce: c.nonce, signature: await w.signMessage(text) }); };
  s.as = async (w) => ({ 'X-Desk-Session': (await s.login(w)).json.token }); return s;
}

test('desk: without the wallet\'s signature nobody reads or writes', async () => {
  const s = await deskNode({ chainId: 55452773, aposRegistry: '0x1' });
  // an address and a claim, which used to be enough
  assert.equal((await s.call('POST', '/api/desk/request', { validator: VAL.address, delegator: DEL.address, message: 'hello, I am this wallet' })).status, 401);
  assert.equal((await s.call('GET', '/api/desk/for-delegator/' + DEL.address)).status, 401); assert.equal((await s.call('GET', '/api/desk/for-validator/' + VAL.address)).status, 401);
  // somebody else's signature, another site's text, an old or invented number
  assert.equal((await s.login(EVIL, DEL.address)).status, 403); assert.equal((await s.login(DEL, DEL.address, 'evil.example')).status, 403);
  const c = (await s.call('GET', '/api/desk/challenge?address=' + DEL.address)).json;
  assert.match(c.message, /^127\.0\.0\.1:\d+ wants you to sign in with your Ethereum account:\n0x[0-9a-fA-F]{40}\n\n/); assert.match(c.message, /sends no transaction/); assert.match(c.message, /\nChain ID: 55452773\n/);
  const forged = Date.now().toString(16).padStart(12, '0') + 'ab'.repeat(16); assert.equal((await s.call('POST', '/api/desk/session', { address: DEL.address, nonce: forged, signature: await DEL.signMessage(signInText({ host: s.host, address: DEL.address, chainId: 55452773, nonce: forged })) })).status, 400);
  for (const b of [{}, { address: [DEL.address] }, { address: DEL.address, nonce: c.nonce, signature: 'x' }, { address: DEL.address, nonce: {}, signature: '0x' + '1'.repeat(130) }]) assert.equal((await s.call('POST', '/api/desk/session', b)).status, 400);
  assert.equal((await s.call('GET', '/api/desk/challenge?address=abc')).status, 400);
  const d = await s.as(DEL), v = await s.as(VAL), e = await s.as(EVIL);
  // a real conversation
  const r = await s.call('POST', '/api/desk/request', { code: 'GOLD', message: 'Hello \u202eevil\u0007 there', vpkgIdx: 0 }, d); assert.equal(r.status, 200, r.text); assert.equal(r.json.id, 1);
  assert.equal((await s.call('POST', '/api/desk/request', { validator: VAL.address, delegator: DEL.address, message: 'second line' }, d)).json.id, 1, 'same conversation');
  const seen = (await s.call('GET', '/api/desk/for-validator/' + VAL.address, undefined, v)).json.threads; assert.equal(seen.length, 1); assert.equal(seen[0].delegator, DEL.address); assert.equal(seen[0].vpkg.name, 'Gold'); assert.equal(seen[0].messages[0].body, 'Hello  evil  there');
  // a session is good for its own wallet only
  assert.equal((await s.call('POST', '/api/desk/request', { validator: VAL.address, delegator: DEL.address, message: 'in your name' }, e)).status, 401);
  assert.equal((await s.call('GET', '/api/desk/for-delegator/' + DEL.address, undefined, e)).status, 401); assert.equal((await s.call('GET', '/api/desk/for-validator/' + VAL.address, undefined, e)).status, 401);
  assert.equal((await s.call('POST', '/api/desk/1/reply', { from: 'validator', address: VAL.address, body: 'send ELN here' }, e)).status, 404); assert.equal((await s.call('POST', '/api/desk/1/status', { address: VAL.address, status: 'accepted' }, e)).status, 404);
  assert.equal((await s.call('POST', '/api/desk/1/reply', { from: 'validator', address: VAL.address, body: 'send ELN here' }, d)).status, 403, 'a delegator is not the validator'); assert.equal((await s.call('POST', '/api/desk/1/status', { address: VAL.address, status: 'accepted' }, d)).status, 403);
  const bent = d['X-Desk-Session'].replace(/^0x[0-9a-f]{40}/, VAL.address.toLowerCase()); assert.equal((await s.call('GET', '/api/desk/for-validator/' + VAL.address, undefined, { 'X-Desk-Session': bent })).status, 401); for (const x of ['', 'x', 'a.b.c', 'x'.repeat(5000)]) assert.equal((await s.call('GET', '/api/desk/for-validator/' + VAL.address, undefined, { 'X-Desk-Session': x })).status, 401);
  // the validator answers and decides
  assert.equal((await s.call('POST', '/api/desk/1/reply', { body: 'welcome' }, v)).status, 200); assert.equal((await s.call('POST', '/api/desk/1/status', { status: 'accepted' }, v)).status, 200); assert.equal((await s.call('POST', '/api/desk/1/status', { status: 'hacked' }, v)).status, 400);
  const mine = (await s.call('GET', '/api/desk/for-delegator/' + DEL.address, undefined, d)).json.threads[0]; assert.equal(mine.status, 'accepted'); assert.deepEqual(mine.messages.map((m) => m.from), ['delegator', 'delegator', 'validator', 'validator']);
  // wrong input is told, never a 500
  for (const [p, b, st] of [['/api/desk/request', { validator: VAL.address, message: 'a' }, 400], ['/api/desk/request', { validator: EVIL.address, message: 'hello' }, 404], ['/api/desk/request', { validator: ADM.address, message: 'hello' }, 400], ['/api/desk/request', { validator: VAL.address, message: { a: 1 } }, 400], ['/api/desk/request', { validator: VAL.address, message: 'hello', vpkgIdx: 9 }, 400], ['/api/desk/request', { validator: VAL.address, message: 'hello', vpkgIdx: 'x' }, 400], ['/api/desk/99/reply', { body: 'x' }, 404], ['/api/desk/1;2/reply', { body: 'x' }, 404], ['/api/desk/%2e%2e%2fauth/reply', { body: 'x' }, 404], ['/api/desk/1/reply', { body: '' }, 400]]) assert.equal((await s.call('POST', p, b, d)).status, st, p + JSON.stringify(b));
  await new Promise((r) => setTimeout(r, 1800)); const f = path.join(s.dir, 'delegation-desk.json'); assert.equal(JSON.parse(fs.readFileSync(f)).threads.length, 1); assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  s.close();
});

test('desk: limits per wallet and per line, sessions end, old conversations stay', async () => {
  let t = Date.now(); const dirCfg = { chainId: 1, aposRegistry: '0x1' }, s = await deskNode(dirCfg, { now: () => t });
  const d = await s.as(DEL); let last; for (let i = 0; i < 31; i++) last = await s.call('POST', '/api/desk/request', { validator: VAL.address, message: 'hello ' + i }, d); assert.equal(last.status, 429);
  const c = (await s.call('GET', '/api/desk/challenge?address=' + DEL.address)).json, signature = await DEL.signMessage(c.message); t += 11 * 60_000; assert.equal((await s.call('POST', '/api/desk/session', { address: DEL.address, nonce: c.nonce, signature })).status, 400, 'a signature is good for ten minutes');
  t += 12 * 3600_000; assert.equal((await s.call('GET', '/api/desk/for-delegator/' + DEL.address, undefined, d)).status, 401, 'session over'); assert.equal((await s.call('GET', '/api/desk/for-delegator/' + DEL.address, undefined, await s.as(DEL))).json.threads[0].messages.length, 30);
  s.close();
  // the store of earlier versions is read as it is, with whatever spelling of addresses it has; a damaged one is kept aside
  const old = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-')); fs.writeFileSync(path.join(old, 'delegation-desk.json'), JSON.stringify({ seq: 7, threads: [{ id: 7, validator: VAL.address, delegator: DEL.address.toLowerCase(), status: 'open', createdAt: 1, updatedAt: 1, messages: [{ from: 'delegator', body: 'old', at: 1 }] }] }));
  const o = await deskNode(dirCfg, { dataDir: old }); assert.equal((await o.call('GET', '/api/desk/for-delegator/' + DEL.address, undefined, await o.as(DEL))).json.threads[0].messages[0].body, 'old'); o.close();
  fs.writeFileSync(path.join(old, 'delegation-desk.json'), '{broken'); const b = await deskNode(dirCfg, { dataDir: old }); assert.deepEqual((await b.call('GET', '/api/desk/for-delegator/' + DEL.address, undefined, await b.as(DEL))).json.threads, []); assert.ok(fs.readdirSync(old).some((x) => /damaged/.test(x))); b.close();
});

test('desk: an operator\'s node signs with its own key and passes on only the validator\'s calls', async () => {
  const admin = await deskNode({ chainId: 55452773, aposRegistry: '0x1' }), d = await admin.as(DEL); await admin.call('POST', '/api/desk/request', { validator: VAL.address, message: 'hello' }, d);
  const asked = []; const cfg = { role: 'operator', chainId: 55452773, adminBootstrapUrl: 'http://' + admin.host + '/', validatorKey: VAL.privateKey };
  const node = await deskNode(cfg, { fetchFn: (u, o) => { asked.push([u, JSON.stringify(o)]); return fetch(u, o); } }), me = { Authorization: 'Bearer operator' };
  assert.equal((await node.call('GET', '/api/desk/for-validator/' + VAL.address)).status, 401, 'not signed in to the own node'); assert.equal(asked.length, 0);
  assert.equal((await node.call('GET', '/api/desk/for-validator/' + VAL.address, undefined, me)).json.threads.length, 1);
  assert.equal((await node.call('POST', '/api/desk/1/reply', { body: 'hi there' }, me)).status, 200); assert.equal((await node.call('POST', '/api/desk/1/status', { status: 'accepted' }, me)).status, 200);
  assert.equal((await admin.call('GET', '/api/desk/for-delegator/' + DEL.address, undefined, d)).json.threads[0].status, 'accepted');
  assert.ok(!asked.some((x) => x.join().includes(VAL.privateKey.slice(2))), 'the key stays on the node');
  assert.equal((await node.call('GET', '/api/desk/for-validator/' + EVIL.address, undefined, me)).status, 401, 'only the own validator');
  for (const p of ['/api/desk/%2e%2e/reply', '/api/desk/..%2f..%2fapi%2fauth/status', '/api/desk/1%2f..%2f2/reply']) { const n = asked.length; assert.equal((await node.call('POST', p, { body: 'x', status: 'open' }, me)).status, 404, p); assert.equal(asked.length, n, p); }
  assert.equal((await node.call('POST', '/api/desk/request', { validator: VAL.address, message: 'hello' }, me)).status, 404, 'delegators use the official site');
  // after a restart of the admin node the session is renewed by itself; an admin node cannot make this node sign its own words
  const again = await deskNode({ chainId: 55452773, aposRegistry: '0x1' }); cfg.adminBootstrapUrl = 'http://' + again.host; assert.equal((await node.call('GET', '/api/desk/for-validator/' + VAL.address, undefined, me)).status, 200);
  const bad = express(); bad.get('/api/desk/challenge', (q, r) => r.json({ nonce: 'I hereby transfer everything', message: 'x' })); const b = await serve(bad); cfg.adminBootstrapUrl = 'http://127.0.0.1:' + b.port; assert.equal((await node.call('GET', '/api/desk/for-validator/' + VAL.address, undefined, me)).status, 502);
  [admin, node, again, b].forEach((x) => x.close());
});

test('an official node asks itself, not another node, and passes on who is asking', async () => {
  const seen = [], back = express(); back.use((q, r) => { seen.push(q.url + ' ' + q.headers['x-real-ip']); r.json({ ok: 1 }); }); const b = await serve(back), panel = require(path.join(D, 'operator-panel.js'));
  const node = async (cfg) => { const a = express(); a.use(express.json()); panel.wireRoutes(a, { localApiPort: b.port, getConfig: () => cfg }); return serve(a); };
  const official = await node({ role: 'admin' }); assert.equal((await official.call('GET', '/api/admin-proxy/api/apos/info', undefined, { 'X-Real-IP': '198.51.100.7' })).status, 200); assert.deepEqual(seen, ['/api/apos/info 198.51.100.7']);
  for (const p of ['/api/admin-proxy/api/admin-proxy/api/status', '/API/ADMIN-PROXY/api/admin-proxy/api/apos/info', '/api/admin-proxy/api/proxy/api/status', '/api/admin-proxy/api/auth/key-login']) assert.equal((await official.call('GET', p)).status, 404, p + ' would loop'); assert.equal(seen.length, 1);
  const operator = await node({ role: 'operator', adminBootstrapUrl: 'http://127.0.0.1:' + b.port + '/' }); assert.equal((await operator.call('GET', '/api/operator/config')).json.adminUrl, 'http://127.0.0.1:' + b.port); assert.equal((await operator.call('GET', '/api/admin-proxy/api/status')).status, 200);
  assert.equal((await official.call('GET', '/api/operator/config')).json.adminUrl, 'https://mainnet.elyon.network'); [official, operator, b].forEach((x) => x.close());
});

test('desk text', () => { assert.equal(cleanText(' a\r\nb\u200b\n\n\n\n\n\nc '), 'a\nb \n\n\nc'); assert.equal(cleanText({}), ''); assert.equal(cleanText('x'.repeat(5000)).length, 2000); assert.equal(cleanText('سلام 👋'), 'سلام 👋'); });

test('pages for delegators sign in the wallet only', () => {
  for (const f of ['owner.html', 'validator.html']) { const s = fs.readFileSync(path.join(D, 'public', f), 'utf8'); assert.ok(!/privateKey|usePrivateKey|type="password"|api\/apos\/(delegate|withdraw-position|pk)/.test(s), f); assert.ok(s.indexOf('/desk-client.js') > 0 && s.indexOf('/desk-client.js') < s.indexOf('ElyonDesk.'), f); }
});

test.after(() => setTimeout(() => process.exit(), 300).unref());
