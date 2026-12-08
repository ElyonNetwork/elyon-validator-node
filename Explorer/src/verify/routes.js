// POST /api/contract/verify and GET /api/contract/compilers.
// A record is saved only when the submitted source compiles to the code on the chain. What is saved comes from the compiler,
// the chain and the source text; the request contributes nothing else. An existing record can only be replaced by a full
// match, which is the exact deployed source to the letter, so nobody can put other comments or names over it.
import { verifySource, resolveVersion, constructorArgs, VerifyError, BUILDS, EVM_VERSIONS, LIMITS } from './engine.js';

const NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ALREADY = 'This contract is already verified. Its record can only be replaced by the exact source it was deployed from.';

// "MIT" from "// SPDX-License-Identifier: MIT"; nothing else is taken as a licence.
export const spdx = (source) => (/SPDX-License-Identifier:\s*([A-Za-z0-9.+-]{1,60})/.exec(source) || [])[1] || null;

// One visitor = one IPv4 address or one IPv6 /56 (a single line or VPN client owns at least that much).
export function visitorKey(ip) {
  const s = String(ip || '').replace(/^::ffff:(?=\d+\.)/, '');
  if (!s.includes(':')) return s;
  const [head, tail = ''] = s.split('%')[0].split('::');
  const h = head ? head.split(':') : [], t = s.includes('::') && tail ? tail.split(':') : [];
  const full = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t].map((x) => x.padStart(4, '0').toLowerCase());
  return full.slice(0, 3).join(':') + ':' + full[3].slice(0, 2) + '::/56';
}

// At most `run` compilers at once and `wait` visitors in line; everybody else is asked to come back.
export function slots(run = 2, wait = 2) {
  let running = 0; const line = [];
  const release = () => { running--; line.shift()?.(); };
  return async (fn) => {
    if (running >= run) {
      if (line.length >= wait) throw new VerifyError('busy', 'Several contracts are being verified right now. Please try again in a minute.', 503);
      await new Promise((r) => line.push(r));
    }
    running++;
    try { return await fn(); } finally { release(); }
  };
}

export function verifyRoutes({ q, q1, rpc, verify = verifySource, limits = LIMITS, inSlot = slots(), log = console.log }) {
  async function creationInput(a) {
    try {
      const acc = await q1('SELECT first_seen_block FROM accounts WHERE addr = $1', [a]);
      if (acc?.first_seen_block == null) return null;
      const t = await q1('SELECT hash FROM txs WHERE block_number = $1 AND contract_created = $2', [acc.first_seen_block, a]);
      return t ? (await rpc('eth_getTransactionByHash', ['0x' + t.hash]))?.input || null : null;
    } catch { return null; }
  }

  async function submit(req) {
    const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    if (typeof b.addr !== 'string' || !ADDRESS.test(b.addr.trim())) throw new VerifyError('address', 'Enter the contract address (0x and 40 hex characters).');
    const a = b.addr.trim().slice(2).toLowerCase();
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    if (!NAME.test(name)) throw new VerifyError('name', 'Enter the contract name exactly as in the source (letters, digits and _).');
    const version = typeof b.compilerVersion === 'string' ? resolveVersion(b.compilerVersion) : null;
    if (!version) throw new VerifyError('compiler', 'Choose an official compiler release from 0.5.0 on, for example v0.8.26.');
    const source = b.sourceCode;
    if (typeof source !== 'string' || source.trim().length < 20) throw new VerifyError('source', 'Paste the Solidity source code.');
    if (Buffer.byteLength(source) > limits.sourceBytes) throw new VerifyError('source', `The source is larger than ${Math.round(limits.sourceBytes / 1000)} KB.`, 413);
    const optimization = b.optimization === true;
    const runs = optimization ? Number(b.optimizationRuns ?? 200) : 200;
    if (!Number.isInteger(runs) || runs < 0 || runs > 4294967295) throw new VerifyError('runs', 'Optimizer runs must be a whole number.');
    const evmVersion = b.evmVersion == null || b.evmVersion === '' ? null : String(b.evmVersion);
    if (evmVersion && !EVM_VERSIONS.includes(evmVersion)) throw new VerifyError('evm', 'Unknown EVM version.');

    const old = await q1('SELECT match_kind FROM contract_sources WHERE addr = $1', [a]);
    if (old?.match_kind === 'full') throw new VerifyError('verified', ALREADY, 409);
    if (!(await q1('SELECT 1 AS ok FROM accounts WHERE addr = $1', [a]))) throw new VerifyError('unknown', 'The explorer does not know this address yet. If it was just deployed, try again in a minute.', 404);
    let onchain;
    try { onchain = await rpc('eth_getCode', ['0x' + a, 'latest']); } catch { throw new VerifyError('rpc', 'The network could not be reached. Please try again.', 503); }
    if (!onchain || onchain === '0x') throw new VerifyError('no-code', 'There is no contract at this address.');

    const v = await inSlot(() => verify({ address: a, onchain, name, version, optimization, runs, evmVersion, viaIR: b.viaIR === true, source }, limits));
    const args = constructorArgs(await creationInput(a), v.creation);
    const saved = await q(`
      INSERT INTO contract_sources (addr, name, compiler_version, evm_version, optimization, optimization_runs, license, source_code, abi, bytecode, constructor_args, match_kind, verified_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW())
      ON CONFLICT (addr) DO UPDATE
        SET name = EXCLUDED.name, compiler_version = EXCLUDED.compiler_version, evm_version = EXCLUDED.evm_version,
            optimization = EXCLUDED.optimization, optimization_runs = EXCLUDED.optimization_runs, license = EXCLUDED.license,
            source_code = EXCLUDED.source_code, abi = EXCLUDED.abi, bytecode = EXCLUDED.bytecode,
            constructor_args = EXCLUDED.constructor_args, match_kind = EXCLUDED.match_kind, verified_at = NOW()
        WHERE contract_sources.match_kind IS NULL OR (contract_sources.match_kind = 'partial' AND EXCLUDED.match_kind = 'full')
      RETURNING addr`,
    [a, v.name, 'v' + v.version, v.evmVersion, v.optimization, v.runs, spdx(source), source, JSON.stringify(v.abi), onchain, args || null, v.match]);
    if (!saved.length) throw new VerifyError('verified', ALREADY, 409);
    await q('UPDATE accounts SET is_contract = TRUE WHERE addr = $1', [a]);
    return { ok: true, addr: '0x' + a, name: v.name, match: v.match };
  }

  return {
    compilers: (_req, res) => res.set('Cache-Control', 'public, max-age=3600').json({
      compilers: Object.keys(BUILDS).reverse().map((v) => 'v' + v), evmVersions: EVM_VERSIONS, maxSourceKb: Math.round(limits.sourceBytes / 1000),
    }),
    submit: async (req, res) => {
      const who = visitorKey(req.ip), addr = typeof req.body?.addr === 'string' ? req.body.addr.slice(0, 44).replace(/[^\w]/g, '') : '-';
      try {
        const r = await submit(req);
        log(`[verify] ${r.addr} saved as ${r.name} (${r.match} match) from ${who}`);
        res.json(r);
      } catch (e) {
        const known = e instanceof VerifyError;
        log(`[verify] ${addr} refused: ${known ? e.code : 'internal ' + (e.code || e.name)} from ${who}`);
        if (!known) return res.status(500).json({ error: 'Verification failed on our side. Please try again later.', code: 'internal' });
        if (e.status === 503) res.set('Retry-After', '60');
        res.status(e.status).json({ error: e.message, code: e.code });
      }
    },
  };
}
