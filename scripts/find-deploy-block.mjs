// Finds the block in which the XIRON contract was deployed (needed once for TOKEN_DEPLOY_BLOCK).
// 1) Etherscan V2 contract-creation API if ETHERSCAN_API_KEY is set, else
// 2) binary search with eth_getCode at past blocks (needs an archive-capable RPC).
import { JsonRpcProvider } from 'ethers';
const token = process.env.TOKEN_ADDRESS || '0x50a01ae1a135857af0a2565e4b63e8474aba44d8';
const rpc = (process.env.BSC_RPC_URLS || 'https://bsc-rpc.publicnode.com').split(',')[0].trim();
const p = new JsonRpcProvider(rpc, 56, { staticNetwork: true });
if (process.env.ETHERSCAN_API_KEY) {
  const r = await fetch(`https://api.etherscan.io/v2/api?chainid=56&module=contract&action=getcontractcreation&contractaddresses=${token}&apikey=${process.env.ETHERSCAN_API_KEY}`).then((x) => x.json());
  const tx = r.result && r.result[0] && r.result[0].txHash;
  if (tx) { const rc = await p.getTransactionReceipt(tx); console.log('Deployment tx', tx); console.log('TOKEN_DEPLOY_BLOCK=' + rc.blockNumber); process.exit(0); }
  console.error('Etherscan lookup failed, falling back to RPC search:', JSON.stringify(r).slice(0, 200));
}
let lo = 0, hi = await p.getBlockNumber();
if ((await p.getCode(token, hi)) === '0x') { console.error('No code at', token); process.exit(1); }
while (lo < hi) { const mid = Math.floor((lo + hi) / 2); let code; try { code = await p.getCode(token, mid); } catch (e) { console.error('This RPC cannot read old blocks (needs archive). Use ETHERSCAN_API_KEY or an archive RPC.'); process.exit(1); } if (code === '0x') lo = mid + 1; else hi = mid; }
console.log('TOKEN_DEPLOY_BLOCK=' + lo);
