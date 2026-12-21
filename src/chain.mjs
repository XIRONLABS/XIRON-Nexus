// BNB Smart Chain access with RPC fallback, plus verification of the live XIRON contract.
import { JsonRpcProvider, Contract, Interface, keccak256, Network, FetchRequest, toBeHex } from 'ethers';
import { readFileSync } from 'node:fs';
import { CHAIN_ID, TOTAL_SUPPLY, ApiError } from './config.mjs';

const ART = JSON.parse(readFileSync(new URL('./xiron-mainnet.json', import.meta.url), 'utf8'));
export const REVIEWED_RUNTIME_HASH = keccak256(ART.runtime);
export const ERC20 = new Interface(['function balanceOf(address) view returns (uint256)', 'function totalSupply() view returns (uint256)', 'function decimals() view returns (uint8)', 'function symbol() view returns (string)', 'function transfer(address,uint256) returns (bool)', 'event Transfer(address indexed from, address indexed to, uint256 value)']);
export const TRANSFER_TOPIC = ERC20.getEvent('Transfer').topicHash;
const NET = Network.from(CHAIN_ID);

// `send` lets tests replace the network with a mock JSON-RPC function.
export function createChain({ rpcUrls, send }) {
  const providers = send
    ? [Object.assign(new JsonRpcProvider('http://mock.invalid', NET, { staticNetwork: NET, batchMaxCount: 1 }), { _send: async (p) => [].concat(p).map((q) => send(q)) })]
    : rpcUrls.map((u) => { const r = new FetchRequest(u); r.timeout = 20000; return new JsonRpcProvider(r, NET, { staticNetwork: NET, batchMaxCount: 1 }); });
  let good = 0;
  const names = send ? ['mock'] : rpcUrls.map((u) => { try { return new URL(u).host; } catch { return u; } });
  // The real RPC error is often nested (ethers reports "could not coalesce error"): dig it out.
  const why = (e) => { const inner = e && ((e.error && e.error.message) || (e.info && e.info.error && e.info.error.message) || (e.info && e.info.responseStatus)); return String(inner || (e && (e.shortMessage || e.message)) || e).slice(0, 160); };
  async function use(fn) {
    const errs = [];
    for (let i = 0; i < providers.length; i++) {
      const k = (good + i) % providers.length;
      try { const r = await fn(providers[k]); good = k; return r; } catch (e) { errs.push(names[k] + ': ' + why(e)); }
    }
    throw new ApiError('RPC_UNAVAILABLE', 503, errs.join(' | '));
  }
  // Raw JSON-RPC for logs and blocks: avoids ethers' response formatting, which breaks on some BSC nodes.
  const hex = (n) => (typeof n === 'number' || typeof n === 'bigint' ? '0x' + BigInt(n).toString(16) : n); // JSON-RPC quantities: no leading zeros
  async function rawLogs(f) {
    const out = await use((p) => p.send('eth_getLogs', [{ address: f.address, topics: f.topics, fromBlock: hex(f.fromBlock), toBlock: hex(f.toBlock) }]));
    if (!Array.isArray(out)) throw new ApiError('RPC_BAD_RESPONSE', 503, 'eth_getLogs returned ' + typeof out);
    return out.filter((l) => !l.removed).map((l) => ({ address: l.address, topics: l.topics, data: l.data, blockNumber: Number(l.blockNumber), blockHash: l.blockHash, transactionHash: l.transactionHash, index: Number(l.logIndex), transactionIndex: Number(l.transactionIndex) }));
  }
  async function rawBlock(n) {
    const b = await use((p) => p.send('eth_getBlockByNumber', [hex(n), false]));
    return b ? { number: Number(b.number), hash: b.hash, parentHash: b.parentHash, timestamp: Number(b.timestamp) } : null;
  }
  const contract = (addr, abi, p) => new Contract(addr, abi, p);
  return {
    use,
    head: () => use((p) => p.getBlockNumber()),
    block: (n) => rawBlock(n),
    code: (a, tag = 'latest') => use((p) => p.getCode(a, tag)),
    balance: (a) => use((p) => p.getBalance(a)),
    logs: (filter) => rawLogs(filter),
    call: (addr, abi, fn, args = []) => use((p) => contract(addr, abi, p)[fn](...args)),
    async verifyToken(token) {
      const code = await use((p) => p.getCode(token));
      const hash = keccak256(code);
      const supply = await use((p) => contract(token, ERC20, p).totalSupply());
      return { exact: hash === REVIEWED_RUNTIME_HASH, hash, supplyOk: supply === TOTAL_SUPPLY, supply: supply.toString() };
    },
  };
}
