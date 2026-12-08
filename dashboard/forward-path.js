// Which address a panel's forwarder (/api/proxy/*, /api/admin-proxy/*) may really call.
//
// 2026-12-08: the allow-list was tested on the text of the request, while fetch() resolves "..": with
// /api/proxy/api/apos/%2e%2e/auth/login the list saw /api/apos/… and the request went to /api/auth/login, around the
// guard of the sign-in. Now an address is forwarded only if it means exactly what it says: no encoded or dotted parts,
// nothing the URL parser would change, and on the list as a whole path part.
'use strict';

function forwardTarget(rawUrl, prefix, base, allowed) {
  const rest = String(rawUrl).slice(prefix.length), path = rest.split('?')[0];
  if (String(rawUrl).slice(0, prefix.length).toLowerCase() !== prefix) return null;
  if (!/^\/[A-Za-z0-9_\-/.]*$/.test(path) || path.includes('//') || /(^|\/)\.+(\/|$)/.test(path)) return null;
  const origin = String(base).replace(/\/+$/, '');
  let u; try { u = new URL(origin + rest); } catch { return null; }
  if (u.origin !== new URL(origin).origin || u.pathname !== path) return null;
  return allowed.some((rx) => rx.test(path)) ? u.href : null;
}

// The local paths the panels use, nothing else.
const LOCAL = [/^\/api\/(apos|desk|blocks)(\/|$)/, /^\/api\/(status|rpc|wallet\/send-native|auth\/key-login)\/?$/, /^\/api\/wizard\/(status|connect|generate-key|derive-address|sync-status)\/?$/, /^\/api\/wizard\/operator\/[a-z-]+\/?$/];
// What is read from the admin node.
const ADMIN = [/^\/api\/(apos|desk|blocks)(\/|$)/, /^\/api\/(status|rpc|wizard\/bootstrap)\/?$/];

module.exports = { forwardTarget, LOCAL, ADMIN };
