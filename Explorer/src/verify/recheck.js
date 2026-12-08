// Re-check the stored contract sources against the chain, with the same engine the endpoint uses.
//   docker exec elyon-explorer node src/verify/recheck.js          only records that were never checked; stores the result
//   docker exec elyon-explorer node src/verify/recheck.js --all    every record; changes nothing, exit code 1 if one is wrong
// It only ever writes match_kind and an empty evm_version. Name, source, ABI and date stay as they are.
import { pool } from '../db.js';
import { rpc } from '../rpc.js';
import { verifySource, resolveVersion } from './engine.js';

const all = process.argv.includes('--all');
// Property order and the fields that only newer compilers write do not matter.
const canon = (abi) => JSON.stringify((abi || []).map(function f(o) {
  return Array.isArray(o) ? o.map(f) : o && typeof o === 'object' ? Object.fromEntries(Object.keys(o).sort().filter((k) => !['constant', 'payable', 'internalType'].includes(k)).map((k) => [k, f(o[k])])) : o;
}).map((x) => JSON.stringify(x)).sort());

const { rows } = await pool.query(`SELECT * FROM contract_sources ${all ? '' : 'WHERE match_kind IS NULL'} ORDER BY verified_at`);
let wrong = 0;
for (const r of rows) {
  let note;
  try {
    const onchain = await rpc('eth_getCode', ['0x' + r.addr, 'latest']);
    const v = await verifySource({ address: r.addr, onchain, name: /^[A-Za-z_$][\w$]*$/.test(r.name) ? r.name : 'Contract', version: resolveVersion(r.compiler_version), optimization: r.optimization, runs: r.optimization_runs ?? 200, evmVersion: r.evm_version, viaIR: false, source: r.source_code });
    if (canon(v.abi) !== canon(r.abi)) throw new Error('the stored ABI is not the ABI of this source');
    if (r.match_kind === 'full' && v.match !== 'full') throw new Error('marked as the exact source, but it is not');
    if (!all) await pool.query('UPDATE contract_sources SET match_kind = $2, evm_version = COALESCE(evm_version, $3) WHERE addr = $1 AND match_kind IS NULL', [r.addr, v.match, v.evmVersion]);
    note = `${v.match} match`;
  } catch (e) { wrong++; note = 'WRONG: ' + String(e.message).replace(/\s+/g, ' ').slice(0, 200); }
  console.log(`0x${r.addr}  ${r.name.slice(0, 30).padEnd(30)} ${note}`);
}
console.log(`${rows.length} checked, ${wrong} wrong`);
await pool.end();
process.exit(wrong ? 1 : 0);
