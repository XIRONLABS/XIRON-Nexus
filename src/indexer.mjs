// Indexes every XIRON Transfer event into the database, a fixed number of confirmations
// behind the chain head. Voting power at a snapshot block is summed from this table,
// so no archive node is needed and moving tokens after the snapshot cannot add votes.
import { getAddress } from 'ethers';
import { TRANSFER_TOPIC } from './chain.mjs';
import { lower } from './config.mjs';

export function createIndexer({ db, chain, cfg, log = console }) {
  let cap = cfg.logChunk, okSteps = 0, lastRecheck = Date.now(), running = false, timer = null, lastError = null, lastRunAt = null, lastHead = null, chunk = cfg.logChunk;

  async function state() {
    const r = await db.query('select token, deploy_block::text as deploy_block, last_block::text as last_block, last_block_hash, reorgs, last_reorg_at, updated_at from public.xiron_index_state where id = 1');
    return r.rows[0] || null;
  }
  async function init() {
    const s = await state();
    if (s) {
      if (lower(s.token) !== lower(cfg.token)) throw new Error('Database is indexed for a different token: ' + s.token);
      return s;
    }
    if (!cfg.deployBlock) throw new Error('Set TOKEN_DEPLOY_BLOCK (run: npm run find-deploy-block).');
    await db.query('insert into public.xiron_index_state (id, token, deploy_block, last_block) values (1, $1, $2, $3) on conflict (id) do nothing', [lower(cfg.token), cfg.deployBlock, cfg.deployBlock - 1]);
    return state();
  }

  // Reorg check: the stored hash of the last indexed block must still be on the chain.
  // If not, walk back through stored block hashes to the newest block that still matches,
  // delete everything after it, and flag proposals whose snapshot lies after that point.
  async function verifyTip(s) {
    const last = Number(s.last_block);
    if (!s.last_block_hash || last < Number(s.deploy_block)) return false;
    const b = await chain.block(last);
    if (b && lower(b.hash) === lower(s.last_block_hash)) return false;
    const rows = (await db.query('select number::text as number, hash from public.xiron_index_blocks where number <= $1 order by number desc limit 2000', [last])).rows;
    let fork = Number(s.deploy_block) - 1;
    for (const r of rows) { const cb = await chain.block(Number(r.number)); if (cb && lower(cb.hash) === lower(r.hash)) { fork = Number(r.number); break; } }
    await db.tx(async (t) => {
      await t.query('delete from public.xiron_transfers where block_number > $1', [fork]);
      await t.query('delete from public.xiron_index_blocks where number > $1', [fork]);
      const fh = fork >= Number(s.deploy_block) ? (await t.query('select hash from public.xiron_index_blocks where number = $1', [fork])).rows[0] : null;
      await t.query('update public.xiron_index_state set last_block = $1, last_block_hash = $2, reorgs = reorgs + 1, last_reorg_at = now(), updated_at = now() where id = 1', [fork, fh ? fh.hash : null]);
      await t.query('update public.dao_proposals set snapshot_reorged_at = now() where snapshot_block > $1 and snapshot_reorged_at is null', [fork]);
    });
    log.error('[indexer] chain reorganisation detected at block ' + last + '; rewound to ' + fork);
    return true;
  }

  async function step() {
    const s = await state(); if (!s) return { done: true };
    if (await verifyTip(s)) return { done: false, reorg: true };
    let head; try { head = await chain.head(); } catch (e) { throw new Error('head: ' + String(e.message || e).slice(0, 400)); } lastHead = head;
    const safeHead = head - cfg.confirmations;
    let from = Number(s.last_block) + 1;
    if (from > safeHead) return { done: true, last: Number(s.last_block) };
    const to = Math.min(safeHead, from + chunk - 1);
    let logs;
    try { logs = await chain.logs({ address: cfg.token, topics: [TRANSFER_TOPIC], fromBlock: from, toBlock: to }); }
    catch (e) { lastError = 'getLogs ' + from + '-' + to + ': ' + String(e.message || e).slice(0, 400); const lim = String(e.message || '').match(/(?:limited to|range[^0-9]{0,20})\s*0?\s*-?\s*(\d{2,6})\s*block/i); cap = Math.max(1, Math.min(cap, lim ? Number(lim[1]) : to - from)); if (chunk > 1) { chunk = Math.max(1, Math.min(cap, Math.floor(chunk / 2))); return { done: false }; } throw e; }
    const blocks = new Map();
    for (const b of [...new Set(logs.map((l) => l.blockNumber)), to]) { const blk = await chain.block(b); if (!blk) throw new Error('block ' + b + ' not available'); blocks.set(b, blk); }
    for (const l of logs) if (lower(l.blockHash) !== lower(blocks.get(l.blockNumber).hash)) return { done: false, reorg: true }; // chain moved under us: retry
    await db.tx(async (t) => {
      for (const l of logs) {
        const fromA = lower(getAddress('0x' + l.topics[1].slice(26))), toA = lower(getAddress('0x' + l.topics[2].slice(26)));
        await t.query('insert into public.xiron_transfers (tx_hash, log_index, block_number, block_time, from_addr, to_addr, amount) values ($1,$2,$3,$4,$5,$6,$7) on conflict do nothing',
          [lower(l.transactionHash), l.index, l.blockNumber, new Date(Number(blocks.get(l.blockNumber).timestamp) * 1000).toISOString(), fromA, toA, BigInt(l.data).toString()]);
      }
      for (const [n, b] of blocks) await t.query('insert into public.xiron_index_blocks (number, hash) values ($1,$2) on conflict (number) do update set hash = excluded.hash', [n, lower(b.hash)]);
      await t.query('update public.xiron_index_state set last_block = $1, last_block_hash = $2, updated_at = now() where id = 1', [to, lower(blocks.get(to).hash)]);
    });
    if (chunk < cap) chunk = Math.min(cap, chunk * 2); okSteps++; if (okSteps % 500 === 0 && cap < cfg.logChunk) cap = Math.min(cfg.logChunk, cap * 2); // retry a larger range now and then
    return { done: to >= safeHead, last: to, logs: logs.length };
  }

  // Deep check: re-read every stored block hash in the recent window (default 3000 blocks).
  async function recheck(window = 3000) {
    const s = await state(); if (!s || !s.last_block_hash) return { ok: true };
    // RPC-light: every block holding XIRON transfers, plus every 10th stored checkpoint (newest first). BSC finalises in a few blocks,
    // so a sparse checkpoint chain still catches any deeper reorganisation while cutting block reads about tenfold.
    const all = (await db.query('select b.number::text as number, b.hash, exists (select 1 from public.xiron_transfers t where t.block_number = b.number) as tx from public.xiron_index_blocks b where number > $1 order by number desc', [Number(s.last_block) - window])).rows;
    const rows = all.filter((r, i) => r.tx || i % 10 === 0);
    for (const r of rows) { const b = await chain.block(Number(r.number)); if (!b || lower(b.hash) !== lower(r.hash)) { await db.query('update public.xiron_index_state set last_block_hash = $1 where id = 1', ['0x' + '0'.repeat(64)]); await verifyTip(await state()); return { ok: false, at: Number(r.number) }; } }
    return { ok: true, checked: rows.length };
  }

  // Keep the block-hash table small: drop old hashes, except blocks that hold transfers and the deploy block.
  async function prune(keep = 20000) {
    const s = await state(); if (!s) return { pruned: 0 };
    const r = await db.query('delete from public.xiron_index_blocks b where number < $1 and number <> $2 and not exists (select 1 from public.xiron_transfers t where t.block_number = b.number)', [Number(s.last_block) - keep, Number(s.deploy_block)]);
    return { pruned: r.rowCount || 0 };
  }

  async function catchUp(maxSteps = 100000) { for (let i = 0; i < maxSteps; i++) { const r = await step(); if (r.done) return r; } return { done: false }; }

  function start(intervalMs = 6000) {
    const tick = async () => {
      if (running) return; running = true;
      try { await catchUp(2000); lastError = null; if (Date.now() - lastRecheck > 600000) { lastRecheck = Date.now(); await recheck(); await prune(); } } catch (e) { lastError = String(e.message || e.shortMessage || e).slice(0, 600); log.error('[indexer]', lastError); }
      finally { lastRunAt = new Date().toISOString(); running = false; timer = setTimeout(tick, intervalMs); }
    };
    tick();
  }
  return { init, step, catchUp, recheck, prune, verifyTip, start, stop: () => clearTimeout(timer), state, status: async () => { const s = await state(); return { lastBlock: s ? Number(s.last_block) : null, deployBlock: s ? Number(s.deploy_block) : null, head: lastHead, lag: s && lastHead ? Math.max(0, lastHead - Number(s.last_block)) : null, reorgs: s ? s.reorgs : 0, lastReorgAt: s && s.last_reorg_at ? new Date(s.last_reorg_at).toISOString() : null, lastRunAt, lastError, chunk, cap }; } };
}

// XIRON balance of an address at the end of a block, from the index.
export async function balanceAt(db, addr, block) {
  const r = await db.query('select public.xiron_balance_at($1, $2)::text as b', [lower(addr), block]);
  return BigInt(r.rows[0].b);
}
