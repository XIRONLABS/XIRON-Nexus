// Real Safe v1.4.1 contracts on a local EVM (ganache, chainId 56): proves that the app's
// SafeTx hash, owner signatures and signature packing are accepted by Safe.execTransaction.
import ganache from 'ganache';
import { BrowserProvider, ContractFactory, Contract, Wallet, Interface, ZeroAddress, parseUnits } from 'ethers';
import { readFileSync } from 'node:fs';
import { safeDomain, SAFE_TX_TYPES, safeTxHash, packSafeSignatures } from '../src/eip712.mjs';
const A = (p) => JSON.parse(readFileSync(new URL('../node_modules/@safe-global/safe-contracts/build/artifacts/contracts/' + p, import.meta.url), 'utf8'));
const SafeA = A('Safe.sol/Safe.json'), FactA = A('proxies/SafeProxyFactory.sol/SafeProxyFactory.json');
const X = JSON.parse(readFileSync(new URL('../src/xiron-mainnet.json', import.meta.url), 'utf8'));
const owners = [Wallet.createRandom(), Wallet.createRandom(), Wallet.createRandom()];
const deployer = Wallet.createRandom(), recipient = Wallet.createRandom();
const g = ganache.provider({ chain: { chainId: 56 }, logging: { quiet: true }, wallet: { accounts: [deployer, ...owners].map((w) => ({ secretKey: w.privateKey, balance: '0x' + (10n ** 20n).toString(16) })) } });
const p = new BrowserProvider(g); const dep = await p.getSigner(deployer.address);
const out = [];
const token = await new ContractFactory(X.abi, X.bytecode, dep).deploy(deployer.address); await token.waitForDeployment();
out.push('XIRON reviewed bytecode deployed (constructor accepted chainId 56), supply ' + (await token.totalSupply()).toString());
const single = await new ContractFactory(SafeA.abi, SafeA.bytecode, dep).deploy(); await single.waitForDeployment();
const fact = await new ContractFactory(FactA.abi, FactA.bytecode, dep).deploy(); await fact.waitForDeployment();
const setup = new Interface(SafeA.abi).encodeFunctionData('setup', [owners.map((o) => o.address), 2, ZeroAddress, '0x', ZeroAddress, ZeroAddress, 0, ZeroAddress]);
const rc = await (await fact.createProxyWithNonce(await single.getAddress(), setup, 1)).wait();
const ev = rc.logs.map((l) => { try { return fact.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === 'ProxyCreation');
const safeAddr = ev.args.proxy; const safe = new Contract(safeAddr, SafeA.abi, dep);
out.push(`Safe 1.4.1 created at ${safeAddr}: ${(await safe.getOwners()).length} owners, threshold ${await safe.getThreshold()}`);
await (await token.transfer(safeAddr, parseUnits('1000', 18))).wait();
const data = new Interface(['function transfer(address,uint256)']).encodeFunctionData('transfer', [recipient.address, parseUnits('1', 18)]);
const tx = { to: await token.getAddress(), value: '0', data, operation: 0, safeTxGas: '0', baseGas: '0', gasPrice: '0', gasToken: ZeroAddress, refundReceiver: ZeroAddress, nonce: Number(await safe.nonce()) };
const ours = safeTxHash(safeAddr, tx);
const theirs = (await safe.getTransactionHash(tx.to, tx.value, tx.data, tx.operation, tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, tx.nonce)).toLowerCase();
if (ours !== theirs) throw new Error('hash mismatch'); out.push('App SafeTx hash equals Safe.getTransactionHash(): ' + ours);
const sigs = [];
for (const o of [owners[2], owners[0]]) sigs.push({ owner: o.address, signature: await o.signTypedData(safeDomain(safeAddr), SAFE_TX_TYPES, tx) });
// one signature only must fail
let failedOne = false;
try { await (await safe.execTransaction(tx.to, tx.value, tx.data, tx.operation, 0, 0, 0, ZeroAddress, ZeroAddress, packSafeSignatures(sigs.slice(0, 1)))).wait(); } catch { failedOne = true; }
if (!failedOne) throw new Error('1-of-3 executed!'); out.push('Execution with 1 signature is rejected by the Safe (GS020)');
const exec = await (await safe.execTransaction(tx.to, tx.value, tx.data, tx.operation, 0, 0, 0, ZeroAddress, ZeroAddress, packSafeSignatures(sigs))).wait();
const got = await token.balanceOf(recipient.address);
if (got !== parseUnits('1', 18)) throw new Error('transfer failed');
out.push(`2-of-3 execTransaction succeeded (gas ${exec.gasUsed}); recipient received 1 XIRON; Safe nonce now ${await safe.nonce()}`);
console.log(out.join('\n'));
import('node:fs').then((fs) => fs.appendFileSync(new URL('../TEST_RESULTS.txt', import.meta.url), '\nSafe multisig execution test (real Safe v1.4.1 contracts + reviewed XIRON bytecode on a local EVM, chainId 56):\n' + out.map((s) => 'PASS  ' + s).join('\n') + '\n'));
