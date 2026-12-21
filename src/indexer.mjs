// Indexes every XIRON Transfer event into the database, a fixed number of confirmations
// behind the chain head. Voting power at a snapshot block is summed from this table,
// so no archive node is needed and moving tokens after the snapshot cannot add votes.
import { getAddress } from 'ethers';
import { TRANSFER_TOPIC } from './chain.mjs';
import { lower } from './config.mjs';

export function createIndexer({ db, chain, cfg, log = console }) {
  let running = false, timer = null, lastError = null, chunk = cfg.logChunk;

  async function state() {
    const r = await db.query('select token, deploy_block::text as deploy_block, last_block::text as last_block, updated_at from public.xiron_index_state where id = 1');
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

  async function step() {
    const s = await state(); if (!s) return { done: true };
    const safeHead = (await chain.head()) - cfg.confirmations;
    let from = Number(s.last_block) + 1;
    if (from > safeHead) return { done: true, last: Number(s.last_block) };
    const to = Math.min(safeHead, from + chunk - 1);
    let logs;
    try { logs = await chain.logs({ address: cfg.token, topics: [TRANSFER_TOPIC], fromBlock: from, toBlock: to }); }
    catch (e) { if (chunk > 100) { chunk = Math.max(100, Math.floor(chunk / 2)); return { done: false }; } throw e; }
    const times = new Map();
    for (const b of [...new Set(logs.map((l) => l.blockNumber))]) { const blk = await chain.block(b); times.set(b, new Date(Number(blk.timestamp) * 1000).toISOString()); }
    await db.tx(async (t) => {
      for (const l of logs) {
        const fromA = lower(getAddress('0x' + l.topics[1].slice(26))), toA = lower(getAddress('0x' + l.topics[2].slice(26)));
        await t.query('insert into public.xiron_transfers (tx_hash, log_index, block_number, block_time, from_addr, to_addr, amount) values ($1,$2,$3,$4,$5,$6,$7) on conflict do nothing',
          [lower(l.transactionHash), l.index, l.blockNumber, times.get(l.blockNumber), fromA, toA, BigInt(l.data).toString()]);
      }
      await t.query('update public.xiron_index_state set last_block = $1, updated_at = now() where id = 1', [to]);
    });
    if (chunk < cfg.logChunk) chunk = Math.min(cfg.logChunk, chunk * 2);
    return { done: to >= safeHead, last: to, logs: logs.length };
  }

  async function catchUp(maxSteps = 100000) { for (let i = 0; i < maxSteps; i++) { const r = await step(); if (r.done) return r; } return { done: false }; }

  function start(intervalMs = 6000) {
    const tick = async () => {
      if (running) return; running = true;
      try { await catchUp(200); lastError = null; } catch (e) { lastError = e.message; log.error('[indexer]', e.message); }
      finally { running = false; timer = setTimeout(tick, intervalMs); }
    };
    tick();
  }
  return { init, step, catchUp, start, stop: () => clearTimeout(timer), state, status: async () => ({ ...(await state()), lastError }) };
}

// XIRON balance of an address at the end of a block, from the index.
export async function balanceAt(db, addr, block) {
  const r = await db.query('select public.xiron_balance_at($1, $2)::text as b', [lower(addr), block]);
  return BigInt(r.rows[0].b);
}
