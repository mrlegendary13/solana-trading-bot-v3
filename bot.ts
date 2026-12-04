import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  getAssociatedTokenAddress,
  RawAccount,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  NATIVE_MINT,
} from '@solana/spl-token';
import { isQuoteAssetMint } from './pump/constants';
import { Liquidity, LiquidityPoolKeysV4, LiquidityStateV4, Percent, Token, TokenAmount } from '@raydium-io/raydium-sdk';
import { MarketCache, PoolCache, SnipeListCache } from './cache';
import { PoolFilters } from './filters';
import { TransactionExecutor } from './transactions';
import { createPoolKeys, logger, NETWORK, sleep } from './helpers';
import { buyFailureShouldStop } from './transactions/tx-error';
import { watchAccountUntil } from './helpers/price-watch';
import BN from 'bn.js';
import { WarpTransactionExecutor } from './transactions/warp-transaction-executor';
import { JitoTransactionExecutor } from './transactions/jito-rpc-transaction-executor';
import { TOKEN_ACCOUNT_RENT_LAMPORTS } from './pump/constants';
import { raydiumBuyInstructions, raydiumSellInstructions, sweepWrappedSol } from './pump/wsol-route';
import { JupiterConfig } from './pump/jupiter';
import { entryMomentumReason } from './pump/entry-check';
import { CreatePoolEvent, PumpCreateEvent } from './pump/events';
import { PumpFilterConfig } from './pump/filters';
import { PositionBook } from './pump/positions';
import { PumpGlobalAccount } from './pump/layout';
import { QualityConfig } from './pump/quality';
import { BuyerTracker, CreatorBlacklist } from './pump/tracking';
import { PumpTrader } from './pump/trader';
import { sellSlippageForAttempt } from './pump/quotes';
import { PositionMonitor } from './pump/monitor';
import { MomentumConfig, momentumEnabled } from './pump/momentum';
import { BundleConfig } from './pump/bundle';
import { DevHistoryConfig } from './pump/creator-history';
import { enqueueRetry, nextRetry, OneTokenSlot, ScreenLimiter } from './pump/entry-slot';
import { PoolGuardConfig } from './pump/pool-guard';

export interface BotConfig {
  wallet: Keypair;
  checkRenounced: boolean;
  checkFreezable: boolean;
  checkBurned: boolean;
  minPoolSize: TokenAmount;
  maxPoolSize: TokenAmount;
  quoteToken: Token;
  quoteAmount: TokenAmount;
  quoteAta: PublicKey;
  oneTokenAtATime: boolean;
  useSnipeList: boolean;
  autoSell: boolean;
  autoBuyDelay: number;
  autoSellDelay: number;
  maxBuyRetries: number;
  maxSellRetries: number;
  unitLimit: number;
  unitPrice: number;
  takeProfit: number;
  stopLoss: number;
  buySlippage: number;
  sellSlippage: number;
  priceCheckInterval: number;
  priceCheckDuration: number;
  filterCheckInterval: number;
  filterCheckDuration: number;
  consecutiveMatchCount: number;
  dryRun: boolean;
  closeEmptyTokenAccounts: boolean;
  retryBackoffMs: number;
  sellSlippageStep: number;
  priceCheckWebsocket: boolean;
  checkMutable: boolean;
  enableRaydium: boolean;
  enablePumpfun: boolean;
  enablePumpswap: boolean;
  pumpFilters: PumpFilterConfig;
  pumpBuyerWaitMs: number;
  quality: QualityConfig;
  staticGlobal: PumpGlobalAccount | null;
  blacklist: CreatorBlacklist;
  buyers: BuyerTracker;
  minSolReserveLamports: bigint;
  minSellOutFeeMultiple: number;
  maxDustSells: number;
  maxSellFeesLamports: bigint;
  entryConfirmDelayMs: number;
  entryMaxDropPct: number;
  entryMaxRisePct: number;
  reentryCooldownMs: number;
  sellUnitPrice: number;
  repeatLogMs: number;
  jupiter?: JupiterConfig;
  momentum?: MomentumConfig;
  bundle?: BundleConfig;
  dev?: DevHistoryConfig;
  pool?: PoolGuardConfig;
  maxConcurrentScreens: number;
  slotRetryMaxAgeMs: number;
}

export class Bot {
  private readonly poolFilters: PoolFilters;

  // snipe list
  private readonly snipeListCache?: SnipeListCache;

