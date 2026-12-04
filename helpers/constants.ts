import { Logger } from 'pino'; 
import dotenv from 'dotenv';
import fs from 'fs';
import { Commitment } from '@solana/web3.js';
import { logger } from './logger';

dotenv.config({ override: false });

const retrieveEnvVariable = (variableName: string, logger: Logger) => {
  const variable = process.env[variableName] || '';
  if (!variable) {
    logger.error(`${variableName} is not set`);
    process.exit(1);
  }
  return variable;
};

const envBool = (name: string, fallback: boolean) => {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') {
    return fallback;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true') {
    return true;
  }
  if (normalized === 'false') {
    return false;
  }
  logger.error(`${name} must be true or false, got "${value.trim()}"`);
  process.exit(1);
};

const envNum = (name: string, fallback: number) => {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    logger.error(`${name} must be a number, got "${value.trim()}"`);
    process.exit(1);
  }
  return parsed;
};

const envStr = (name: string, fallback: string) => {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') {
    return fallback;
  }
  return value.trim();
};

// Wallet. Record mode never reads the key, even when .env contains one.
export const RECORD_MODE = envBool('RECORD_MODE', false);
export const PRIVATE_KEY = RECORD_MODE ? '' : retrieveEnvVariable('PRIVATE_KEY', logger);

// Connection
export const NETWORK = 'mainnet-beta';
export const COMMITMENT_LEVEL: Commitment = retrieveEnvVariable('COMMITMENT_LEVEL', logger) as Commitment;
export const RPC_ENDPOINT = retrieveEnvVariable('RPC_ENDPOINT', logger);
export const RPC_WEBSOCKET_ENDPOINT = retrieveEnvVariable('RPC_WEBSOCKET_ENDPOINT', logger);

// Bot
export const LOG_LEVEL = retrieveEnvVariable('LOG_LEVEL', logger);
function readConsoleMode(): 'quiet' | 'normal' {
  const value = process.env.CONSOLE_MODE;
  if (value === undefined || value.trim() === '') {
    return 'normal';
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === 'quiet' || normalized === 'normal') {
    return normalized;
  }
  logger.error(`CONSOLE_MODE must be quiet or normal, got "${value.trim()}"`);
  process.exit(1);
}
export const CONSOLE_MODE = readConsoleMode();
export const ONE_TOKEN_AT_A_TIME = retrieveEnvVariable('ONE_TOKEN_AT_A_TIME', logger) === 'true';
export const COMPUTE_UNIT_LIMIT = Number(retrieveEnvVariable('COMPUTE_UNIT_LIMIT', logger));
export const COMPUTE_UNIT_PRICE = Number(retrieveEnvVariable('COMPUTE_UNIT_PRICE', logger));
export const PRE_LOAD_EXISTING_MARKETS = retrieveEnvVariable('PRE_LOAD_EXISTING_MARKETS', logger) === 'true';
export const CACHE_NEW_MARKETS = retrieveEnvVariable('CACHE_NEW_MARKETS', logger) === 'true';
export const TRANSACTION_EXECUTOR = retrieveEnvVariable('TRANSACTION_EXECUTOR', logger);
export const CUSTOM_FEE = retrieveEnvVariable('CUSTOM_FEE', logger);

// Buy
export const AUTO_BUY_DELAY = Number(retrieveEnvVariable('AUTO_BUY_DELAY', logger));
export const QUOTE_MINT = envStr('QUOTE_MINT', 'WSOL');
export const QUOTE_AMOUNT = retrieveEnvVariable('QUOTE_AMOUNT', logger);
export const MAX_BUY_RETRIES = Number(retrieveEnvVariable('MAX_BUY_RETRIES', logger));
export const BUY_SLIPPAGE = Number(retrieveEnvVariable('BUY_SLIPPAGE', logger));

// Sell
export const AUTO_SELL = retrieveEnvVariable('AUTO_SELL', logger) === 'true';
export const AUTO_SELL_DELAY = Number(retrieveEnvVariable('AUTO_SELL_DELAY', logger));
export const MAX_SELL_RETRIES = Number(retrieveEnvVariable('MAX_SELL_RETRIES', logger));
export const TAKE_PROFIT = Number(retrieveEnvVariable('TAKE_PROFIT', logger));
export const STOP_LOSS = Number(retrieveEnvVariable('STOP_LOSS', logger));
export const PRICE_CHECK_INTERVAL = Number(retrieveEnvVariable('PRICE_CHECK_INTERVAL', logger));
export const PRICE_CHECK_DURATION = Number(retrieveEnvVariable('PRICE_CHECK_DURATION', logger));
export const SELL_SLIPPAGE = Number(retrieveEnvVariable('SELL_SLIPPAGE', logger));

