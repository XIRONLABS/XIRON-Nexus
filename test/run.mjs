// End-to-end tests against a real PostgreSQL engine (PGlite) with the production schema,
// a mock BNB Smart Chain (JSON-RPC) and a mock Safe Queue Service + Transaction Service.
// No real chain, Supabase project or Safe is touched.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { Wallet, Interface, AbiCoder, getAddress, keccak256, toUtf8Bytes, zeroPadValue, toBeHex, id as ethId, ZeroAddress } from 'ethers';
import { wrapPglite } from '../src/db.mjs';
import { createChain, TRANSFER_TOPIC } from '../src/chain.mjs';
import { loadConfig, TOTAL_SUPPLY, ASSETS, PANCAKE_V2_FACTORY, CHAINLINK_BNB_USD } from '../src/config.mjs';
import { boot } from '../src/index.mjs';
import { daoDomain, PROPOSAL_TYPES, BALLOT_TYPES, CANCEL_TYPES, bodyHash, safeDomain, SAFE_TX_TYPES, safeTxHash } from '../src/eip712.mjs';

const results = []; const ok = (name) => { results.push(['PASS', name]); console.log('PASS', name); };
async function expectFail(name, p, code) { try { await p; } catch (e) { assert.equal(e.code || e.error, code, name + ': got ' + (e.code || e.message)); return ok(name + ' → ' + code); } throw new Error(name + ': expected ' + code); }

import { ART, TOKEN, E, founder, alice, bob, carol, admin, stranger, owners, SAFE, HEAD, NOW, T0, ZERO, transfers, bal, rpc, posted, safeFetch, getPending, setFork, txh } from './mocks.mjs';

// ---------- run ----------
const pgl = new PGlite(); const db = wrapPglite(pgl);
await pgl.exec(readFileSync(new URL('../supabase/schema.sql', import.meta.url), 'utf8')); ok('schema.sql applies on PostgreSQL');
await pgl.exec(readFileSync(new URL('../supabase/schema.sql', import.meta.url), 'utf8')); ok('schema.sql can be run twice');
const cfg = loadConfig({ TOKEN_DEPLOY_BLOCK: '1000', DAO_ADMINS: admin.address, DAO_EXCLUDED_VOTERS: founder.address, SAFE_ADDRESS: SAFE, SAFE_API_KEY: 'test-key', CORS_ORIGINS: 'https://www.xiron.io', LOG_CHUNK: '2000', CONFIRMATIONS: '15', DAO_DEFAULT_QUORUM_BPS: '400' });
const chain = createChain({ send: rpc });
const quiet = { error: () => {}, log: () => {} };
const app = await boot({ cfg, db, chain, fetchImpl: safeFetch, startIndexer: false, log: quiet });
assert.equal(app.tokenState.exact, true); ok('live token code is compared with the reviewed build (match)');
assert.equal(app.deployInfo.tx, txh(0)); assert.equal(app.deployInfo.verified, true); ok('deployment tx found from the mint in TOKEN_DEPLOY_BLOCK and confirmed by its receipt (contractAddress = token)');
await app.indexer.catchUp(); const st = await app.indexer.state();
assert.equal(Number(st.last_block), HEAD - 15); ok('indexer catches up to head minus 15 confirmations');
assert.equal((await pgl.query('select count(*)::int as n from public.xiron_transfers')).rows[0].n, 4); ok('indexer stored all 4 Transfer events');
const { balanceAt } = await import('../src/indexer.mjs');
assert.equal(await balanceAt(db, alice.address, 1250), E(1_000_000)); assert.equal(await balanceAt(db, alice.address, 1350), E(600_000)); assert.equal(await balanceAt(db, carol.address, 1250), 0n);
ok('balance at a past block is rebuilt from the index');

