// v7.8.0 — Operator Panel (port 4000)
//
// Simplified panel for end users that want to join the network as a node
// operator: no admin URL input, no chain creation, no PoS conversion. Three tabs only: Explorer,
// Join Network, Node Info. Apple.com visual style.
//
// This Express app runs in the SAME Node process as the main dashboard
// (server.js). It proxies most API calls to the local port-3000 backend.
// Wallet authentication is MetaMask-style (eth_requestAccounts) — the
// user signs a nonce to log in instead of typing an admin password.
//
// v7.11.16 — exports a `wireRoutes(app, ctx)` helper so the main port-3000
// server can mount the same three API endpoints (/api/operator/config,
// /api/proxy/*, /api/admin-proxy/*) under its own router. That lets
// /node (served from :3000) talk to its backend without the browser
// needing :4000 to be reachable.

'use strict';

const express = require('express');
const path    = require('path');
const fs      = require('fs');
const { clientIp } = require('./guard');
const { forwardTarget, LOCAL, ADMIN } = require('./forward-path');

// The network's admin node: ADMIN_URL, or the node this operator joined through, or mainnet. On the admin node itself it
// is this node, asked directly and not through its public address.
const adminUrl = (cfg) => String(process.env.ADMIN_URL || (cfg && cfg.adminBootstrapUrl) || 'https://mainnet.elyon.network').replace(/\/+$/, '');
const OPERATOR_PORT     = parseInt(process.env.OPERATOR_PANEL_PORT || '4000', 10);

function wireRoutes(app, ctx) {
  const { localApiPort = 3000, getConfig = () => null } = ctx || {};
  const local = `http://127.0.0.1:${localApiPort}`;
  const isAdminNode = () => String((getConfig() || {}).role || process.env.NODE_ROLE || 'admin').toLowerCase() !== 'operator';

  app.get('/api/operator/config', (req, res) => {
    res.json({
      adminUrl: adminUrl(getConfig()),
      localApiBase: '',
      version: process.env.IMAGE_VERSION || 'dev',
    });
  });

  // Only the paths the panels actually use, see forward-path.js; never an open relay.
  app.all('/api/proxy/*', async (req, res) => {
    const url = forwardTarget(req.url, '/api/proxy', local, LOCAL);
    if (!url) return res.status(404).json({ error: 'not proxied' });
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (req.headers.authorization) headers.authorization = req.headers.authorization;
      headers['x-real-ip'] = clientIp(req); // the limits count the visitor, not this node
      const opts = { method: req.method, headers };
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        opts.body = JSON.stringify(req.body || {});
      }
      const r = await fetch(url, opts);
      const text = await r.text();
      res.status(r.status);
      try { res.json(JSON.parse(text)); }
      catch { res.type('text/plain').send(text); }
    } catch (e) {
      console.warn('[proxy]', e.message);
      res.status(502).json({ error: 'This node is not answering right now.', code: 'unreachable' });
    }
  });

  app.all('/api/admin-proxy/*', async (req, res) => {
    const url = forwardTarget(req.url, '/api/admin-proxy', isAdminNode() ? local : adminUrl(getConfig()), ADMIN);
    if (!url) return res.status(404).json({ error: 'not proxied' });
    try {
      const opts = { method: req.method, headers: { 'Content-Type': 'application/json', ...(isAdminNode() ? { 'x-real-ip': clientIp(req) } : {}) } };
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        opts.body = JSON.stringify(req.body || {});
      }
      const r = await fetch(url, opts);
      const text = await r.text();
      res.status(r.status);
      try { res.json(JSON.parse(text)); }
      catch { res.type('text/plain').send(text); }
    } catch (e) {
      console.warn('[admin-proxy]', e.message);
      res.status(502).json({ error: 'The network\'s admin node is not answering right now.', code: 'unreachable' });
    }
  });
}

function init(ctx) {
  const { log = console.log } = ctx || {};
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use(express.static(path.join(__dirname, 'public', 'operator')));
  wireRoutes(app, ctx);
  app.listen(OPERATOR_PORT, '0.0.0.0', () => {
    log(`  Operator panel: http://0.0.0.0:${OPERATOR_PORT}  (admin node ${adminUrl(null)})`);
  });
}

module.exports = { init, wireRoutes };