// Filters
export const FILTER_CHECK_INTERVAL = Number(retrieveEnvVariable('FILTER_CHECK_INTERVAL', logger));
export const FILTER_CHECK_DURATION = Number(retrieveEnvVariable('FILTER_CHECK_DURATION', logger));
export const CONSECUTIVE_FILTER_MATCHES = Number(retrieveEnvVariable('CONSECUTIVE_FILTER_MATCHES', logger));
export const CHECK_IF_MUTABLE = retrieveEnvVariable('CHECK_IF_MUTABLE', logger) === 'true';
export const CHECK_IF_SOCIALS = retrieveEnvVariable('CHECK_IF_SOCIALS', logger) === 'true';
export const CHECK_IF_MINT_IS_RENOUNCED = retrieveEnvVariable('CHECK_IF_MINT_IS_RENOUNCED', logger) === 'true';
export const CHECK_IF_FREEZABLE = retrieveEnvVariable('CHECK_IF_FREEZABLE', logger) === 'true';
export const CHECK_IF_BURNED = retrieveEnvVariable('CHECK_IF_BURNED', logger) === 'true';
export const MIN_POOL_SIZE = retrieveEnvVariable('MIN_POOL_SIZE', logger);
export const MAX_POOL_SIZE = retrieveEnvVariable('MAX_POOL_SIZE', logger);
export const USE_SNIPE_LIST = retrieveEnvVariable('USE_SNIPE_LIST', logger) === 'true';
export const SNIPE_LIST_REFRESH_INTERVAL = Number(retrieveEnvVariable('SNIPE_LIST_REFRESH_INTERVAL', logger));

// Execution and venues. Missing values keep the defaults so an older .env still loads.
export const DRY_RUN = envBool('DRY_RUN', false);
export const ENABLE_RAYDIUM = envBool('ENABLE_RAYDIUM', true);
// Off unless set, so an older .env does not start buying pump.fun tokens.
export const ENABLE_PUMPFUN = envBool('ENABLE_PUMPFUN', false);
export const ENABLE_PUMPSWAP = envBool('ENABLE_PUMPSWAP', false);
export const CLOSE_EMPTY_TOKEN_ACCOUNTS = envBool('CLOSE_EMPTY_TOKEN_ACCOUNTS', true);
export const PRICE_CHECK_WEBSOCKET = envBool('PRICE_CHECK_WEBSOCKET', true);
export const RETRY_BACKOFF_MS = envNum('RETRY_BACKOFF_MS', 400);
export const SELL_SLIPPAGE_STEP = envNum('SELL_SLIPPAGE_STEP', 10);

// pump.fun filters. 0 disables a numeric bound, except curve progress max which defaults to 100.
export const PUMP_MIN_CURVE_PROGRESS = envNum('PUMP_MIN_CURVE_PROGRESS', 0);
export const PUMP_MAX_CURVE_PROGRESS = envNum('PUMP_MAX_CURVE_PROGRESS', 100);
export const PUMP_MIN_MARKET_CAP_SOL = envNum('PUMP_MIN_MARKET_CAP_SOL', 0);
export const PUMP_MAX_MARKET_CAP_SOL = envNum('PUMP_MAX_MARKET_CAP_SOL', 0);
export const PUMP_MIN_DEV_BUY_SOL = envNum('PUMP_MIN_DEV_BUY_SOL', 0);
export const PUMP_MAX_DEV_BUY_SOL = envNum('PUMP_MAX_DEV_BUY_SOL', 0);
export const PUMP_MAX_CREATOR_HOLD_PERCENT = envNum('PUMP_MAX_CREATOR_HOLD_PERCENT', 0);
export const PUMP_MIN_UNIQUE_BUYERS = envNum('PUMP_MIN_UNIQUE_BUYERS', 0);
export const PUMP_BUYER_WAIT_MS = envNum('PUMP_BUYER_WAIT_MS', 0);
export const PUMP_MAX_REAL_SOL = envNum('PUMP_MAX_REAL_SOL', 0);
export const PUMP_SKIP_MAYHEM = envBool('PUMP_SKIP_MAYHEM', true);
// Token-2022 pump coins do not use Metaplex metadata. The Raydium mutable check
// rejects them, so pump has its own switch and it defaults off.
export const PUMP_CHECK_IF_MUTABLE = envBool('PUMP_CHECK_IF_MUTABLE', false);
export const PUMP_ALLOW_NON_SOL_QUOTE = envBool('PUMP_ALLOW_NON_SOL_QUOTE', false);
export const PUMP_CREATOR_BLACKLIST = envStr('PUMP_CREATOR_BLACKLIST', 'pump-creator-blacklist.txt');

// Stop loss must be seen this many polls in a row, and only after the grace window.
export const SL_CONFIRMATIONS = envNum('SL_CONFIRMATIONS', 2);
export const SL_GRACE_MS = envNum('SL_GRACE_MS', 2000);
// After MAX_SELL_RETRIES, wait this long and try the sell again.
export const SELL_RETRY_INTERVAL_MS = envNum('SELL_RETRY_INTERVAL_MS', 15000);
// How often an open position logs its PnL at info. 0 disables the line.
export const PNL_LOG_INTERVAL_MS = envNum('PNL_LOG_INTERVAL_MS', 10000);
// Gap between RPC starts. 20ms is 50 requests per second, the Helius Developer cap.
export const RPC_MIN_INTERVAL_MS = envNum('RPC_MIN_INTERVAL_MS', 20);
// In-flight reads. Eight covers a ~160ms round trip without going past 50 starts per second.
export const RPC_MAX_CONCURRENCY = envNum('RPC_MAX_CONCURRENCY', 8);
// getProgramAccounts is capped at 25/s on Developer. getTokenLargestAccounts shares the 50/s RPC cap.
export const RPC_HEAVY_INTERVAL_MS = envNum('RPC_HEAVY_INTERVAL_MS', 40);
// sendTransaction is capped at 5/s on Developer. This gap applies only to sends.
export const RPC_SEND_INTERVAL_MS = envNum('RPC_SEND_INTERVAL_MS', 200);
export const RPC_RETRY_ATTEMPTS = envNum('RPC_RETRY_ATTEMPTS', 3);
export const RPC_RETRY_BUDGET_MS = envNum('RPC_RETRY_BUDGET_MS', 1500);
// Optional send-only RPC, such as a Helius staked or sender URL. Empty uses RPC_ENDPOINT.
export const SEND_RPC_ENDPOINT = envStr('SEND_RPC_ENDPOINT', '');

