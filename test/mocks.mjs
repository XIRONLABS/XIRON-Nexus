// Shared mocks: a fake BNB Smart Chain JSON-RPC and a fake Safe Transaction Service.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { Wallet, AbiCoder, getAddress, keccak256, toUtf8Bytes, zeroPadValue, toBeHex, id as ethId, ZeroAddress } from 'ethers';
import { TRANSFER_TOPIC } from '../src/chain.mjs';
import { safeTxHash as computeSafeTxHash } from '../src/eip712.mjs';
import { TOTAL_SUPPLY, ASSETS, PANCAKE_V2_FACTORY, CHAINLINK_BNB_USD } from '../src/config.mjs';
const ART = JSON.parse(readFileSync(new URL('../src/xiron-mainnet.json', import.meta.url)));
const TOKEN = '0x50a01ae1a135857af0a2565e4b63e8474aba44d8';
const E = (n) => BigInt(n) * 10n ** 18n;
const founder = Wallet.createRandom(), alice = Wallet.createRandom(), bob = Wallet.createRandom(), carol = Wallet.createRandom(), admin = Wallet.createRandom(), stranger = Wallet.createRandom();
const owners = [Wallet.createRandom(), Wallet.createRandom(), Wallet.createRandom()];
const SAFE = getAddress('0x' + 'a5'.repeat(20));
const HEAD = 1400, NOW = Math.floor(Date.now() / 1000), T0 = NOW - HEAD - 60; // block n mined at T0+n
const ZERO = ZeroAddress;
const transfers = [[1000, ZERO, founder.address, TOTAL_SUPPLY], [1100, founder.address, alice.address, E(1_000_000)], [1200, founder.address, bob.address, E(500_000)], [1300, alice.address, carol.address, E(400_000)]];
// Reorg simulation: blocks >= fork.from get a different hash (another branch).
const forks = [];
const setFork = (from, salt) => { forks.push([from, salt]); };
const salt = (n) => forks.filter(([f]) => n >= f).map(([, x]) => ':' + x).join('');
const bh = (n) => keccak256(toUtf8Bytes('block' + n + salt(n)));
const txh = (i) => keccak256(toUtf8Bytes('tx' + i + salt(transfers[i][0])));
const bal = (a, blk = 1e12) => transfers.reduce((s, [b, f, t, v]) => (b <= blk ? s + (t.toLowerCase() === a.toLowerCase() ? v : 0n) - (f.toLowerCase() === a.toLowerCase() ? v : 0n) : s), 0n);

