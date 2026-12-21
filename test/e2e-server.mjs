// Starts the XIRON server against the mocks (PGlite + fake BSC + fake Safe service) and serves
// the built app with its config pointed at this server, for the browser end-to-end test.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import http from 'node:http';
import { dirname } from 'node:path';
import { wrapPglite } from '../src/db.mjs';
import { createChain } from '../src/chain.mjs';
import { loadConfig } from '../src/config.mjs';
import { boot } from '../src/index.mjs';
import { founder, alice, bob, carol, admin, owners, SAFE, rpc } from './mocks.mjs';

const PORT = Number(process.env.E2E_PORT || 8799), ORIGIN = 'http://127.0.0.1:' + PORT;
const appSrc = process.argv[2]; const dir = '/tmp/xiron-e2e-app'; mkdirSync(dir, { recursive: true });
let html = readFileSync(appSrc, 'utf8');
html = html.replace(/<script id="xiron-config" type="application\/json">([\s\S]*?)<\/script>/, (m, j) => { const c = JSON.parse(j); c.api = ORIGIN; c.rpcs = [ORIGIN + '/rpc']; c.deployBlock = 1000; return m.replace(j, JSON.stringify(c)); });
writeFileSync(dir + '/index.html', html); try { copyFileSync(dirname(appSrc) + '/xiron-token.png', dir + '/xiron-token.png'); } catch { /* logo optional */ }
const pgl = new PGlite(); await pgl.exec(readFileSync(new URL('../supabase/schema.sql', import.meta.url), 'utf8'));
const cfg = loadConfig({ TOKEN_DEPLOY_BLOCK: '1000', DAO_ADMINS: admin.address, DAO_EXCLUDED_VOTERS: founder.address, SAFE_ADDRESS: SAFE, SAFE_API_KEY: 'test-key', CORS_ORIGINS: ORIGIN, CONFIRMATIONS: '15', APP_DIR: dir });
const app = await boot({ cfg, db: wrapPglite(pgl), chain: createChain({ send: rpc }), fetchImpl: (await import('./mocks.mjs')).safeFetch, startIndexer: false, log: { error() {}, log() {} } });
await app.indexer.catchUp();
const inner = app.server.listeners('request')[0];
const rpcLog = []; const stats = {};
http.createServer((req, res) => {
  if (req.url === '/rpc' && req.method === 'POST') { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { const q = JSON.parse(b); const out = Array.isArray(q) ? q.map(rpc) : rpc(q); rpcLog.push(Array.isArray(q) ? q.map((x) => x.method) : q.method); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out)); }); return; }
  if (req.url === '/e2e-stats') { res.end(JSON.stringify(stats)); return; }
  const k = req.method + ' ' + req.url.split('?')[0]; stats[k] = (stats[k] || 0) + 1;
  return inner(req, res);
}).listen(PORT, '127.0.0.1', () => {
  writeFileSync('/tmp/xiron-e2e-keys.json', JSON.stringify({ origin: ORIGIN, alice: alice.privateKey, bob: bob.address, carol: carol.address, admin: admin.privateKey, owner0: owners[0].privateKey, owner1: owners[1].privateKey, owners: owners.map((o) => o.address), safe: SAFE }));
  console.log('E2E server ready on ' + ORIGIN);
});