// Pre-buy quality checks for pump.fun and PumpSwap. A percent or count of 0 disables that one check.
export const QUALITY_FILTERS = envBool('QUALITY_FILTERS', true);
export const QUALITY_CHECK_SELLABLE = envBool('QUALITY_CHECK_SELLABLE', true);
export const MAX_TRANSFER_FEE_BPS = envNum('MAX_TRANSFER_FEE_BPS', 0);
export const MAX_SINGLE_HOLDER_PCT = envNum('MAX_SINGLE_HOLDER_PCT', 25);
export const MAX_TOP10_PCT = envNum('MAX_TOP10_PCT', 60);
export const MAX_DEV_BUY_PCT = envNum('MAX_DEV_BUY_PCT', 15);
export const MAX_CREATOR_LAUNCHES = envNum('MAX_CREATOR_LAUNCHES', 3);
export const QUALITY_WAIT_MS = envNum('QUALITY_WAIT_MS', 3000);
export const QUALITY_MIN_TRADES = envNum('QUALITY_MIN_TRADES', 3);
export const QUALITY_MIN_UNIQUE_BUYERS = envNum('QUALITY_MIN_UNIQUE_BUYERS', 3);
export const QUALITY_MIN_BUY_SELL_RATIO = envNum('QUALITY_MIN_BUY_SELL_RATIO', 1);
export const QUALITY_MAX_SAME_SLOT_BUYS = envNum('QUALITY_MAX_SAME_SLOT_BUYS', 2);
export const QUALITY_MIN_REAL_SOL = envNum('QUALITY_MIN_REAL_SOL', 2);
export const RUGCHECK_ENABLED = envBool('RUGCHECK_ENABLED', false);
export const RUGCHECK_MAX_SCORE = envNum('RUGCHECK_MAX_SCORE', 1000);
export const RUGCHECK_TIMEOUT_MS = envNum('RUGCHECK_TIMEOUT_MS', 8000);
export const RUGCHECK_FAIL_OPEN = envBool('RUGCHECK_FAIL_OPEN', true);

