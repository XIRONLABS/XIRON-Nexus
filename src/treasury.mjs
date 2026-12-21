// Corporate treasury on a Safe{Wallet} multisig (BNB Smart Chain).
// Reads owners, threshold and balances from the chain. Pending transactions, proposals and
// signatures go through the Safe Queue Service (api.safe.global/queue), which replaces the
// Transaction Service write endpoints; executed history is read from the Transaction Service.
// Every transaction and signature coming back from Safe's services is re-verified here
// (hash recomputed, each signature recovered to a current owner) before it is shown. This server holds no keys and cannot execute anything:
// execution needs the threshold of owner signatures, sent on-chain by an owner.
import { Interface, getAddress, isAddress, recoverAddress, verifyTypedData, formatUnits, ZeroAddress } from 'ethers';
import { ASSETS, PANCAKE_V2_FACTORY, CHAINLINK_BNB_USD, fail, lower } from './config.mjs';
import { ERC20 } from './chain.mjs';
import { safeDomain, SAFE_TX_TYPES, safeTxHash } from './eip712.mjs';

const SAFE = new Interface(['function getOwners() view returns (address[])', 'function getThreshold() view returns (uint256)', 'function nonce() view returns (uint256)', 'function VERSION() view returns (string)']);
const FACTORY = new Interface(['function getPair(address,address) view returns (address)']);
const PAIR = new Interface(['function getReserves() view returns (uint112,uint112,uint32)', 'function token0() view returns (address)']);
const FEED = new Interface(['function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)', 'function decimals() view returns (uint8)']);
const B32 = /^0x[0-9a-fA-F]{64}$/, SIG = /^0x[0-9a-fA-F]{130}$/;

