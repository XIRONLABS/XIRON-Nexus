// Same-origin deployment check: the server serves the website + app (APP_DIR) and points the app at its own API.
import { PGlite } from '@electric-sql/pglite'; import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs'; import { tmpdir } from 'node:os'; import assert from 'node:assert/strict';
import { wrapPglite } from '../src/db.mjs'; import { createChain } from '../src/chain.mjs'; import { loadConfig } from '../src/config.mjs'; import { boot } from '../src/index.mjs';
import { admin, SAFE, rpc, safeFetch } from './mocks.mjs';
const dir = mkdtempSync(tmpdir() + '/xs-'); mkdirSync(dir + '/app'); writeFileSync(dir + '/index.html', '<h1>XIRON</h1>'); writeFileSync(dir + '/app/index.html', '<script id="xiron-config" type="application/json">{"api": null}</script>');
const pgl = new PGlite(); await pgl.exec(readFileSync(new URL('../supabase/schema.sql', import.meta.url), 'utf8'));
const cfg = loadConfig({ TOKEN_DEPLOY_BLOCK: '1000', DAO_ADMINS: admin.address, SAFE_ADDRESS: SAFE, SAFE_API_KEY: 'k', APP_DIR: dir });
const app = await boot({ cfg, db: wrapPglite(pgl), chain: createChain({ send: rpc }), fetchImpl: safeFetch, startIndexer: false, log: { error() {}, log() {} } });
const out = [];
app.server.listen(0, async () => {
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const a = await fetch(base + '/app', { redirect: 'manual' }); assert.equal(a.status, 301); assert.equal(a.headers.get('location'), '/app/'); out.push('/app redirects to /app/');
  assert.match(await (await fetch(base + '/app/')).text(), /"api": "\/"/); out.push('app served with "api": "/" (same-origin API)');
  assert.equal((await fetch(base + '/')).status, 200); out.push('website index served');
  assert.equal((await fetch(base + '/../../etc/passwd')).status, 404); out.push('path traversal refused');
  out.forEach((x) => console.log('PASS', x)); appendFileSync(new URL('../TEST_RESULTS.txt', import.meta.url), '\nStatic hosting (server serves website + app):\n' + out.map((x) => 'PASS  ' + x).join('\n') + '\n');
  process.exit(0);
});
