// The ElyonVesting contracts that lock the whitepaper v2.0 allocations (section 16), read live from the chain.
// The list of contracts is supply_wallets.category = 'Vesting'; every figure comes from the contracts themselves.
// supply_wallets.category = 'Vesting funder' is the ElyonVestingFunder that tops all of them up in one transfer.
import { Interface } from 'ethers';
import { pool } from './db.js';
import { formatEln, rpcBatch } from './supply.js';

const IFACE = new Interface([
  'function allocation() view returns (string)',
  'function beneficiary() view returns (address)',
  'function scheduledTotal() view returns (uint256)',
  'function totalReceived() view returns (uint256)',
  'function released() view returns (uint256)',
  'function releasable() view returns (uint256)',
  'function schedule() view returns (uint64[] unlockTimes, uint256[] unlockedTotals)',
]);
const FIELDS = ['allocation', 'beneficiary', 'scheduledTotal', 'totalReceived', 'released', 'releasable', 'schedule'];
const TTL_MS = 60_000;
let cached = null;

async function readContract(addr) {
  const calls = FIELDS.map(f => ['eth_call', [{ to: '0x' + addr, data: IFACE.encodeFunctionData(f) }, 'latest']]);
  const out = await rpcBatch(calls);
  const v = Object.fromEntries(FIELDS.map((f, i) => [f, IFACE.decodeFunctionResult(f, out[i])]));
  const scheduled = v.scheduledTotal[0], received = v.totalReceived[0], released = v.released[0], releasable = v.releasable[0];
  const [times, totals] = [v.schedule[0], v.schedule[1]];
  const now = BigInt(Math.floor(Date.now() / 1000));
  const nextIdx = times.findIndex(t => t > now);
  return {
    allocation: v.allocation[0],
    address: '0x' + addr,
    beneficiary: v.beneficiary[0],
    scheduledTotal: formatEln(scheduled),
    received: formatEln(received),
    stillToSend: formatEln(received >= scheduled ? 0n : scheduled - received),
    funding: received === 0n ? 'awaiting funding' : received < scheduled ? 'partially funded' : 'funded',
    released: formatEln(released),
    releasable: formatEln(releasable),
    locked: formatEln(received - released - releasable),
    tranches: times.length,
    firstUnlock: Number(times[0]),
    lastUnlock: Number(times[times.length - 1]),
    nextUnlock: nextIdx < 0 ? null : { time: Number(times[nextIdx]), unlockedTotal: formatEln(totals[nextIdx]) },
    schedule: times.map((t, i) => ({ time: Number(t), unlockedTotal: formatEln(totals[i]) })),
  };
}

export async function vesting() {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.data;
  const rows = (await pool.query("SELECT addr FROM supply_wallets WHERE category = 'Vesting' ORDER BY addr")).rows;
  const funderRow = (await pool.query("SELECT addr FROM supply_wallets WHERE category = 'Vesting funder' LIMIT 1")).rows[0];
  const contracts = [];
  for (const r of rows) contracts.push(await readContract(r.addr.trim()));
  contracts.sort((a, b) => a.firstUnlock - b.firstUnlock || a.allocation.localeCompare(b.allocation));
  const toWei = x => { const [i, f = ''] = String(x).split('.'); return BigInt(i) * 10n ** 18n + BigInt((f + '0'.repeat(18)).slice(0, 18)); };
  const sum = k => contracts.reduce((s, c) => s + toWei(c[k]), 0n);
  const data = {
    source: 'Elyon Chain Whitepaper v2.0 (December 2026), section 16 — https://elyon.network/elyonchain-whitepaper.pdf',
    tge: '2026-12-17',
    funder: funderRow ? { address: '0x' + funderRow.addr.trim(), contract: 'ElyonVestingFunder',
      note: 'One transfer funds every contract: each is topped up to exactly its scheduled total, any excess is returned to the sender in the same transaction, short or repeated transfers are refused, and the funder never keeps ELN.' } : null,
    contracts,
    totals: {
      scheduled: formatEln(sum('scheduledTotal')),
      received: formatEln(sum('received')),
      stillToSend: formatEln(sum('stillToSend')),
      released: formatEln(sum('released')),
    },
    updatedAt: new Date().toISOString(),
  };
  cached = { at: Date.now(), data };
  return data;
}