  // one token at the time
  private sellExecutionCount = 0;
  private readonly slot: OneTokenSlot;
  private readonly screens: ScreenLimiter;
  private slotQueue: Array<
    | { kind: 'pump'; mint: string; at: number; screened: NonNullable<Awaited<ReturnType<PumpTrader['screenCreate']>>> }
    | { kind: 'swap'; mint: string; at: number; screened: NonNullable<Awaited<ReturnType<PumpTrader['screenPool']>>> }
  > = [];
  private readonly screening = new Set<string>();
  private readonly queuedMints = new Set<string>();
  private drainingSlot = false;
  private readonly positions = new PositionBook();
  private readonly pumpTrader: PumpTrader;
  private positionMonitor?: PositionMonitor;
  public readonly isWarp: boolean = false;
  public readonly isJito: boolean = false;

  constructor(
    private readonly connection: Connection,
    private readonly marketStorage: MarketCache,
    private readonly poolStorage: PoolCache,
    private readonly txExecutor: TransactionExecutor,
    readonly config: BotConfig,
  ) {
    this.slot = new OneTokenSlot(
      config.oneTokenAtATime,
      () => this.sellExecutionCount > 0 || (this.positionMonitor?.openCount() ?? 0) > 0,
    );
    this.screens = new ScreenLimiter(config.maxConcurrentScreens);
    this.isWarp = txExecutor instanceof WarpTransactionExecutor;
    this.isJito = txExecutor instanceof JitoTransactionExecutor;

    this.poolFilters = new PoolFilters(connection, {
      quoteToken: this.config.quoteToken,
      minPoolSize: this.config.minPoolSize,
      maxPoolSize: this.config.maxPoolSize,
    });

    if (this.config.useSnipeList) {
      this.snipeListCache = new SnipeListCache();
      this.snipeListCache.init();
    }

    this.pumpTrader = new PumpTrader(
      connection,
      txExecutor,
      {
        wallet: config.wallet,
        quoteLamports: BigInt(config.quoteAmount.raw.toString()),
        buySlippage: config.buySlippage,
        sellSlippage: config.sellSlippage,
        sellSlippageStep: config.sellSlippageStep,
        maxBuyRetries: config.maxBuyRetries,
        maxSellRetries: config.maxSellRetries,
        retryBackoffMs: config.retryBackoffMs,
        unitLimit: config.unitLimit,
        unitPrice: config.unitPrice,
        takeProfit: config.takeProfit,
        stopLoss: config.stopLoss,
        priceCheckInterval: config.priceCheckInterval,
        priceCheckDuration: config.priceCheckDuration,
        priceCheckWebsocket: config.priceCheckWebsocket,
        dryRun: config.dryRun,
        closeEmptyTokenAccounts: config.closeEmptyTokenAccounts,
        autoSellDelay: config.autoSellDelay,
        buyerWaitMs: config.pumpBuyerWaitMs,
        filters: config.pumpFilters,
        checkRenounced: config.checkRenounced,
        checkFreezable: config.checkFreezable,
        checkMutable: config.checkMutable,
        quality: config.quality,
        staticGlobal: config.staticGlobal,
        minSellOutFeeMultiple: config.minSellOutFeeMultiple,
        maxDustSells: config.maxDustSells,
        maxSellFeesLamports: config.maxSellFeesLamports,
        minSolReserveLamports: config.minSolReserveLamports,
        entryConfirmDelayMs: config.entryConfirmDelayMs,
        entryMaxDropPct: config.entryMaxDropPct,
        entryMaxRisePct: config.entryMaxRisePct,
        reentryCooldownMs: config.reentryCooldownMs,
        sellUnitPrice: config.sellUnitPrice,
        jupiter: config.jupiter,
        momentum: config.momentum,
        bundle: config.bundle,
        dev: config.dev,
        pool: config.pool,
      },
      this.positions,
      config.buyers,
      config.blacklist,
    );
    if (momentumEnabled(config.momentum)) {
      this.pumpTrader.startMomentumWatch({
        canBuy: (mint) => !this.screening.has(mint) && !this.queuedMints.has(mint) && this.slotFree(mint),
        buy: (event) => this.buyPump(event),
      });
    }
  }

  watchOpenPositions(config: {
    takeProfitPercent: number;
    stopLossPercent: number;
    priceCheckIntervalMs: number;
    priceCheckDurationMs: number;
    graceMs: number;
    confirmations: number;
    sellRetryIntervalMs: number;
    pnlLogIntervalMs: number;
    repeatLogMs: number;
    minRecoveredValueLamports: bigint;
    maxDustSells: number;
    useWebsocket: boolean;
    dryRun: boolean;
    trailingActivatePct: number;
    trailingStopPct: number;
    trailLockMinPnlPct: number;
    extendMinPnlPct: number;
    maxHoldMs: number;
    reconcileIntervalMs: number;
    poolDrainPct?: number;
    poolLpCheck?: boolean;
  }) {
    this.positionMonitor = new PositionMonitor(this.connection, this.pumpTrader, this.config.wallet.publicKey, config);
    this.positionMonitor.setOnClosed(() => {
      void this.drainSlotQueue();
    });
    this.positionMonitor.setRaydiumSeller((mint, amount) => this.sellRaydiumHeld(mint, amount));
    this.positionMonitor.start();
    return this.positionMonitor.reconcile();
  }

