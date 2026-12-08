// Runs ONE pinned Solidity compiler (argv[2], a soljson file) in its own process and nothing else.
// stdin: one JSON array of standard-JSON inputs. stdout: one line per input, {i, out} or {i, err}, in order.
// The parent starts this with an empty environment and Node's permission model (it can read the compiler file only),
// and kills it on a time or memory limit. There is no import callback, so a source can never read a file.
'use strict';
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => {
  const inputs = JSON.parse(raw);
  const soljson = require(process.argv[2]);
  const compile = soljson.cwrap('solidity_compile', 'string', ['string', 'number', 'number']);
  inputs.forEach((input, i) => {
    let line;
    try { line = { i, out: pick(JSON.parse(compile(JSON.stringify(input), 0, 0))) }; }
    catch (e) { line = { i, err: String((e && e.message) || e).slice(0, 300) }; }
    process.stdout.write(JSON.stringify(line) + '\n');
  });
});

// Only what the comparison needs; warnings and the rest of the output are dropped here.
function pick(o) {
  const errors = (o.errors || []).filter((e) => e.severity === 'error').slice(0, 5)
    .map((e) => String(e.formattedMessage || e.message || 'error').slice(0, 700));
  const contracts = [];
  for (const [file, byName] of Object.entries(o.contracts || {})) {
    for (const [name, c] of Object.entries(byName)) {
      const d = (c.evm && c.evm.deployedBytecode) || {}, b = (c.evm && c.evm.bytecode) || {};
      if (!d.object) continue; // interfaces and abstract contracts
      contracts.push({ file, name, abi: c.abi, runtime: d.object, creation: b.object || '', immutables: d.immutableReferences || {}, links: Object.keys(d.linkReferences || {}).length });
    }
  }
  return { errors, contracts };
}
