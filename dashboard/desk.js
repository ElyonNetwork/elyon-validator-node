// Delegation desk: a delegator and a validator talk about joining a pool. One shared store on the admin node.
//
// Nobody is taken at their word. Reading and writing both need a desk session, and a session is opened only by a signature
// of that wallet:  GET /api/desk/challenge?address=0x…  →  the wallet signs the returned text  →  POST /api/desk/session.
// The text is a standard sign-in message (EIP-4361): free, sends no transaction, and names the site, so a wallet warns when
// another site asks for it. The session is sent as X-Desk-Session and ends after 12 hours or when the node restarts.
//
// On an operator's node the desk belongs to the signed-in operator. The node opens the session at the admin node with its
// own validator key and passes on only the three validator calls. The key never leaves the node.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { verifyMessage, Wallet, getAddress } = require('ethers');
const { ADDR, clientIp, visitorKey, hitLimit } = require('./guard');

const MAX_THREADS = 20000, MAX_MSGS = 200, MAX_TEXT = 2000, MAX_STORE = 20_000_000;
const CHALLENGE_MS = 10 * 60_000, SESSION_MS = 12 * 3600_000;
const HOST = /^[a-z0-9.\-]{1,253}(:\d{1,5})?$|^\[[0-9a-f:]+\](:\d{1,5})?$/i;
const NONCE = /^[0-9a-f]{44}$/; // 12 digits of time, 32 of its seal
const nonceTime = (n) => parseInt(n.slice(0, 12), 16);

// The exact text a wallet signs. Both sides build it, so a node never signs words another server chose.
function signInText({ host, address, chainId, nonce }) {
  const issued = new Date(nonceTime(nonce)).toISOString();
  return `${host} wants you to sign in with your Ethereum account:\n${getAddress(address.toLowerCase())}\n\n` +
    'Read and send delegation messages as this wallet. This is free and sends no transaction.\n\n' +
    `URI: ${/^(localhost|127\.|\[|\d+\.\d+\.\d+\.\d+)/.test(host) ? 'http' : 'https'}://${host}\nVersion: 1\nChain ID: ${chainId}\nNonce: ${nonce}\nIssued At: ${issued}`;
}

// Line breaks stay; control characters and the marks that can reverse or hide text do not.
const HIDDEN = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;
const cleanText = (v) => typeof v === 'string' ? v.replace(/\r\n?/g, '\n').replace(HIDDEN, ' ').replace(/\n{4,}/g, '\n\n\n').trim().slice(0, MAX_TEXT) : '';