  async validate() {
    const quoteAtoms = BigInt(this.config.quoteAmount.raw.toString());
    if (this.config.quoteToken.symbol === 'WSOL' && quoteAtoms < TOKEN_ACCOUNT_RENT_LAMPORTS) {
      logger.warn(
        'QUOTE_AMOUNT is smaller than a token-account rent exemption (~0.00203928 SOL). A buy this small cannot be profitable after rent.',
      );
    }

    if (this.config.dryRun) {
      logger.info('DRY_RUN is on. Transactions are signed locally and are not broadcast.');
    }

    await sweepWrappedSol(
      this.connection,
      this.config.wallet.publicKey,
      async (instruction) => {
        const latest = await this.connection.getLatestBlockhash(this.connection.commitment);
        const message = new TransactionMessage({
          payerKey: this.config.wallet.publicKey,
          recentBlockhash: latest.blockhash,
          instructions: [
            ComputeBudgetProgram.setComputeUnitPrice({ microLamports: this.config.sellUnitPrice }),
            ComputeBudgetProgram.setComputeUnitLimit({ units: 80_000 }),
            instruction,
          ],
        }).compileToV0Message();
        const tx = new VersionedTransaction(message);
        tx.sign([this.config.wallet]);
        const result = await this.txExecutor.executeAndConfirm(tx, this.config.wallet, latest);
        return result.confirmed;
      },
      this.config.dryRun,
    );

    if (!this.config.dryRun) {
      const balance = BigInt(await this.connection.getBalance(this.config.wallet.publicKey, this.connection.commitment));
      const needed = quoteAtoms + 6_000_000n + this.config.minSolReserveLamports;
      if (balance < needed) {
        logger.error(
          `Wallet SOL balance is below the buy size, rent, and MIN_SOL_RESERVE. Need ${needed} lamports, have ${balance}. Buys never spend the reserve, so sells keep fee and rent money. SOL is wrapped inside the swap when a venue needs WSOL.`,
        );
        return false;
      }
    }
    return true;
  }

  private readonly raydiumPools = new Map<string, LiquidityPoolKeysV4>();

  private async sellRaydiumHeld(mint: PublicKey, amount: bigint): Promise<boolean> {
    const poolKeys = this.raydiumPools.get(mint.toBase58());
    if (!poolKeys || amount <= 0n) {
      return false;
    }
    const tokenIn = new Token(TOKEN_PROGRAM_ID, poolKeys.baseMint, poolKeys.baseDecimals);
    const tokenOut = this.config.quoteToken;
    const ataIn = await getAssociatedTokenAddress(poolKeys.baseMint, this.config.wallet.publicKey);
    const result = await this.swap(
      poolKeys,
      ataIn,
      this.config.quoteAta,
      tokenIn,
      tokenOut,
      new TokenAmount(tokenIn, new BN(amount.toString()), true),
      this.config.sellSlippage,
      this.config.wallet,
      'sell',
    );
    return result.confirmed;
  }

  attachBlockhashCache(cache: import('./helpers/blockhash-cache').BlockhashCache) {
    this.pumpTrader.attachBlockhashCache(cache);
  }

  sessionSummary(): string {
    return this.pumpTrader.stats.summary();
  }

  private async reserveCoversBuy(mint: string): Promise<boolean> {
    const quoteAtoms = BigInt(this.config.quoteAmount.raw.toString());
    const needed = quoteAtoms + 6_000_000n + this.config.minSolReserveLamports;
    const balance = BigInt(await this.connection.getBalance(this.config.wallet.publicKey, this.connection.commitment));
    if (balance >= needed) {
      return true;
    }
    logger.error(
      { mint, balance: balance.toString(), needed: needed.toString() },
      'Not enough SOL for the buy, rent, and the MIN_SOL_RESERVE kept for later sells. Buy was not sent.',
    );
    return false;
  }

