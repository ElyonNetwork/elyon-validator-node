// Refresh src/verify/compilers.json: every official Solidity release from 0.5.0 on, pinned to its published SHA-256.
// The explorer only runs a compiler whose file has exactly this hash, wherever it was downloaded from.
//   node scripts/update-compilers.mjs      (then review the diff: existing entries must never change)
import fs from 'node:fs';
const OUT = new URL('../src/verify/compilers.json', import.meta.url);
const list = await (await fetch('https://binaries.soliditylang.org/bin/list.json')).json();
const num = (v) => v.split('.').map(Number).reduce((a, n) => a * 1000 + n, 0);
const next = {};
for (const b of list.builds) {
  if (b.prerelease || num(b.version) < num('0.5.0')) continue;
  if (!/^soljson-v[\d.]+\+commit\.[0-9a-f]{8}\.js$/.test(b.path) || !/^0x[0-9a-f]{64}$/.test(b.sha256)) throw new Error('unexpected entry ' + JSON.stringify(b));
  next[b.longVersion] = { path: b.path, sha256: b.sha256.slice(2) };
}
const prev = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : {};
for (const [v, e] of Object.entries(prev)) if (next[v]?.sha256 !== e.sha256) throw new Error(`the published hash of ${v} changed or disappeared; not writing`);
fs.writeFileSync(OUT, JSON.stringify(next, null, 1) + '\n');
console.log(Object.keys(next).length, 'compilers,', Object.keys(next)[0], '…', Object.keys(next).at(-1));