const coder = AbiCoder.defaultAbiCoder();
const SEL = (sig) => ethId(sig).slice(0, 10);
const PAIRS = { [ASSETS.BTCB.address.toLowerCase()]: '0x' + 'b1'.repeat(20), [ASSETS.ETH.address.toLowerCase()]: '0x' + 'e1'.repeat(20), [ASSETS.WBNB.address.toLowerCase()]: '0x' + 'bb'.repeat(20) };
const PAIR_RES = { ['0x' + 'b1'.repeat(20)]: [ASSETS.BTCB.address, E(10), E(1_000_000)], ['0x' + 'e1'.repeat(20)]: [ASSETS.ETH.address, E(100), E(350_000)], ['0x' + 'bb'.repeat(20)]: [ASSETS.WBNB.address, E(1000), E(700_000)] };
function rpc(q) {
  const P = q.params || [];
  const r = (result) => ({ jsonrpc: '2.0', id: q.id, result });
  switch (q.method) {
    case 'eth_chainId': return r('0x38');
    case 'eth_blockNumber': return r(toBeHex(HEAD));
    case 'eth_gasPrice': return r(toBeHex(1000000000));
    case 'eth_getCode': { const a = P[0].toLowerCase(); return r(a === TOKEN ? ART.runtime : a === SAFE.toLowerCase() ? '0x6080604052' : '0x'); }
    case 'eth_getBalance': return r(P[0].toLowerCase() === SAFE.toLowerCase() ? toBeHex(E(12)) : toBeHex(E(5) / 100n));
    case 'eth_getBlockByNumber': { const n = P[0] === 'latest' || P[0] === 'pending' ? HEAD : Number(P[0]); return r({ number: toBeHex(n), hash: bh(n), parentHash: bh(n - 1), timestamp: toBeHex(T0 + n), transactions: [], gasLimit: '0x1', gasUsed: '0x0', miner: ZERO, extraData: '0x', difficulty: '0x2', nonce: '0x0000000000000000', baseFeePerGas: '0x0' }); }
    case 'eth_getLogs': {
      const f = P[0], from = Number(f.fromBlock), to = Number(f.toBlock); const fromTopic = f.topics && f.topics[1] ? String(f.topics[1]).toLowerCase() : null;
      if (to - from + 1 > 5000) return { jsonrpc: '2.0', id: q.id, error: { code: -32005, message: 'range too large' } };
      return r(transfers.map(([b, fa, ta, v], i) => ({ address: TOKEN, topics: [TRANSFER_TOPIC, zeroPadValue(fa, 32), zeroPadValue(ta, 32)], data: toBeHex(v, 32), blockNumber: toBeHex(b), transactionHash: txh(i), transactionIndex: '0x0', blockHash: bh(b), logIndex: '0x0', removed: false })).filter((l) => (!fromTopic || l.topics[1].toLowerCase() === fromTopic) && Number(l.blockNumber) >= from && Number(l.blockNumber) <= to));
    }
    case 'eth_getTransactionReceipt': { const i = transfers.findIndex((_, k) => txh(k) === P[0]); if (i < 0) return r(null); const b = transfers[i][0]; return r({ transactionHash: P[0], blockNumber: toBeHex(b), blockHash: bh(b), transactionIndex: '0x0', from: founder.address, to: i === 0 ? null : TOKEN, contractAddress: i === 0 ? getAddress(TOKEN) : null, status: '0x1', gasUsed: '0x1', cumulativeGasUsed: '0x1', effectiveGasPrice: '0x1', logs: [], logsBloom: '0x' + '00'.repeat(256), type: '0x0' }); }
    case 'eth_call': {
      const to = P[0].to.toLowerCase(), d = P[0].data || P[0].input, sel = d.slice(0, 10);
      const enc = (types, vals) => r(coder.encode(types, vals));
      if (to === TOKEN) { if (sel === SEL('name()')) return enc(['string'], ['XIRON']); if (sel === SEL('symbol()')) return enc(['string'], ['XIRON']); if (sel === SEL('decimals()')) return enc(['uint8'], [18]); if (sel === SEL('totalSupply()')) return enc(['uint256'], [TOTAL_SUPPLY]); if (sel === SEL('balanceOf(address)')) return enc(['uint256'], [bal('0x' + d.slice(34, 74))]); }
      if (to === SAFE.toLowerCase()) { if (sel === SEL('getOwners()')) return enc(['address[]'], [owners.map((o) => o.address)]); if (sel === SEL('getThreshold()')) return enc(['uint256'], [2]); if (sel === SEL('nonce()')) return enc(['uint256'], [7]); if (sel === SEL('VERSION()')) return enc(['string'], ['1.4.1']); }
      if ([ASSETS.USDT.address, ASSETS.BTCB.address, ASSETS.ETH.address].map((x) => x.toLowerCase()).includes(to) && sel === SEL('balanceOf(address)')) return enc(['uint256'], [to === ASSETS.USDT.address.toLowerCase() ? E(250_000) : to === ASSETS.BTCB.address.toLowerCase() ? E(2) : E(30)]);
      if (to === PANCAKE_V2_FACTORY.toLowerCase() && sel === SEL('getPair(address,address)')) return enc(['address'], [PAIRS['0x' + d.slice(34, 74)] || ZERO]);
      if (PAIR_RES[to]) { const [t0, a, b] = PAIR_RES[to]; if (sel === SEL('getReserves()')) return enc(['uint112', 'uint112', 'uint32'], [a, b, 0]); if (sel === SEL('token0()')) return enc(['address'], [t0]); }
      if (to === CHAINLINK_BNB_USD.toLowerCase()) { if (sel === SEL('decimals()')) return enc(['uint8'], [8]); if (sel === SEL('latestRoundData()')) return enc(['uint80', 'int256', 'uint256', 'uint256', 'uint80'], [1, 70100000000n, NOW, NOW - 60, 1]); }
      return { jsonrpc: '2.0', id: q.id, error: { code: 3, message: 'execution reverted' } };
    }
  }
  return { jsonrpc: '2.0', id: q.id, error: { code: -32601, message: 'no ' + q.method } };
}