// A sell whose expected SOL is below this multiple of the transaction cost is not sent.
export const MIN_SELL_OUT_FEE_MULTIPLE = envNum('MIN_SELL_OUT_FEE_MULTIPLE', 2);
// Consecutive dust or partial sells before the position is abandoned. 0 disables the count.
export const MAX_DUST_SELLS = envNum('MAX_DUST_SELLS', 3);
// Fees spent on one position, in SOL, before it is abandoned. 0 disables the cap.
export const MAX_POSITION_SELL_FEES_SOL = envNum('MAX_POSITION_SELL_FEES_SOL', 0.002);
// Recovered token accounts worth less than this, in real SOL, are not watched.
export const MIN_RECOVERED_VALUE_SOL = envNum('MIN_RECOVERED_VALUE_SOL', 0.003);
// How often to adopt untracked wallet token bags. 0 leaves adoption to startup only.
export const RECONCILE_INTERVAL_MS = envNum('RECONCILE_INTERVAL_MS', 120_000);
// SOL left untouched by buys so sells can pay fees and rent.
export const MIN_SOL_RESERVE = envNum('MIN_SOL_RESERVE', 0.03);
// One warning after the RPC has been unreachable for this long. Further failures stay quiet.
export const RPC_OUTAGE_WARN_MS = envNum('RPC_OUTAGE_WARN_MS', 60_000);
// Reconnect the websocket if no event arrives for this long.
export const WS_SILENCE_MS = envNum('WS_SILENCE_MS', 180_000);
// Repeated per-position lines, such as a sell waiting to retry, log at most this often.
export const REPEAT_LOG_MS = envNum('REPEAT_LOG_MS', 60_000);
// No new buy of a mint that exited, on either venue, until this many milliseconds have passed.
export const REENTRY_COOLDOWN_MS = envNum('REENTRY_COOLDOWN_MS', 1_800_000);
// Wait and re-quote before a buy. 0 disables the momentum check.
export const ENTRY_CONFIRM_DELAY_MS = envNum('ENTRY_CONFIRM_DELAY_MS', 1_500);
// Skip the buy when the re-quoted executable value, real SOL, or price is this many percent below the first look.
export const ENTRY_MAX_DROP_PCT = envNum('ENTRY_MAX_DROP_PCT', 5);
// Skip the buy when real SOL, the executable value, or price rose by more than this during the confirm window. 0 disables it.
export const ENTRY_MAX_RISE_PCT = envNum('ENTRY_MAX_RISE_PCT', 15);
// Arm the trailing stop after this PnL percent. 0 disables it.
export const TRAILING_STOP_ACTIVATE_PCT = envNum('TRAILING_STOP_ACTIVATE_PCT', 15);
// Sell when PnL falls this many points from the peak after the trailing stop arms.
export const TRAILING_STOP_PCT = envNum('TRAILING_STOP_PCT', 6);
// Once the trail is armed, do not trail-sell below this PnL percent. 0 disables the floor.
export const TRAIL_LOCK_MIN_PNL_PCT = envNum('TRAIL_LOCK_MIN_PNL_PCT', 5);
// At the timeout, keep a winner and let the trailing stop work until MAX_HOLD_MS.
export const TIMEOUT_EXTEND_MIN_PNL_PCT = envNum('TIMEOUT_EXTEND_MIN_PNL_PCT', 10);
export const MAX_HOLD_MS = envNum('MAX_HOLD_MS', 600_000);
// Priority fee for sells. Empty uses twice COMPUTE_UNIT_PRICE.
export const SELL_COMPUTE_UNIT_PRICE = envNum('SELL_COMPUTE_UNIT_PRICE', COMPUTE_UNIT_PRICE * 2);
export const ENABLE_JUPITER_SELL = envBool('ENABLE_JUPITER_SELL', false);
export const JUPITER_SLIPPAGE_BPS = envNum('JUPITER_SLIPPAGE_BPS', 1500);
export const JUPITER_TIMEOUT_MS = envNum('JUPITER_TIMEOUT_MS', 1500);
export const JUPITER_PREFER_BPS = envNum('JUPITER_PREFER_BPS', 100);
export const JUPITER_API_KEY = envStr('JUPITER_API_KEY', '');
export const JUPITER_API_BASE = envStr('JUPITER_API_BASE', 'https://lite-api.jup.ag/swap/v1');
// Record candidates and curve samples. No buys and no sells. A private key is not used.
export const RECORD_SAMPLE_MS = envNum('RECORD_SAMPLE_MS', 2_000);
export const RECORD_DURATION_MS = envNum('RECORD_DURATION_MS', 300_000);
export const RECORD_MAX_CONCURRENT = envNum('RECORD_MAX_CONCURRENT', 80);
// Hard cap for the recorder process. The trader keeps its own limiter.
export const RECORD_MAX_RPS = envNum('RECORD_MAX_RPS', 8);
export const RECORD_RPC_ENDPOINT = envStr('RECORD_RPC_ENDPOINT', '');
export const RECORD_RPC_WEBSOCKET_ENDPOINT = envStr('RECORD_RPC_WEBSOCKET_ENDPOINT', '');
// Keep watching a pump.fun coin that misses momentum rules. 0 leaves the one-shot decision.
export const MOMENTUM_WATCH_MS = envNum('MOMENTUM_WATCH_MS', 0);
export const MOMENTUM_POLL_MS = envNum('MOMENTUM_POLL_MS', 2_000);
export const MOMENTUM_MAX_WATCHED = envNum('MOMENTUM_MAX_WATCHED', 40);
export const MIN_COIN_AGE_MS = envNum('MIN_COIN_AGE_MS', 0);
export const MOMENTUM_MIN_PROGRESS = envNum('MOMENTUM_MIN_PROGRESS', 0);
export const MOMENTUM_MAX_PROGRESS = envNum('MOMENTUM_MAX_PROGRESS', 0);
export const MOMENTUM_REAL_SOL_RISE_PCT = envNum('MOMENTUM_REAL_SOL_RISE_PCT', 0);
export const MOMENTUM_WINDOW_MS = envNum('MOMENTUM_WINDOW_MS', 30_000);
export const MOMENTUM_MIN_UNIQUE_BUYERS = envNum('MOMENTUM_MIN_UNIQUE_BUYERS', 0);
export const MOMENTUM_MIN_NEW_BUYERS = envNum('MOMENTUM_MIN_NEW_BUYERS', 0);
export const MOMENTUM_MIN_BUY_SELL_RATIO = envNum('MOMENTUM_MIN_BUY_SELL_RATIO', 0);
// Wallets buying in the create slot and the next few slots. Off unless BUNDLE_CHECK=true.
export const BUNDLE_CHECK = envBool('BUNDLE_CHECK', false);
export const BUNDLE_SLOTS = envNum('BUNDLE_SLOTS', 1);
export const BUNDLE_MAX_WALLETS = envNum('BUNDLE_MAX_WALLETS', 0);
export const BUNDLE_MAX_SOL_SHARE_PCT = envNum('BUNDLE_MAX_SOL_SHARE_PCT', 0);
// Creator outcomes learned from local history. Off unless DEV_HISTORY=true.
export const DEV_HISTORY = envBool('DEV_HISTORY', false);
export const DEV_HISTORY_FILE = envStr('DEV_HISTORY_FILE', 'data/creator-history.json');
export const DEV_MAX_RUGGED = envNum('DEV_MAX_RUGGED', 0);
export const DEV_MAX_DEAD_FAST = envNum('DEV_MAX_DEAD_FAST', 0);
export const DEV_MAX_SOLD_EARLY = envNum('DEV_MAX_SOLD_EARLY', 0);
export const DEV_RUGGED_DROP_PCT = envNum('DEV_RUGGED_DROP_PCT', 90);
export const DEV_DEAD_DROP_PCT = envNum('DEV_DEAD_DROP_PCT', 70);
export const DEV_DEAD_WINDOW_MS = envNum('DEV_DEAD_WINDOW_MS', 300_000);
export const DEV_SOLD_EARLY_MS = envNum('DEV_SOLD_EARLY_MS', 120_000);
export const DEV_SOLD_CHECK = envBool('DEV_SOLD_CHECK', false);
export const DEV_SOLD_PCT = envNum('DEV_SOLD_PCT', 50);
// PumpSwap pool SOL leaving the peak, or LP going to zero. Off unless a percent or the LP flag is set.
export const POOL_DRAIN_PCT = envNum('POOL_DRAIN_PCT', 0);
export const POOL_DRAIN_OBSERVE_MS = envNum('POOL_DRAIN_OBSERVE_MS', 0);
export const POOL_LP_CHECK = envBool('POOL_LP_CHECK', false);
// Extra recorder fields. Off so a recorder that does not ask still writes the same curve samples.
export const RECORD_HOLDERS = envBool('RECORD_HOLDERS', false);
export const RECORD_HOLDER_MS = envNum('RECORD_HOLDER_MS', 30_000);
export const RECORD_HOLDER_PER_SWEEP = envNum('RECORD_HOLDER_PER_SWEEP', 2);
export const RECORD_CREATOR_HISTORY = envBool('RECORD_CREATOR_HISTORY', false);
export const RECORD_BUNDLE_SLOTS = envNum('RECORD_BUNDLE_SLOTS', 3);
// How many coin screens may read the RPC at once. The one-token slot is claimed only after a screen passes.
export const MAX_CONCURRENT_SCREENS = envNum('MAX_CONCURRENT_SCREENS', 3);
// A coin that passed screening while the slot was busy is retried if the slot frees within this many milliseconds.
export const SLOT_RETRY_MAX_AGE_MS = envNum('SLOT_RETRY_MAX_AGE_MS', 10_000);

