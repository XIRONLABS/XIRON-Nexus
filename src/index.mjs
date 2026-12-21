import { loadConfig } from './config.mjs';
import { createChain } from './chain.mjs';
import { createPgDb } from './db.mjs';
import { createIndexer } from './indexer.mjs';
import { createDao } from './dao.mjs';
import { createTreasury } from './treasury.mjs';
import { createHttp } from './http.mjs';
import { TRANSFER_TOPIC } from './chain.mjs';
import { zeroPadValue, ZeroAddress } from 'ethers';

// The deployment transaction is the one that minted the supply: a Transfer from the zero
// address in TOKEN_DEPLOY_BLOCK. Its receipt must name the token as the created contract.
export async function findDeployment(chain, cfg) {
  if (!cfg.deployBlock) return {};
  const logs = await chain.logs({ address: cfg.token, topics: [TRANSFER_TOPIC, zeroPadValue(ZeroAddress, 32)], fromBlock: cfg.deployBlock, toBlock: cfg.deployBlock });
  if (!logs.length) return { block: cfg.deployBlock, tx: null, verified: false, error: 'NO_MINT_IN_DEPLOY_BLOCK' };
  const tx = logs[0].transactionHash; let verified = false;
  try { const rc = await chain.use((p) => p.getTransactionReceipt(tx)); verified = !!(rc && rc.contractAddress && rc.contractAddress.toLowerCase() === cfg.token.toLowerCase()); } catch { /* leave unverified */ }
  return { block: cfg.deployBlock, tx, verified };
}

export async function boot({ cfg, db, chain, fetchImpl, startIndexer = true, log = console }) {
  const tokenState = await chain.verifyToken(cfg.token);
  if (!tokenState.exact) log.error('[token] Live code does not match the reviewed XIRON build. DAO writes are disabled.');
  if (!tokenState.supplyOk) log.error('[token] Total supply is not 10,000,000,000 XIRON.');
  const indexer = createIndexer({ db, chain, cfg, log });
  await indexer.init();
  const dao = createDao({ db, chain, cfg, indexer });
  await dao.syncExcluded();
  const treasury = createTreasury({ db, chain, cfg, dao, fetchImpl });
  let deployInfo = {}; try { deployInfo = await findDeployment(chain, cfg); if (deployInfo.tx) log.log('[token] deployment tx ' + deployInfo.tx + (deployInfo.verified ? ' (verified)' : ' (receipt not confirmed)')); else log.error('[token] No mint found in TOKEN_DEPLOY_BLOCK ' + cfg.deployBlock + ' - check the value.'); } catch (e) { log.error('[token] deployment lookup failed: ' + e.message); }
  if (startIndexer) indexer.start(cfg.indexIntervalMs);
  const server = createHttp({ cfg, db, chain, indexer, dao, treasury, tokenState, deployInfo, log });
  return { server, indexer, dao, treasury, tokenState, deployInfo };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cfg = loadConfig();
  const db = createPgDb(cfg.databaseUrl);
  try { await db.query('select 1'); } catch (e) {
    if (/certificate|self[- ]signed|SSL|TLS/i.test(e.message)) console.error('[db] TLS verification failed: set DATABASE_CA_CERT to the Supabase root certificate (Project Settings > Database > SSL Configuration > Download certificate).');
    throw e;
  }
  const chain = createChain({ rpcUrls: cfg.rpcUrls });
  const { server, tokenState } = await boot({ cfg, db, chain });
  server.listen(cfg.port, cfg.host, () => console.log(`XIRON server on :${cfg.port} · token ${cfg.token} · code ${tokenState.exact ? 'matches reviewed build' : 'MISMATCH'} · safe ${cfg.safe || 'not set'}`));
  const stop = () => { server.close(); db.close().finally(() => process.exit(0)); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
