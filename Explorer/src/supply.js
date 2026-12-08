// ELN supply figures for listing sites (CoinMarketCap, CoinGecko, ChainGPT…)
// and the native-ELN rich list.
//
// Max supply   1,000,000,000 ELN: the whole genesis allocation (1e27 wei to
//              0x1a16…5da9); the chainspec block reward is 0, nothing mints.
// Total supply max supply − base fees burned (EIP-1559 on Elyon Chain). Burns
//              are summed from the indexed blocks plus the blocks that exist
//              only in the verified archive (archive_meta.offline_sums).
// Circulating  total supply − the balances of the non-circulating wallets in
//              supply_wallets (reserve = true), read live from the chain.
//
// ELN also exists as a BEP-20 on BNB Chain and as an SPL token on Solana. Those
// are bridged representations held in reserve; native ELN is the supply, so the
// figures here are the asset's figures on every chain.
import { pool } from './db.js';
import { config } from './config.js';

export const MAX_SUPPLY_WEI = 10n ** 27n;
const WEI = 10n ** 18n;
const SUPPLY_TTL_MS = 60_000;
const TOTAL_WEI = Symbol('totalWei'); // exact total for percentages; not serialized
const BALANCES_EVERY_MS = parseInt(process.env.RICHLIST_REFRESH_MS || String(10 * 60_000), 10);

/** 1234500000000000000 → "1.2345" (exact, no float rounding). */
export function formatEln(wei) {
  const neg = wei < 0n;
  const v = neg ? -wei : wei;
  const int = v / WEI;
  const frac = (v % WEI).toString().padStart(18, '0').replace(/0+$/, '');
  return (neg ? '-' : '') + int.toString() + (frac ? '.' + frac : '');
}

// JSON-RPC batches straight to the node (it refuses batches above 10 calls).
export async function rpcBatch(calls) {
  const body = calls.map((c, id) => ({ jsonrpc: '2.0', id, method: c[0], params: c[1] }));
  const res = await fetch(config.rpcUrl, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error('rpc http ' + res.status);
  const out = await res.json();
  const byId = new Map(out.map(r => [r.id, r]));
  return calls.map((_, id) => {
    const r = byId.get(id);
    if (!r || r.error) throw new Error('rpc error ' + JSON.stringify(r?.error || 'missing'));
    return r.result;
  });
}

async function balancesAt(addrs, blockTag, concurrency = 4) {
  const out = new Map();
  const parts = [];
  for (let i = 0; i < addrs.length; i += 10) parts.push(addrs.slice(i, i + 10));
  let next = 0;
  async function worker() {
    while (next < parts.length) {
      const part = parts[next++];
      const res = await rpcBatch(part.map(a => ['eth_getBalance', ['0x' + a, blockTag]]));
      part.forEach((a, i) => out.set(a, BigInt(res[i])));
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, parts.length) }, worker));
  return out;
}

async function offlineBurnedWei() {
  try {
    const r = await pool.query("SELECT value FROM archive_meta.offline_sums WHERE name = 'burned_wei'");
    return BigInt(r.rows[0]?.value ?? 0);
  } catch (e) {
    if (e.code === '42P01' || e.code === '3F000') return 0n; // no archive (testnet)
    throw e;
  }
}

let cached = null;
let inflight = null;

async function computeSupply() {
  const [burnLocal, burnOffline, wallets, head] = await Promise.all([
    pool.query('SELECT COALESCE(SUM(base_fee_per_gas * gas_used), 0)::numeric(78,0)::text AS w, MAX(number) AS head FROM public.blocks'),
    offlineBurnedWei(),
    pool.query('SELECT addr, label, category FROM supply_wallets WHERE reserve ORDER BY addr'),
    rpcBatch([['eth_blockNumber', []]]),
  ]);
  const block = parseInt(head[0], 16);
  const burned = BigInt(burnLocal.rows[0].w) + burnOffline;
  const total = MAX_SUPPLY_WEI - burned;
  const reserveAddrs = wallets.rows.map(r => r.addr.trim());
  const bal = await balancesAt(reserveAddrs, '0x' + block.toString(16));
  let nonCirculating = 0n;
  const reserve = wallets.rows.map(r => {
    const b = bal.get(r.addr.trim()) ?? 0n;
    nonCirculating += b;
    return { address: '0x' + r.addr.trim(), label: r.label, category: r.category, balance: formatEln(b) };
  }).sort((a, b) => Number(b.balance) - Number(a.balance));
  const circulating = total - nonCirculating;
  return {
    asset: 'ELN',
    chain: 'Elyon Chain (chain ID 55452773)',
    block,
    maxSupply: formatEln(MAX_SUPPLY_WEI),
    totalSupply: formatEln(total),
    circulatingSupply: formatEln(circulating),
    burned: formatEln(burned),
    nonCirculating: formatEln(nonCirculating),
    reserveWallets: reserve,
    otherChains: {
      bsc: { token: '0x3636B57e673f338441d17dF6d6bd9f6BDFC8eABC', note: 'BEP-20 ELN: bridged representation, 1,000,000,000 minted to the reserve holder 0x3E1101D5b8273394C7b0B5B25bD9628cf03dA86E; only BEP-20 released against native ELN locked in the Elyon-side bridge leaves the reserve.' },
      solana: { mint: 'ELNUsdZjFaCeRsomoXmX2g9GyMNv81mZooLwUWd4BpMd', note: 'SPL ELN: bridged representation, 1,000,000,000 held in reserve; counted once, as native ELN.' },
    },
    methodology: 'totalSupply = 1,000,000,000 genesis ELN (no block reward) minus base fees burned; circulatingSupply = totalSupply minus the live balances of the non-circulating wallets listed in reserveWallets.',
    whitepaper: 'https://elyon.network/elyonchain-whitepaper.pdf',
    updatedAt: new Date().toISOString(),
    [TOTAL_WEI]: total,
  };
}