const KNOWN_SETTINGS = new Set([
  'PRIVATE_KEY',
  'COMMITMENT_LEVEL',
  'RPC_ENDPOINT',
  'RPC_WEBSOCKET_ENDPOINT',
  'SEND_RPC_ENDPOINT',
  'LOG_LEVEL',
  'CONSOLE_MODE',
  'ONE_TOKEN_AT_A_TIME',
  'COMPUTE_UNIT_LIMIT',
  'COMPUTE_UNIT_PRICE',
  'PRE_LOAD_EXISTING_MARKETS',
  'CACHE_NEW_MARKETS',
  'TRANSACTION_EXECUTOR',
  'CUSTOM_FEE',
  'AUTO_BUY_DELAY',
  'QUOTE_MINT',
  'QUOTE_AMOUNT',
  'MAX_BUY_RETRIES',
  'BUY_SLIPPAGE',
  'AUTO_SELL',
  'AUTO_SELL_DELAY',
  'MAX_SELL_RETRIES',
  'TAKE_PROFIT',
  'STOP_LOSS',
  'PRICE_CHECK_INTERVAL',
  'PRICE_CHECK_DURATION',
  'SELL_SLIPPAGE',
  'FILTER_CHECK_INTERVAL',
  'FILTER_CHECK_DURATION',
  'CONSECUTIVE_FILTER_MATCHES',
  'CHECK_IF_MUTABLE',
  'CHECK_IF_SOCIALS',
  'CHECK_IF_MINT_IS_RENOUNCED',
  'CHECK_IF_FREEZABLE',
  'CHECK_IF_BURNED',
  'MIN_POOL_SIZE',
  'MAX_POOL_SIZE',
  'USE_SNIPE_LIST',
  'SNIPE_LIST_REFRESH_INTERVAL',
  'DRY_RUN',
  'ENABLE_RAYDIUM',
  'ENABLE_PUMPFUN',
  'ENABLE_PUMPSWAP',
  'CLOSE_EMPTY_TOKEN_ACCOUNTS',
  'PRICE_CHECK_WEBSOCKET',
  'RETRY_BACKOFF_MS',
  'SELL_SLIPPAGE_STEP',
  'PUMP_MIN_CURVE_PROGRESS',
  'PUMP_MAX_CURVE_PROGRESS',
  'PUMP_MIN_MARKET_CAP_SOL',
  'PUMP_MAX_MARKET_CAP_SOL',
  'PUMP_MIN_DEV_BUY_SOL',
  'PUMP_MAX_DEV_BUY_SOL',
  'PUMP_MAX_CREATOR_HOLD_PERCENT',
  'PUMP_MIN_UNIQUE_BUYERS',
  'PUMP_BUYER_WAIT_MS',
  'PUMP_MAX_REAL_SOL',
  'PUMP_SKIP_MAYHEM',
  'PUMP_CHECK_IF_MUTABLE',
  'PUMP_ALLOW_NON_SOL_QUOTE',
  'PUMP_CREATOR_BLACKLIST',
  'SL_CONFIRMATIONS',
  'SL_GRACE_MS',
  'SELL_RETRY_INTERVAL_MS',
  'PNL_LOG_INTERVAL_MS',
  'RPC_MIN_INTERVAL_MS',
  'RPC_MAX_CONCURRENCY',
  'RPC_HEAVY_INTERVAL_MS',
  'RPC_SEND_INTERVAL_MS',
  'RPC_RETRY_ATTEMPTS',
  'RPC_RETRY_BUDGET_MS',
  'QUALITY_FILTERS',
  'QUALITY_CHECK_SELLABLE',
  'MAX_TRANSFER_FEE_BPS',
  'MAX_SINGLE_HOLDER_PCT',
  'MAX_TOP10_PCT',
  'MAX_DEV_BUY_PCT',
  'MAX_CREATOR_LAUNCHES',
  'QUALITY_WAIT_MS',
  'QUALITY_MIN_TRADES',
  'QUALITY_MIN_UNIQUE_BUYERS',
  'QUALITY_MIN_BUY_SELL_RATIO',
  'QUALITY_MAX_SAME_SLOT_BUYS',
  'QUALITY_MIN_REAL_SOL',
  'RUGCHECK_ENABLED',
  'RUGCHECK_MAX_SCORE',
  'RUGCHECK_TIMEOUT_MS',
  'RUGCHECK_FAIL_OPEN',
  'MIN_SELL_OUT_FEE_MULTIPLE',
  'MAX_DUST_SELLS',
  'MAX_POSITION_SELL_FEES_SOL',
  'MIN_RECOVERED_VALUE_SOL',
  'RECONCILE_INTERVAL_MS',
  'MIN_SOL_RESERVE',
  'RPC_OUTAGE_WARN_MS',
  'WS_SILENCE_MS',
  'REPEAT_LOG_MS',
  'REENTRY_COOLDOWN_MS',
  'ENTRY_CONFIRM_DELAY_MS',
  'ENTRY_MAX_DROP_PCT',
  'ENTRY_MAX_RISE_PCT',
  'TRAILING_STOP_ACTIVATE_PCT',
  'TRAILING_STOP_PCT',
  'TRAIL_LOCK_MIN_PNL_PCT',
  'TIMEOUT_EXTEND_MIN_PNL_PCT',
  'MAX_HOLD_MS',
  'SELL_COMPUTE_UNIT_PRICE',
  'ENABLE_JUPITER_SELL',
  'JUPITER_SLIPPAGE_BPS',
  'JUPITER_TIMEOUT_MS',
  'JUPITER_PREFER_BPS',
  'JUPITER_API_KEY',
  'JUPITER_API_BASE',
  'RECORD_MODE',
  'RECORD_SAMPLE_MS',
  'RECORD_DURATION_MS',
  'RECORD_MAX_CONCURRENT',
  'RECORD_MAX_RPS',
  'RECORD_RPC_ENDPOINT',
  'RECORD_RPC_WEBSOCKET_ENDPOINT',
  'MOMENTUM_WATCH_MS',
  'MOMENTUM_POLL_MS',
  'MOMENTUM_MAX_WATCHED',
  'MIN_COIN_AGE_MS',
  'MOMENTUM_MIN_PROGRESS',
  'MOMENTUM_MAX_PROGRESS',
  'MOMENTUM_REAL_SOL_RISE_PCT',
  'MOMENTUM_WINDOW_MS',
  'MOMENTUM_MIN_UNIQUE_BUYERS',
  'MOMENTUM_MIN_NEW_BUYERS',
  'MOMENTUM_MIN_BUY_SELL_RATIO',
  'BUNDLE_CHECK',
  'BUNDLE_SLOTS',
  'BUNDLE_MAX_WALLETS',
  'BUNDLE_MAX_SOL_SHARE_PCT',
  'DEV_HISTORY',
  'DEV_HISTORY_FILE',
  'DEV_MAX_RUGGED',
  'DEV_MAX_DEAD_FAST',
  'DEV_MAX_SOLD_EARLY',
  'DEV_RUGGED_DROP_PCT',
  'DEV_DEAD_DROP_PCT',
  'DEV_DEAD_WINDOW_MS',
  'DEV_SOLD_EARLY_MS',
  'DEV_SOLD_CHECK',
  'DEV_SOLD_PCT',
  'POOL_DRAIN_PCT',
  'POOL_DRAIN_OBSERVE_MS',
  'POOL_LP_CHECK',
  'RECORD_HOLDERS',
  'RECORD_HOLDER_MS',
  'RECORD_HOLDER_PER_SWEEP',
  'RECORD_CREATOR_HISTORY',
  'RECORD_BUNDLE_SLOTS',
  'MAX_CONCURRENT_SCREENS',
  'SLOT_RETRY_MAX_AGE_MS',
]);