// --- DAO ---
const domain = daoDomain(getAddress(TOKEN));
async function propose(signer, over = {}, bodies = {}) {
  const bodyEn = bodies.en ?? 'Allocate part of the treasury to BTC.', bodyKo = bodies.ko ?? '트레저리 일부를 BTC로 배분합니다.';
  const message = { category: 'digital_assets', titleEn: 'Add BTC to the treasury', titleKo: '트레저리에 BTC 편입', bodyHash: bodyHash(bodyEn, bodyKo), snapshotBlock: 1250, startsAt: NOW - 10, endsAt: NOW + 3600, quorumBps: 400, nonce: Date.now() + Math.floor(Math.random() * 1e6), ...over };
  const signature = await signer.signTypedData(domain, PROPOSAL_TYPES, message);
  return app.dao.create({ message, signature, bodyEn: bodies.forceEn ?? bodyEn, bodyKo });
}
const p1 = await propose(admin);
assert.equal(p1.status, 'open'); assert.equal(p1.eligibleRaw, (TOTAL_SUPPLY - bal(founder.address, 1250)).toString()); ok('admin-signed proposal created; eligible supply excludes the founder wallet');
assert.equal(p1.excluded.length, 1); assert.equal(p1.excluded[0].address, getAddress(founder.address)); assert.equal(p1.excluded[0].balanceRaw, bal(founder.address, 1250).toString()); ok('excluded wallets published per proposal with their snapshot balance');
await pgl.query("insert into public.dao_excluded_voters (address, reason) values ($1, 'added later')", [bob.address.toLowerCase()]);
assert.equal((await app.dao.get(p1.id)).eligibleRaw, p1.eligibleRaw); assert.equal((await app.dao.get(p1.id)).excluded.length, 1); ok('changing the global exclusion list during a vote does not change that proposal (eligible supply and list frozen)');
await expectFail('proposal signed by a non-admin', propose(stranger), 'NOT_ADMIN');
await expectFail('proposal body changed after signing', propose(admin, {}, { forceEn: 'tampered' }), 'BODY_MISMATCH');
await expectFail('snapshot block not yet indexed', propose(admin, { snapshotBlock: HEAD }), 'SNAPSHOT_NOT_INDEXED');
await expectFail('invalid category', propose(admin, { category: 'crypto' }), 'INVALID_CATEGORY');
const ballot = (w, choice, pid = p1.id, voter = w.address) => w.signTypedData(domain, BALLOT_TYPES, { proposalId: pid, choice: ['for', 'against', 'abstain'].indexOf(choice), voter }).then((signature) => ({ proposalId: pid, choice, voter, signature }));
let v = await app.dao.vote(await ballot(alice, 'for'));
assert.equal(v.weightRaw, E(1_000_000).toString()); ok('vote weight = XIRON held at the snapshot block (1 XIRON = 1 vote)');
await expectFail('second vote from the same wallet', ballot(alice, 'against').then((b) => app.dao.vote(b)), 'ALREADY_VOTED');
await expectFail('ballot signed by someone else', ballot(bob, 'for', p1.id, alice.address).then((b) => app.dao.vote(b)), 'BAD_SIGNATURE');
await expectFail('tokens received after the snapshot (carol)', ballot(carol, 'for').then((b) => app.dao.vote(b)), 'NO_VOTING_POWER');
await expectFail('excluded founder wallet', ballot(founder, 'for').then((b) => app.dao.vote(b)), 'VOTER_EXCLUDED');
await app.dao.vote(await ballot(bob, 'against'));
const r1 = await app.dao.get(p1.id, alice.address);
assert.equal(r1.tally[0].weightRaw, E(1_000_000).toString()); assert.equal(r1.tally[1].weightRaw, E(500_000).toString()); assert.equal(r1.voters, 2); assert.equal(r1.quorumMet, true); assert.equal(r1.participation, 100);
assert.equal(r1.myVote.choice, 'for'); ok('live tally: for 1,000,000 · against 500,000 · participation 100% · quorum met');
await expectFail('vote rows cannot be edited', pgl.query("update public.dao_votes set choice = 1 where voter = $1", [alice.address.toLowerCase()]).catch((e) => { throw Object.assign(e, { code: /VOTE_IMMUTABLE/.test(e.message) ? 'VOTE_IMMUTABLE' : e.code }); }), 'VOTE_IMMUTABLE');
// short proposal that closes
const p2 = await propose(admin, { startsAt: NOW - 5, endsAt: Math.floor(Date.now() / 1000) + 3, category: 'real_estate', titleEn: 'Office purchase review', titleKo: '오피스 매입 검토' });
assert.equal(p2.excluded.length, 2); await expectFail('wallet excluded for proposals created after it was added', ballot(bob, 'for', p2.id).then((b) => app.dao.vote(b)), 'VOTER_EXCLUDED');
await app.dao.vote(await ballot(alice, 'for', p2.id));
const p3 = await propose(admin, { startsAt: NOW - 5, endsAt: Math.floor(Date.now() / 1000) + 3, category: 'digital_assets', titleEn: 'Sell ETH reserve', titleKo: 'ETH 준비금 매각' });
await app.dao.vote(await ballot(alice, 'against', p3.id));
await new Promise((r) => setTimeout(r, 3600));
const r2 = await app.dao.get(p2.id);
assert.equal(r2.status, 'closed'); assert.equal(r2.outcome, 'passed'); ok('closed proposal reports outcome (passed) and stays readable');
await expectFail('vote after the end time', ballot(carol, 'for', p2.id).then((b) => app.dao.vote(b)), 'VOTING_CLOSED');
assert.equal((await app.dao.get(p3.id)).outcome, 'rejected');
const past = await app.dao.list({ state: 'past' }); assert.ok(past.some((x) => x.id === p2.id)); ok('closed proposals listed as past');
const cancelSig = await admin.signTypedData(domain, CANCEL_TYPES, { proposalId: p1.id, reason: 'test' });
const c1 = await app.dao.cancel(p1.id, { reason: 'test', signature: cancelSig }); assert.equal(c1.status, 'cancelled'); ok('admin can cancel a proposal (signed)');