  private async raydiumEntryOk(poolKeys: LiquidityPoolKeysV4): Promise<boolean> {
    const delay = Math.max(0, this.config.entryConfirmDelayMs || 0);
    if (delay <= 0) {
      return true;
    }
    const read = async () => {
      const balance = await this.connection.getTokenAccountBalance(poolKeys.quoteVault, this.connection.commitment);
      return BigInt(balance.value.amount);
    };
    let first: bigint;
    let second: bigint;
    try {
      first = await read();
      await sleep(delay);
      second = await read();
    } catch (error) {
      logger.info({ mint: poolKeys.baseMint.toBase58(), error }, 'Skipping Raydium buy: could not read the pool quote');
      return false;
    }
    const reason = entryMomentumReason({
      enabled: true,
      firstValue: first,
      decisionValue: second,
      firstReal: first,
      decisionReal: second,
      maxDropPct: this.config.entryMaxDropPct,
      maxRisePct: this.config.entryMaxRisePct,
    });
    if (reason) {
      logger.info({ mint: poolKeys.baseMint.toBase58() }, `Skipping Raydium buy: ${reason}`);
      this.pumpTrader.stats.skip(reason);
      return false;
    }
    return true;
  }

  public async buy(accountId: PublicKey, poolState: LiquidityStateV4) {
    const mint = poolState.baseMint.toString();
    if (isQuoteAssetMint(mint) || isQuoteAssetMint(poolState.quoteMint.toString())) {
      return;
    }
    logger.trace({ mint: poolState.baseMint }, `Processing new pool...`);

    if (this.config.useSnipeList && !this.snipeListCache?.isInList(poolState.baseMint.toString())) {
      logger.debug({ mint: poolState.baseMint.toString() }, `Skipping buy because token is not in a snipe list`);
      return;
    }

    if (this.config.autoBuyDelay > 0) {
      logger.debug({ mint: poolState.baseMint }, `Waiting for ${this.config.autoBuyDelay} ms before buy`);
      await sleep(this.config.autoBuyDelay);
    }

    const [market, mintAta] = await Promise.all([
      this.marketStorage.get(poolState.marketId.toString()),
      getAssociatedTokenAddress(poolState.baseMint, this.config.wallet.publicKey),
    ]);
    const poolKeys: LiquidityPoolKeysV4 = createPoolKeys(accountId, poolState, market);

    if (!this.config.useSnipeList) {
      const match = await this.filterMatch(poolKeys);

      if (!match) {
        logger.trace({ mint: poolKeys.baseMint.toString() }, `Skipping buy because pool doesn't match filters`);
        return;
      }
    }

    if (this.skipRejected(mint)) {
      return;
    }
    if (!(await this.reserveCoversBuy(mint))) {
      return;
    }
    if (!(await this.raydiumEntryOk(poolKeys))) {
      return;
    }
    if (!this.beginPosition(mint)) {
      return;
    }

    try {
      let confirmed = false;
      for (let i = 0; i < this.config.maxBuyRetries; i++) {
        if (i > 0 && this.config.retryBackoffMs > 0) {
          await sleep(this.config.retryBackoffMs * i);
        }
        try {
          logger.info(
            { mint: poolState.baseMint.toString() },
            `Send buy transaction attempt: ${i + 1}/${this.config.maxBuyRetries}`,
          );
          const tokenOut = new Token(TOKEN_PROGRAM_ID, poolKeys.baseMint, poolKeys.baseDecimals);
          const result = await this.swap(
            poolKeys,
            this.config.quoteAta,
            mintAta,
            this.config.quoteToken,
            tokenOut,
            this.config.quoteAmount,
            this.config.buySlippage,
            this.config.wallet,
            'buy',
          );

          if (result.confirmed) {
            confirmed = true;
            logger.info(
              {
                mint: poolState.baseMint.toString(),
                signature: result.signature,
                url: `https://solscan.io/tx/${result.signature}?cluster=${NETWORK}`,
                route: 'raydium',
              },
              this.config.dryRun ? 'DRY_RUN simulated Raydium buy' : `Confirmed buy tx`,
            );
            this.raydiumPools.set(mint, poolKeys);
            if (this.positionMonitor) {
              let tokens = 0n;
              try {
                const held = await this.connection.getTokenAccountBalance(mintAta, this.connection.commitment);
                tokens = BigInt(held.value.amount);
              } catch {
                tokens = 0n;
              }
              if (tokens > 0n || this.config.dryRun) {
                await this.positionMonitor.onBuy({
                  mint: poolState.baseMint,
                  tokenProgram: TOKEN_PROGRAM_ID,
                  tokens: tokens > 0n ? tokens : 1n,
                  solIn: BigInt(this.config.quoteAmount.raw.toString()),
                  raydium: { baseVault: poolKeys.baseVault, quoteVault: poolKeys.quoteVault },
                });
              }
            }
            break;
          }

          logger.error(
            {
              mint: poolState.baseMint.toString(),
              signature: result.signature,
              error: result.error,
              attempt: i + 1,
            },
            'Raydium buy attempt failed',
          );
          if (result.retryable === false || buyFailureShouldStop(result.error)) {
            break;
          }
        } catch (error) {
          logger.error({ mint: poolState.baseMint.toString(), error, attempt: i + 1 }, 'Raydium buy attempt threw');
        }
      }
    } catch (error) {
      logger.error({ mint: poolState.baseMint.toString(), error }, `Failed to buy token`);
    } finally {
      this.endPosition(mint);
    }
  }

