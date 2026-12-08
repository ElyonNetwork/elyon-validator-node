// node --test dashboard/test/forward-path.test.js      (needs express: run it inside the node image)
'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), http = require('node:http'), fs = require('node:fs'), path = require('node:path');
const D = path.join(__dirname, '..');
const { forwardTarget, LOCAL, ADMIN } = require(path.join(D, 'forward-path.js'));
const local = (p) => forwardTarget('/api/proxy' + p, '/api/proxy', 'http://127.0.0.1:3000', LOCAL);

test('addresses that lead out of the list are refused, in every spelling', () => {
  for (const p of ['/api/apos/%2e%2e/auth/login', '/api/apos/../auth/login', '/api/apos/.%2e/auth/login', '/api/apos/%2E%2E/auth/login', '/api/status/../auth/wallet-nonce', '/api/apos/%2e%2e%2fauth/login', '/api/apos/..%2fauth%2flogin',
    '/api/apos/..\\auth\\login', '/api/apos/%5c..%5cauth', '/api/apos/%252e%252e/auth/login', '/api/apos/..;/auth/login', '/api/apos//../auth/login', '//evil.example/api/apos', '/api/apos/./../auth/login', '@evil.example/api/apos', '.evil.example/api/apos', ':80@evil.example/api/apos',
    '/API/AUTH/login', '/api/auth/login', '/api/auth/key-login/../login', '/api/auth/change-password', '/api/wizard/reset-chain', '/api/wizard/create-chain', '/api/wizard/connect/../reset-chain', '/api/wizard/operator/../reset-chain', '/api/settings', '/api/lb/admin/deploy', '/api/apos%00/x', '/api/apos/\n/x', '/', '', '/api/statusx', '/api/rpcx', '/api/apos-evil'])
    assert.equal(local(p), null, p);
  assert.equal(forwardTarget('/api/admin-proxy/api/wizard/bootstrap/../reset-chain', '/api/admin-proxy', 'https://admintestnet.elyon.network', ADMIN), null);
  assert.equal(forwardTarget('/api/admin-proxy/api/auth/key-login', '/api/admin-proxy', 'https://admintestnet.elyon.network', ADMIN), null);
  assert.equal(forwardTarget('/api/admin-proxy/api/wallet/send-native', '/api/admin-proxy', 'https://admintestnet.elyon.network', ADMIN), null);
});

test('every address the panels use still works', () => {
  let n = 0; const A = '0x3E1101D5b8273394C7b0B5B25bD9628cf03dA86E';
  for (const f of ['operator', 'simple-admin']) {
    const html = fs.readFileSync(path.join(D, 'public', f, 'index.html'), 'utf8');
    for (const [, kind, p] of html.matchAll(/['"`]\/api\/(proxy|admin-proxy)(\/api\/[A-Za-z0-9/_?=&-]+)/g)) {
      const full = p.endsWith('/') ? p + A : p; n++;
      const u = kind === 'proxy' ? local(full) : forwardTarget('/api/admin-proxy' + full, '/api/admin-proxy', 'https://admintestnet.elyon.network', ADMIN);
      assert.equal(u, (kind === 'proxy' ? 'http://127.0.0.1:3000' : 'https://admintestnet.elyon.network') + full, f + ' ' + kind + ' ' + full);
    }
  }
  assert.ok(n > 40, 'found only ' + n);
  assert.equal(local('/api/blocks/latest?limit=100&x=%2e%2e/y'), 'http://127.0.0.1:3000/api/blocks/latest?limit=100&x=%2e%2e/y'); // dots in a query are harmless
  assert.equal(forwardTarget('/API/Proxy/api/status', '/api/proxy', 'http://127.0.0.1:3000', LOCAL), 'http://127.0.0.1:3000/api/status');
});

test('through the real panel code, raw bytes on the wire', async () => {
  const seen = []; const back = http.createServer((q, r) => { seen.push(q.method + ' ' + q.url); r.setHeader('Content-Type', 'application/json'); r.end('{"ok":true}'); }).listen(0);
  await new Promise((r) => back.once('listening', r));
  const app = require('express')(); app.use(require('express').json()); require(path.join(D, 'operator-panel.js')).wireRoutes(app, { localApiPort: back.address().port });
  const srv = app.listen(0); await new Promise((r) => srv.once('listening', r));
  const send = (method, p) => new Promise((ok, no) => { const q = http.request({ port: srv.address().port, method, path: p, headers: { 'Content-Type': 'application/json' } }, (r) => { r.resume(); r.on('end', () => ok(r.statusCode)); }); q.on('error', no); q.end(method === 'POST' ? '{"password":"x"}' : undefined); });
  assert.equal(await send('POST', '/api/proxy/api/apos/%2e%2e/auth/login'), 404);
  assert.equal(await send('POST', '/api/proxy/api/apos/../auth/login'), 404);
  assert.equal(await send('POST', '/API/PROXY/api/status/../auth/wallet-nonce'), 404);
  assert.equal(await send('GET', '/api/proxy/api/wizard/status'), 200);
  assert.equal(await send('POST', '/api/proxy/api/apos/validator/apply'), 200);
  assert.deepEqual(seen, ['GET /api/wizard/status', 'POST /api/apos/validator/apply']);
  srv.close(); back.close();
});