// --- Treasury ---
const ov = await app.treasury.overview(true);
assert.equal(ov.threshold, 2); assert.equal(ov.owners.length, 3);
const byS = Object.fromEntries(ov.assets.map((a) => [a.symbol, a]));
assert.equal(byS.BTCB.priceUsd, 100000); assert.equal(byS.ETH.priceUsd, 3500); assert.equal(byS.BNB.priceUsd, 701); assert.equal(byS.XIRON.valueUsd, null);
assert.equal(Math.round(ov.totalUsd), 250000 + 12 * 701 + 2 * 100000 + 30 * 3500); ok('treasury: 2-of-3 owners, balances, PancakeSwap/Chainlink prices, total value (XIRON not valued)');
const xfer = new Interface(['function transfer(address,uint256)']).encodeFunctionData('transfer', [carol.address, E(10)]);
const tx = { to: ASSETS.USDT.address, value: '0', data: xfer, operation: 0, safeTxGas: '0', baseGas: '0', gasPrice: '0', gasToken: ZERO, refundReceiver: ZERO, nonce: 7 };
const h = safeTxHash(SAFE, tx);
const sig1 = await owners[0].signTypedData(safeDomain(SAFE), SAFE_TX_TYPES, tx);
await expectFail('treasury proposal from a non-owner', stranger.signTypedData(safeDomain(SAFE), SAFE_TX_TYPES, tx).then((s) => app.treasury.propose({ tx, safeTxHash: h, signature: s })), 'NOT_SAFE_OWNER');
const tx2 = { ...tx, operation: 1 };
await expectFail('delegatecall blocked', owners[0].signTypedData(safeDomain(SAFE), SAFE_TX_TYPES, tx2).then((s) => app.treasury.propose({ tx: tx2, safeTxHash: safeTxHash(SAFE, tx2), signature: s })), 'DELEGATECALL_BLOCKED');
await expectFail('hash that does not match the transaction', app.treasury.propose({ tx, safeTxHash: '0x' + '1'.repeat(64), signature: sig1 }), 'HASH_MISMATCH');
await expectFail('treasury tx citing a rejected DAO vote', app.treasury.propose({ tx, safeTxHash: h, signature: sig1, daoProposalId: p3.id }), 'DAO_NOT_PASSED');
await expectFail('treasury tx citing a cancelled DAO proposal', app.treasury.propose({ tx, safeTxHash: h, signature: sig1, daoProposalId: p1.id }), 'DAO_NOT_PASSED');
const p4 = await propose(admin, { titleEn: 'Still voting', titleKo: '투표 중' });
await expectFail('treasury tx citing a vote that is still open', app.treasury.propose({ tx, safeTxHash: h, signature: sig1, daoProposalId: p4.id }), 'DAO_VOTE_NOT_FINISHED');
await expectFail('treasury tx citing an unknown proposal', app.treasury.propose({ tx, safeTxHash: h, signature: sig1, daoProposalId: '0x' + '4'.repeat(64) }), 'PROPOSAL_NOT_FOUND');
const pr = await app.treasury.propose({ tx, safeTxHash: h, signature: sig1, daoProposalId: p2.id, note: 'per DAO #' + p2.number });
const qpost = posted.find((x) => x.path === '/queue/api/v1/multisig-transactions');
assert.equal(pr.safeTxHash, h); assert.equal(qpost.body.chainId, 56); assert.deepEqual(qpost.body.signatures, [sig1]); assert.ok(posted.every((x) => x.path.startsWith('/queue/')));
ok('owner-signed Safe transaction proposed through the Safe Queue Service (chainId 56, signatures[]), only after the DAO vote passed');
const q1 = await app.treasury.queue(); assert.equal(q1.items[0].confirmations.length, 1); assert.equal(q1.items[0].confirmations[0].owner, getAddress(owners[0].address)); assert.equal(q1.items[0].daoProposalId, p2.id); assert.equal(q1.items[0].daoDecision.passed, true); assert.equal(q1.items[0].summary.kind, 'erc20'); assert.equal(q1.items[0].summary.to, getAddress(carol.address));
ok('pending queue (Queue Service) shows 1/2 confirmations, signer recovered locally, linked DAO decision marked passed');
const pend = getPending();
pend[0].confirmations.push({ owner: stranger.address, signature: await stranger.signTypedData(safeDomain(SAFE), SAFE_TX_TYPES, tx), created: 'x' });
const forged = { ...pend[0], value: '1', confirmations: [...pend[0].confirmations] }; pend.push(forged);
const qv = await app.treasury.queue(); assert.equal(qv.items.length, 1); assert.equal(qv.items[0].confirmations.length, 1);
ok('queue re-verifies Safe service data: signatures from non-owners and transactions whose fields do not match their hash are dropped');
pend.pop(); pend[0].confirmations.pop();
const sig2 = await owners[1].signTypedData(safeDomain(SAFE), SAFE_TX_TYPES, tx);
await expectFail('confirmation from a non-owner', stranger.signTypedData(safeDomain(SAFE), SAFE_TX_TYPES, tx).then((s) => app.treasury.confirm({ safeTxHash: h, signature: s })), 'NOT_SAFE_OWNER');
await app.treasury.confirm({ safeTxHash: h, signature: sig2 });
const q2 = await app.treasury.queue(); assert.equal(q2.items[0].confirmations.length, 2); assert.ok(posted.some((x) => x.path === '/queue/api/v1/multisig-transactions/' + h + '/signatures')); ok('second owner signature added via the Queue Service (2/2, ready for an owner to execute on-chain)');
const hist = await app.treasury.history(); assert.equal(hist.transfers[0].symbol, 'USDT'); ok('treasury history read from the Safe service');