  public async sell(accountId: PublicKey, rawAccount: RawAccount, tokenProgramId: PublicKey = TOKEN_PROGRAM_ID) {
    let trackedSell = false;
    try {
      logger.trace({ mint: rawAccount.mint }, `Processing new token...`);
      if (this.positionMonitor?.isWatching(rawAccount.mint.toString())) {
        return;
      }
      const amount = BigInt(rawAccount.amount.toString());
      if (this.positionMonitor && (tokenProgramId.equals(TOKEN_2022_PROGRAM_ID) || this.positions.get(rawAccount.mint.toString()))) {
        return;
      }
      if (amount === 0n) {
        if (this.config.closeEmptyTokenAccounts) {
          await this.closeEmptyTokenAccount(accountId, tokenProgramId);
        } else {
          logger.info({ mint: rawAccount.mint.toString() }, `Empty balance, can't sell`);
        }
        return;
      }
      if (this.config.oneTokenAtATime) {
        this.sellExecutionCount++;
        trackedSell = true;
      }

      const position = this.positions.get(rawAccount.mint.toString());
      if (position?.venue === 'pump') {
        await this.pumpTrader.sellPump(position, amount);
        return;
      }
      if (position?.venue === 'pumpswap') {
        await this.pumpTrader.sellPumpSwap(position, amount);
        return;
      }

      const poolData = await this.poolStorage.get(rawAccount.mint.toString());

      if (!poolData) {
        logger.trace({ mint: rawAccount.mint.toString() }, `Token pool data is not found, can't sell`);
        return;
      }

      const tokenIn = new Token(TOKEN_PROGRAM_ID, poolData.state.baseMint, poolData.state.baseDecimal.toNumber());
      const tokenAmountIn = new TokenAmount(tokenIn, new BN(amount.toString()), true);

      if (this.config.autoSellDelay > 0) {
        logger.debug({ mint: rawAccount.mint }, `Waiting for ${this.config.autoSellDelay} ms before sell`);
        await sleep(this.config.autoSellDelay);
      }

      const market = await this.marketStorage.get(poolData.state.marketId.toString());
      const poolKeys: LiquidityPoolKeysV4 = createPoolKeys(new PublicKey(poolData.id), poolData.state, market);

      await this.priceMatch(tokenAmountIn, poolKeys);

      for (let i = 0; i < this.config.maxSellRetries; i++) {
        if (i > 0 && this.config.retryBackoffMs > 0) {
          await sleep(this.config.retryBackoffMs * i);
        }
        const slippage = sellSlippageForAttempt(
          i,
          this.config.maxSellRetries,
          this.config.sellSlippage,
          this.config.sellSlippageStep,
        );
        const includeClose = this.config.closeEmptyTokenAccounts && i < this.config.maxSellRetries - 2;
        try {
          logger.info(
            { mint: rawAccount.mint },
            `Send sell transaction attempt: ${i + 1}/${this.config.maxSellRetries} (slippage ${slippage}%)`,
          );

          const result = await this.swap(
            poolKeys,
            accountId,
            this.config.quoteAta,
            tokenIn,
            this.config.quoteToken,
            tokenAmountIn,
            slippage,
            this.config.wallet,
            'sell',
            tokenProgramId,
            includeClose,
          );

          if (result.confirmed) {
            logger.info(
              {
                dex: `https://dexscreener.com/solana/${rawAccount.mint.toString()}?maker=${this.config.wallet.publicKey}`,
                mint: rawAccount.mint.toString(),
                signature: result.signature,
                url: `https://solscan.io/tx/${result.signature}?cluster=${NETWORK}`,
                route: 'raydium',
              },
              `Confirmed sell tx`,
            );
            break;
          }

          logger.error(
            {
              mint: rawAccount.mint.toString(),
              signature: result.signature,
              error: result.error,
              attempt: i + 1,
            },
            'Sell attempt failed',
          );
          if (/insufficient lamports|insufficient funds/i.test(result.error || '')) {
            break;
          }
        } catch (error) {
          logger.error({ mint: rawAccount.mint.toString(), error, attempt: i + 1 }, 'Sell attempt threw');
        }
      }
      await this.pumpTrader.attemptJupiterSell(rawAccount.mint, amount, 0n, true);
    } catch (error) {
      logger.error({ mint: rawAccount.mint.toString(), error }, `Failed to sell token`);
    } finally {
      if (trackedSell) {
        this.sellExecutionCount--;
        if (this.sellExecutionCount === 0) {
          void this.drainSlotQueue();
        }
      }
    }
  }