export async function supply() {
  if (cached && Date.now() - cached.at < SUPPLY_TTL_MS) return cached.data;
  inflight ??= computeSupply()
    .then(data => { cached = { at: Date.now(), data }; return data; })
    .finally(() => { inflight = null; });
  return inflight;
}

// ─── Rich list ───────────────────────────────────────────────────────
// Every address the indexer has seen (plus labelled wallets) gets its native
// ELN balance read at one block, so the ranking is a consistent snapshot.
let refreshing = false;
export async function refreshBalances() {
  if (refreshing) return;
  refreshing = true;
  try {
    const head = parseInt((await rpcBatch([['eth_blockNumber', []]]))[0], 16);
    const rows = (await pool.query('SELECT addr FROM accounts UNION SELECT addr FROM supply_wallets')).rows;
    const addrs = [...new Set(rows.map(r => r.addr.trim()))];
    const bal = await balancesAt(addrs, '0x' + head.toString(16));
    const nonzero = [...bal].filter(([, b]) => b > 0n);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('CREATE TEMP TABLE new_balances (addr char(40) PRIMARY KEY, balance numeric(78,0) NOT NULL) ON COMMIT DROP');
      for (let i = 0; i < nonzero.length; i += 1000) {
        const part = nonzero.slice(i, i + 1000);
        await client.query('INSERT INTO new_balances SELECT * FROM unnest($1::text[], $2::numeric[])',
          [part.map(p => p[0]), part.map(p => p[1].toString())]);
      }
      await client.query('DELETE FROM account_balances b WHERE NOT EXISTS (SELECT 1 FROM new_balances n WHERE n.addr = b.addr)');
      await client.query(`INSERT INTO account_balances (addr, balance, block, updated_at)
        SELECT addr, balance, $1, NOW() FROM new_balances
        ON CONFLICT (addr) DO UPDATE SET balance = EXCLUDED.balance, block = EXCLUDED.block, updated_at = EXCLUDED.updated_at`, [head]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    console.log(`[richlist] ${nonzero.length} holders of ${addrs.length} addresses at block ${head}`);
  } catch (e) {
    console.warn('[richlist] refresh failed:', e?.message || e);
  } finally {
    refreshing = false;
  }
}

export function startRichlist() {
  setTimeout(refreshBalances, 15_000);
  setInterval(refreshBalances, BALANCES_EVERY_MS);
}

export async function richlist({ limit = 100, page = 0 } = {}) {
  const [rows, meta, sup] = await Promise.all([
    pool.query(`
      SELECT b.addr, b.balance, w.label, w.category, w.reserve, a.is_contract
        FROM account_balances b
        LEFT JOIN supply_wallets w ON w.addr = b.addr
        LEFT JOIN accounts a ON a.addr = b.addr
       ORDER BY b.balance DESC, b.addr
       LIMIT $1 OFFSET $2`, [limit, page * limit]),
    pool.query('SELECT count(*)::bigint AS holders, max(block) AS block, max(updated_at) AS updated_at FROM account_balances'),
    supply().catch(() => null),
  ]);
  const total = sup?.[TOTAL_WEI] ?? MAX_SUPPLY_WEI;
  return {
    items: rows.rows.map((r, i) => {
      const b = BigInt(r.balance);
      return {
        rank: page * limit + i + 1,
        address: '0x' + r.addr.trim(),
        balance: formatEln(b),
        percent: Number((b * 100_000_000n) / total) / 1_000_000,
        label: r.label || null,
        category: r.category || null,
        nonCirculating: r.reserve === true,
        isContract: r.is_contract === true,
      };
    }),
    page, limit,
    total: Number(meta.rows[0].holders),
    holders: Number(meta.rows[0].holders),
    block: meta.rows[0].block != null ? Number(meta.rows[0].block) : null,
    updatedAt: meta.rows[0].updated_at,
    supply: sup && { totalSupply: sup.totalSupply, circulatingSupply: sup.circulatingSupply, maxSupply: sup.maxSupply, burned: sup.burned },
  };
}
