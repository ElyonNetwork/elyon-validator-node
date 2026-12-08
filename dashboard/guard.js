// What visitors of this node's web port may send, and what they get back when something fails.
// Pure helpers without state of their own where possible; server.js, apos.js, desk.js and leaderboard.js use them.
'use strict';
const net = require('net');
const fs = require('fs');
const dns = require('dns');
const http = require('http');
const https = require('https');

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;
const BLOCK_ID = /^(latest|earliest|pending|safe|finalized|\d{1,15}|0x[0-9a-fA-F]{1,13}|0x[0-9a-fA-F]{64})$/;
const MONTH = /^(current|\d{1,6})$/;

// ── Who is calling ───────────────────────────────────────────────────────────
const CLOUDFLARE = new net.BlockList();
for (const r of ['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20',
  '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22']) CLOUDFLARE.addSubnet(r.split('/')[0], +r.split('/')[1], 'ipv4');
for (const r of ['2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32']) CLOUDFLARE.addSubnet(r.split('/')[0], +r.split('/')[1], 'ipv6');
const PRIVATE = new net.BlockList();
for (const r of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.168.0.0/16', '198.18.0.0/15', '224.0.0.0/3']) PRIVATE.addSubnet(r.split('/')[0], +r.split('/')[1], 'ipv4');
for (const r of ['::/127', '64:ff9b::/96', 'fc00::/7', 'fe80::/10', 'ff00::/8']) PRIVATE.addSubnet(r.split('/')[0], +r.split('/')[1], 'ipv6');

const cleanIp = (v) => {
  const s = String(v || '').trim().replace(/^\[|\]$/g, '').split('%')[0];
  const m = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/i.exec(s);
  if (!m) return s;
  if (m[1]) return m[1];
  const n = parseInt(m[2], 16) * 65536 + parseInt(m[3], 16);
  return [24, 16, 8, 0].map((b) => Math.floor(n / 2 ** b) % 256).join('.');
};
const inList = (list, ip) => { const v = net.isIP(ip); return v ? list.check(ip, v === 6 ? 'ipv6' : 'ipv4') : false; };
const isPrivate = (ip) => !net.isIP(ip) || inList(PRIVATE, ip);

// The visitor's address. Proxy headers count only when the connection itself comes from a private address (a reverse
// proxy on this host or Docker network), and Cloudflare's header only when Cloudflare is the hop in front of that proxy.
// So nobody who reaches the port directly can choose the address the limits are kept for.
function clientIp(req) {
  const peer = cleanIp(req.socket && req.socket.remoteAddress), h = req.headers || {};
  const behindCloudflare = (ip) => { const cf = cleanIp(h['cf-connecting-ip']); return inList(CLOUDFLARE, ip) && net.isIP(cf) ? cf : ip; };
  if (!isPrivate(peer)) return behindCloudflare(peer);
  const hops = [...String(h['x-forwarded-for'] || '').split(','), h['x-real-ip']].map(cleanIp).filter((ip) => net.isIP(ip)).reverse();
  const seen = hops.find((ip) => !isPrivate(ip));
  if (seen) return behindCloudflare(seen);
  const cf = cleanIp(h['cf-connecting-ip']);               // a Cloudflare tunnel that passes on nothing else
  return !hops.length && net.isIP(cf) ? cf : peer;
}

// One limit per IPv4 address or per IPv6 /64: a single line or phone owns at least that much.
function visitorKey(ip) {
  if (net.isIP(ip) !== 6) return ip || 'unknown';
  const [head, tail = ''] = ip.split('::');
  const a = head ? head.split(':') : [], b = ip.includes('::') && tail ? tail.split(':') : [];
  const full = [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b];
  return full.slice(0, 4).map((x) => parseInt(x, 16).toString(16)).join(':') + '::/64';
}

// hits.take(key) is false once `max` calls were made inside `windowMs`. Memory is bounded.
function hitLimit(max, windowMs, now = Date.now) {
  const m = new Map();
  return {
    take(key, n = 1) {
      const t = now(); let r = m.get(key);
      if (!r || t - r.at > windowMs) { r = { at: t, n: 0 }; m.delete(key); m.set(key, r); }
      r.n += n;
      if (m.size > 50_000) for (const [k, v] of m) { if (t - v.at > windowMs || m.size > 60_000) m.delete(k); else break; }
      return r.n <= max;
    },
    size: () => m.size,
  };
}

// ── What they may send ───────────────────────────────────────────────────────
// Route parameters are checked once, for every route that uses the name, so a malformed one is a 400 and never an error
// from the chain client. Addresses continue in checksum form.
function installParams(app, toChecksum) {
  const rule = (name, ok, fix, text) => app.param(name, (req, res, next, v) => {
    const s = String(v).trim();
    if (!ok.test(s)) return res.status(400).json({ error: text });
    req.params[name] = fix ? fix(s) : s;
    next();
  });
  const addr = (s) => toChecksum(s.toLowerCase());
  rule('address', ADDR, addr, 'invalid address (0x and 40 hex characters)');
  rule('addr', ADDR, addr, 'invalid address (0x and 40 hex characters)');
  rule('hash', HASH, (s) => s.toLowerCase(), 'invalid transaction hash (0x and 64 hex characters)');
  rule('blockId', BLOCK_ID, null, 'invalid block (number, block hash or "latest")');
  rule('month', MONTH, null, 'invalid month (number or "current")');
  // A validator's address or its public code.
  app.param('validator', (req, res, next, v) => {
    const s = String(v).trim();
    if (ADDR.test(s)) req.params.validator = addr(s);
    else if (!/^[\x21-\x7e]{1,64}$/.test(s) || /^0x/i.test(s)) return res.status(400).json({ error: 'invalid validator (address or code)' });
    next();
  });
}

// A public node never takes a visitor's private key. Anything a delegator does is signed in the browser wallet, and a
// validator uses the panel of its own node. Signed-in admins and the admin's own key sign-in are not affected.
const KEY_FIELDS = /^(private_?key|privkey|mnemonic|seed_?phrase)$/i;
function refuseKeys({ isPublicNode, isSignedIn }) {
  return (req, res, next) => {
    const b = req.body;
    if (!b || typeof b !== 'object' || !Object.keys(b).some((k) => KEY_FIELDS.test(k) && b[k])) return next();
    if (/^(\/api\/proxy)?\/api\/auth\/key-login\/*$/i.test(req.path) || !isPublicNode() || isSignedIn(req)) return next();
    res.status(403).json({ error: 'This public node does not accept private keys. Connect a browser wallet, or use the panel of your own node.', code: 'no-keys' });
  };
}

// ── What they get back ───────────────────────────────────────────────────────
// Routes answer 500 with the error's own text. On a public node that text stays in the log: a visitor is told what they
// can act on (the chain refused it, or the input was malformed) and otherwise only that it failed here. An answer with a
// `reason` or `code` was written for visitors and passes as it is.
const CHAIN_SAID = /execution reverted|revert(ed)?\b|insufficient (funds|balance)|nonce too (low|high)|underpriced|intrinsic gas|out of gas|gas limit|already known/i;
const BAD_INPUT = /validator found \d+ error|must pass ".*" validation|invalid (address|argument|hex|number|value|bytes|input|array|checksum|private key|type)|not a valid|is not a function|cannot (convert|read|mix)|out[- ]of[- ](range|bounds)|unsafe (integer|number)|unsupported|unexpected token/i;
function publicError(status, text) {
  const t = String(text || '');
  if (status < 500 || status === 501) return { status, error: t };
  if (/returned values aren't valid|pruned history/i.test(t)) return { status: 503, error: 'Not available right now. Please try again later.' };
  if (CHAIN_SAID.test(t)) return { status: 400, error: t.split('\n')[0].replace(/https?:\/\/\S+|(\/[\w.-]+){2,}/g, '').slice(0, 200) };
  if (BAD_INPUT.test(t)) return { status: 400, error: 'invalid request' };
  return { status, error: status === 503 ? 'Not available right now. Please try again later.' : 'This node could not complete the request. Please try again later.' };
}
function publicErrors({ isPublicNode, isSignedIn, log = console.warn }) {
  return (req, res, next) => {
    const json = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode >= 500 && body && typeof body === 'object' && typeof body.error === 'string' && !body.reason && !body.code && isPublicNode() && !isSignedIn(req)) {
        const p = publicError(res.statusCode, body.error);
        if (p.error !== body.error) log(`[api] ${req.method} ${req.path.slice(0, 120)} ${res.statusCode}: ${body.error.replace(/\s+/g, ' ').slice(0, 300)}`);
        res.status(p.status);
        return json({ error: p.error });
      }
      return json(body);
    };
    next();
  };
}

// ── Where this node may connect to when somebody types in an address ─────────
// The admin of a node can point it at another node. It never becomes a way into this host's own network: not by a
// private address in any spelling, not by a name that leads to one, and not by a redirect.
const privateAllowed = () => process.env.ALLOW_LOOPBACK_FETCH === '1';
function checkPublicUrl(raw) {
  if (!raw || typeof raw !== 'string') throw new Error('URL required');
  let u; try { u = new URL(raw); } catch { throw new Error('invalid URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('only http(s):// URLs allowed');
  if (u.username || u.password) throw new Error('no user name or password in the URL');
  const host = cleanIp(u.hostname.replace(/\.$/, ''));
  if (!privateAllowed() && (net.isIP(host) ? isPrivate(host) : /^$|(^|\.)(localhost|local|internal|home\.arpa)$/i.test(host))) throw new Error('refusing to fetch from private/loopback address');
  return u;
}
function publicLookup(hostname, options, cb) {
  if (typeof options === 'function') { cb = options; options = {}; }
  dns.lookup(hostname, { ...options, all: true }, (err, list) => {
    if (err) return cb(err);
    const ok = privateAllowed() ? list : list.filter((x) => !isPrivate(cleanIp(x.address)));
    if (!ok.length) return cb(Object.assign(new Error('refusing to connect to a private address'), { code: 'EPRIVATE' }));
    return options.all ? cb(null, ok) : cb(null, ok[0].address, ok[0].family);
  });
}
function getPublicJson(raw, { timeoutMs = 20_000, maxBytes = 5_000_000 } = {}) {
  return new Promise((ok, no) => {
    const u = checkPublicUrl(raw), t = setTimeout(() => q.destroy(new Error('no answer in time')), timeoutMs);
    const done = (f, v) => { clearTimeout(t); f(v); };
    const q = (u.protocol === 'https:' ? https : http).get(u, { lookup: publicLookup, headers: { Accept: 'application/json' } }, (r) => {
      if (r.statusCode !== 200) { r.resume(); return done(no, new Error('HTTP ' + r.statusCode)); }
      const parts = []; let n = 0;
      r.on('data', (d) => { n += d.length; if (n > maxBytes) q.destroy(new Error('answer too large')); else parts.push(d); });
      r.on('end', () => { try { done(ok, JSON.parse(Buffer.concat(parts).toString('utf8'))); } catch { done(no, new Error('the answer is not JSON')); } });
    });
    q.on('error', (e) => done(no, e));
  });
}

// ── Pictures ─────────────────────────────────────────────────────────────────
// The kind of picture a file really is, from its first bytes; null for anything else, whatever the upload claimed.
function imageType(b) {
  if (!Buffer.isBuffer(b) || b.length < 12) return null;
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (/^GIF8[79]a/.test(b.toString('latin1', 0, 6))) return 'image/gif';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}
function imageFileType(file) {
  const fd = fs.openSync(file, 'r');
  try { const b = Buffer.alloc(16); const n = fs.readSync(fd, b, 0, 16, 0); return imageType(b.subarray(0, n)); } finally { fs.closeSync(fd); }
}

// ── Validators ───────────────────────────────────────────────────────────────
// Answers 'relayer' for an ACTIVE validator of the registry, 'producer' for a staked block producer, null for anybody
// else. Read from the chain per address and kept for a minute. Throws when the chain cannot be read.
function validatorLookup({ getRegistry, getStaking, ttl = 60_000, now = Date.now }) {
  const seen = new Map();
  return async (address) => {
    if (typeof address !== 'string' || !ADDR.test(address)) return null;
    const a = address.toLowerCase(), t = now(), hit = seen.get(a);
    if (hit && t - hit.at < ttl) return hit.kind;
    const reg = getRegistry(), stk = getStaking();
    let kind = null;
    if (reg && await reg.methods.isValidatorActive(a).call()) kind = 'relayer';
    if (!kind && stk) { const v = await stk.methods.validators(a).call(); if (v && v.active) kind = 'producer'; }
    seen.delete(a); seen.set(a, { at: t, kind });
    while (seen.size > 5000) seen.delete(seen.keys().next().value);
    return kind;
  };
}

// ── JSON-RPC work ────────────────────────────────────────────────────────────
// Besides the number of requests, a visitor has a budget of node time per minute, because one wide eth_getLogs or a long
// eth_call costs the node as much as thousands of ordinary calls. The costly methods run a few at a time per visitor, the
// rest of that visitor's calls wait their turn, and searches over very many blocks share a few slots between everybody.
const COSTLY = /^eth_(call|estimateGas|getLogs|getProof|feeHistory)$/;
function rpcBudget({ msPerMinute = 30_000, perVisitor = 6, visitorLine = 200, wideLogs = 2, waiting = 8, waitMs = 8_000, wideBlocks = 200_000, now = Date.now } = {}) {
  const used = new Map(); let busy = 0; const line = [];
  const rec = (k) => {
    const t = now(); let r = used.get(k);
    if (!r) { r = { at: t, ms: 0, open: 0, line: [] }; used.set(k, r); } else if (t - r.at > 60_000) { r.at = t; r.ms = 0; used.delete(k); used.set(k, r); }
    if (used.size > 50_000) for (const [x, v] of used) { if (v.open) continue; if (t - v.at > 60_000 || used.size > 60_000) used.delete(x); else break; }
    return r;
  };
  const leave = (r) => { const next = r.line.shift(); if (next) next(); else r.open--; };
  const free = () => { busy--; const n = line.shift(); if (n) { clearTimeout(n.timer); busy++; n.go(true); } };
  const slot = () => {
    if (busy < wideLogs) { busy++; return Promise.resolve(true); }
    if (line.length >= waiting) return Promise.resolve(false);
    return new Promise((go) => {
      const n = { go, timer: setTimeout(() => { const i = line.indexOf(n); if (i >= 0) line.splice(i, 1); go(false); }, waitMs) };
      line.push(n);
    });
  };
  // Blocks an eth_getLogs filter covers; "latest" and the like need the head.
  const span = (params, head) => {
    const f = Array.isArray(params) && params[0] && typeof params[0] === 'object' ? params[0] : {};
    if (f.blockHash) return 1;
    // Left out or "latest" means the head; anything unreadable counts as the widest possible range.
    const at = (v, odd) => v === undefined || v === null || /^(latest|pending|safe|finalized)$/.test(v) ? head : /^(0x[0-9a-f]+|\d+)$/i.test(String(v)) ? Number(BigInt(v)) : odd;
    return Math.max(0, Math.min(at(f.toBlock, head), head) - at(f.fromBlock, 0)) + 1;
  };
  return {
    left: (key) => msPerMinute - rec(key).ms,
    span,
    // Runs fn() on the visitor's account. Returns {busy:true} when no slot came free and {over:true} when the budget is used up.
    async run(key, call, head, fn) {
      const r = rec(key), method = call && typeof call.method === 'string' ? call.method : '', costly = COSTLY.test(method);
      if (r.ms >= msPerMinute) return { over: true };
      if (costly) {
        if (r.open < perVisitor) r.open++;
        else if (r.line.length >= visitorLine) return { over: true };
        else await new Promise((go) => r.line.push(go));      // the one that finishes hands its place over
      }
      try {
        if (r.ms >= msPerMinute && now() - r.at <= 60_000) return { over: true };
        const wide = method === 'eth_getLogs' && span(call.params, head) > wideBlocks;
        if (wide && !(await slot())) return { busy: true };
        const t = now();
        try { return { out: await fn() }; } finally { rec(key).ms += now() - t; if (wide) free(); }
      } finally { if (costly) leave(r); }
    },
  };
}

module.exports = { ADDR, HASH, checkPublicUrl, publicLookup, getPublicJson, clientIp, isPrivate, visitorKey, hitLimit, installParams, refuseKeys, publicError, publicErrors, imageType, imageFileType, validatorLookup, rpcBudget };
