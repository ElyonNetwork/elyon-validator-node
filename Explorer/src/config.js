import { randomBytes } from 'node:crypto';
// Centralised runtime config. All values come from env so docker-compose can
// override anything without rebuilding the image.
export const config = {
  port:       parseInt(process.env.PORT || '8080', 10),
  rpcUrl:     process.env.RPC_URL     || 'https://mainnet.elyon.network/rpc',
  // Wallet-facing RPC URL advertised to MetaMask via wallet_addEthereumChain.
  // MetaMask rejects http:// URLs, but the indexer's RPC_URL must stay on the
  // raw http://IP:3000 origin to bypass Cloudflare Bot Fight Mode (which 403s
  // server-to-server calls to *.elyon.network). So keep them separate.
  publicRpcUrl: process.env.PUBLIC_RPC_URL || 'https://mainnet.elyon.network/rpc',
  chainId:    parseInt(process.env.CHAIN_ID || '0', 10),     // 0 = autodetect from RPC
  chainName:  process.env.CHAIN_NAME  || 'Elyon Chain',
  nativeToken:{
    name:    process.env.NATIVE_NAME   || 'Elyon',
    symbol:  process.env.NATIVE_SYMBOL || 'ELN',
    decimals: parseInt(process.env.NATIVE_DECIMALS || '18', 10),
  },
  registryAddress: process.env.REGISTRY_ADDR || '', // UNPRegistry — optional
  pg: {
    host:     process.env.PGHOST     || 'localhost',
    port:     parseInt(process.env.PGPORT || '5432', 10),
    user:     process.env.PGUSER     || 'explorer',
    password: process.env.PGPASSWORD || 'explorer',
    database: process.env.PGDATABASE || 'elyon_explorer',
  },
  adminEnabled: process.env.EXPLORER_ADMIN === '1' && (process.env.ADMIN_PASSWORD || '').length >= 12, // custom-domain admin page; off by default since 2026-12-08
  // No built-in password or secret: without ADMIN_PASSWORD (12 characters or more) nobody can sign in, and sessions end with the process.
  adminPassword: process.env.ADMIN_PASSWORD || '',
  jwtSecret:     process.env.JWT_SECRET     || randomBytes(32).toString('hex'),
  // The ELN price is shown only from a pair named here, and only while it is really traded (see /api/eln-price).
  pricePair: process.env.ELN_PRICE_PAIR || '',
  priceUsdt: process.env.ELN_PRICE_USDT || '0x3d768c1838188dca395489ae5d6b2c897a936f61', // USDT of the Elyon DEX
  priceMinLiquidity: parseInt(process.env.ELN_PRICE_MIN_LIQUIDITY || '50000', 10),
  indexer: {
    enabled:   (process.env.INDEXER_ENABLED || 'true') !== 'false',
    batchSize: parseInt(process.env.INDEXER_BATCH || '10', 10),
    headLag:   parseInt(process.env.INDEXER_HEAD_LAG || '2', 10),
    pollMs:    parseInt(process.env.INDEXER_POLL_MS || '2000', 10),
  },
  // L2 fee distribution defaults (bps). Used when the on-chain registry
  // is unreachable. 1000 / 500 / 300 / 8200 = 10 % / 5 % / 3 % / residual.
  feeBps: {
    node:     parseInt(process.env.FEE_BPS_NODE     || '1000', 10),
    contract: parseInt(process.env.FEE_BPS_CONTRACT || '500',  10),
    token:    parseInt(process.env.FEE_BPS_TOKEN    || '300',  10),
  },
};
