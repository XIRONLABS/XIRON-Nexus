// DAO: admin-signed proposals, wallet-signed ballots (EIP-712), snapshot voting power,
// quorum and results. Votes are advisory: nothing here can move treasury assets.
import { verifyTypedData, getAddress, isAddress, formatUnits } from 'ethers';
import { fail, lower, TOTAL_SUPPLY } from './config.mjs';
import { balanceAt } from './indexer.mjs';
import { daoDomain, PROPOSAL_TYPES, BALLOT_TYPES, CANCEL_TYPES, DAO_CATEGORIES, DAO_CHOICES, bodyHash, proposalId } from './eip712.mjs';

const SIG = /^0x[0-9a-fA-F]{130}$/, B32 = /^0x[0-9a-fA-F]{64}$/;
const str = (v, max) => { if (typeof v !== 'string') fail('INVALID_INPUT'); const s = v.trim(); if (s.length > max) fail('INVALID_INPUT'); return s; };
const uint = (v) => { if (!/^\d{1,20}$/.test(String(v))) fail('INVALID_INPUT'); return Number(v); };

export function createDao({ db, chain, cfg, indexer }) {
  const domain = daoDomain(cfg.token);
  const isAdmin = (a) => cfg.daoAdmins.some((x) => lower(x) === lower(a));

  async function syncExcluded() {
    for (const a of cfg.daoExcluded) await db.query('insert into public.dao_excluded_voters (address, reason) values ($1, $2) on conflict (address) do nothing', [lower(a), 'config']);
  }
  async function excluded() { return (await db.query('select address from public.dao_excluded_voters')).rows.map((r) => r.address); }

  function shape(p, tally, now = Date.now()) {
    const w = [0n, 0n, 0n], n = [0, 0, 0];
    for (const t of tally) { w[t.choice] = BigInt(t.weight); n[t.choice] = Number(t.voters); }
    const voted = w[0] + w[1] + w[2], eligible = BigInt(p.eligible_supply);
    const quorumNeed = eligible * BigInt(p.quorum_bps) / 10000n;
    const starts = new Date(p.starts_at).getTime(), ends = new Date(p.ends_at).getTime();
    const status = p.cancelled_at ? 'cancelled' : now < starts ? 'scheduled' : now < ends ? 'open' : 'closed';
    const quorumMet = voted >= quorumNeed && voted > 0n;
    const reorged = !!p.snapshot_reorged_at;
    const outcome = status !== 'closed' ? null : reorged ? 'invalid' : !quorumMet ? 'no_quorum' : w[0] > w[1] ? 'passed' : 'rejected';
    const pct = (a, b) => (b === 0n ? 0 : Number((a * 1000000n) / b) / 10000);
    return {
      id: p.id, number: p.number, category: p.category, title: { en: p.title_en, ko: p.title_ko }, body: { en: p.body_en, ko: p.body_ko },
      snapshotBlock: Number(p.snapshot_block), snapshotHash: p.snapshot_hash, startsAt: new Date(p.starts_at).toISOString(), endsAt: new Date(p.ends_at).toISOString(),
      quorumBps: p.quorum_bps, createdBy: p.created_by, createdAt: new Date(p.created_at).toISOString(), cancelledAt: p.cancelled_at ? new Date(p.cancelled_at).toISOString() : null,
      status, outcome,
      tally: DAO_CHOICES.map((c, i) => ({ choice: c, voters: n[i], weightRaw: w[i].toString(), weight: formatUnits(w[i], 18), share: pct(w[i], voted) })),
      voters: n[0] + n[1] + n[2], votedRaw: voted.toString(), eligibleRaw: eligible.toString(), eligible: formatUnits(eligible, 18),
      participation: pct(voted, eligible), quorumRaw: quorumNeed.toString(), quorum: formatUnits(quorumNeed, 18), quorumMet,
      advisory: true, snapshotReorged: reorged, excluded: p.excluded || [],
    };
  }
  const SELECT = 'select id, number, category, title_en, title_ko, body_en, body_ko, snapshot_block::text as snapshot_block, snapshot_hash, starts_at, ends_at, quorum_bps, eligible_supply::text as eligible_supply, created_by, created_at, cancelled_at, exclusions_frozen, snapshot_reorged_at from public.dao_proposals';
  // Exclusions are frozen per proposal at creation (address + snapshot balance) and published.
  async function frozenExcluded(p) {
    if (!p.exclusions_frozen) return (await excluded()).map((a) => ({ address: a, reason: 'config', balanceRaw: null }));
    return (await db.query('select address, reason, balance::text as balance from public.dao_proposal_exclusions where proposal_id = $1 order by address', [p.id])).rows.map((r) => ({ address: r.address, reason: r.reason, balanceRaw: r.balance }));
  }
  async function withEx(p) { p.excluded = (await frozenExcluded(p)).map((e) => ({ address: getAddress(e.address), reason: e.reason, balanceRaw: e.balanceRaw, balance: e.balanceRaw == null ? null : formatUnits(BigInt(e.balanceRaw), 18) })); return p; }
  async function tally(id) { return (await db.query('select choice, voters::text as voters, weight from public.dao_tally($1)', [id])).rows; }
  async function getRow(id) { if (!B32.test(String(id))) fail('INVALID_INPUT'); const r = await db.query(SELECT + ' where id = $1', [lower(id)]); if (!r.rows[0]) fail('PROPOSAL_NOT_FOUND', 404); return r.rows[0]; }

  async function list({ state = 'all', category } = {}) {
    const rows = (await db.query(SELECT + ' order by number desc limit 200')).rows;
    const out = [];
    for (const p of rows) { if (category && p.category !== category) continue; await withEx(p); const s = shape(p, await tally(p.id)); if (state === 'all' || s.status === state || (state === 'past' && (s.status === 'closed' || s.status === 'cancelled'))) out.push(s); }
    return out;
  }
  async function get(id, voter) {
    const p = await withEx(await getRow(id)), s = shape(p, await tally(p.id));
    if (voter && isAddress(voter)) {
      const v = (await db.query('select choice, weight::text as weight, created_at from public.dao_votes where proposal_id = $1 and voter = $2', [p.id, lower(voter)])).rows[0];
      s.myVote = v ? { choice: DAO_CHOICES[v.choice], weightRaw: v.weight, weight: formatUnits(BigInt(v.weight), 18), at: new Date(v.created_at).toISOString() } : null;
      const ex = p.excluded.some((e) => lower(e.address) === lower(voter));
      const power = ex ? 0n : await balanceAt(db, voter, Number(p.snapshot_block));
      s.myPower = { excluded: ex, weightRaw: power.toString(), weight: formatUnits(power, 18) };
    }
    return s;
  }

  async function snapshotSuggestion() {
    const st = await indexer.state(); if (!st) fail('INDEX_NOT_READY', 503);
    const block = Number(st.last_block); const b = await chain.block(block);
    return { block, hash: b.hash, time: new Date(Number(b.timestamp) * 1000).toISOString() };
  }

  async function create(input) {
    if (!input || typeof input !== 'object') fail('INVALID_INPUT');
    const m = input.message || {};
    const category = str(m.category, 40); if (!DAO_CATEGORIES.includes(category)) fail('INVALID_CATEGORY');
    const msg = {
      category, titleEn: str(m.titleEn, 160), titleKo: str(m.titleKo, 160), bodyHash: String(m.bodyHash || '').toLowerCase(),
      snapshotBlock: uint(m.snapshotBlock), startsAt: uint(m.startsAt), endsAt: uint(m.endsAt), quorumBps: uint(m.quorumBps), nonce: uint(m.nonce),
    };
    const bodyEn = str(input.bodyEn ?? '', 8000), bodyKo = str(input.bodyKo ?? '', 8000);
    if (msg.titleEn.length < 3 || !msg.titleKo.length) fail('INVALID_INPUT');
    if (msg.bodyHash !== bodyHash(bodyEn, bodyKo)) fail('BODY_MISMATCH');
    if (msg.quorumBps > 10000) fail('INVALID_INPUT');
    const now = Math.floor(Date.now() / 1000);
    if (msg.startsAt < now - 300 || msg.endsAt <= msg.startsAt || msg.endsAt - msg.startsAt > 60 * 86400) fail('INVALID_WINDOW');
    if (!SIG.test(String(input.signature))) fail('BAD_SIGNATURE');
    let signer; try { signer = verifyTypedData(domain, PROPOSAL_TYPES, msg, input.signature); } catch { fail('BAD_SIGNATURE'); }
    if (!isAdmin(signer)) fail('NOT_ADMIN', 403);
    const st = await indexer.state(); const indexed = Number(st.last_block);
    if (msg.snapshotBlock > indexed) fail('SNAPSHOT_NOT_INDEXED');
    if (msg.snapshotBlock < indexed - 20000) fail('SNAPSHOT_TOO_OLD');
    const blk = await chain.block(msg.snapshotBlock);
    if (Number(blk.timestamp) > msg.startsAt) fail('SNAPSHOT_AFTER_START');
    let eligible = TOTAL_SUPPLY; const frozen = [];
    for (const r of (await db.query('select address, reason from public.dao_excluded_voters order by address')).rows) { const b = await balanceAt(db, r.address, msg.snapshotBlock); eligible -= b; frozen.push([r.address, r.reason, b.toString()]); }
    const id = proposalId(cfg.token, msg);
    try {
      await db.tx(async (t) => {
        await t.query('insert into public.dao_proposals (id, category, title_en, title_ko, body_en, body_ko, snapshot_block, snapshot_hash, starts_at, ends_at, quorum_bps, eligible_supply, created_by, created_sig, exclusions_frozen) values ($1,$2,$3,$4,$5,$6,$7,$8,to_timestamp($9),to_timestamp($10),$11,$12,$13,$14,true)',
          [id, msg.category, msg.titleEn, msg.titleKo, bodyEn, bodyKo, msg.snapshotBlock, lower(blk.hash), msg.startsAt, msg.endsAt, msg.quorumBps, eligible.toString(), lower(signer), lower(input.signature)]);
        for (const [a, why, b] of frozen) await t.query('insert into public.dao_proposal_exclusions (proposal_id, address, reason, balance) values ($1,$2,$3,$4)', [id, a, why, b]);
      });
    } catch (e) { if (e.code === '23505' || /duplicate|unique/i.test(e.message)) fail('DUPLICATE_PROPOSAL', 409); throw e; }
    return get(id);
  }

  async function cancel(id, input) {
    const p = await getRow(id); if (p.cancelled_at) fail('ALREADY_CANCELLED', 409);
    const msg = { proposalId: p.id, reason: str(input?.reason ?? '', 300) };
    if (!SIG.test(String(input?.signature))) fail('BAD_SIGNATURE');
    let signer; try { signer = verifyTypedData(domain, CANCEL_TYPES, msg, input.signature); } catch { fail('BAD_SIGNATURE'); }
    if (!isAdmin(signer)) fail('NOT_ADMIN', 403);
    await db.query('update public.dao_proposals set cancelled_at = now() where id = $1 and cancelled_at is null', [p.id]);
    return get(p.id);
  }

  async function vote(input) {
    if (!input || typeof input !== 'object') fail('INVALID_INPUT');
    const p = await getRow(input.proposalId);
    const choice = DAO_CHOICES.indexOf(input.choice); if (choice < 0) fail('INVALID_CHOICE');
    if (!isAddress(input.voter)) fail('INVALID_ADDRESS');
    const voter = getAddress(input.voter);
    if (!SIG.test(String(input.signature))) fail('BAD_SIGNATURE');
    const s = shape(p, []); if (s.status !== 'open') fail(s.status === 'cancelled' ? 'PROPOSAL_CANCELLED' : 'VOTING_CLOSED', 409);
    let signer; try { signer = verifyTypedData(domain, BALLOT_TYPES, { proposalId: p.id, choice, voter }, input.signature); } catch { fail('BAD_SIGNATURE'); }
    if (lower(signer) !== lower(voter)) fail('BAD_SIGNATURE');
    if (p.snapshot_reorged_at) fail('SNAPSHOT_REORGED', 409);
    if ((await frozenExcluded(p)).some((e) => e.address === lower(voter))) fail('VOTER_EXCLUDED', 403);
    const snap = await chain.block(Number(p.snapshot_block));
    if (!snap || lower(snap.hash) !== lower(p.snapshot_hash)) { await db.query('update public.dao_proposals set snapshot_reorged_at = now() where id = $1 and snapshot_reorged_at is null', [p.id]); fail('SNAPSHOT_REORGED', 409); }
    if ((await chain.code(voter)) !== '0x') fail('CONTRACT_WALLET_UNSUPPORTED');
    const weight = await balanceAt(db, voter, Number(p.snapshot_block));
    if (weight <= 0n) fail('NO_VOTING_POWER');
    try {
      await db.query('insert into public.dao_votes (proposal_id, voter, choice, weight, signature) values ($1,$2,$3,$4,$5)', [p.id, lower(voter), choice, weight.toString(), lower(input.signature)]);
    } catch (e) {
      if (e.code === '23505' || /duplicate|unique/i.test(e.message)) fail('ALREADY_VOTED', 409);
      if (/VOTING_CLOSED|PROPOSAL_CANCELLED|VOTER_EXCLUDED|SNAPSHOT_REORGED/.test(e.message)) fail(e.message.match(/VOTING_CLOSED|PROPOSAL_CANCELLED|VOTER_EXCLUDED|SNAPSHOT_REORGED/)[0], 409);
      throw e;
    }
    return { accepted: true, proposalId: p.id, voter, choice: DAO_CHOICES[choice], weightRaw: weight.toString(), weight: formatUnits(weight, 18) };
  }

  async function votes(id) {
    const p = await getRow(id);
    return (await db.query('select voter, choice, weight::text as weight, signature, created_at from public.dao_votes where proposal_id = $1 order by created_at', [p.id])).rows
      .map((v) => ({ voter: getAddress(v.voter), choice: DAO_CHOICES[v.choice], weightRaw: v.weight, weight: formatUnits(BigInt(v.weight), 18), signature: v.signature, at: new Date(v.created_at).toISOString() }));
  }

  // Treasury gate: a Safe transaction may cite a proposal only if the vote is over,
  // reached quorum, passed (For > Against), was not cancelled and its snapshot was not reorganised.
  async function decision(id) {
    const s = await get(id);
    const passed = s.status === 'closed' && s.outcome === 'passed' && !s.snapshotReorged && !s.cancelledAt;
    return { id: s.id, number: s.number, category: s.category, status: s.status, outcome: s.outcome, passed, endsAt: s.endsAt };
  }

  return { syncExcluded, list, get, create, cancel, vote, votes, snapshotSuggestion, decision, isAdmin, domain };
}
