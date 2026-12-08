// Messages between delegators and validators, for owner.html and validator.html.
// The node shows a wallet its own messages only. Once per visit the wallet signs a free sign-in text (no transaction, no
// fee); the session lives in this tab and ends with it.
'use strict';
window.ElyonDesk = (function () {
  const KEY = 'elyon-desk-session';
  let s = null;
  try { s = JSON.parse(sessionStorage.getItem(KEY) || 'null'); } catch (e) {}
  function keep(v) { s = v; try { if (v) sessionStorage.setItem(KEY, JSON.stringify(v)); else sessionStorage.removeItem(KEY); } catch (e) {} }
  function signedIn(address) { return !!(s && address && s.address.toLowerCase() === String(address).toLowerCase() && s.expiresAt > Date.now() + 60000); }
  async function ask(path, body) {
    const r = await fetch(path, {
      method: body ? 'POST' : 'GET', cache: 'no-store',
      headers: Object.assign({ 'Content-Type': 'application/json' }, s ? { 'X-Desk-Session': s.token } : {}),
      body: body ? JSON.stringify(body) : undefined,
    });
    const j = await r.json().catch(function () { return {}; });
    if (r.status === 401) keep(null);
    if (!r.ok || j.error) throw Object.assign(new Error(j.error || 'The messages could not be loaded. Please try again.'), { status: r.status });
    return j;
  }
  function hex(text) { return '0x' + Array.from(new TextEncoder().encode(text), function (b) { return b.toString(16).padStart(2, '0'); }).join(''); }
  let running = null;
  // Asks the wallet for the free signature unless this tab is signed in already.
  function signIn(provider, address) {
    if (signedIn(address)) return Promise.resolve();
    if (running) return running;
    running = (async function () {
      const c = await ask('/api/desk/challenge?address=' + encodeURIComponent(address));
      let signature;
      try { signature = await provider.request({ method: 'personal_sign', params: [hex(c.message), address] }); }
      catch (e) { throw new Error(e && e.code === 4001 ? 'Messages need your signature. It is free and sends no transaction.' : (e && e.message) || 'Your wallet did not sign.'); }
      keep(await ask('/api/desk/session', { address: address, nonce: c.nonce, signature: signature }));
    })().finally(function () { running = null; });
    return running;
  }
  return { signedIn: signedIn, signIn: signIn, signOut: function () { keep(null); }, ask: ask };
})();