function failSetting(message: string): never {
  logger.error(message);
  process.exit(1);
}

function requireChoice(name: string, value: string, allowed: string[]) {
  if (!allowed.includes(value)) {
    failSetting(`${name} must be one of ${allowed.join(', ')}, got "${value}"`);
  }
}

function requireRange(name: string, value: number, min: number, max: number) {
  if (!Number.isFinite(value) || value < min || value > max) {
    failSetting(`${name} must be a number from ${min} to ${max}, got "${process.env[name]}"`);
  }
}

function warnUnknownSettings() {
  if (!fs.existsSync('.env')) {
    return;
  }
  const text = fs.readFileSync('.env', 'utf8');
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const eq = trimmed.indexOf('=');
    if (eq <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eq).trim();
    if (!KNOWN_SETTINGS.has(key)) {
      logger.warn(`${key} is not a setting this bot reads. It is ignored.`);
    }
  }
}

requireChoice('COMMITMENT_LEVEL', COMMITMENT_LEVEL, ['processed', 'confirmed', 'finalized']);
requireChoice('LOG_LEVEL', LOG_LEVEL, ['trace', 'debug', 'info', 'warn', 'error', 'fatal']);
requireChoice('TRANSACTION_EXECUTOR', TRANSACTION_EXECUTOR, ['default', 'warp', 'jito']);
requireChoice('QUOTE_MINT', QUOTE_MINT, ['WSOL', 'USDC']);
requireRange('BUY_SLIPPAGE', BUY_SLIPPAGE, 0, 100);
requireRange('SELL_SLIPPAGE', SELL_SLIPPAGE, 0, 100);
requireRange('SELL_SLIPPAGE_STEP', SELL_SLIPPAGE_STEP, 0, 100);
requireRange('TAKE_PROFIT', TAKE_PROFIT, 0, 100000);
requireRange('STOP_LOSS', STOP_LOSS, 0, 100);
if (!Number.isFinite(COMPUTE_UNIT_LIMIT) || COMPUTE_UNIT_LIMIT <= 0) {
  failSetting('COMPUTE_UNIT_LIMIT must be a positive number');
}
if (!Number.isFinite(COMPUTE_UNIT_PRICE) || COMPUTE_UNIT_PRICE < 0) {
  failSetting('COMPUTE_UNIT_PRICE must be a number that is zero or greater');
}
if (!Number.isFinite(Number(QUOTE_AMOUNT)) || Number(QUOTE_AMOUNT) <= 0) {
  failSetting('QUOTE_AMOUNT must be a positive number');
}
if (!Number.isFinite(MIN_SELL_OUT_FEE_MULTIPLE) || MIN_SELL_OUT_FEE_MULTIPLE < 1) {
  failSetting('MIN_SELL_OUT_FEE_MULTIPLE must be a number that is 1 or greater');
}
for (const [name, value] of [
  ['MAX_DUST_SELLS', MAX_DUST_SELLS],
  ['MAX_POSITION_SELL_FEES_SOL', MAX_POSITION_SELL_FEES_SOL],
  ['MIN_RECOVERED_VALUE_SOL', MIN_RECOVERED_VALUE_SOL],
  ['RECONCILE_INTERVAL_MS', RECONCILE_INTERVAL_MS],
  ['MIN_SOL_RESERVE', MIN_SOL_RESERVE],
  ['RPC_OUTAGE_WARN_MS', RPC_OUTAGE_WARN_MS],
  ['WS_SILENCE_MS', WS_SILENCE_MS],
  ['REPEAT_LOG_MS', REPEAT_LOG_MS],
  ['REENTRY_COOLDOWN_MS', REENTRY_COOLDOWN_MS],
  ['ENTRY_CONFIRM_DELAY_MS', ENTRY_CONFIRM_DELAY_MS],
  ['ENTRY_MAX_DROP_PCT', ENTRY_MAX_DROP_PCT],
  ['ENTRY_MAX_RISE_PCT', ENTRY_MAX_RISE_PCT],
  ['TRAILING_STOP_ACTIVATE_PCT', TRAILING_STOP_ACTIVATE_PCT],
  ['TRAILING_STOP_PCT', TRAILING_STOP_PCT],
  ['TRAIL_LOCK_MIN_PNL_PCT', TRAIL_LOCK_MIN_PNL_PCT],
  ['TIMEOUT_EXTEND_MIN_PNL_PCT', TIMEOUT_EXTEND_MIN_PNL_PCT],
  ['MAX_HOLD_MS', MAX_HOLD_MS],
  ['SELL_COMPUTE_UNIT_PRICE', SELL_COMPUTE_UNIT_PRICE],
  ['JUPITER_SLIPPAGE_BPS', JUPITER_SLIPPAGE_BPS],
  ['JUPITER_TIMEOUT_MS', JUPITER_TIMEOUT_MS],
  ['JUPITER_PREFER_BPS', JUPITER_PREFER_BPS],
  ['RECORD_SAMPLE_MS', RECORD_SAMPLE_MS],
  ['RECORD_DURATION_MS', RECORD_DURATION_MS],
  ['RECORD_MAX_CONCURRENT', RECORD_MAX_CONCURRENT],
  ['MOMENTUM_WATCH_MS', MOMENTUM_WATCH_MS],
  ['MOMENTUM_POLL_MS', MOMENTUM_POLL_MS],
  ['MOMENTUM_MAX_WATCHED', MOMENTUM_MAX_WATCHED],
  ['MIN_COIN_AGE_MS', MIN_COIN_AGE_MS],
  ['MOMENTUM_MIN_PROGRESS', MOMENTUM_MIN_PROGRESS],
  ['MOMENTUM_MAX_PROGRESS', MOMENTUM_MAX_PROGRESS],
  ['MOMENTUM_REAL_SOL_RISE_PCT', MOMENTUM_REAL_SOL_RISE_PCT],
  ['MOMENTUM_WINDOW_MS', MOMENTUM_WINDOW_MS],
  ['MOMENTUM_MIN_UNIQUE_BUYERS', MOMENTUM_MIN_UNIQUE_BUYERS],
  ['MOMENTUM_MIN_NEW_BUYERS', MOMENTUM_MIN_NEW_BUYERS],
  ['MOMENTUM_MIN_BUY_SELL_RATIO', MOMENTUM_MIN_BUY_SELL_RATIO],
  ['BUNDLE_SLOTS', BUNDLE_SLOTS],
  ['BUNDLE_MAX_WALLETS', BUNDLE_MAX_WALLETS],
  ['BUNDLE_MAX_SOL_SHARE_PCT', BUNDLE_MAX_SOL_SHARE_PCT],
  ['DEV_MAX_RUGGED', DEV_MAX_RUGGED],
  ['DEV_MAX_DEAD_FAST', DEV_MAX_DEAD_FAST],
  ['DEV_MAX_SOLD_EARLY', DEV_MAX_SOLD_EARLY],
  ['DEV_RUGGED_DROP_PCT', DEV_RUGGED_DROP_PCT],
  ['DEV_DEAD_DROP_PCT', DEV_DEAD_DROP_PCT],
  ['DEV_DEAD_WINDOW_MS', DEV_DEAD_WINDOW_MS],
  ['DEV_SOLD_EARLY_MS', DEV_SOLD_EARLY_MS],
  ['DEV_SOLD_PCT', DEV_SOLD_PCT],
  ['POOL_DRAIN_PCT', POOL_DRAIN_PCT],
  ['POOL_DRAIN_OBSERVE_MS', POOL_DRAIN_OBSERVE_MS],
  ['RECORD_HOLDER_MS', RECORD_HOLDER_MS],
  ['RECORD_HOLDER_PER_SWEEP', RECORD_HOLDER_PER_SWEEP],
  ['RECORD_BUNDLE_SLOTS', RECORD_BUNDLE_SLOTS],
  ['SLOT_RETRY_MAX_AGE_MS', SLOT_RETRY_MAX_AGE_MS],
] as const) {
  if (!Number.isFinite(value) || value < 0) {
    failSetting(`${name} must be a number that is zero or greater`);
  }
}
if (!Number.isFinite(RECORD_MAX_RPS) || RECORD_MAX_RPS < 1) {
  failSetting('RECORD_MAX_RPS must be a number that is 1 or greater');
}
if (!Number.isFinite(MAX_CONCURRENT_SCREENS) || MAX_CONCURRENT_SCREENS < 1) {
  failSetting('MAX_CONCURRENT_SCREENS must be a number that is 1 or greater');
}
for (const name of [
  'ONE_TOKEN_AT_A_TIME',
  'PRE_LOAD_EXISTING_MARKETS',
  'CACHE_NEW_MARKETS',
  'AUTO_SELL',
  'CHECK_IF_MUTABLE',
  'CHECK_IF_SOCIALS',
  'CHECK_IF_MINT_IS_RENOUNCED',
  'CHECK_IF_FREEZABLE',
  'CHECK_IF_BURNED',
  'USE_SNIPE_LIST',
]) {
  const value = (process.env[name] ?? '').trim().toLowerCase();
  if (value !== 'true' && value !== 'false') {
    failSetting(`${name} must be true or false, got "${process.env[name]}"`);
  }
}
for (const [name, value] of [
  ['AUTO_BUY_DELAY', AUTO_BUY_DELAY],
  ['MAX_BUY_RETRIES', MAX_BUY_RETRIES],
  ['AUTO_SELL_DELAY', AUTO_SELL_DELAY],
  ['MAX_SELL_RETRIES', MAX_SELL_RETRIES],
  ['PRICE_CHECK_INTERVAL', PRICE_CHECK_INTERVAL],
  ['PRICE_CHECK_DURATION', PRICE_CHECK_DURATION],
  ['FILTER_CHECK_INTERVAL', FILTER_CHECK_INTERVAL],
  ['FILTER_CHECK_DURATION', FILTER_CHECK_DURATION],
  ['CONSECUTIVE_FILTER_MATCHES', CONSECUTIVE_FILTER_MATCHES],
  ['SNIPE_LIST_REFRESH_INTERVAL', SNIPE_LIST_REFRESH_INTERVAL],
  ['MIN_POOL_SIZE', Number(MIN_POOL_SIZE)],
  ['MAX_POOL_SIZE', Number(MAX_POOL_SIZE)],
] as const) {
  if (!Number.isFinite(value) || value < 0) {
    failSetting(`${name} must be a number that is zero or greater`);
  }
}
warnUnknownSettings();
