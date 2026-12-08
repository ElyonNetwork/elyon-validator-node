// What one visitor can make the explorer's database do.
// Numbers from the address bar are always usable numbers; expensive searches run a few at a time, with a share per visitor, so
// the other connections stay free for everybody else; answers that many people ask for are computed once and kept for a while.
import { visitorKey } from './verify/routes.js';

export function num(v, dflt, min, max) {
  const n = typeof v === 'string' && /^\s*-?\d{1,15}\s*$/.test(v) ? Number(v) : NaN;
  return Number.isSafeInteger(n) ? Math.min(max, Math.max(min, n)) : dflt;
}
// page and limit of a list. "deep" lists skip many rows, which the database has to read first.
export function paging(req, dflt = 25, max = 100) {
  const limit = num(req.query.limit, dflt, 1, max), page = num(req.query.page, 0, 0, 20_000_000);
  return { page, limit, offset: page * limit, deep: page * limit > 5000 };
}
export const isAddress = (v) => /^(0x)?[0-9a-fA-F]{40}$/.test(String(v));
export const isHash = (v) => /^(0x)?[0-9a-fA-F]{64}$/.test(String(v));

export class Busy extends Error { constructor(status, message) { super(message); this.status = status; this.busy = true; } }

// gate(req, fn): runs fn when its turn comes. At most `run` at once for everybody, `mine` per visitor, `perMinute` starts per visitor.
export function gate({ run = 3, mine = 2, wait = 24, waitMs = 15_000, perMinute = 40, now = Date.now } = {}) {
  let running = 0; const line = [], who = new Map();
  const rec = (k) => { const t = now(); let r = who.get(k); if (!r) who.set(k, r = { at: t, n: 0, open: 0 }); else if (t - r.at > 60_000) { r.at = t; r.n = 0; } if (who.size > 20_000) for (const [x, v] of who) if (!v.open && t - v.at > 60_000) who.delete(x); return r; };
  const next = () => { for (let i = 0; i < line.length && running < run; i++) { const j = line[i]; if (j.r.open < mine) { line.splice(i--, 1); clearTimeout(j.timer); start(j); } } };
  const start = (j) => { running++; j.r.open++; Promise.resolve().then(j.fn).then(j.ok, j.no).finally(() => { running--; j.r.open--; next(); }); };
  return (req, fn) => new Promise((ok, no) => {
    const r = rec(visitorKey(req.ip));
    if (++r.n > perMinute) return no(new Busy(429, 'Too many searches for now. Please wait a minute.'));
    const j = { fn, ok, no, r };
    if (running < run && r.open < mine) return start(j);
    if (line.length >= wait) return no(new Busy(503, 'Many searches are running right now. Please try again in a moment.'));
    j.timer = setTimeout(() => { const i = line.indexOf(j); if (i >= 0) { line.splice(i, 1); no(new Busy(503, 'Many searches are running right now. Please try again in a moment.')); } }, waitMs);
    line.push(j);
  });
}

// keep(key, ms, fn): the answer of fn(), computed once for everybody who asks within ms. Failures are not kept.
export function keeper(max = 500, now = Date.now) {
  const m = new Map();
  return (key, ms, fn) => {
    const hit = m.get(key), t = now();
    if (hit && t - hit.at < ms) return hit.p;
    const e = { at: t, p: Promise.resolve().then(fn) };
    m.delete(key); m.set(key, e); e.p.then(() => { e.at = now(); }, () => { if (m.get(key) === e) m.delete(key); });
    while (m.size > max) m.delete(m.keys().next().value);
    return e.p;
  };
}
