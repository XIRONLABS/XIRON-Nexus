// BNB Smart Chain access with RPC fallback, plus verification of the live XIRON contract.
import { JsonRpcProvider, Contract, Interface, keccak256, Network } from 'ethers';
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
    : rpcUrls.map((u) => new JsonRpcProvider(u, NET, { staticNetwork: NET, batchMaxCount: 1 }));
  let good = 0;
  async function use(fn) {
    let last;
    for (let i = 0; i < providers.length; i++) {
      const k = (good + i) % providers.length;
      try { const r = await fn(providers[k]); good = k; return r; } catch (e) { last = e; }
    }
    throw new ApiError('RPC_UNAVAILABLE', 503, last && (last.shortMessage || last.message));
  }
  const contract = (addr, abi, p) => new Contract(addr, abi, p);
  return {
    use,
    head: () => use((p) => p.getBlockNumber()),
    block: (n) => use((p) => p.getBlock(n)),
    code: (a, tag = 'latest') => use((p) => p.getCode(a, tag)),
    balance: (a) => use((p) => p.getBalance(a)),
    logs: (filter) => use((p) => p.getLogs(filter)),
    call: (addr, abi, fn, args = []) => use((p) => contract(addr, abi, p)[fn](...args)),
    async verifyToken(token) {
      const code = await use((p) => p.getCode(token));
      const hash = keccak256(code);
      const supply = await use((p) => contract(token, ERC20, p).totalSupply());
      return { exact: hash === REVIEWED_RUNTIME_HASH, hash, supplyOk: supply === TOTAL_SUPPLY, supply: supply.toString() };
    },
  };
}