  // noinspection JSUnusedLocalSymbols
  private async swap(
    poolKeys: LiquidityPoolKeysV4,
    ataIn: PublicKey,
    ataOut: PublicKey,
    tokenIn: Token,
    tokenOut: Token,
    amountIn: TokenAmount,
    slippage: number,
    wallet: Keypair,
    direction: 'buy' | 'sell',
    tokenProgramId: PublicKey = TOKEN_PROGRAM_ID,
    includeClose = true,
  ) {
    const slippagePercent = new Percent(slippage, 100);
    const poolInfo = await Liquidity.fetchInfo({
      connection: this.connection,
      poolKeys,
    });

    const computedAmountOut = Liquidity.computeAmountOut({
      poolKeys,
      poolInfo,
      amountIn,
      currencyOut: tokenOut,
      slippage: slippagePercent,
    });

    const latestBlockhash = await this.connection.getLatestBlockhash();
    const { innerTransaction } = Liquidity.makeSwapFixedInInstruction(
      {
        poolKeys: poolKeys,
        userKeys: {
          tokenAccountIn: ataIn,
          tokenAccountOut: ataOut,
          owner: wallet.publicKey,
        },
        amountIn: amountIn.raw,
        minAmountOut: computedAmountOut.minAmountOut.raw,
      },
      poolKeys.version,
    );

    const spendsSol = this.config.quoteToken.mint.equals(NATIVE_MINT);
    const spend = BigInt(amountIn.raw.toString());
    const swapIxs = innerTransaction.instructions;
    const venueIxs = !spendsSol
      ? swapIxs
      : direction === 'buy'
        ? raydiumBuyInstructions(wallet.publicKey, spend, swapIxs)
        : raydiumSellInstructions(wallet.publicKey, swapIxs);
    const fee = direction === 'sell' ? this.config.sellUnitPrice : this.config.unitPrice;
    const messageV0 = new TransactionMessage({
      payerKey: wallet.publicKey,
      recentBlockhash: latestBlockhash.blockhash,
      instructions: [
        ...(this.isWarp || this.isJito
          ? []
          : [
              ComputeBudgetProgram.setComputeUnitPrice({ microLamports: fee }),
              ComputeBudgetProgram.setComputeUnitLimit({ units: this.config.unitLimit }),
            ]),
        ...(direction === 'buy'
          ? [
              createAssociatedTokenAccountIdempotentInstruction(
                wallet.publicKey,
                ataOut,
                wallet.publicKey,
                tokenOut.mint,
              ),
            ]
          : []),
        ...venueIxs,
        ...(direction === 'sell' && includeClose
          ? [createCloseAccountInstruction(ataIn, wallet.publicKey, wallet.publicKey, [], tokenProgramId)]
          : []),
      ],
    }).compileToV0Message();

    const transaction = new VersionedTransaction(messageV0);
    transaction.sign([wallet, ...innerTransaction.signers]);

    return this.txExecutor.executeAndConfirm(transaction, wallet, latestBlockhash);
  }

  private async filterMatch(poolKeys: LiquidityPoolKeysV4) {
    if (this.config.filterCheckInterval === 0 || this.config.filterCheckDuration === 0) {
      return true;
    }

    const timesToCheck = this.config.filterCheckDuration / this.config.filterCheckInterval;
    let timesChecked = 0;
    let matchCount = 0;

    do {
      try {
        const shouldBuy = await this.poolFilters.execute(poolKeys);

        if (shouldBuy) {
          matchCount++;

          if (this.config.consecutiveMatchCount <= matchCount) {
            logger.debug(
              { mint: poolKeys.baseMint.toString() },
              `Filter match ${matchCount}/${this.config.consecutiveMatchCount}`,
            );
            return true;
          }
        } else {
          matchCount = 0;
        }

        await sleep(this.config.filterCheckInterval);
      } finally {
        timesChecked++;
      }
    } while (timesChecked < timesToCheck);

    return false;
  }

