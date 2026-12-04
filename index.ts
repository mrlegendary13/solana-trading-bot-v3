import path from 'path';
import { MarketCache, PoolCache } from './cache';
import { Listeners } from './listeners';
import { AccountInfo, Connection, KeyedAccountInfo, Keypair, PublicKey } from '@solana/web3.js';
import { LIQUIDITY_STATE_LAYOUT_V4, MARKET_STATE_LAYOUT_V3, Token, TokenAmount } from '@raydium-io/raydium-sdk';
import { AccountLayout, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { Bot, BotConfig } from './bot';
import { DefaultTransactionExecutor, TransactionExecutor } from './transactions';
import {
  getToken,
  getWallet,
  logger,
  COMMITMENT_LEVEL,
  RPC_ENDPOINT,
  RPC_WEBSOCKET_ENDPOINT,
  PRE_LOAD_EXISTING_MARKETS,
  LOG_LEVEL,
  CHECK_IF_MUTABLE,
  CHECK_IF_MINT_IS_RENOUNCED,
  CHECK_IF_FREEZABLE,
  CHECK_IF_BURNED,
  QUOTE_MINT,
  MAX_POOL_SIZE,
  MIN_POOL_SIZE,
  QUOTE_AMOUNT,
  PRIVATE_KEY,
  USE_SNIPE_LIST,
  ONE_TOKEN_AT_A_TIME,
  AUTO_SELL_DELAY,
  MAX_SELL_RETRIES,
  AUTO_SELL,
  MAX_BUY_RETRIES,
  AUTO_BUY_DELAY,
  COMPUTE_UNIT_LIMIT,
  COMPUTE_UNIT_PRICE,
  CACHE_NEW_MARKETS,
  TAKE_PROFIT,
  STOP_LOSS,
  BUY_SLIPPAGE,
  SELL_SLIPPAGE,
  PRICE_CHECK_DURATION,
  PRICE_CHECK_INTERVAL,
  SNIPE_LIST_REFRESH_INTERVAL,
  TRANSACTION_EXECUTOR,
  CUSTOM_FEE,
  FILTER_CHECK_INTERVAL,
  FILTER_CHECK_DURATION,
  CONSECUTIVE_FILTER_MATCHES,
  DRY_RUN,
  ENABLE_RAYDIUM,
  ENABLE_PUMPFUN,
  ENABLE_PUMPSWAP,
  CLOSE_EMPTY_TOKEN_ACCOUNTS,
  PRICE_CHECK_WEBSOCKET,
  RETRY_BACKOFF_MS,
  SELL_SLIPPAGE_STEP,
  PUMP_MIN_CURVE_PROGRESS,
  PUMP_MAX_CURVE_PROGRESS,
  PUMP_MIN_MARKET_CAP_SOL,
  PUMP_MAX_MARKET_CAP_SOL,
  PUMP_MIN_DEV_BUY_SOL,
  PUMP_MAX_DEV_BUY_SOL,
  PUMP_MAX_CREATOR_HOLD_PERCENT,
  PUMP_MIN_UNIQUE_BUYERS,
  PUMP_BUYER_WAIT_MS,
  PUMP_MAX_REAL_SOL,
  PUMP_SKIP_MAYHEM,
  PUMP_CHECK_IF_MUTABLE,
  PUMP_ALLOW_NON_SOL_QUOTE,
  PUMP_CREATOR_BLACKLIST,
  SL_GRACE_MS,
  SL_CONFIRMATIONS,
  SELL_RETRY_INTERVAL_MS,
  PNL_LOG_INTERVAL_MS,
  RPC_MIN_INTERVAL_MS,
  RPC_MAX_CONCURRENCY,
  RPC_HEAVY_INTERVAL_MS,
  RPC_SEND_INTERVAL_MS,
  RPC_RETRY_ATTEMPTS,
  RPC_RETRY_BUDGET_MS,
  SEND_RPC_ENDPOINT,
  QUALITY_FILTERS,
  QUALITY_CHECK_SELLABLE,
  MAX_TRANSFER_FEE_BPS,
  MAX_SINGLE_HOLDER_PCT,
  MAX_TOP10_PCT,
  MAX_DEV_BUY_PCT,
  MAX_CREATOR_LAUNCHES,
  QUALITY_WAIT_MS,
  QUALITY_MIN_TRADES,
  QUALITY_MIN_UNIQUE_BUYERS,
  QUALITY_MIN_BUY_SELL_RATIO,
  QUALITY_MAX_SAME_SLOT_BUYS,
  QUALITY_MIN_REAL_SOL,
  RUGCHECK_ENABLED,
  RUGCHECK_MAX_SCORE,
  RUGCHECK_TIMEOUT_MS,
  RUGCHECK_FAIL_OPEN,
  MIN_SELL_OUT_FEE_MULTIPLE,
  MAX_DUST_SELLS,
  MAX_POSITION_SELL_FEES_SOL,
  MIN_RECOVERED_VALUE_SOL,
  RECONCILE_INTERVAL_MS,
  MIN_SOL_RESERVE,
  RPC_OUTAGE_WARN_MS,
  WS_SILENCE_MS,
  REPEAT_LOG_MS,
  REENTRY_COOLDOWN_MS,
  ENTRY_CONFIRM_DELAY_MS,
  ENTRY_MAX_DROP_PCT,
  ENTRY_MAX_RISE_PCT,
  TRAILING_STOP_ACTIVATE_PCT,
  TRAILING_STOP_PCT,
  TRAIL_LOCK_MIN_PNL_PCT,
  TIMEOUT_EXTEND_MIN_PNL_PCT,
  MAX_HOLD_MS,
  SELL_COMPUTE_UNIT_PRICE,
  ENABLE_JUPITER_SELL,
  JUPITER_SLIPPAGE_BPS,
  JUPITER_TIMEOUT_MS,
  JUPITER_PREFER_BPS,
  JUPITER_API_KEY,
  JUPITER_API_BASE,
  RECORD_MODE,
  RECORD_SAMPLE_MS,
  RECORD_DURATION_MS,
  RECORD_MAX_CONCURRENT,
  RECORD_MAX_RPS,
  RECORD_RPC_ENDPOINT,
  RECORD_RPC_WEBSOCKET_ENDPOINT,
  MOMENTUM_WATCH_MS,
  MOMENTUM_POLL_MS,
  MOMENTUM_MAX_WATCHED,
  MIN_COIN_AGE_MS,
  MOMENTUM_MIN_PROGRESS,
  MOMENTUM_MAX_PROGRESS,
  MOMENTUM_REAL_SOL_RISE_PCT,
  MOMENTUM_WINDOW_MS,
  MOMENTUM_MIN_UNIQUE_BUYERS,
  MOMENTUM_MIN_NEW_BUYERS,
  MOMENTUM_MIN_BUY_SELL_RATIO,
  BUNDLE_CHECK,
  BUNDLE_SLOTS,
  BUNDLE_MAX_WALLETS,
  BUNDLE_MAX_SOL_SHARE_PCT,
  DEV_HISTORY,
  DEV_HISTORY_FILE,
  DEV_MAX_RUGGED,
  DEV_MAX_DEAD_FAST,
  DEV_MAX_SOLD_EARLY,
  DEV_RUGGED_DROP_PCT,
  DEV_DEAD_DROP_PCT,
  DEV_DEAD_WINDOW_MS,
  DEV_SOLD_EARLY_MS,
  DEV_SOLD_CHECK,
  DEV_SOLD_PCT,
  POOL_DRAIN_PCT,
  POOL_DRAIN_OBSERVE_MS,
  POOL_LP_CHECK,
  RECORD_HOLDERS,
  RECORD_HOLDER_MS,
  RECORD_HOLDER_PER_SWEEP,
  RECORD_CREATOR_HISTORY,
  RECORD_BUNDLE_SLOTS,
  MAX_CONCURRENT_SCREENS,
  SLOT_RETRY_MAX_AGE_MS,
} from './helpers';
import { version } from './package.json';
import { WarpTransactionExecutor } from './transactions/warp-transaction-executor';
import { JitoTransactionExecutor } from './transactions/jito-rpc-transaction-executor';
import { DryRunTransactionExecutor } from './transactions/dry-run-transaction-executor';
import { BuyerTracker, CreatorBlacklist } from './pump/tracking';
import { limitConnection, recordMinIntervalMs, rejectWalletRpc, RpcLimitOptions } from './helpers/rpc-limit';
import { rpcFetch, setRpcOutageWarnMs } from './helpers/rpc-fetch';
import { BlockhashCache } from './helpers/blockhash-cache';
import { attachWebsocketLogs } from './helpers/rpc-socket';
import { acquireProcessLock, ProcessLockError, recordLockPath, tradingLockPath } from './helpers/process-lock';
import { loadStaticPumpAccounts } from './pump/static-accounts';
import { MintRecorder } from './pump/recorder';

function solLamports(sol: number): bigint {
  return BigInt(Math.round(sol * 1_000_000_000));
}

const staticCache = new Map<string, AccountInfo<Buffer>>();
const rpcOptions = {
  minIntervalMs: RPC_MIN_INTERVAL_MS,
  maxConcurrency: RPC_MAX_CONCURRENCY,
  heavyIntervalMs: RPC_HEAVY_INTERVAL_MS,
  sendIntervalMs: RPC_SEND_INTERVAL_MS,
  attempts: RPC_RETRY_ATTEMPTS,
  budgetMs: RPC_RETRY_BUDGET_MS,
  baseDelayMs: 200,
  staticCache,
};

function openConnection(
  endpoint: string,
  websocket: string | false,
  options: RpcLimitOptions,
  blockWallet: boolean,
): Connection {
  const raw = new Connection(endpoint, {
    wsEndpoint: websocket || undefined,
    commitment: COMMITMENT_LEVEL,
    fetch: rpcFetch,
    disableRetryOnRateLimit: true,
  });
  if (websocket) {
    attachWebsocketLogs(raw);
  }
  const guarded = blockWallet ? rejectWalletRpc(raw) : raw;
  return limitConnection(guarded, options);
}

const recordGapMs = recordMinIntervalMs(RECORD_MAX_RPS);
const { staticCache: _traderCache, ...recordRpcOptions } = rpcOptions;
const connection = RECORD_MODE
  ? openConnection(
      RECORD_RPC_ENDPOINT || RPC_ENDPOINT,
      RECORD_RPC_WEBSOCKET_ENDPOINT || RPC_WEBSOCKET_ENDPOINT,
      {
        ...recordRpcOptions,
        minIntervalMs: recordGapMs,
        heavyIntervalMs: Math.max(recordGapMs, RPC_HEAVY_INTERVAL_MS),
        maxConcurrency: 2,
        sendIntervalMs: recordGapMs,
      },
      true,
    )
  : openConnection(RPC_ENDPOINT, RPC_WEBSOCKET_ENDPOINT, rpcOptions, false);
const sendConnection = RECORD_MODE
  ? connection
  : SEND_RPC_ENDPOINT
    ? openConnection(SEND_RPC_ENDPOINT, false, rpcOptions, false)
    : connection;

function printDetails(wallet: Keypair, quoteToken: Token, bot: Bot) {
  logger.info(`

          ██     ██    █████    ██████    ██████  
          ██     ██   ██   ██   ██   ██   ██   ██ 
          ██  █  ██   ███████   ██████    ██████  
          ██ ███ ██   ██   ██   ██   ██   ██      
          ███ ███ ██  ██   ██   ██████    ██      
                                     
     
               🚀 WARP DRIVE ACTIVATED 🚀
                 Made with ❤️ by humans 
                  Version: ${version}
    `);

  const botConfig = bot.config;

  logger.info('------- CONFIGURATION START -------');
  logger.info(`Wallet: ${wallet.publicKey.toString()}`);

  logger.info('- Bot -');

  logger.info(
    `Using ${TRANSACTION_EXECUTOR} executer: ${bot.isWarp || bot.isJito || (TRANSACTION_EXECUTOR === 'default' ? true : false)}`,
  );
  if (bot.isWarp || bot.isJito) {
    logger.info(`${TRANSACTION_EXECUTOR} fee: ${CUSTOM_FEE}`);
  } else {
    logger.info(`Compute Unit limit: ${botConfig.unitLimit}`);
    logger.info(`Compute Unit price (micro lamports): ${botConfig.unitPrice}`);
  }

  logger.info(`Single token at the time: ${botConfig.oneTokenAtATime}`);
  logger.info(`Max concurrent screens: ${botConfig.maxConcurrentScreens}, slot retry ${botConfig.slotRetryMaxAgeMs} ms`);
  logger.info(`Pre load existing markets: ${PRE_LOAD_EXISTING_MARKETS}`);
  logger.info(`Cache new markets: ${CACHE_NEW_MARKETS}`);
  logger.info(`Log level: ${LOG_LEVEL}`);
  logger.info(`Dry run: ${botConfig.dryRun}`);
  logger.info(`Raydium: ${botConfig.enableRaydium}`);
  logger.info(`pump.fun: ${botConfig.enablePumpfun}`);
  logger.info(`PumpSwap: ${botConfig.enablePumpswap}`);
  logger.info(`Close empty token accounts: ${botConfig.closeEmptyTokenAccounts}`);
  logger.info(`Retry backoff: ${botConfig.retryBackoffMs} ms`);

  logger.info('- Buy -');
  logger.info(`Buy amount: ${botConfig.quoteAmount.toFixed()} ${botConfig.quoteToken.name}`);
  logger.info(`Auto buy delay: ${botConfig.autoBuyDelay} ms`);
  logger.info(`Max buy retries: ${botConfig.maxBuyRetries}`);
  logger.info(`Buy amount (${quoteToken.symbol}): ${botConfig.quoteAmount.toFixed()}`);
  logger.info(`Buy slippage: ${botConfig.buySlippage}%`);

  logger.info('- Sell -');
  logger.info(`Auto sell: ${AUTO_SELL}`);
  logger.info(`Auto sell delay: ${botConfig.autoSellDelay} ms`);
  logger.info(`Max sell retries: ${botConfig.maxSellRetries}`);
  logger.info(`Sell slippage: ${botConfig.sellSlippage}%`);
  logger.info(`Sell slippage step: ${botConfig.sellSlippageStep}%`);
  logger.info(`Websocket price checks: ${botConfig.priceCheckWebsocket}`);
  logger.info(`Price check interval: ${botConfig.priceCheckInterval} ms`);
  logger.info(`Price check duration: ${botConfig.priceCheckDuration} ms`);
  logger.info(`Take profit: ${botConfig.takeProfit}%`);
  logger.info(`Stop loss: ${botConfig.stopLoss}%`);
  logger.info(`Stop loss grace: ${SL_GRACE_MS} ms`);
  logger.info(`Stop loss confirmations: ${SL_CONFIRMATIONS}`);
  logger.info(`Take profit 0 disables the hard target`);
  logger.info(
    `Trailing stop activates at ${TRAILING_STOP_ACTIVATE_PCT}% and sells ${TRAILING_STOP_PCT} points off the peak, not below ${TRAIL_LOCK_MIN_PNL_PCT}%`,
  );
  logger.info(`Timeout extends above ${TIMEOUT_EXTEND_MIN_PNL_PCT}% until ${MAX_HOLD_MS} ms`);
  logger.info(
    `Entry confirm delay: ${ENTRY_CONFIRM_DELAY_MS} ms, max drop ${ENTRY_MAX_DROP_PCT}%, max rise ${ENTRY_MAX_RISE_PCT}%`,
  );
  logger.info(`Re-entry cooldown: ${REENTRY_COOLDOWN_MS} ms`);
  logger.info(`Sell compute unit price: ${SELL_COMPUTE_UNIT_PRICE}`);
  logger.info(`Min sell out fee multiple: ${MIN_SELL_OUT_FEE_MULTIPLE}`);
  logger.info(`Max dust sells: ${MAX_DUST_SELLS}`);
  logger.info(`Min SOL reserve: ${MIN_SOL_RESERVE} SOL`);
  logger.info(`Min recovered value: ${MIN_RECOVERED_VALUE_SOL} SOL`);
  logger.info(`Wallet reconcile interval: ${RECONCILE_INTERVAL_MS} ms`);
  logger.info(`Process lock: ${tradingLockPath()}`);

  logger.info('- Snipe list -');
  logger.info(`Snipe list: ${botConfig.useSnipeList}`);
  logger.info(`Snipe list refresh interval: ${SNIPE_LIST_REFRESH_INTERVAL} ms`);

  if (botConfig.useSnipeList) {
    logger.info('- Filters -');
    logger.info(`Filters are disabled when snipe list is on`);
  } else {
    logger.info('- Filters -');
    logger.info(`Filter check interval: ${botConfig.filterCheckInterval} ms`);
    logger.info(`Filter check duration: ${botConfig.filterCheckDuration} ms`);
    logger.info(`Consecutive filter matches: ${botConfig.consecutiveMatchCount}`);
    logger.info(`Check renounced: ${botConfig.checkRenounced}`);
    logger.info(`Check freezable: ${botConfig.checkFreezable}`);
    logger.info(`Check burned: ${botConfig.checkBurned}`);
    logger.info(`Min pool size: ${botConfig.minPoolSize.toFixed()}`);
    logger.info(`Max pool size: ${botConfig.maxPoolSize.toFixed()}`);
    logger.info(`Check mutable: ${CHECK_IF_MUTABLE}`);
  }

  if (botConfig.enablePumpfun || botConfig.enablePumpswap) {
    logger.info('- pump.fun -');
    logger.info(`Curve progress: ${botConfig.pumpFilters.minCurveProgress} to ${botConfig.pumpFilters.maxCurveProgress}`);
    logger.info(`Market cap SOL: ${botConfig.pumpFilters.minMarketCapSol} to ${botConfig.pumpFilters.maxMarketCapSol}`);
    logger.info(`Dev buy SOL: ${botConfig.pumpFilters.minDevBuySol} to ${botConfig.pumpFilters.maxDevBuySol}`);
    logger.info(`Max creator hold %: ${botConfig.pumpFilters.maxCreatorHoldPercent}`);
    logger.info(`Min unique buyers: ${botConfig.pumpFilters.minUniqueBuyers}`);
    logger.info(`Max SOL already in curve: ${botConfig.pumpFilters.maxRealSol}`);
    logger.info(`Skip mayhem: ${botConfig.pumpFilters.skipMayhem}`);
    logger.info(`Pump check mutable: ${botConfig.checkMutable}`);
    logger.info(`Allow non-SOL quote: ${botConfig.pumpFilters.allowNonSolQuote}`);
    logger.info(`Quality filters: ${botConfig.quality.enabled}`);
    logger.info(`Sellability check: ${botConfig.quality.checkSellable}`);
    logger.info(`Max transfer fee bps: ${botConfig.quality.maxTransferFeeBps}`);
    logger.info(`Max single holder %: ${botConfig.quality.maxSingleHolderPct}`);
    logger.info(`Max top 10 holders %: ${botConfig.quality.maxTop10Pct}`);
    logger.info(`Max dev buy %: ${botConfig.quality.maxDevBuyPct}`);
    logger.info(`Max creator launches this session: ${botConfig.quality.maxCreatorLaunches}`);
    logger.info(`Quality wait: ${botConfig.quality.waitMs} ms`);
    logger.info(`Min trades: ${botConfig.quality.minTrades}`);
    logger.info(`Min unique buyers: ${botConfig.quality.minUniqueBuyers}`);
    logger.info(`Min buy/sell ratio: ${botConfig.quality.minBuySellRatio}`);
    logger.info(`Max same-slot buys: ${botConfig.quality.maxSameSlotBuys}`);
    logger.info(`Min real SOL: ${botConfig.quality.minRealSol}`);
    logger.info(`RugCheck: ${botConfig.quality.rugcheck} max score ${botConfig.quality.rugcheckMaxScore}`);
    logger.info(
      `Momentum watch: ${MOMENTUM_WATCH_MS} ms, poll ${MOMENTUM_POLL_MS} ms, max ${MOMENTUM_MAX_WATCHED}, age ${MIN_COIN_AGE_MS} ms, progress ${MOMENTUM_MIN_PROGRESS}-${MOMENTUM_MAX_PROGRESS}, rise ${MOMENTUM_REAL_SOL_RISE_PCT}% / ${MOMENTUM_WINDOW_MS} ms, buyers ${MOMENTUM_MIN_UNIQUE_BUYERS} new ${MOMENTUM_MIN_NEW_BUYERS}, ratio ${MOMENTUM_MIN_BUY_SELL_RATIO}`,
    );
    logger.info(`Bundle check: ${BUNDLE_CHECK} slots ${BUNDLE_SLOTS} wallets ${BUNDLE_MAX_WALLETS} sol share ${BUNDLE_MAX_SOL_SHARE_PCT}%`);
    logger.info(`Dev history: ${DEV_HISTORY} rugged ${DEV_MAX_RUGGED} dead ${DEV_MAX_DEAD_FAST} sold early ${DEV_MAX_SOLD_EARLY}`);
    logger.info(`Dev sold check: ${DEV_SOLD_CHECK} at ${DEV_SOLD_PCT}%`);
    logger.info(`Pool drain: ${POOL_DRAIN_PCT}% observe ${POOL_DRAIN_OBSERVE_MS} ms, LP check ${POOL_LP_CHECK}`);
  }

  logger.info(
    `RPC spacing ${RPC_MIN_INTERVAL_MS}ms, concurrency ${RPC_MAX_CONCURRENCY}, heavy calls ${RPC_HEAVY_INTERVAL_MS}ms, sends ${RPC_SEND_INTERVAL_MS}ms`,
  );
  logger.info(`Send RPC: ${SEND_RPC_ENDPOINT || 'same as the read RPC'}`);

  logger.info('------- CONFIGURATION END -------');

  logger.info('Bot is running! Press CTRL + C to stop it.');
}

const runListener = async () => {
  logger.level = LOG_LEVEL;
  setRpcOutageWarnMs(RPC_OUTAGE_WARN_MS);
  try {
    const lockPath = RECORD_MODE ? recordLockPath() : tradingLockPath();
    acquireProcessLock(lockPath, RECORD_MODE ? 'recorder' : 'trader');
    logger.info({ lock: lockPath }, 'Process lock acquired');
  } catch (error) {
    logger.error(error instanceof ProcessLockError ? error.message : 'Could not acquire the process lock');
    process.exit(1);
  }
  logger.info('Bot is starting...');

  if (RECORD_MODE) {
    if (PRIVATE_KEY.trim()) {
      logger.error('RECORD_MODE refused to start because a private key is loaded.');
      process.exit(1);
    }
    logger.info(
      `RECORD_MODE is on. No wallet, no private key, no sells. RPC cap ${RECORD_MAX_RPS}/s. Lock ${recordLockPath()}.`,
    );
    const buyers = new BuyerTracker();
    const recorder = new MintRecorder(connection, buyers, {
      dir: path.join(process.cwd(), 'records'),
      sampleMs: RECORD_SAMPLE_MS,
      durationMs: RECORD_DURATION_MS,
      maxConcurrent: RECORD_MAX_CONCURRENT,
      maxSameSlotBuys: QUALITY_MAX_SAME_SLOT_BUYS,
      bundleSlots: RECORD_BUNDLE_SLOTS,
      holders: RECORD_HOLDERS,
      holderMs: RECORD_HOLDER_MS,
      holdersPerSweep: RECORD_HOLDER_PER_SWEEP,
      creatorHistory: RECORD_CREATOR_HISTORY,
      historyFile: DEV_HISTORY_FILE,
      ruggedDropPct: DEV_RUGGED_DROP_PCT,
      deadDropPct: DEV_DEAD_DROP_PCT,
      deadWindowMs: DEV_DEAD_WINDOW_MS,
      devSoldEarlyMs: DEV_SOLD_EARLY_MS,
      filters: {
        minCurveProgress: PUMP_MIN_CURVE_PROGRESS,
        maxCurveProgress: PUMP_MAX_CURVE_PROGRESS,
        minMarketCapSol: PUMP_MIN_MARKET_CAP_SOL,
        maxMarketCapSol: PUMP_MAX_MARKET_CAP_SOL,
        minDevBuySol: PUMP_MIN_DEV_BUY_SOL,
        maxDevBuySol: PUMP_MAX_DEV_BUY_SOL,
        maxCreatorHoldPercent: PUMP_MAX_CREATOR_HOLD_PERCENT,
        minUniqueBuyers: PUMP_MIN_UNIQUE_BUYERS,
        maxRealSol: PUMP_MAX_REAL_SOL,
        skipMayhem: PUMP_SKIP_MAYHEM,
        allowNonSolQuote: PUMP_ALLOW_NON_SOL_QUOTE,
      },
    });
    const listeners = new Listeners(connection, buyers);
    await listeners.start({
      walletPublicKey: PublicKey.default,
      quoteToken: Token.WSOL,
      autoSell: false,
      cacheNewMarkets: false,
      enableRaydium: false,
      enablePumpfun: ENABLE_PUMPFUN,
      enablePumpswap: ENABLE_PUMPSWAP,
    });
    listeners.armWatchdog(WS_SILENCE_MS);
    recorder.start();
    listeners.on('pumpCreate', (event) => {
      void recorder.observeCreate(event).catch((error) => logger.error({ error }, 'record pump create failed'));
    });
    listeners.on('pumpPool', (event) => {
      void recorder.observePool(event).catch((error) => logger.error({ error }, 'record PumpSwap pool failed'));
    });
    const stop = () => {
      recorder.stop();
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }

  if (!ENABLE_RAYDIUM && !ENABLE_PUMPFUN && !ENABLE_PUMPSWAP) {
    logger.error('Enable at least one of ENABLE_RAYDIUM, ENABLE_PUMPFUN, ENABLE_PUMPSWAP');
    process.exit(1);
  }

  let wallet: Keypair;
  try {
    wallet = getWallet(PRIVATE_KEY.trim());
  } catch (error) {
    logger.error(error instanceof Error ? error.message : 'PRIVATE_KEY is invalid');
    process.exit(1);
  }

  const marketCache = new MarketCache(connection);
  const poolCache = new PoolCache();
  let txExecutor: TransactionExecutor;

  if (DRY_RUN) {
    txExecutor = new DryRunTransactionExecutor(connection);
  } else {
    switch (TRANSACTION_EXECUTOR) {
      case 'warp': {
        txExecutor = new WarpTransactionExecutor(CUSTOM_FEE);
        break;
      }
      case 'jito': {
        txExecutor = new JitoTransactionExecutor(CUSTOM_FEE, connection);
        break;
      }
      default: {
        txExecutor = new DefaultTransactionExecutor(connection, sendConnection);
        break;
      }
    }
  }
  const quoteToken = getToken(QUOTE_MINT);
  const botConfig = <BotConfig>{
    wallet,
    quoteAta: getAssociatedTokenAddressSync(quoteToken.mint, wallet.publicKey),
    checkRenounced: CHECK_IF_MINT_IS_RENOUNCED,
    checkFreezable: CHECK_IF_FREEZABLE,
    checkBurned: CHECK_IF_BURNED,
    minPoolSize: new TokenAmount(quoteToken, MIN_POOL_SIZE, false),
    maxPoolSize: new TokenAmount(quoteToken, MAX_POOL_SIZE, false),
    quoteToken,
    quoteAmount: new TokenAmount(quoteToken, QUOTE_AMOUNT, false),
    oneTokenAtATime: ONE_TOKEN_AT_A_TIME,
    maxConcurrentScreens: MAX_CONCURRENT_SCREENS,
    slotRetryMaxAgeMs: SLOT_RETRY_MAX_AGE_MS,
    useSnipeList: USE_SNIPE_LIST,
    autoSell: AUTO_SELL,
    autoSellDelay: AUTO_SELL_DELAY,
    maxSellRetries: MAX_SELL_RETRIES,
    autoBuyDelay: AUTO_BUY_DELAY,
    maxBuyRetries: MAX_BUY_RETRIES,
    unitLimit: COMPUTE_UNIT_LIMIT,
    unitPrice: COMPUTE_UNIT_PRICE,
    takeProfit: TAKE_PROFIT,
    stopLoss: STOP_LOSS,
    buySlippage: BUY_SLIPPAGE,
    sellSlippage: SELL_SLIPPAGE,
    priceCheckInterval: PRICE_CHECK_INTERVAL,
    priceCheckDuration: PRICE_CHECK_DURATION,
    filterCheckInterval: FILTER_CHECK_INTERVAL,
    filterCheckDuration: FILTER_CHECK_DURATION,
    consecutiveMatchCount: CONSECUTIVE_FILTER_MATCHES,
    dryRun: DRY_RUN,
    closeEmptyTokenAccounts: CLOSE_EMPTY_TOKEN_ACCOUNTS,
    retryBackoffMs: RETRY_BACKOFF_MS,
    sellSlippageStep: SELL_SLIPPAGE_STEP,
    priceCheckWebsocket: PRICE_CHECK_WEBSOCKET,
    checkMutable: PUMP_CHECK_IF_MUTABLE,
    enableRaydium: ENABLE_RAYDIUM,
    enablePumpfun: ENABLE_PUMPFUN,
    enablePumpswap: ENABLE_PUMPSWAP,
    pumpBuyerWaitMs: PUMP_BUYER_WAIT_MS,
    blacklist: new CreatorBlacklist(PUMP_CREATOR_BLACKLIST),
    buyers: new BuyerTracker(),
    pumpFilters: {
      minCurveProgress: PUMP_MIN_CURVE_PROGRESS,
      maxCurveProgress: PUMP_MAX_CURVE_PROGRESS,
      minMarketCapSol: PUMP_MIN_MARKET_CAP_SOL,
      maxMarketCapSol: PUMP_MAX_MARKET_CAP_SOL,
      minDevBuySol: PUMP_MIN_DEV_BUY_SOL,
      maxDevBuySol: PUMP_MAX_DEV_BUY_SOL,
      maxCreatorHoldPercent: PUMP_MAX_CREATOR_HOLD_PERCENT,
      minUniqueBuyers: PUMP_MIN_UNIQUE_BUYERS,
      maxRealSol: PUMP_MAX_REAL_SOL,
      skipMayhem: PUMP_SKIP_MAYHEM,
      allowNonSolQuote: PUMP_ALLOW_NON_SOL_QUOTE,
    },
    quality: {
      enabled: QUALITY_FILTERS,
      checkSellable: QUALITY_CHECK_SELLABLE,
      maxTransferFeeBps: MAX_TRANSFER_FEE_BPS,
      maxSingleHolderPct: MAX_SINGLE_HOLDER_PCT,
      maxTop10Pct: MAX_TOP10_PCT,
      maxDevBuyPct: MAX_DEV_BUY_PCT,
      maxCreatorLaunches: MAX_CREATOR_LAUNCHES,
      waitMs: QUALITY_WAIT_MS,
      minTrades: QUALITY_MIN_TRADES,
      minUniqueBuyers: QUALITY_MIN_UNIQUE_BUYERS,
      minBuySellRatio: QUALITY_MIN_BUY_SELL_RATIO,
      maxSameSlotBuys: QUALITY_MAX_SAME_SLOT_BUYS,
      minRealSol: QUALITY_MIN_REAL_SOL,
      rugcheck: RUGCHECK_ENABLED,
      rugcheckMaxScore: RUGCHECK_MAX_SCORE,
      rugcheckTimeoutMs: RUGCHECK_TIMEOUT_MS,
      rugcheckFailOpen: RUGCHECK_FAIL_OPEN,
    },
    minSolReserveLamports: solLamports(MIN_SOL_RESERVE),
    minSellOutFeeMultiple: MIN_SELL_OUT_FEE_MULTIPLE,
    maxDustSells: MAX_DUST_SELLS,
    maxSellFeesLamports: solLamports(MAX_POSITION_SELL_FEES_SOL),
    entryConfirmDelayMs: ENTRY_CONFIRM_DELAY_MS,
    entryMaxDropPct: ENTRY_MAX_DROP_PCT,
    entryMaxRisePct: ENTRY_MAX_RISE_PCT,
    reentryCooldownMs: REENTRY_COOLDOWN_MS,
    sellUnitPrice: SELL_COMPUTE_UNIT_PRICE,
    jupiter: {
      enabled: ENABLE_JUPITER_SELL,
      slippageBps: JUPITER_SLIPPAGE_BPS,
      timeoutMs: JUPITER_TIMEOUT_MS,
      preferBps: JUPITER_PREFER_BPS,
      apiKey: JUPITER_API_KEY,
      apiBase: JUPITER_API_BASE,
      unitPriceMicroLamports: SELL_COMPUTE_UNIT_PRICE,
    },
    repeatLogMs: REPEAT_LOG_MS,
    momentum: {
      watchMs: MOMENTUM_WATCH_MS,
      pollMs: MOMENTUM_POLL_MS,
      maxWatched: MOMENTUM_MAX_WATCHED,
      minAgeMs: MIN_COIN_AGE_MS,
      minProgress: MOMENTUM_MIN_PROGRESS,
      maxProgress: MOMENTUM_MAX_PROGRESS,
      risePct: MOMENTUM_REAL_SOL_RISE_PCT,
      windowMs: MOMENTUM_WINDOW_MS,
      minUniqueBuyers: MOMENTUM_MIN_UNIQUE_BUYERS,
      minNewBuyers: MOMENTUM_MIN_NEW_BUYERS,
      minBuySellRatio: MOMENTUM_MIN_BUY_SELL_RATIO,
    },
    bundle: {
      enabled: BUNDLE_CHECK,
      slots: BUNDLE_SLOTS,
      maxWallets: BUNDLE_MAX_WALLETS,
      maxSolSharePct: BUNDLE_MAX_SOL_SHARE_PCT,
    },
    dev: {
      enabled: DEV_HISTORY,
      file: DEV_HISTORY_FILE,
      maxRugged: DEV_MAX_RUGGED,
      maxDeadFast: DEV_MAX_DEAD_FAST,
      maxSoldEarly: DEV_MAX_SOLD_EARLY,
      ruggedDropPct: DEV_RUGGED_DROP_PCT,
      deadDropPct: DEV_DEAD_DROP_PCT,
      deadWindowMs: DEV_DEAD_WINDOW_MS,
      devSoldEarlyMs: DEV_SOLD_EARLY_MS,
      soldCheck: DEV_SOLD_CHECK,
      soldPct: DEV_SOLD_PCT,
    },
    pool: {
      drainPct: POOL_DRAIN_PCT,
      observeMs: POOL_DRAIN_OBSERVE_MS,
      lpCheck: POOL_LP_CHECK,
    },
    staticGlobal:
      ENABLE_PUMPFUN || ENABLE_PUMPSWAP ? (await loadStaticPumpAccounts(connection, staticCache)).global : null,
  };

  const bot = new Bot(connection, marketCache, poolCache, txExecutor, botConfig);
  const blockhashes = new BlockhashCache(connection);
  blockhashes.start();
  bot.attachBlockhashCache(blockhashes);
  const logSession = () => logger.info(bot.sessionSummary());
  const sessionTimer = setInterval(logSession, 600_000);
  sessionTimer.unref?.();
  process.on('beforeExit', logSession);
  const valid = await bot.validate();

  if (!valid) {
    logger.info('Bot is exiting...');
    process.exit(1);
  }

  if (AUTO_SELL && (ENABLE_PUMPFUN || ENABLE_PUMPSWAP)) {
    await bot.watchOpenPositions({
      takeProfitPercent: TAKE_PROFIT,
      stopLossPercent: STOP_LOSS,
      priceCheckIntervalMs: PRICE_CHECK_INTERVAL,
      priceCheckDurationMs: PRICE_CHECK_DURATION,
      graceMs: SL_GRACE_MS,
      confirmations: SL_CONFIRMATIONS,
      sellRetryIntervalMs: SELL_RETRY_INTERVAL_MS,
      pnlLogIntervalMs: PNL_LOG_INTERVAL_MS,
      repeatLogMs: REPEAT_LOG_MS,
      minRecoveredValueLamports: solLamports(MIN_RECOVERED_VALUE_SOL),
      maxDustSells: MAX_DUST_SELLS,
      useWebsocket: PRICE_CHECK_WEBSOCKET,
      dryRun: DRY_RUN,
      trailingActivatePct: TRAILING_STOP_ACTIVATE_PCT,
      trailingStopPct: TRAILING_STOP_PCT,
      trailLockMinPnlPct: TRAIL_LOCK_MIN_PNL_PCT,
      extendMinPnlPct: TIMEOUT_EXTEND_MIN_PNL_PCT,
      maxHoldMs: MAX_HOLD_MS,
      reconcileIntervalMs: RECONCILE_INTERVAL_MS,
      poolDrainPct: POOL_DRAIN_PCT,
      poolLpCheck: POOL_LP_CHECK,
    });
  }

  if (ENABLE_RAYDIUM && PRE_LOAD_EXISTING_MARKETS) {
    await marketCache.init({ quoteToken });
  }

  const runTimestamp = Math.floor(new Date().getTime() / 1000);
  const listeners = new Listeners(connection, botConfig.buyers);
  await listeners.start({
    walletPublicKey: wallet.publicKey,
    quoteToken,
    autoSell: AUTO_SELL,
    cacheNewMarkets: CACHE_NEW_MARKETS,
    enableRaydium: ENABLE_RAYDIUM,
    enablePumpfun: ENABLE_PUMPFUN,
    enablePumpswap: ENABLE_PUMPSWAP,
  });
  listeners.armWatchdog(WS_SILENCE_MS);

  listeners.on('market', (updatedAccountInfo: KeyedAccountInfo) => {
    const marketState = MARKET_STATE_LAYOUT_V3.decode(updatedAccountInfo.accountInfo.data);
    marketCache.save(updatedAccountInfo.accountId.toString(), marketState);
  });

  listeners.on('pumpCreate', (event) => {
    void bot.buyPump(event).catch((error) => logger.error({ error }, 'pump.fun buy failed'));
  });

  listeners.on('pumpPool', (event) => {
    void bot.buyPumpSwap(event).catch((error) => logger.error({ error }, 'PumpSwap buy failed'));
  });

  listeners.on('pool', async (updatedAccountInfo: KeyedAccountInfo) => {
    const poolState = LIQUIDITY_STATE_LAYOUT_V4.decode(updatedAccountInfo.accountInfo.data);
    const poolOpenTime = parseInt(poolState.poolOpenTime.toString());
    const exists = await poolCache.get(poolState.baseMint.toString());

    if (!exists && poolOpenTime > runTimestamp) {
      poolCache.save(updatedAccountInfo.accountId.toString(), poolState);
      await bot.buy(updatedAccountInfo.accountId, poolState);
    }
  });

  listeners.on('wallet', async (updatedAccountInfo: KeyedAccountInfo) => {
    const data = updatedAccountInfo.accountInfo.data;
    if (data.length < AccountLayout.span) {
      return;
    }

    const accountData = AccountLayout.decode(data.subarray(0, AccountLayout.span));

    if (accountData.mint.equals(quoteToken.mint)) {
      return;
    }

    await bot.sell(updatedAccountInfo.accountId, accountData, updatedAccountInfo.accountInfo.owner);
  });

  printDetails(wallet, quoteToken, bot);
};

runListener();