function mountDesk(app, ctx) {
  const { getConfig, getRegistry, isSignedIn, dataDir, now = Date.now, log = console.log, fetchFn = fetch } = ctx;
  const FILE = path.join(dataDir, 'delegation-desk.json');
  const secret = crypto.randomBytes(32);
  const mac = (s) => crypto.createHmac('sha256', secret).update(s).digest();
  const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);

  // ── Store: held in memory and saved at most every 1.5 s, so a burst of calls cannot stall the event loop.
  let desk = null, timer = null, size = 0;
  const load = () => {
    if (desk) return desk;
    try { desk = JSON.parse(fs.readFileSync(FILE, 'utf8')); if (!Array.isArray(desk.threads)) throw new Error('no threads'); }
    catch (e) {
      // A damaged file is kept aside, never overwritten by an empty desk.
      if (e.code !== 'ENOENT') { try { fs.renameSync(FILE, FILE + '.damaged-' + now()); } catch {} log('[desk] store unreadable, kept aside:', e.message); }
      desk = { seq: 0, threads: [] };
    }
    size = desk.threads.reduce((n, t) => n + 400 + t.messages.reduce((k, m) => k + 80 + String(m.body).length, 0), 0);
    return desk;
  };
  const full = () => load() && size > MAX_STORE;
  const add = (t, m) => { t.messages.push({ ...m, at: now() }); t.updatedAt = now(); size += 80 + m.body.length; save(); };
  const save = () => {
    if (timer) return;
    timer = setTimeout(async () => {
      timer = null;
      try { await fs.promises.writeFile(FILE + '.tmp', JSON.stringify(desk), { mode: 0o600 }); await fs.promises.rename(FILE + '.tmp', FILE); }
      catch (e) { log('[desk] save failed:', e.message); }
    }, 1500);
    if (timer.unref) timer.unref();
  };

  // ── Sessions
  const newNonce = () => { const t = now().toString(16).padStart(12, '0'); return t + mac('nonce:' + t).toString('hex').slice(0, 32); };
  const nonceOk = (n) => {
    if (typeof n !== 'string' || !NONCE.test(n)) return false;
    const age = now() - nonceTime(n);
    return age >= 0 && age <= CHALLENGE_MS && same(Buffer.from(n.slice(12), 'hex'), mac('nonce:' + n.slice(0, 12)).subarray(0, 16));
  };
  const newSession = (a) => { const p = a.toLowerCase() + '.' + (now() + SESSION_MS).toString(36); return p + '.' + mac('session:' + p).toString('base64url'); };
  function sessionOf(req) {
    const m = /^(0x[0-9a-f]{40})\.([0-9a-z]{6,12})\.([\w-]{43})$/.exec(String(req.headers['x-desk-session'] || ''));
    if (!m || parseInt(m[2], 36) < now()) return null;
    return same(Buffer.from(m[3], 'base64url'), mac('session:' + m[1] + '.' + m[2])) ? m[1] : null;
  }
  const hostOf = (req) => { const h = String(req.headers.host || '').toLowerCase(); return HOST.test(h) ? h : null; };
  const chainId = () => (getConfig() || {}).chainId || 0;

  const limits = { sessions: hitLimit(30, 600_000, now), writes: hitLimit(30, 3600_000, now), replies: hitLimit(600, 3600_000, now), threads: hitLimit(10, 86400_000, now) };
  const who = (req) => visitorKey(clientIp(req));
  const over = (res, what) => res.status(429).json({ error: `Too many ${what} for now. Please try again later.`, code: 'limit' });
  const signIn = (res) => res.status(401).json({ error: 'Sign in with this wallet to use messages.', code: 'desk-session' });

  // ── Operator nodes
  const adminBase = () => {
    const cfg = getConfig() || {};
    if (String(cfg.role || process.env.NODE_ROLE || 'admin').toLowerCase() !== 'operator') return null;
    return String(cfg.adminBootstrapUrl || process.env.ADMIN_URL || '').replace(/\/+$/, '') || null;
  };
  let own = null; // { base, token, until }
  async function ownSession(base) {
    if (own && own.base === base && own.until > now() + 60_000) return own.token;
    const cfg = getConfig() || {};
    if (!cfg.validatorKey || !cfg.chainId) throw new Error('this node has no validator key');
    const w = new Wallet(String(cfg.validatorKey).replace(/^(0x)?/, '0x')), host = new URL(base).host;
    const ask = async (p, body) => { const r = await fetchFn(base + p, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(10_000) }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || 'admin node answered ' + r.status); return j; };
    const { nonce } = await ask('/api/desk/challenge?address=' + w.address);
    if (typeof nonce !== 'string' || !NONCE.test(nonce)) throw new Error('unexpected answer from the admin node');
    const signature = await w.signMessage(signInText({ host, address: w.address, chainId: cfg.chainId, nonce }));
    const s = await ask('/api/desk/session', { address: w.address, nonce, signature });
    own = { base, token: s.token, until: s.expiresAt };
    return own.token;
  }
  // True when this node answered or passed the call on; false on the admin node, which serves it itself. `target` is the
  // path to call there, built from checked values; null for the calls of delegators.
  async function passOn(req, res, target) {
    const base = adminBase();
    if (!base) return false;
    if (!target) { res.status(404).json({ error: 'Messages for delegators are on the official site.', code: 'not-here', url: base + '/owner.html' }); return true; }
    if (!isSignedIn(req)) { res.status(401).json({ error: 'Sign in to this node first.', needLogin: true }); return true; }
    try {
      for (let i = 0; i < 2; i++) {
        const r = await fetchFn(base + target, {
          method: req.method, headers: { 'Content-Type': 'application/json', 'X-Desk-Session': await ownSession(base) },
          body: req.method === 'GET' ? undefined : JSON.stringify(req.body || {}), signal: AbortSignal.timeout(15_000),
        });
        if (r.status === 401 && i === 0) { own = null; continue; }
        res.status(r.status).type('application/json').send(await r.text());
        return true;
      }
    } catch (e) {
      log('[desk] admin node:', e.message);
      res.status(502).json({ error: 'The message desk could not be reached: ' + e.message, code: 'desk-unreachable' });
    }
    return true;
  }

  // ── Routes
  app.get('/api/desk/challenge', async (req, res) => {
    if (await passOn(req, res, null)) return;
    const address = String(req.query.address || ''), host = hostOf(req);
    if (!ADDR.test(address)) return res.status(400).json({ error: 'invalid address' });
    if (!host) return res.status(400).json({ error: 'invalid host' });
    const nonce = newNonce();
    res.set('Cache-Control', 'no-store').json({ nonce, message: signInText({ host, address, chainId: chainId(), nonce }) });
  });

  app.post('/api/desk/session', async (req, res) => {
    if (await passOn(req, res, null)) return;
    if (!limits.sessions.take(who(req))) return over(res, 'sign-ins');
    const { address, nonce, signature } = req.body || {}, host = hostOf(req);
    if (typeof address !== 'string' || !ADDR.test(address) || typeof signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(signature)) return res.status(400).json({ error: 'address and signature required' });
    if (!nonceOk(nonce) || !host) return res.status(400).json({ error: 'This sign-in request has expired. Please try again.', code: 'expired' });
    let signer = '';
    try { signer = verifyMessage(signInText({ host, address, chainId: chainId(), nonce }), signature); } catch {}
    if (signer.toLowerCase() !== address.toLowerCase()) return res.status(403).json({ error: 'The signature does not belong to this wallet.', code: 'signature' });
    res.set('Cache-Control', 'no-store').json({ token: newSession(address), address: getAddress(address.toLowerCase()), expiresAt: now() + SESSION_MS });
  });

  // Each side reads its own conversations only.
  const list = (side) => async (req, res) => {
    const address = String(req.params.address).toLowerCase();
    if (!ADDR.test(address)) return res.status(400).json({ error: 'invalid address' });
    if (await passOn(req, res, side === 'validator' ? '/api/desk/for-validator/' + address : null)) return;
    const me = sessionOf(req);
    if (me !== address) return signIn(res);
    res.set('Cache-Control', 'no-store').json({ threads: load().threads.filter((t) => t[side].toLowerCase() === me) });
  };
  app.get('/api/desk/for-validator/:address', list('validator'));
  app.get('/api/desk/for-delegator/:address', list('delegator'));

  // A delegator opens a conversation with a validator, or adds to the open one. May name the package it wants to join.
  app.post('/api/desk/request', async (req, res) => {
    if (await passOn(req, res, null)) return;
    try {
      const me = sessionOf(req), b = req.body || {}, body = cleanText(b.message);
      if (!me || (b.delegator !== undefined && String(b.delegator).toLowerCase() !== me)) return signIn(res);
      if (body.length < 3) return res.status(400).json({ error: 'write a short message to the validator' });
      if (!limits.writes.take(who(req)) || !limits.writes.take(me)) return over(res, 'messages');
      const c = getRegistry();
      if (!c) return res.status(404).json({ error: 'validator not found' });
      let v = typeof b.validator === 'string' && ADDR.test(b.validator) ? b.validator : null;
      if (!v && typeof b.code === 'string' && /^[\x21-\x7e]{1,64}$/.test(b.code)) v = await c.methods.codeToValidator(b.code).call();
      if (!v || !ADDR.test(v) || /^0x0+$/.test(v) || Number((await c.methods.getValidatorInfo(v.toLowerCase()).call()).status) === 0) return res.status(404).json({ error: 'validator not found' });
      v = getAddress(v.toLowerCase());
      if (v.toLowerCase() === me) return res.status(400).json({ error: 'this is your own validator' });
      if (String(await c.methods.admin().call()).toLowerCase() === v.toLowerCase()) return res.status(400).json({ error: 'the admin validator does not accept delegators' });
      let vpkg = null;
      if (b.vpkgIdx !== undefined && b.vpkgIdx !== null && b.vpkgIdx !== '') {
        const i = Number(b.vpkgIdx);
        if (!Number.isInteger(i) || i < 0 || i > 10000) return res.status(400).json({ error: 'invalid vpkgIdx' });
        const p = await c.methods.validatorPackages(v, i).call().catch(() => null);
        if (!p || Number(p.id) === 0) return res.status(400).json({ error: 'package #' + i + ' does not exist for that validator' });
        vpkg = { idx: i, name: p.name, lockDays: Math.round(Number(p.lockSeconds) / 86400), monthlyPct: Math.round(Number(p.rateBps) / 1200 * 10000) / 10000,
          rateBpsAnnual: Number(p.rateBps), penaltyPct: Number(p.penaltyBps) / 100, minAmountWei: p.minAmountWei.toString() };
      }
      const d = load();
      let t = d.threads.find((x) => x.validator.toLowerCase() === v.toLowerCase() && x.delegator.toLowerCase() === me && x.status !== 'closed');
      if (!t) {
        if (d.threads.length >= MAX_THREADS || full()) return res.status(429).json({ error: 'desk is full' });
        if (!limits.threads.take(who(req)) || !limits.threads.take(me)) return over(res, 'new conversations');
        t = { id: ++d.seq, validator: v, delegator: getAddress(me), status: 'open', createdAt: now(), updatedAt: now(), messages: [] };
        d.threads.push(t); size += 400;
      }
      if (t.messages.length >= MAX_MSGS || full()) return res.status(429).json({ error: 'conversation is full' });
      if (vpkg) { t.vpkgIdx = vpkg.idx; t.vpkg = vpkg; }
      add(t, { from: 'delegator', body });
      res.json({ success: true, id: t.id, status: t.status, vpkgIdx: vpkg ? vpkg.idx : undefined });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  const idOf = (req, res) => { if (/^\d{1,9}$/.test(req.params.id)) return Number(req.params.id); res.status(404).json({ error: 'conversation not found' }); return null; };

  // Reply: the side comes from the signed-in wallet. `from` settles it only when one wallet is both sides.
  app.post('/api/desk/:id/reply', async (req, res) => {
    const id = idOf(req, res); if (id === null) return;
    if (await passOn(req, res, `/api/desk/${id}/reply`)) return;
    const me = sessionOf(req), b = req.body || {}, body = cleanText(b.body);
    if (!me) return signIn(res);
    if (!body) return res.status(400).json({ error: 'empty message' });
    const t = load().threads.find((x) => x.id === id), sides = t ? ['validator', 'delegator'].filter((s) => t[s].toLowerCase() === me) : [];
    if (!sides.length) return res.status(404).json({ error: 'conversation not found' });
    const from = b.from === undefined ? sides[0] : b.from;
    if (!sides.includes(from)) return res.status(403).json({ error: 'this wallet is not the ' + (from === 'validator' ? 'validator' : 'delegator') + ' of this conversation' });
    const limit = from === 'validator' ? limits.replies : limits.writes;
    if (!limit.take(who(req)) || !limit.take(me)) return over(res, 'messages');
    if (t.messages.length >= MAX_MSGS || full()) return res.status(429).json({ error: 'conversation is full' });
    add(t, { from, body });
    res.json({ success: true });
  });

  // Only the validator sets the status: accepted (the delegator may deposit), declined, closed or open again.
  app.post('/api/desk/:id/status', async (req, res) => {
    const id = idOf(req, res); if (id === null) return;
    if (await passOn(req, res, `/api/desk/${id}/status`)) return;
    const me = sessionOf(req), status = (req.body || {}).status;
    if (!me) return signIn(res);
    if (!['accepted', 'declined', 'closed', 'open'].includes(status)) return res.status(400).json({ error: 'bad status' });
    const t = load().threads.find((x) => x.id === id);
    if (!t || (t.validator.toLowerCase() !== me && t.delegator.toLowerCase() !== me)) return res.status(404).json({ error: 'conversation not found' });
    if (t.validator.toLowerCase() !== me) return res.status(403).json({ error: 'only the validator can set the status' });
    if (t.messages.length >= MAX_MSGS + 20) return res.status(429).json({ error: 'conversation is full' });
    if (t.status !== status) { t.status = status; add(t, { from: 'validator', body: '— request ' + status.toUpperCase() + ' —', system: true }); }
    res.json({ success: true, status });
  });
}

module.exports = { mountDesk, signInText, cleanText };
