import { loadConfig } from './config.mjs';
import { createChain } from './chain.mjs';
import { createPgDb } from './db.mjs';
import { createIndexer } from './indexer.mjs';
import { createDao } from './dao.mjs';
import { createTreasury } from './treasury.mjs';
import { createHttp } from './http.mjs';

export async function boot({ cfg, db, chain, fetchImpl, startIndexer = true, log = console }) {
  const tokenState = await chain.verifyToken(cfg.token);
  if (!tokenState.exact) log.error('[token] Live code does not match the reviewed XIRON build. DAO writes are disabled.');
  if (!tokenState.supplyOk) log.error('[token] Total supply is not 10,000,000,000 XIRON.');
  const indexer = createIndexer({ db, chain, cfg, log });
  await indexer.init();
  const dao = createDao({ db, chain, cfg, indexer });
  await dao.syncExcluded();
  const treasury = createTreasury({ db, chain, cfg, fetchImpl });
  if (startIndexer) indexer.start();
  const server = createHttp({ cfg, db, chain, indexer, dao, treasury, tokenState, log });
  return { server, indexer, dao, treasury, tokenState };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cfg = loadConfig();
  const db = createPgDb(cfg.databaseUrl);
  const chain = createChain({ rpcUrls: cfg.rpcUrls });
  const { server, tokenState } = await boot({ cfg, db, chain });
  server.listen(cfg.port, cfg.host, () => console.log(`XIRON server on :${cfg.port} · token ${cfg.token} · code ${tokenState.exact ? 'matches reviewed build' : 'MISMATCH'} · safe ${cfg.safe || 'not set'}`));
  const stop = () => { server.close(); db.close().finally(() => process.exit(0)); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