// --- HTTP layer ---
await new Promise((r) => app.server.listen(0, '127.0.0.1', r)); const base = 'http://127.0.0.1:' + app.server.address().port;
let res = await fetch(base + '/api/config'); let j = await res.json(); assert.equal(j.tokenVerified, true); assert.equal(j.treasury.safe, SAFE); ok('GET /api/config');
res = await fetch(base + '/api/config', { headers: { Origin: 'https://evil.example' } }); assert.equal(res.status, 403); ok('requests from origins not in CORS_ORIGINS are refused');
res = await fetch(base + '/api/config', { headers: { Origin: 'https://www.xiron.io' } }); assert.equal(res.headers.get('access-control-allow-origin'), 'https://www.xiron.io'); ok('allowed origin gets CORS headers');
res = await fetch(base + '/api/history/' + alice.address); j = await res.json(); assert.equal(j.rows.length, 2); assert.equal(j.rows[0].direction, 'out'); ok('GET /api/history/:address from the index');
res = await fetch(base + '/api/balances/' + alice.address); j = await res.json(); assert.equal(res.status, 200); assert.ok(BigInt(j.bnb) > 0n && j.usdt !== undefined && j.xiron !== undefined && j.address === alice.address); const res2 = await fetch(base + '/api/balances/0x1234'); assert.equal(res2.status, 404); ok('GET /api/balances/:address reads BNB, USDT and XIRON through the server (cached), and rejects a malformed address');
res = await fetch(base + '/api/token/stats'); j = await res.json(); assert.equal(res.status, 200); assert.ok(j.holders >= 1 && j.transfers >= 2 && Array.isArray(j.top) && j.top.length === j.holders && j.top.every((t) => /^0x[0-9a-fA-F]{40}$/.test(t.address) && BigInt(t.balance) > 0n)); for (let i = 1; i < j.top.length; i++) assert.ok(BigInt(j.top[i - 1].balance) >= BigInt(j.top[i].balance)); ok('GET /api/token/stats: holders, transfers and top holders from the index');
res = await fetch(base + '/api/dao/proposals'); j = await res.json(); assert.equal(j.proposals.length, 4); ok('GET /api/dao/proposals');
res = await fetch(base + '/api/health'); j = await res.json(); assert.equal(j.indexer.lastBlock, HEAD - 15); assert.equal(j.deployTx, txh(0)); ok('GET /api/health reports indexer progress, lag and the deployment tx');
const b3 = await ballot(alice, 'for', p2.id);
res = await fetch(base + '/api/dao/votes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b3) }); j = await res.json(); assert.equal(j.error, 'VOTING_CLOSED'); ok('POST /api/dao/votes returns error codes, not example data');
res = await fetch(base + '/api/treasury'); j = await res.json(); assert.equal(j.threshold, 2); ok('GET /api/treasury');

// --- Chain reorganisation ---
// Blocks from 1250 on are replaced by another branch in which the 1300 transfer went to `stranger` instead of carol.
transfers[3] = [1300, alice.address, stranger.address, E(400_000)]; setFork(1250, 'branch-b'); await new Promise((r) => setTimeout(r, 400));
let rr = await app.indexer.step(); assert.equal(rr.reorg, true);
let s2 = await app.indexer.state(); assert.equal(Number(s2.last_block), 1200); assert.equal(s2.reorgs, 1);
ok('reorg detected: last indexed block hash no longer on chain → index rewound to the last matching block (1200)');
await app.indexer.catchUp();
assert.equal(await balanceAt(db, carol.address, 1350), 0n); assert.equal(await balanceAt(db, stranger.address, 1350), E(400_000)); assert.equal((await pgl.query('select count(*)::int as n from public.xiron_transfers')).rows[0].n, 4);
ok('transfers re-indexed from the new branch (history and balances follow the canonical chain)');
const r4 = await app.dao.get(p4.id); assert.equal(r4.snapshotReorged, true);
await expectFail('vote on a proposal whose snapshot block was reorganised', ballot(alice, 'for', p4.id).then((b) => app.dao.vote(b)), 'SNAPSHOT_REORGED');
assert.equal((await app.dao.get(p2.id)).outcome, 'invalid'); assert.equal((await app.dao.decision(p2.id)).passed, false);
await expectFail('treasury tx citing a vote invalidated by a reorg', app.treasury.propose({ tx: { ...tx, nonce: 8 }, safeTxHash: safeTxHash(SAFE, { ...tx, nonce: 8 }), signature: await owners[0].signTypedData(safeDomain(SAFE), SAFE_TX_TYPES, { ...tx, nonce: 8 }), daoProposalId: p2.id }), 'DAO_NOT_PASSED');
ok('proposals with a snapshot after the fork are flagged: voting stops, result marked invalid, cannot authorise treasury transactions');
setFork(1390, 'branch-c'); await new Promise((r) => setTimeout(r, 400)); const rc = await app.indexer.recheck(); assert.equal(rc.ok, true);
setFork(1260, 'branch-d'); await new Promise((r) => setTimeout(r, 400)); const rc2 = await app.indexer.recheck(); assert.equal(rc2.ok, false); await app.indexer.catchUp(); assert.equal(await balanceAt(db, stranger.address, 1350), E(400_000));
ok('periodic deep re-check of stored block hashes finds an older reorg and re-indexes');
{ const st0 = await app.indexer.state(); for (let k = 1; k <= 30; k++) await db.query('insert into public.xiron_index_blocks (number, hash) values ($1, $2) on conflict do nothing', [Number(st0.last_block) - 40 - k, '0x' + String(k).padStart(64, '0')]);
  const before = (await db.query('select count(*)::int as n from public.xiron_index_blocks')).rows[0].n; const txb = (await db.query('select count(distinct block_number)::int as n from public.xiron_transfers')).rows[0].n;
  const pr = await app.indexer.prune(10); const after = (await db.query('select count(*)::int as n from public.xiron_index_blocks')).rows[0].n;
  const kept = (await db.query('select count(*)::int as n from public.xiron_transfers t where not exists (select 1 from public.xiron_index_blocks b where b.number = t.block_number)')).rows[0].n;
  assert.ok(pr.pruned > 0 && after < before && after >= txb && kept === 0); const st = await app.indexer.status(); assert.ok(st.lastBlock > 0);
  ok('pruning drops old block hashes but keeps every block that holds a transfer, and the indexer keeps going'); }
app.server.close(); app.indexer.stop(); await db.close();
console.log(`\n${results.length} checks passed`);
import('node:fs').then((fs) => fs.writeFileSync(new URL('../TEST_RESULTS.txt', import.meta.url), `XIRON server tests — ${new Date().toISOString()}\nEngine: PostgreSQL (PGlite) with supabase/schema.sql · mock BNB Smart Chain JSON-RPC · mock Safe Queue Service + Transaction Service\nThese are simulated-environment results. No real chain, Supabase project or Safe was used.\n\n` + results.map((r) => r.join('  ')).join('\n') + `\n\n${results.length} checks passed\n`));