  private async priceMatch(amountIn: TokenAmount, poolKeys: LiquidityPoolKeysV4) {
    if (this.config.priceCheckDuration === 0 || this.config.priceCheckInterval === 0) {
      return;
    }

    const profitFraction = this.config.quoteAmount.mul(this.config.takeProfit).numerator.div(new BN(100));
    const profitAmount = new TokenAmount(this.config.quoteToken, profitFraction, true);
    const takeProfit = this.config.quoteAmount.add(profitAmount);

    const lossFraction = this.config.quoteAmount.mul(this.config.stopLoss).numerator.div(new BN(100));
    const lossAmount = new TokenAmount(this.config.quoteToken, lossFraction, true);
    const stopLoss = this.config.quoteAmount.subtract(lossAmount);
    const slippage = new Percent(this.config.sellSlippage, 100);

    await watchAccountUntil(
      this.connection,
      poolKeys.quoteVault,
      this.config.priceCheckInterval,
      this.config.priceCheckDuration,
      this.config.priceCheckWebsocket,
      async () => {
        const poolInfo = await Liquidity.fetchInfo({
          connection: this.connection,
          poolKeys,
        });

        const amountOut = Liquidity.computeAmountOut({
          poolKeys,
          poolInfo,
          amountIn: amountIn,
          currencyOut: this.config.quoteToken,
          slippage,
        }).amountOut;

        logger.debug(
          { mint: poolKeys.baseMint.toString() },
          `Take profit: ${takeProfit.toFixed()} | Stop loss: ${stopLoss.toFixed()} | Current: ${amountOut.toFixed()}`,
        );

        return amountOut.lt(stopLoss) || amountOut.gt(takeProfit);
      },
    );
  }

  public async buyPump(event: PumpCreateEvent) {
    const mint = event.mint.toBase58();
    if (isQuoteAssetMint(mint) || this.skipRejected(mint) || this.screening.has(mint) || this.queuedMints.has(mint)) {
      return;
    }
    this.screening.add(mint);
    try {
      const screened = await this.screens.run(() => this.preparePump(event));
      if (!screened || this.queuedMints.has(mint)) {
        return;
      }
      if (!this.beginPosition(mint)) {
        this.queuePassedBuy({ kind: 'pump', mint, at: Date.now(), screened });
        return;
      }
      try {
        await this.finishPump(screened);
      } catch (error) {
        logger.error({ mint, error }, 'Failed to buy pump token');
      } finally {
        this.endPosition(mint);
      }
    } finally {
      this.screening.delete(mint);
    }
  }

  private async preparePump(event: PumpCreateEvent) {
    const mint = event.mint.toBase58();
    if (this.skipRejected(mint)) {
      return null;
    }
    if (this.config.useSnipeList && !this.snipeListCache?.isInList(mint)) {
      logger.debug({ mint }, 'Skipping pump buy because token is not in a snipe list');
      return null;
    }
    if (this.positions.get(mint)) {
      return null;
    }
    if (this.config.autoBuyDelay > 0) {
      await sleep(this.config.autoBuyDelay);
    }
    return this.pumpTrader.screenCreate(event);
  }

  public async buyPumpSwap(event: CreatePoolEvent) {
    const hinted = event.baseMint.toBase58();
    const hintedQuote = event.quoteMint.toBase58();
    if (isQuoteAssetMint(hinted) && isQuoteAssetMint(hintedQuote)) {
      return;
    }
    if (this.skipRejected(hinted) || this.skipRejected(hintedQuote)) {
      return;
    }
    const screened = await this.screens.run(() => this.prepareSwap(event));
    if (!screened) {
      return;
    }
    const mint = screened.position.mint.toBase58();
    if (isQuoteAssetMint(mint) || this.skipRejected(mint) || this.positions.get(mint) || this.queuedMints.has(mint)) {
      return;
    }
    if (!this.beginPosition(mint)) {
      this.queuePassedBuy({ kind: 'swap', mint, at: Date.now(), screened });
      return;
    }
    try {
      await this.finishSwap(screened);
    } catch (error) {
      logger.error({ mint, error }, 'Failed to buy PumpSwap token');
    } finally {
      this.endPosition(mint);
    }
  }

  private async prepareSwap(event: CreatePoolEvent) {
    if (
      this.config.useSnipeList &&
      !this.snipeListCache?.isInList(event.baseMint.toBase58()) &&
      !this.snipeListCache?.isInList(event.quoteMint.toBase58())
    ) {
      logger.debug(
        { baseMint: event.baseMint.toBase58(), quoteMint: event.quoteMint.toBase58() },
        'Skipping PumpSwap buy because token is not in a snipe list',
      );
      return null;
    }
    if (this.config.autoBuyDelay > 0) {
      await sleep(this.config.autoBuyDelay);
    }
    return this.pumpTrader.screenPool(event);
  }

  private async finishPump(screened: NonNullable<Awaited<ReturnType<PumpTrader['screenCreate']>>>) {
    const result = await this.pumpTrader.commitCreate(screened);
    if (!result) {
      return;
    }
    if (this.positionMonitor && this.config.autoSell) {
      await this.positionMonitor.onBuy({
        mint: screened.event.mint,
        tokenProgram: result.position.baseTokenProgram,
        tokens: result.tokensOut,
        solIn: result.solIn ?? BigInt(this.config.quoteAmount.raw.toString()),
        pump: result.position,
      });
    }
  }

