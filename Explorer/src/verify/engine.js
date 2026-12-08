// Contract verification: compile the submitted source with the exact official compiler and compare the result with the
// code that is on the chain. Nothing a visitor claims is ever stored: name, ABI and settings come from the compiler.
//
// Why (2026-12-08): /api/contract/verify used to save whatever it was sent, for any address, over any existing record.
// An outsider used that to replace the pages of USDT, wUSDT, the APOS registry and the vesting funder.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(DIR, 'solc-child.cjs');
export const BUILDS = JSON.parse(fs.readFileSync(path.join(DIR, 'compilers.json'), 'utf8'));
const CACHE = process.env.SOLC_CACHE_DIR || (fs.existsSync('/data') ? '/data/solc' : path.join(os.tmpdir(), 'elyon-solc')); // /data: the container's volume
const MIRRORS = ['https://binaries.soliditylang.org/bin/', 'https://raw.githubusercontent.com/ethereum/solc-bin/gh-pages/bin/'];

export const LIMITS = { sourceBytes: 400_000, timeoutMs: 40_000, rssMb: 1500, outputBytes: 80_000_000, compilerBytes: 40_000_000 };

export class VerifyError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}

// ─── Compiler files ──────────────────────────────────────────────────
// "v0.8.26", "0.8.26" or "v0.8.26+commit.8a97fa7a" → "0.8.26+commit.8a97fa7a"; null when it is not an official release.
export function resolveVersion(input) {
  const m = /^v?(\d{1,2}\.\d{1,2}\.\d{1,2})(\+commit\.[0-9a-f]{8})?$/.exec(String(input || '').trim());
  if (!m) return null;
  if (m[2]) return BUILDS[m[1] + m[2]] ? m[1] + m[2] : null;
  return Object.keys(BUILDS).find((v) => v.startsWith(m[1] + '+')) || null;
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const fetching = new Map();

// The compiler's path on disk, downloaded once and checked against the pinned hash every time before it is run.
export function ensureCompiler(version) {
  const build = BUILDS[version];
  if (!build) return Promise.reject(new VerifyError('compiler', 'unknown compiler version'));
  const file = path.join(CACHE, build.path.replace(/\.js$/, '.cjs'));
  if (fs.existsSync(file) && sha256(fs.readFileSync(file)) === build.sha256) return Promise.resolve(file);
  if (!fetching.has(version)) fetching.set(version, download(build, file).finally(() => fetching.delete(version)));
  return fetching.get(version);
}

async function download(build, file) {
  fs.mkdirSync(CACHE, { recursive: true, mode: 0o700 });
  for (const base of MIRRORS) {
    try {
      const r = await fetch(base + encodeURIComponent(build.path), { signal: AbortSignal.timeout(40_000) });
      if (!r.ok || Number(r.headers.get('content-length') || 0) > LIMITS.compilerBytes) continue;
      const buf = Buffer.from(await r.arrayBuffer());
      if (sha256(buf) !== build.sha256) { console.warn('[verify] wrong hash for', build.path, 'from', base); continue; }
      const tmp = `${file}.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, buf, { mode: 0o600 });
      fs.renameSync(tmp, file);
      return file;
    } catch (e) { console.warn('[verify] compiler download failed:', base, e.name); }
  }
  throw new VerifyError('compiler-unavailable', 'This compiler could not be downloaded right now. Please try again in a few minutes.', 503);
}

// Compile `inputs` one after the other in a separate process; `onResult(i, out)` returns true to stop early.
export function runCompiler(file, inputs, onResult, limits = LIMITS) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-warnings', '--experimental-permission', `--allow-fs-read=${file}`, `--allow-fs-read=${CHILD}`, CHILD, file],
      { stdio: ['pipe', 'pipe', 'pipe'], env: {}, cwd: '/' });
    try { os.setPriority(child.pid, 15); } catch { /* not important */ }
    let done = false, buf = '', got = 0, stderr = '';
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); clearInterval(watch); child.kill('SIGKILL'); fn(v); };
    const timer = setTimeout(() => finish(reject, new VerifyError('timeout', 'Compiling this source takes too long here.')), limits.timeoutMs);
    const watch = setInterval(() => {
      try {
        const pages = Number(fs.readFileSync(`/proc/${child.pid}/statm`, 'utf8').split(' ')[1]);
        if (pages * 4096 > limits.rssMb * 1048576) finish(reject, new VerifyError('memory', 'Compiling this source needs too much memory.'));
      } catch { /* the process just ended */ }
    }, 250);
    child.on('error', (e) => finish(reject, e));
    child.stderr.on('data', (d) => { if (stderr.length < 2000) stderr += d; });
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      got += d.length;
      if (got > limits.outputBytes) return finish(reject, new VerifyError('output', 'The compiler output is too large.'));
      buf += d;
      for (let n; !done && (n = buf.indexOf('\n')) >= 0; buf = buf.slice(n + 1)) {
        try {
          const line = JSON.parse(buf.slice(0, n));
          if (onResult(line.i, line.out || { errors: [line.err || 'compiler error'], contracts: [] })) return finish(resolve);
        } catch (e) { return finish(reject, e); }
      }
    });
    child.on('close', (code) => {
      if (code) { console.warn('[verify] compiler process ended with', code, stderr.slice(0, 300).replace(/\s+/g, ' ')); return finish(reject, new VerifyError('crash', 'The compiler stopped unexpectedly on this source.')); }
      finish(resolve);
    });
    child.stdin.end(JSON.stringify(inputs));
  });
}

// ─── Comparison with the chain ───────────────────────────────────────
const zero = (n) => '0'.repeat(n);
// The 32-byte hash of the metadata file depends on comments and file names, not on what the contract does.
export function maskMetadata(hex) {
  const at = (re) => (s) => s.replace(re, (m, p, offset) => (offset % 2 ? m : p + zero(m.length - p.length)));
  return [at(/(a[1-4]64697066735822)1220[0-9a-f]{64}/g), at(/(a[1-4]65627a7a723[01]5820)[0-9a-f]{64}/g)].reduce((s, f) => f(s), hex);
}
// The CBOR block at the very end (its last two bytes are its length), which compiler settings can leave out or change.
export function stripTail(hex) {
  const n = parseInt(hex.slice(-4), 16), cut = hex.length - 4 - n * 2;
  return n > 8 && n < 200 && cut > 0 && /^a[1-4]6/.test(hex.slice(cut, cut + 3)) ? hex.slice(0, cut) : hex;
}
// The compiler version written in that block ("solc" → 3 bytes), or null.
const tailSolc = (hex) => { const t = hex.slice(stripTail(hex).length); const m = /64736f6c6343([0-9a-f]{6})/.exec(t); return m ? m[1] : null; };
function maskRanges(hex, refs) {
  for (const list of Object.values(refs || {})) for (const { start, length } of list) hex = hex.slice(0, start * 2) + zero(length * 2) + hex.slice((start + length) * 2);
  return hex;
}

// 'full': identical including the metadata hash, i.e. exactly the deployed source. 'partial': the same program, while
// comments, variable names or file names may differ. null: a different program.
export function compareRuntime(onchain, c, address) {
  let a = onchain.replace(/^0x/, '').toLowerCase(), b = c.runtime.toLowerCase();
  if (!b || !/^[0-9a-f]+$/.test(b) || !/^[0-9a-f]+$/.test(a)) return null; // '' or unlinked library placeholders
  const self = String(address).replace(/^0x/, '').toLowerCase();
  if (b.startsWith('73' + zero(40) + '3014') && a.startsWith('73' + self)) a = '73' + zero(40) + a.slice(42); // a library stores its own address
  if (a.length === b.length) {
    a = maskRanges(a, c.immutables); b = maskRanges(b, c.immutables);
    if (a === b) return 'full';
    if (maskMetadata(a) === maskMetadata(b)) return 'partial';
  }
  // metadata left out or written differently by the deployer's settings: compare the programs, but never across compilers
  const sa = stripTail(a), sb = stripTail(b), va = tailSolc(a), vb = tailSolc(b);
  if (a.length !== b.length && sa.length === sb.length && sa.length > 20 && (!va || !vb || va === vb)) {
    if (maskMetadata(maskRanges(sa, c.immutables)) === maskMetadata(maskRanges(sb, c.immutables))) return 'partial';
  }
  return null;
}

// Constructor arguments, taken from the creation transaction itself; null when they cannot be proven.
export function constructorArgs(creationInput, creation) {
  const i = String(creationInput || '').replace(/^0x/, '').toLowerCase(), c = String(creation || '').toLowerCase();
  if (!c || i.length < c.length || maskMetadata(i.slice(0, c.length)) !== maskMetadata(c)) return null;
  const rest = i.slice(c.length);
  return rest.length % 64 === 0 ? (rest ? '0x' + rest : '') : null;
}

// null = the compiler's own default; a version the compiler does not know is an error for that attempt only.
function evmCandidates(version) {
  const [a, b, c] = version.split('+')[0].split('.').map(Number), n = a * 1e6 + b * 1e3 + c;
  if (n >= 8018) return [null, 'paris', 'shanghai', 'cancun', 'london'];
  if (n >= 7005) return [null, 'london', 'berlin', 'istanbul'];
  return [null, 'istanbul', 'petersburg', 'byzantium'];
}
export const EVM_VERSIONS = ['byzantium', 'constantinople', 'petersburg', 'istanbul', 'berlin', 'london', 'paris', 'shanghai', 'cancun', 'prague'];

const input = ({ file, source, optimization, runs, evm, viaIR }) => ({
  language: 'Solidity', sources: { [file]: { content: source } },
  settings: {
    optimizer: { enabled: !!optimization, runs }, ...(evm ? { evmVersion: evm } : {}), ...(viaIR ? { viaIR: true } : {}),
    outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object', 'evm.deployedBytecode.immutableReferences', 'evm.deployedBytecode.linkReferences'] } },
  },
});

// → { match, name, abi, creation, evmVersion, version, optimization, runs } or throws VerifyError.
export async function verifySource({ address, onchain, name, version, optimization, runs, evmVersion, viaIR, source }, limits = LIMITS) {
  const file = await ensureCompiler(version);
  const started = Date.now(), left = () => ({ ...limits, timeoutMs: Math.max(1000, limits.timeoutMs - (Date.now() - started)) });
  const opt = { source, optimization, runs: optimization ? runs : 200, viaIR };
  const evms = evmVersion ? [evmVersion] : evmCandidates(version);
  let best = null, firstErrors = null, seen = new Set(), needsLinks = false;
  const judge = (out, evm) => {
    if (!out.contracts.length && out.errors.length) { firstErrors ||= out.errors; return false; }
    out.contracts.forEach((c) => { seen.add(c.name); if (c.links && c.name === name) needsLinks = true; });
    // the requested name first: two contracts of one file can compile to the same code
    for (const c of [...out.contracts].sort((x, y) => (y.name === name) - (x.name === name))) {
      const match = compareRuntime(onchain, c, address);
      if (match && (!best || (match === 'full' && best.match !== 'full'))) best = { match, name: c.name, abi: c.abi, creation: c.creation, evmVersion: evm };
      if (best?.match === 'full') return true;
    }
    return !!best;
  };
  await runCompiler(file, evms.map((evm) => input({ ...opt, evm, file: `contracts/${name}.sol` })), (i, out) => judge(out, evms[i]), left());
  if (!best) {
    if (firstErrors && !seen.size) {
      if (firstErrors.some((e) => /File (import callback )?not (supported|found)|Source ".*" not found/i.test(e))) throw new VerifyError('imports', 'The source still imports other files. Please flatten it into one file first (for example with "forge flatten" or "hardhat flatten").');
      throw new VerifyError('compile-error', 'The compiler reports an error:\n' + firstErrors[0]);
    }
    if (needsLinks) throw new VerifyError('libraries', 'Contracts that are linked to external libraries cannot be verified here yet.');
    if (!seen.has(name)) throw new VerifyError('name', `There is no contract "${name}" in this source. It contains: ${[...seen].slice(0, 12).join(', ') || 'no deployable contract'}.`);
    throw new VerifyError('no-match', 'This source does not produce the code that is deployed at this address. Check the compiler version, the optimizer setting and runs, and the EVM version.');
  }
  if (best.match === 'partial') { // the usual file names: a hit proves that this is the original source to the letter
    const n = best.name, first = best.evmVersion, tries = [];
    for (const evm of [first, ...evms.filter((e) => e !== first)]) for (const f of [`contracts/${n}.sol`, `src/${n}.sol`, `${n}.sol`, `/contracts/${n}.sol`]) tries.push({ evm, file: f });
    const budget = left();
    try {
      await runCompiler(file, tries.map((t) => input({ ...opt, ...t })), (i, out) => { judge(out, tries[i].evm); return best.match === 'full'; },
        { ...budget, timeoutMs: Math.min(budget.timeoutMs, 10_000) });
    } catch (e) { if (!(e instanceof VerifyError)) throw e; } // out of time: the partial match stands
  }
  return { ...best, version, optimization: !!optimization, runs: optimization ? runs : null };
}