export function createTreasury({ db, chain, cfg, dao = null, fetchImpl = fetch }) {
  let cache = null, cacheAt = 0;
  const need = () => { if (!cfg.safe) fail('TREASURY_NOT_CONFIGURED', 404); };

  const safeService = (path, opts) => safeApi(cfg.safeService, path, opts);
  const safeQueue = (path, opts) => safeApi(cfg.safeQueueService, path, opts);
  async function safeApi(base, path, opts = {}) {
    if (!cfg.safeApiKey) fail('SAFE_API_NOT_CONFIGURED', 503);
    let res;
    try { res = await fetchImpl(base + path, { ...opts, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.safeApiKey, ...(opts.headers || {}) }, signal: AbortSignal.timeout(15000) }); }
    catch { fail('SAFE_SERVICE_UNAVAILABLE', 503); }
    const text = await res.text(); let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) fail('SAFE_SERVICE_ERROR', res.status >= 500 ? 503 : 400, typeof text === 'string' ? text.slice(0, 300) : '');
    return data;
  }

  async function owners() {
    const [o, t, n] = await Promise.all([chain.call(cfg.safe, SAFE, 'getOwners'), chain.call(cfg.safe, SAFE, 'getThreshold'), chain.call(cfg.safe, SAFE, 'nonce')]);
    let version = null; try { version = await chain.call(cfg.safe, SAFE, 'VERSION'); } catch { /* old safes */ }
    return { owners: o.map((a) => getAddress(a)), threshold: Number(t), nonce: Number(n), version };
  }

  async function pairPrice(base) {
    const usdt = ASSETS.USDT.address;
    const pair = await chain.call(PANCAKE_V2_FACTORY, FACTORY, 'getPair', [base, usdt]);
    if (pair === ZeroAddress) return null;
    const [r0, r1] = await chain.call(pair, PAIR, 'getReserves'); const t0 = await chain.call(pair, PAIR, 'token0');
    const [rb, ru] = lower(t0) === lower(base) ? [r0, r1] : [r1, r0];
    if (rb === 0n) return null;
    return Number((ru * 10n ** 8n) / rb) / 1e8; // both 18 decimals on BSC
  }
  async function prices() {
    const out = { USDT: { usd: 1, source: 'stablecoin' } };
    const jobs = [['BTCB', ASSETS.BTCB.address], ['ETH', ASSETS.ETH.address], ['BNB', ASSETS.WBNB.address]].map(async ([k, a]) => { try { const p = await pairPrice(a); if (p) out[k] = { usd: p, source: 'PancakeSwap v2' }; } catch { /* leave missing */ } });
    jobs.push((async () => { try { const [r, d] = await Promise.all([chain.call(CHAINLINK_BNB_USD, FEED, 'latestRoundData'), chain.call(CHAINLINK_BNB_USD, FEED, 'decimals')]); if (Date.now() / 1000 - Number(r[3]) < 86400 && r[1] > 0n) out.BNB_chainlink = { usd: Number(formatUnits(r[1], d)), source: 'Chainlink BNB/USD' }; } catch { /* ignore */ } })());
    await Promise.all(jobs);
    if (out.BNB_chainlink) { out.BNB = { usd: out.BNB_chainlink.usd, source: 'Chainlink BNB/USD' }; delete out.BNB_chainlink; }
    return out;
  }

  async function overview(force = false) {
    need();
    if (!force && cache && Date.now() - cacheAt < 30000) return cache;
    const info = await owners();
    const bal = { BNB: await chain.balance(cfg.safe) };
    for (const [k, a] of [['XIRON', cfg.token], ['USDT', ASSETS.USDT.address], ['BTCB', ASSETS.BTCB.address], ['ETH', ASSETS.ETH.address]]) bal[k] = await chain.call(a, ERC20, 'balanceOf', [cfg.safe]);
    const px = await prices();
    const assets = ['XIRON', 'USDT', 'BNB', 'BTCB', 'ETH'].map((k) => {
      const amount = Number(formatUnits(bal[k], 18)); const p = k === 'XIRON' ? null : px[k] || null;
      return { symbol: k, balanceRaw: bal[k].toString(), balance: formatUnits(bal[k], 18), priceUsd: p ? p.usd : null, priceSource: p ? p.source : k === 'XIRON' ? 'not listed' : 'unavailable', valueUsd: p ? amount * p.usd : null };
    });
    const total = assets.reduce((a, x) => a + (x.valueUsd || 0), 0);
    for (const a of assets) a.share = a.valueUsd != null && total > 0 ? a.valueUsd / total : null;
    cache = { safe: cfg.safe, ...info, assets, totalUsd: total, pricedAt: new Date().toISOString(), explorer: 'https://bscscan.com/address/' + cfg.safe, app: 'https://app.safe.global/home?safe=bnb:' + cfg.safe };
    cacheAt = Date.now();
    return cache;
  }

  async function links(hashes) {
    if (!hashes.length) return new Map();
    const r = await db.query('select safe_tx_hash, dao_proposal_id, note, proposed_by from public.treasury_links where safe_tx_hash = any($1)', [hashes.map(lower)]);
    return new Map(r.rows.map((x) => [x.safe_tx_hash, x]));
  }
  const TRANSFER = new Interface(['function transfer(address to, uint256 value)']);
  function describe(t) {
    let d = t.dataDecoded;
    if (!d && t.data && String(t.data).toLowerCase().startsWith('0xa9059cbb')) { try { const [to, value] = TRANSFER.decodeFunctionData('transfer', t.data); d = { method: 'transfer', parameters: [{ name: 'to', value: getAddress(to) }, { name: 'value', value: value.toString() }] }; } catch { /* not a transfer */ } }
    if (d && d.method === 'transfer' && d.parameters) { const to = d.parameters.find((p) => p.name === 'to' || p.type === 'address'); const val = d.parameters.find((p) => p.name === 'value' || p.type === 'uint256'); return { kind: 'erc20', token: t.to, to: to && to.value, amountRaw: val && val.value }; }
    if ((!t.data || t.data === '0x') && t.value !== '0') return { kind: 'native', to: t.to, amountRaw: t.value };
    return { kind: 'contract_call', to: t.to, method: d ? d.method : null };
  }

  const Z = (a) => (a == null ? ZeroAddress : getAddress(a));
  async function queue() {
    need(); const info = await owners();
    const data = await safeQueue(`/api/v1/multisig-transactions/queue?safes=${cfg.safe}:56&nonceOrder=asc&limit=100`);
    const raw = Array.isArray(data) ? data : (data && data.results) || [];
    const rows = [];
    for (const t of raw) {
      if (t.safe && lower(t.safe) !== lower(cfg.safe)) continue;
      const tx = { to: Z(t.to), value: String(t.value ?? '0'), data: t.data || '0x', operation: Number(t.operation ?? 0), safeTxGas: String(t.safeTxGas ?? '0'), baseGas: String(t.baseGas ?? '0'), gasPrice: String(t.gasPrice ?? '0'), gasToken: Z(t.gasToken), refundReceiver: Z(t.refundReceiver), nonce: Number(t.nonce) };
      if (tx.nonce < info.nonce || t.txHash) continue;
      const hash = safeTxHash(cfg.safe, tx);
      if (t.safeTxHash && lower(t.safeTxHash) !== hash) continue; // never show a transaction whose fields do not match its hash
      const seen = new Set(), confirmations = [];
      for (const c of t.confirmations || []) {
        const sigs = c.signatures ? [].concat(c.signatures) : [c.signature];
        for (const sig of sigs) {
          if (!SIG.test(String(sig))) continue;
          let owner; try { owner = getAddress(recoverAddress(hash, sig)); } catch { continue; }
          if (c.owner && lower(c.owner) !== lower(owner)) continue;
          if (!info.owners.some((o) => lower(o) === lower(owner)) || seen.has(owner)) continue;
          seen.add(owner); confirmations.push({ owner, signature: sig, at: c.created || c.submissionDate || null });
        }
      }
      rows.push({ ...tx, safeTxHash: hash, created: t.created || t.submissionDate || null, proposer: t.proposer || null, notes: t.notes || '', confirmations });
    }
    const lk = await links(rows.map((r) => r.safeTxHash));
    const dec = new Map();
    for (const id of new Set([...lk.values()].map((x) => x.dao_proposal_id).filter(Boolean))) { try { dec.set(id, dao ? await dao.decision(id) : null); } catch { dec.set(id, null); } }
    return {
      nonce: info.nonce, threshold: info.threshold, owners: info.owners,
      nextNonce: rows.reduce((a, r) => Math.max(a, r.nonce + 1), info.nonce),
      items: rows.map((t) => {
        const l = lk.get(t.safeTxHash); const d = l && l.dao_proposal_id ? dec.get(l.dao_proposal_id) : null;
        return {
          safeTxHash: t.safeTxHash, nonce: t.nonce, to: t.to, value: t.value, data: t.data, operation: t.operation,
          safeTxGas: t.safeTxGas, baseGas: t.baseGas, gasPrice: t.gasPrice, gasToken: t.gasToken, refundReceiver: t.refundReceiver,
          submissionDate: t.created, proposer: t.proposer, summary: describe(t), confirmations: t.confirmations, confirmationsRequired: info.threshold,
          daoProposalId: l ? l.dao_proposal_id : null, daoDecision: d, note: l ? l.note : t.notes,
        };
      }),
    };
  }

  async function history() {
    need();
    const [tr, ex] = await Promise.all([
      safeService(`/api/v1/safes/${cfg.safe}/transfers/?limit=30`),
      safeService(`/api/v2/safes/${cfg.safe}/multisig-transactions/?executed=true&ordering=-nonce&limit=20`),
    ]);
    const lk = await links(((ex && ex.results) || []).map((r) => r.safeTxHash));
    return {
      transfers: ((tr && tr.results) || []).map((t) => ({
        type: t.type, direction: lower(t.to) === lower(cfg.safe) ? 'in' : 'out', txHash: t.transactionHash, at: t.executionDate, block: t.blockNumber,
        from: t.from, to: t.to, token: t.tokenAddress || null, symbol: t.tokenInfo ? t.tokenInfo.symbol : 'BNB', decimals: t.tokenInfo ? t.tokenInfo.decimals : 18, valueRaw: t.value,
      })),
      executed: ((ex && ex.results) || []).map((t) => ({ safeTxHash: t.safeTxHash, nonce: Number(t.nonce), txHash: t.transactionHash, at: t.executionDate, success: t.isSuccessful, summary: describe(t), daoProposalId: lk.get(lower(t.safeTxHash))?.dao_proposal_id || null })),
    };
  }

  function cleanTx(tx) {
    if (!tx || typeof tx !== 'object') fail('INVALID_INPUT');
    if (!isAddress(tx.to)) fail('INVALID_ADDRESS');
    const t = {
      to: getAddress(tx.to), value: BigInt(String(tx.value ?? '0')).toString(), data: String(tx.data || '0x'), operation: Number(tx.operation ?? 0),
      safeTxGas: '0', baseGas: '0', gasPrice: '0', gasToken: ZeroAddress, refundReceiver: ZeroAddress, nonce: Number(tx.nonce),
    };
    if (!/^0x([0-9a-fA-F]{2})*$/.test(t.data) || t.data.length > 20000) fail('INVALID_INPUT');
    if (t.operation !== 0) fail('DELEGATECALL_BLOCKED'); // never allow delegatecall from the app
    if (String(tx.safeTxGas ?? '0') !== '0' || String(tx.baseGas ?? '0') !== '0' || String(tx.gasPrice ?? '0') !== '0' || (tx.gasToken && lower(tx.gasToken) !== lower(ZeroAddress)) || (tx.refundReceiver && lower(tx.refundReceiver) !== lower(ZeroAddress))) fail('REFUND_FIELDS_BLOCKED');
    if (!Number.isInteger(t.nonce) || t.nonce < 0) fail('INVALID_INPUT');
    return t;
  }

  async function propose(input) {
    need(); const info = await owners();
    const tx = cleanTx(input.tx);
    if (tx.nonce < info.nonce) fail('NONCE_USED');
    const hash = safeTxHash(cfg.safe, tx);
    if (lower(input.safeTxHash) !== hash) fail('HASH_MISMATCH');
    if (!SIG.test(String(input.signature))) fail('BAD_SIGNATURE');
    let signer; try { signer = verifyTypedData(safeDomain(cfg.safe), SAFE_TX_TYPES, tx, input.signature); } catch { fail('BAD_SIGNATURE'); }
    if (!info.owners.some((o) => lower(o) === lower(signer))) fail('NOT_SAFE_OWNER', 403);
    let daoId = null;
    if (input.daoProposalId) {
      if (!B32.test(String(input.daoProposalId))) fail('INVALID_INPUT');
      if (!dao) fail('DAO_UNAVAILABLE', 503);
      const d = await dao.decision(lower(input.daoProposalId)); // 404 if unknown
      if (!d.passed) fail(d.status === 'open' || d.status === 'scheduled' ? 'DAO_VOTE_NOT_FINISHED' : 'DAO_NOT_PASSED', 409, d.outcome || d.status);
      daoId = d.id;
    } else if (cfg.requireDaoForTreasury) fail('DAO_DECISION_REQUIRED');
    const sent = await safeQueue('/api/v1/multisig-transactions', { method: 'POST', body: JSON.stringify({
      chainId: 56, safe: cfg.safe, to: tx.to, value: tx.value, data: tx.data, operation: tx.operation, safeTxGas: tx.safeTxGas, baseGas: tx.baseGas, gasPrice: tx.gasPrice,
      gasToken: null, refundReceiver: null, nonce: tx.nonce, signatures: [input.signature], originName: 'XIRON NEXUS', originUrl: cfg.publicUrl || null,
      notes: (daoId ? 'DAO ' + daoId + ' · ' : '') + String(input.note || '').slice(0, 300) }) });
    if (sent && sent.safeTxHash && lower(sent.safeTxHash) !== hash) fail('HASH_MISMATCH', 502, 'Safe Queue Service computed a different safeTxHash');
    await db.query('insert into public.treasury_links (safe_tx_hash, safe_address, dao_proposal_id, proposed_by, note) values ($1,$2,$3,$4,$5) on conflict (safe_tx_hash) do nothing', [hash, lower(cfg.safe), daoId, lower(signer), String(input.note || '').slice(0, 500)]);
    return { safeTxHash: hash, proposer: getAddress(signer), nonce: tx.nonce };
  }

  async function confirm(input) {
    need(); const info = await owners();
    if (!B32.test(String(input.safeTxHash)) || !SIG.test(String(input.signature))) fail('INVALID_INPUT');
    let signer; try { signer = recoverAddress(input.safeTxHash, input.signature); } catch { fail('BAD_SIGNATURE'); }
    if (!info.owners.some((o) => lower(o) === lower(signer))) fail('NOT_SAFE_OWNER', 403);
    await safeQueue(`/api/v1/multisig-transactions/${lower(input.safeTxHash)}/signatures`, { method: 'POST', body: JSON.stringify({ signatures: [input.signature] }) });
    return { safeTxHash: lower(input.safeTxHash), owner: getAddress(signer) };
  }

  return { overview, owners, queue, history, propose, confirm };
}