  private async finishSwap(screened: NonNullable<Awaited<ReturnType<PumpTrader['screenPool']>>>) {
    const result = await this.pumpTrader.commitPool(screened);
    if (!result) {
      return;
    }
    if (this.positionMonitor && this.config.autoSell) {
      const tokenProgram = result.position.tokenIsBase ? result.position.baseTokenProgram : result.position.quoteTokenProgram;
      await this.positionMonitor.onBuy({
        mint: result.position.mint,
        tokenProgram,
        tokens: result.tokensOut,
        solIn: result.solIn ?? BigInt(this.config.quoteAmount.raw.toString()),
        swap: result.position,
      });
    }
  }

  private queuePassedBuy(item: (typeof this.slotQueue)[number]) {
    if (this.config.slotRetryMaxAgeMs <= 0) {
      logger.info({ mint: item.mint }, `Skipping ${item.mint}: one token at a time is on and retries are off`);
      return;
    }
    this.slotQueue = enqueueRetry(this.slotQueue, item);
    this.queuedMints.add(item.mint);
    this.pumpTrader.stats.skip('one token at a time');
    logger.info(
      { mint: item.mint, holding: this.slot.holding },
      `Skipping ${item.mint}: one token at a time is on. It will be retried if the slot frees while the coin is still fresh.`,
    );
  }

  private async drainSlotQueue() {
    if (this.drainingSlot) {
      return;
    }
    this.drainingSlot = true;
    try {
      for (;;) {
        const now = Date.now();
        const { next, rest, expired } = nextRetry(this.slotQueue, now, this.config.slotRetryMaxAgeMs);
        for (const row of expired) {
          this.queuedMints.delete(row.mint);
          logger.info({ mint: row.mint }, `Skipping ${row.mint}: the one-token slot freed after the retry window`);
        }
        if (!next) {
          this.slotQueue = rest;
          return;
        }
        if (!this.slotFree(next.mint)) {
          this.slotQueue = [next, ...rest];
          return;
        }
        this.slotQueue = rest;
        this.queuedMints.delete(next.mint);
        if (!this.beginPosition(next.mint)) {
          this.slotQueue = enqueueRetry(this.slotQueue, next);
          this.queuedMints.add(next.mint);
          return;
        }
        try {
          if (next.kind === 'pump') {
            await this.finishPump(next.screened);
          } else {
            await this.finishSwap(next.screened);
          }
        } catch (error) {
          logger.error({ mint: next.mint, error }, 'Failed to buy a queued token');
        } finally {
          this.endPosition(next.mint);
        }
      }
    } finally {
      this.drainingSlot = false;
    }
  }

  private skipRejected(mint: string): boolean {
    const prior = this.pumpTrader.rejection(mint);
    if (!prior) {
      return false;
    }
    logger.info({ mint }, `Skipping ${mint}: rejected earlier this session (${prior})`);
    return true;
  }

  private slotFree(mint: string): boolean {
    if (isQuoteAssetMint(mint)) {
      return false;
    }
    return this.slot.slotFree(mint);
  }

  private beginPosition(mint: string): boolean {
    if (isQuoteAssetMint(mint)) {
      return false;
    }
    return this.slot.beginPosition(mint);
  }

  private endPosition(mint: string) {
    this.slot.endPosition(mint);
    if (!this.drainingSlot) {
      void this.drainSlotQueue();
    }
  }

  private async closeEmptyTokenAccount(account: PublicKey, tokenProgramId: PublicKey) {
    try {
      const latestBlockhash = await this.connection.getLatestBlockhash(this.connection.commitment);
      const message = new TransactionMessage({
        payerKey: this.config.wallet.publicKey,
        recentBlockhash: latestBlockhash.blockhash,
        instructions: [
          ...(this.isWarp || this.isJito
            ? []
            : [
                ComputeBudgetProgram.setComputeUnitPrice({ microLamports: this.config.unitPrice }),
                ComputeBudgetProgram.setComputeUnitLimit({ units: this.config.unitLimit }),
              ]),
          createCloseAccountInstruction(account, this.config.wallet.publicKey, this.config.wallet.publicKey, [], tokenProgramId),
        ],
      }).compileToV0Message();
      const transaction = new VersionedTransaction(message);
      transaction.sign([this.config.wallet]);
      const result = await this.txExecutor.executeAndConfirm(transaction, this.config.wallet, latestBlockhash);
      logger.info({ signature: result.signature, confirmed: result.confirmed }, 'Closed empty token account');
    } catch (error) {
      logger.debug({ error }, 'Failed to close empty token account');
    }
  }
}
