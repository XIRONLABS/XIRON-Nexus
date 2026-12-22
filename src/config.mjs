// All settings come from environment variables. Secrets (DATABASE_URL, SAFE_API_KEY,
// ETHERSCAN_API_KEY) stay on the server and are never sent to the browser.
import { getAddress, isAddress } from 'ethers';

export const CHAIN_ID = 56;
export const TOKEN_DEFAULT = '0x50a01ae1a135857af0a2565e4b63e8474aba44d8';
export const TOTAL_SUPPLY = 10n ** 28n; // 10,000,000,000 XIRON x 10^18
export const ASSETS = {
  USDT: { address: '0x55d398326f99059fF775485246999027B3197955', decimals: 18 },
  BTCB: { address: '0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c', decimals: 18 },
  ETH: { address: '0x2170Ed0880ac9A755fd29B2688956BD959F933F8', decimals: 18 },
  WBNB: { address: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c', decimals: 18 },
};
export const PANCAKE_V2_FACTORY = '0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73';
export const CHAINLINK_BNB_USD = '0x0567F2323251f0Aab15c8dFb1967E4e8A7D42aeE';

const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
const addrList = (v, name) => list(v).map((a) => { if (!isAddress(a)) throw new Error(name + ' has an invalid address: ' + a); return getAddress(a); });

export function loadConfig(env = process.env) {
  const token = getAddress(env.TOKEN_ADDRESS || TOKEN_DEFAULT);
  const cfg = {
    port: Number(env.PORT || 8787),
    host: env.HOST || '0.0.0.0',
    funds: (() => { if (!env.FUNDS_CONFIG) return null; try { const f = JSON.parse(env.FUNDS_CONFIG); return f && typeof f === 'object' && !Array.isArray(f) ? f : null; } catch { return null; } })(),
    buyback: (() => { if (!env.BUYBACK_CONFIG) return null; try { const b = JSON.parse(env.BUYBACK_CONFIG); return b && typeof b === 'object' && !Array.isArray(b) ? b : null; } catch { return null; } })(),
    purchase: (() => { if (!env.PURCHASE_CONFIG) return null; try { const p = JSON.parse(env.PURCHASE_CONFIG); return p && p.address ? p : null; } catch { return null; } })(),
    indexIntervalMs: Math.max(3000, Number(env.INDEX_INTERVAL_MS || 15000)),
    injectApi: String(env.APP_INJECT_API ?? 'true') !== 'false',
    rateLimitGet: Number(env.RATE_LIMIT_GET || 300), rateLimitPost: Number(env.RATE_LIMIT_POST || 30),
    databaseUrl: env.DATABASE_URL || '',
    rpcUrls: list(env.BSC_RPC_URLS || 'https://bsc-rpc.publicnode.com,https://bsc-dataseed.bnbchain.org'),
    token,
    deployBlock: env.TOKEN_DEPLOY_BLOCK ? Number(env.TOKEN_DEPLOY_BLOCK) : null,
    confirmations: Math.max(5, Number(env.CONFIRMATIONS || 15)),
    logChunk: Math.max(100, Number(env.LOG_CHUNK || 2000)),
    daoAdmins: addrList(env.DAO_ADMINS, 'DAO_ADMINS'),
    daoExcluded: addrList(env.DAO_EXCLUDED_VOTERS, 'DAO_EXCLUDED_VOTERS'),
    defaultQuorumBps: Number(env.DAO_DEFAULT_QUORUM_BPS || 400),
    safe: env.SAFE_ADDRESS ? getAddress(env.SAFE_ADDRESS) : null,
    safeApiKey: env.SAFE_API_KEY || '',
    safeService: (env.SAFE_TX_SERVICE || 'https://api.safe.global/tx-service/bnb').replace(/\/$/, ''),      // read-only history of executed txs
    safeQueueService: (env.SAFE_QUEUE_SERVICE || 'https://api.safe.global/queue').replace(/\/$/, ''), // proposals + signatures
    requireDaoForTreasury: env.REQUIRE_DAO_FOR_TREASURY === 'true',
    etherscanKey: env.ETHERSCAN_API_KEY || '',
    corsOrigins: list(env.CORS_ORIGINS),
    appDir: env.APP_DIR || '',
  };
  if (!Number.isInteger(cfg.defaultQuorumBps) || cfg.defaultQuorumBps < 0 || cfg.defaultQuorumBps > 10000) throw new Error('DAO_DEFAULT_QUORUM_BPS must be 0..10000');
  if (cfg.deployBlock != null && !(Number.isInteger(cfg.deployBlock) && cfg.deployBlock > 0)) throw new Error('TOKEN_DEPLOY_BLOCK must be a block number');
  return cfg;
}

export class ApiError extends Error { constructor(code, status = 400, detail) { super(detail || code); this.code = code; this.status = status; } }
export const fail = (code, status, detail) => { throw new ApiError(code, status, detail); };
export const lower = (a) => String(a).toLowerCase();