// Mock Safe services: Queue Service (proposals, signatures, pending queue) and
// Transaction Service (executed history, transfers).
const posted = []; let pending = [];
async function safeFetch(url, opts = {}) {
  assert.ok(String(opts.headers.Authorization).startsWith('Bearer '), 'Safe API key header');
  const u = new URL(url), path = u.pathname;
  const reply = (status, obj) => ({ ok: status < 300, status, text: async () => JSON.stringify(obj) });
  if (path.startsWith('/queue/')) {
    if (opts.method === 'POST') {
      const b = JSON.parse(opts.body); posted.push({ path, body: b });
      if (path === '/queue/api/v1/multisig-transactions') {
        assert.equal(b.chainId, 56); assert.ok(Array.isArray(b.signatures) && b.signatures.length === 1);
        const tx = { to: b.to, value: b.value, data: b.data, operation: b.operation, safeTxGas: b.safeTxGas, baseGas: b.baseGas, gasPrice: b.gasPrice, gasToken: b.gasToken || ZERO, refundReceiver: b.refundReceiver || ZERO, nonce: b.nonce };
        const h = computeSafeTxHash(b.safe, tx);
        pending.push({ chainId: 56, safe: b.safe, ...tx, gasToken: null, refundReceiver: null, safeTxHash: h, txHash: null, created: new Date().toISOString(), notes: b.notes, confirmations: [{ signature: b.signatures[0], created: new Date().toISOString() }] });
        return reply(201, { safeTxHash: h });
      }
      const m = path.match(/^\/queue\/api\/v1\/multisig-transactions\/(0x[0-9a-f]{64})\/signatures$/);
      if (m) { const t = pending.find((x) => x.safeTxHash === m[1]); if (!t) return reply(404, {}); for (const sg of b.signatures) t.confirmations.push({ signature: sg, created: new Date().toISOString() }); return reply(201, [{ signature: b.signatures[0] }]); }
      return reply(404, {});
    }
    if (path === '/queue/api/v1/multisig-transactions/queue') { assert.equal(u.searchParams.get('safes'), SAFE + ':56'); return reply(200, { count: pending.length, next: null, previous: null, results: pending }); }
    return reply(404, {});
  }
  if (opts.method === 'POST') return reply(410, { detail: 'Transaction Service write endpoints are retired' });
  if (path.includes('/multisig-transactions/')) return reply(200, { results: [] });
  if (path.includes('/transfers/')) return reply(200, { results: [{ type: 'ERC20_TRANSFER', executionDate: new Date().toISOString(), blockNumber: 1390, transactionHash: '0x' + '9'.repeat(64), to: SAFE, from: founder.address, value: E(250_000).toString(), tokenAddress: ASSETS.USDT.address, tokenInfo: { symbol: 'USDT', decimals: 18 } }] });
  return reply(404, {});
}

export { ART, TOKEN, E, founder, alice, bob, carol, admin, stranger, owners, SAFE, HEAD, NOW, T0, ZERO, transfers, bal, rpc, posted, safeFetch, setFork, bh, txh };
export const getPending = () => pending;
