import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, normalize, extname } from 'node:path';
import { isAddress, getAddress, formatUnits } from 'ethers';
import { ApiError, fail, lower, CHAIN_ID, ASSETS } from './config.mjs';
import { DAO_CATEGORIES } from './eip712.mjs';
import { ERC20 } from './chain.mjs';

const MIME = { '.html': 'text/html; charset=utf-8', '.pdf': 'application/pdf', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json' };
const SEC = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin' };

export function createHttp({ cfg, db, chain, indexer, dao, treasury, tokenState, deployInfo = {}, log = console }) {
  const hits = new Map();
  const limited = (key, max) => { const now = Date.now(); const h = hits.get(key); if (!h || now - h.t > 60000) { hits.set(key, { t: now, n: 1 }); if (hits.size > 20000) hits.clear(); return false; } return ++h.n > max; };
  const cors = (req) => { const o = req.headers.origin; if (!o) return {}; try { const h = new URL(o).host; if (h && (h === req.headers.host || h === req.headers['x-forwarded-host'])) return {}; } catch { /* bad origin */ } if (cfg.corsOrigins.includes(o)) return { 'Access-Control-Allow-Origin': o, 'Vary': 'Origin', 'Access-Control-Allow-Headers': 'content-type', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' }; return null; };
  const send = (res, status, body, extra = {}) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC, ...extra }); res.end(JSON.stringify(body)); };
  async function readBody(req) {
    if (!String(req.headers['content-type'] || '').startsWith('application/json')) fail('JSON_REQUIRED', 415);
    let size = 0; const chunks = [];
    for await (const c of req) { size += c.length; if (size > 32768) fail('BODY_TOO_LARGE', 413); chunks.push(c); }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail('INVALID_JSON'); }
  }
  const writable = () => { if (!tokenState.exact) fail('TOKEN_UNVERIFIED', 503, 'The live XIRON code does not match the reviewed build; writes are disabled.'); };

  async function history(addr, before) {
    if (!isAddress(addr)) fail('INVALID_ADDRESS');
    const a = lower(addr); let cond = ''; const params = [a];
    if (before) { const m = String(before).match(/^(\d+):(\d+)$/); if (!m) fail('INVALID_CURSOR'); params.push(m[1], m[2]); cond = ' and (block_number, log_index) < ($2::bigint, $3::int)'; }
    const r = await db.query(`select tx_hash, log_index, block_number::text as block_number, block_time, from_addr, to_addr, amount::text as amount from public.xiron_transfers where (from_addr = $1 or to_addr = $1)${cond} order by block_number desc, log_index desc limit 25`, params);
    const st = await indexer.state();
    return {
      indexedBlock: st ? Number(st.last_block) : null,
      rows: r.rows.map((x) => ({ txHash: x.tx_hash, block: Number(x.block_number), at: x.block_time ? new Date(x.block_time).toISOString() : null, from: getAddress(x.from_addr), to: getAddress(x.to_addr), direction: x.from_addr === a ? (x.to_addr === a ? 'self' : 'out') : 'in', amountRaw: x.amount, amount: formatUnits(BigInt(x.amount), 18) })),
      next: r.rows.length === 25 ? r.rows[24].block_number + ':' + r.rows[24].log_index : null,
    };
  }

  // Wallet balances read through the server's RPC (cached 15 s per address) so phones are not at the mercy of public RPC limits.
  const balCache = new Map(); const USDT_BSC = getAddress(ASSETS.USDT.address);
  async function balances(addr) {
    const a = getAddress(addr), hit = balCache.get(a); if (hit && Date.now() - hit.t < 15000) return hit.v;
    const [bnb, usdt, xiron] = await Promise.all([chain.balance(a), chain.call(USDT_BSC, ERC20, 'balanceOf', [a]), tokenState.exact ? chain.call(cfg.token, ERC20, 'balanceOf', [a]) : Promise.resolve(null)]);
    const v = { address: a, bnb: bnb.toString(), usdt: usdt.toString(), xiron: xiron == null ? null : xiron.toString(), at: new Date().toISOString() };
    if (balCache.size > 500) balCache.delete(balCache.keys().next().value); balCache.set(a, { t: Date.now(), v }); return v;
  }

  let statsCache = null;
  // Public token statistics rebuilt from indexed Transfer events (real on-chain data only).
  async function tokenStats() {
    if (statsCache && Date.now() - statsCache.t < 30000) return statsCache.v;
    const zero = '0x0000000000000000000000000000000000000000';
    const bal = (await db.query(`with m as (select to_addr as a, amount as v from public.xiron_transfers union all select from_addr as a, -amount as v from public.xiron_transfers) select a, sum(v)::text as bal from m where a <> $1 group by a having sum(v) > 0 order by sum(v) desc`, [zero])).rows;
    const agg = (await db.query('select count(*)::int as n, max(block_time) as last, min(block_time) as first, count(distinct from_addr)::int as senders from public.xiron_transfers')).rows[0];
    const d24 = (await db.query("select count(*)::int as n, coalesce(sum(amount),0)::text as vol from public.xiron_transfers where block_time > now() - interval '24 hours'")).rows[0];
    const recent = (await db.query('select tx_hash, block_number::text as block_number, block_time, from_addr, to_addr, amount::text as amount from public.xiron_transfers order by block_number desc, log_index desc limit 10')).rows.map((r) => ({ tx: r.tx_hash, block: Number(r.block_number), time: r.block_time, from: getAddress(r.from_addr), to: getAddress(r.to_addr), amount: r.amount }));
    const st = await indexer.state().catch(() => null);
    const v = { recent, holders: bal.length, transfers: agg.n, firstTransferAt: agg.first, lastTransferAt: agg.last, transfers24h: d24.n, volume24h: d24.vol, top: bal.slice(0, 10).map((r) => ({ address: getAddress(r.a), balance: r.bal })), indexedBlock: st ? Number(st.last_block) : null, at: new Date().toISOString() };
    statsCache = { t: Date.now(), v }; return v;
  }

  async function route(req, res, url) {
    const p = url.pathname, m = req.method, q = url.searchParams;
    let x;
    if (m === 'GET' && p === '/api/health') { let idx = null; try { idx = await indexer.status(); } catch (e) { idx = { lastError: 'db: ' + String(e.message).slice(0, 120) }; } return { ok: true, indexer: idx, deployTx: deployInfo.tx || null }; }
    if (m === 'GET' && p === '/api/config') {
      const st = await indexer.state().catch(() => null);
      return { chainId: CHAIN_ID, token: cfg.token, tokenVerified: tokenState.exact, tokenCodeHash: tokenState.hash, indexedBlock: st ? Number(st.last_block) : null, deployBlock: st ? Number(st.deploy_block) : null, deployTx: deployInfo.tx || null, deployVerified: !!deployInfo.verified,
        dao: { admins: cfg.daoAdmins, categories: DAO_CATEGORIES, defaultQuorumBps: cfg.defaultQuorumBps, domainName: 'XIRON DAO', domainVersion: '2' },
        treasury: { safe: cfg.safe, safeServiceConfigured: !!cfg.safeApiKey, requireDao: cfg.requireDaoForTreasury }, purchase: cfg.purchase, funds: cfg.funds || null, buyback: cfg.buyback || null };
    }
    if (m === 'GET' && (x = p.match(/^\/api\/history\/(0x[0-9a-fA-F]{40})$/))) return history(x[1], q.get('before'));
    if (m === 'GET' && p === '/api/token/stats') return tokenStats();
    if (m === 'GET' && (x = p.match(/^\/api\/balances\/(0x[0-9a-fA-F]{40})$/))) return balances(x[1]);
    if (m === 'GET' && p === '/api/dao/proposals') return { proposals: await dao.list({ state: q.get('state') || 'all', category: q.get('category') || undefined }) };
    if (m === 'GET' && p === '/api/dao/snapshot') return dao.snapshotSuggestion();
    if (m === 'GET' && (x = p.match(/^\/api\/dao\/proposals\/(0x[0-9a-fA-F]{64})$/))) return dao.get(x[1], q.get('voter'));
    if (m === 'GET' && (x = p.match(/^\/api\/dao\/proposals\/(0x[0-9a-fA-F]{64})\/votes$/))) return { votes: await dao.votes(x[1]) };
    if (m === 'POST' && p === '/api/dao/votes') { writable(); return [201, await dao.vote(await readBody(req))]; }
    if (m === 'POST' && p === '/api/dao/proposals') { writable(); return [201, await dao.create(await readBody(req))]; }
    if (m === 'POST' && (x = p.match(/^\/api\/dao\/proposals\/(0x[0-9a-fA-F]{64})\/cancel$/))) { writable(); return dao.cancel(x[1], await readBody(req)); }
    if (m === 'GET' && p === '/api/treasury') return treasury.overview(q.get('refresh') === '1');
    if (m === 'GET' && p === '/api/treasury/queue') return treasury.queue();
    if (m === 'GET' && p === '/api/treasury/history') return treasury.history();
    if (m === 'POST' && p === '/api/treasury/propose') return [201, await treasury.propose(await readBody(req))];
    if (m === 'POST' && p === '/api/treasury/confirm') return [201, await treasury.confirm(await readBody(req))];
    fail('NOT_FOUND', 404);
  }

  async function serveStatic(req, res, url) {
    if (!cfg.appDir || req.method !== 'GET') return false;
    let rel = decodeURIComponent(url.pathname); if (rel.endsWith('/')) rel += 'index.html';
    const file = normalize(join(cfg.appDir, rel)); if (!file.startsWith(normalize(cfg.appDir))) return false;
    try {
      const s = await stat(file);
      if (s.isDirectory()) { res.writeHead(301, { Location: url.pathname + '/', ...SEC }); res.end(); return true; }
      if (!s.isFile()) return false;
      let body = await readFile(file);
      // Same-origin deployment: point the app at this server's API when its config has no API set.
      if (extname(file) === '.html' && cfg.injectApi) { const t = body.toString('utf8'); if (t.includes('id="xiron-config"')) body = Buffer.from(t.replace(/"api":\s*null/, '"api": "/"'), 'utf8'); }
      res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Cache-Control': extname(file) === '.html' ? 'no-cache' : 'public, max-age=3600', ...SEC }); res.end(body); return true;
    } catch { return false; }
  }

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://local');
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    try {
      if (!url.pathname.startsWith('/api/')) { if (await serveStatic(req, res, url)) return; return send(res, 404, { error: 'NOT_FOUND' }); }
      const c = cors(req); if (c === null) return send(res, 403, { error: 'ORIGIN_DENIED' });
      if (req.method === 'OPTIONS') { res.writeHead(204, { ...c, ...SEC }); return res.end(); }
      if (limited(ip + (req.method === 'POST' ? '|w' : '|r'), req.method === 'POST' ? cfg.rateLimitPost : cfg.rateLimitGet)) return send(res, 429, { error: 'RATE_LIMIT' }, c);
      const out = await route(req, res, url);
      if (Array.isArray(out)) send(res, out[0], out[1], c); else send(res, 200, out, c);
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 500; const code = e instanceof ApiError ? e.code : 'SERVER_ERROR';
      if (status >= 500) log.error('[api]', req.method, url.pathname, e.message);
      send(res, status, { error: code, message: e instanceof ApiError && e.message !== code ? e.message : undefined }, cors(req) || {});
    }
  });
}
