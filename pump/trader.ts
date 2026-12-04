import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import { getAssociatedTokenAddressSync, MintLayout, NATIVE_MINT, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { logger } from '../helpers/logger';
import { sleep } from '../helpers/promises';
import { watchAccountUntil } from '../helpers/price-watch';
import { TransactionExecutor } from '../transactions';
import { buyFailureShouldStop, sellErrorFingerprint, sellFailureClass, sellRetryExhausted } from '../transactions/tx-error';
import {
  BONDING_CURVE_CREATOR_FEE_BPS,
  BONDING_CURVE_PROTOCOL_FEE_BPS,
  DEFAULT_INITIAL_REAL_TOKEN_RESERVES,
  isSolQuoteMint,
  orientSolPair,
  PUMPSWAP_CREATOR_FEE_BPS,
  PUMPSWAP_LP_FEE_BPS,
  PUMPSWAP_PROTOCOL_FEE_BPS,
} from './constants';
import { CreatePoolEvent, PumpCreateEvent } from './events';
import { fillFromTransaction } from './fill';
import { evaluatePumpFilters, PumpFilterConfig } from './filters';
import {
  closeBaseAtaIx,
  createBaseAtaIx,
  pumpBuyExactQuoteIx,
  pumpSellIx,
  pumpSwapBuyIx,
  pumpSwapSellIx,
  wrapSolIxs,
} from './instructions';
import { decodeBondingCurve, decodePumpAmmGlobal, decodePumpGlobal, decodePumpSwapPool, PumpGlobalAccount } from './layout';
import { tokenAccountAmount } from './static-accounts';
import { isTokenProgram, readMintFlags } from './mint-flags';
import { bondingCurvePda, canonicalPumpPoolPda, pumpAmmGlobalConfigPda, pumpGlobalPda, pumpPoolAuthorityPda } from './pda';
import { PositionBook, PumpPosition, PumpSwapPosition } from './positions';
import {
  applySlippage,
  bondingCurveQuoteAdded,
  curveProgressPercent,
  executablePumpBuyValue,
  executablePumpSwapBuyValue,
  higherFee,
  lamportsToSol,
  marketCapLamports,
  maxPayableSellAmount,
  quoteBondingCurveBuy,
  quoteBondingCurveSell,
  quotePumpSwapBuy,
  quotePumpSwapSell,
  pumpSwapQuoteAdded,
  sellSlippageForAttempt,
} from './quotes';
import { QualityConfig, checkTokenQuality } from './quality';
import { DryRunBalances } from './dry-run-balance';
import { formatTokenPrice, entryMomentumReason, scaledTokenPrice } from './entry-check';
import { ReentryBook } from './reentry';
import { SellAccountCache } from './sell-accounts';
import { SessionStats } from './session-stats';
import { BlockhashCache } from '../helpers/blockhash-cache';
import { bundleBuyThenSell, dryRunSellableTokens, pumpFundingInstructions, pumpSwapFundingInstructions } from './round-trip';
import { SessionRejects } from './reject-cache';
import { BundleConfig, bundleReject } from './bundle';
import { CreatorHistory, DevHistoryConfig, classifyOutcomes, creatorReject, devSoldReason } from './creator-history';
import { FlowPoint, MomentumConfig, isSoftSkip, momentumBlockers, momentumEnabled } from './momentum';
import { PoolGuardConfig, poolGuardEnabled, poolGuardReason } from './pool-guard';
import { cappedSellQuote, sellCoversCost, shouldAbandonPosition, transactionCostLamports } from './sell-guard';
import { BuyerTracker, CreatorBlacklist } from './tracking';
import { chooseSellRoute, executeJupiterSell, JupiterConfig, jupiterFallbackAfterFailure, jupiterQuote } from './jupiter';

export interface PumpTradeConfig {
  wallet: Keypair;
  quoteLamports: bigint;
  buySlippage: number;
  sellSlippage: number;
  sellSlippageStep: number;
  maxBuyRetries: number;
  maxSellRetries: number;
  retryBackoffMs: number;
  unitLimit: number;
  unitPrice: number;
  takeProfit: number;
  stopLoss: number;
  priceCheckInterval: number;
  priceCheckDuration: number;
  priceCheckWebsocket: boolean;
  dryRun: boolean;
  closeEmptyTokenAccounts: boolean;
  autoSellDelay: number;
  buyerWaitMs: number;
  filters: PumpFilterConfig;
  checkRenounced: boolean;
  checkFreezable: boolean;
  checkMutable: boolean;
  quality: QualityConfig;
  staticGlobal: PumpGlobalAccount | null;
  minSellOutFeeMultiple: number;
  maxDustSells: number;
  maxSellFeesLamports: bigint;
  minSolReserveLamports: bigint;
  entryConfirmDelayMs: number;
  entryMaxDropPct: number;
  entryMaxRisePct: number;
  reentryCooldownMs: number;
  sellUnitPrice: number;
  jupiter?: JupiterConfig;
  momentum?: MomentumConfig;
  bundle?: BundleConfig;
  dev?: DevHistoryConfig;
  pool?: PoolGuardConfig;
}

interface BuiltTransaction {
  transaction: VersionedTransaction;
  blockhash: { blockhash: string; lastValidBlockHeight: number };
}

/**
 * Bonding-curve and PumpSwap execution. Raydium stays in Bot; both share the
 * same transaction executor, so default / warp / jito and dry-run apply here.
 */
export class PumpTrader {
  private pumpGlobal: PumpGlobalAccount | null = null;
  private globalFetched = false;
  private pumpGlobalWarned = false;
  private cachedBuybackAta: PublicKey | null = null;
  private readonly sellStats = new Map<string, { dust: number; fees: bigint }>();
  private readonly rejects = new SessionRejects();
  private readonly dryRunBalances = new DryRunBalances();
  private readonly dryRunFunding = new Map<string, (tokens: bigint) => TransactionInstruction[]>();
  private readonly identicalSells = new Map<string, { key: string; count: number }>();
  private readonly reentry = new ReentryBook();
  private readonly sellAccounts = new SellAccountCache();
  private readonly firstSeen = new Map<string, number>();
  private readonly entrySnap = new Map<string, { seenAt: number; firstPrice: string; decisionPrice: string }>();
  private readonly hardReady = new Set<string>();
  private readonly momentumRows = new Map<string, { event: PumpCreateEvent; startedAt: number; points: FlowPoint[]; armed: boolean; logged: boolean }>();
  private readonly poolPeaks = new Map<string, { peak: bigint; sawLp: boolean }>();
  private readonly creators: CreatorHistory;
  private momentumTimer?: NodeJS.Timeout;
  private momentumBusy = false;
  private readonly momentumInflight = new Set<string>();
  private momentumBuy?: (event: PumpCreateEvent) => Promise<void>;
  private momentumCanBuy?: (mint: string) => boolean;
  private blockhashes?: BlockhashCache;
  readonly stats = new SessionStats();

  constructor(
    private readonly connection: Connection,
    private readonly txExecutor: TransactionExecutor,
    private readonly config: PumpTradeConfig,
    private readonly positions: PositionBook,
    private readonly buyers: BuyerTracker,
    private readonly blacklist: CreatorBlacklist,
  ) {
    this.creators = new CreatorHistory(config.dev?.file || 'data/creator-history.json');
  }

  async screenCreate(event: PumpCreateEvent): Promise<{
    event: PumpCreateEvent;
    tokenProgram: PublicKey;
    initialReal: bigint;
    protocolFeeBps: bigint;
    creatorFeeBps: bigint;
    expected: bigint;
    recipient: PublicKey;
    creator: PublicKey;
  } | null> {
    const mint = event.mint.toBase58();
    if (!this.firstSeen.has(mint)) {
      this.firstSeen.set(mint, Date.now());
    }
    if (this.skipRejected(mint) || this.blockReentry(mint)) {
      return null;
    }
    if (!isSolQuoteMint(event.quoteMint)) {
      logger.debug(
        { mint, quoteMint: event.quoteMint.toBase58() },
        'Skipping pump create because the quote mint is not SOL. The coin exists, but it is paired with another asset.',
      );
      return null;
    }
    if (this.config.filters.skipMayhem && event.isMayhemMode) {
      const message =
        'Skipping pump buy: mayhem mode is enabled on this coin and PUMP_SKIP_MAYHEM=true. Set PUMP_SKIP_MAYHEM=false to buy mayhem-mode coins.';
      this.rememberReject(mint, message);
      this.momentumRows.delete(mint);
      logger.info({ mint }, message);
      return null;
    }
    if (this.blacklist.has(event.creator.toBase58())) {
      const message = 'Pump -> creator is blacklisted';
      this.rememberReject(mint, message);
      this.momentumRows.delete(mint);
      logger.info({ mint }, message);
      return null;
    }

    const tokenProgram = await this.resolveTokenProgram(event.mint, event.tokenProgram);
    if (!tokenProgram) {
      logger.debug({ mint }, 'Skipping pump create because the token program is not SPL Token or Token-2022');
      return null;
    }

    if (!this.hardReady.has(mint) && this.config.buyerWaitMs > 0 && this.config.filters.minUniqueBuyers > 0) {
      const deadline = Date.now() + this.config.buyerWaitMs;
      while (this.buyers.count(mint) < this.config.filters.minUniqueBuyers && Date.now() < deadline) {
        await sleep(200);
      }
    }
    if (!this.hardReady.has(mint) && this.config.quality.enabled && this.config.quality.waitMs > 0) {
      await sleep(this.config.quality.waitMs);
    }

    const curvePk = bondingCurvePda(event.mint);
    const creatorAta = getAssociatedTokenAddressSync(event.mint, event.creator, true, tokenProgram);
    const [curveInfo, mintInfo, creatorInfo] = await this.connection.getMultipleAccountsInfo(
      [curvePk, event.mint, creatorAta],
      this.connection.commitment,
    );
    const curve = curveInfo ? decodeBondingCurve(Buffer.from(curveInfo.data)) : null;
    if (!curve) {
      logger.debug({ mint }, 'Skipping pump create because the bonding curve account is missing');
      return null;
    }

    const global = await this.loadPumpGlobal();
    const initialReal =
      event.realTokenReserves > 0n
        ? event.realTokenReserves
        : (global?.initialRealTokenReserves ?? DEFAULT_INITIAL_REAL_TOKEN_RESERVES);
    const creatorTokens = tokenAccountAmount(creatorInfo?.data);
    const devBuyLamports = curve.virtualTokenReserves > 0n ? (creatorTokens * curve.virtualQuoteReserves) / curve.virtualTokenReserves : 0n;
    const creatorHoldPercent = curve.tokenTotalSupply > 0n ? Number((creatorTokens * 10_000n) / curve.tokenTotalSupply) / 100 : 0;
    this.buyers.noteDevBuy(mint, creatorHoldPercent);

    const progressPercent = curveProgressPercent(initialReal, curve.realTokenReserves, curve.complete);
    const decision = evaluatePumpFilters(this.config.filters, {
      creator: event.creator,
      quoteMint: curve.quoteMint,
      mayhem: curve.isMayhemMode,
      complete: curve.complete,
      progressPercent,
      marketCapLamports: marketCapLamports(curve.virtualQuoteReserves, curve.virtualTokenReserves, curve.tokenTotalSupply),
      devBuyLamports,
      creatorHoldPercent,
      uniqueBuyers: this.buyers.count(mint),
      realQuoteLamports: curve.realQuoteReserves,
      blacklisted: this.blacklist.has(event.creator.toBase58()),
    });
    if (!decision.ok) {
      const message = decision.message ?? 'filtered';
      if (this.deferSoft(event, message, progressPercent, curve.realQuoteReserves)) {
        return null;
      }
      this.rememberReject(mint, message);
      this.momentumRows.delete(mint);
      logger.info({ mint }, message);
      return null;
    }

    const qualityReason = await checkTokenQuality(this.connection, event.mint, this.config.quality, this.buyers, {
      creator: event.creator.toBase58(),
      devBuyPct: creatorHoldPercent,
      realSol: Number(curve.realQuoteReserves) / 1_000_000_000,
      supply: curve.tokenTotalSupply,
      excludeAccounts: [getAssociatedTokenAddressSync(event.mint, curvePk, true, tokenProgram).toBase58()],
      activityAccount: curvePk,
      mintData: mintInfo ? Buffer.from(mintInfo.data) : undefined,
    });
    if (qualityReason) {
      if (this.deferSoft(event, qualityReason, progressPercent, curve.realQuoteReserves)) {
        return null;
      }
      this.rememberReject(mint, qualityReason);
      this.momentumRows.delete(mint);
      logger.info({ mint }, `Skipping ${mint}: ${qualityReason}`);
      return null;
    }
    this.hardReady.add(mint);
    const blocked = this.hardCreatorBlock(mint, event.creator.toBase58(), creatorTokens, curve.realQuoteReserves);
    if (blocked) {
      this.rememberReject(mint, blocked);
      this.momentumRows.delete(mint);
      logger.info({ mint }, `Skipping ${mint}: ${blocked}`);
      return null;
    }
    if (!this.momentumReady(event, progressPercent, curve.realQuoteReserves)) {
      return null;
    }

    if (!(await this.mintAllowed(event.mint, mintInfo ? Buffer.from(mintInfo.data) : undefined))) {
      return null;
    }

    const protocolFeeBps = this.saneBps(global?.feeBasisPoints ?? 0n, BONDING_CURVE_PROTOCOL_FEE_BPS);
    const creatorFeeBps = this.saneBps(
      higherFee(curve.creatorFeeBps, global?.creatorFeeBasisPoints ?? 0n),
      BONDING_CURVE_CREATOR_FEE_BPS,
    );
    const expected = quoteBondingCurveBuy(
      this.config.quoteLamports,
      curve.virtualTokenReserves,
      curve.virtualQuoteReserves,
      protocolFeeBps,
      creatorFeeBps,
    );
    if (expected <= 0n) {
      logger.info({ mint }, 'Skipping pump buy because the quoted token output is zero');
      return null;
    }

    const recipient = this.pickRecipient(global?.buybackFeeRecipients ?? []);
    if (!recipient) {
      logger.error({ mint }, 'Pump Global has no buyback fee recipient. Buy was not sent.');
      return null;
    }

    return {
      event,
      tokenProgram,
      initialReal,
      protocolFeeBps,
      creatorFeeBps,
      expected,
      recipient,
      creator: curve.creator,
    };
  }

  async commitCreate(screened: {
    event: PumpCreateEvent;
    tokenProgram: PublicKey;
    initialReal: bigint;
    protocolFeeBps: bigint;
    creatorFeeBps: bigint;
    expected: bigint;
    recipient: PublicKey;
    creator: PublicKey;
  }): Promise<{ tokensOut: bigint; solIn?: bigint; position: PumpPosition } | null> {
    const { event, tokenProgram, initialReal, protocolFeeBps, creatorFeeBps, expected, recipient } = screened;
    const mint = event.mint.toBase58();
    this.momentumRows.delete(mint);
    const balance = BigInt(await this.connection.getBalance(this.config.wallet.publicKey));
    const needed = this.config.quoteLamports + 6_000_000n + this.config.minSolReserveLamports;
    if (balance < needed) {
      logger.error(
        { mint, balance: balance.toString(), needed: needed.toString() },
        'Not enough SOL for the pump buy, rent, and the MIN_SOL_RESERVE kept for later sells. Buy was not sent.',
      );
      return null;
    }
    if (!(await this.confirmPumpEntry(event.mint))) {
      return null;
    }
    this.sellStats.delete(mint);
    this.identicalSells.delete(mint);
    const position: PumpPosition = {
      venue: 'pump',
      mint: event.mint,
      bondingCurve: bondingCurvePda(event.mint),
      quoteMint: NATIVE_MINT,
      baseTokenProgram: tokenProgram,
      creator: screened.creator,
      initialRealTokenReserves: initialReal,
    };
    this.positions.set(position);

    const attempt = await this.execute(mint, 'buy', async (slippage) => {
      const fresh = await this.readCurve(event.mint);
      const quoted = fresh
        ? quoteBondingCurveBuy(this.config.quoteLamports, fresh.virtualTokenReserves, fresh.virtualQuoteReserves, protocolFeeBps, creatorFeeBps)
        : expected;
      const minOut = applySlippage(quoted > 0n ? quoted : expected, slippage);
      logger.debug({ mint }, `Pump buy quote ${quoted.toString()} min ${minOut.toString()}`);
      return this.compile([
        ...this.priorityFeeIxs(),
        createBaseAtaIx(this.config.wallet.publicKey, event.mint, this.config.wallet.publicKey, tokenProgram),
        pumpBuyExactQuoteIx({
          user: this.config.wallet.publicKey,
          mint: event.mint,
          baseTokenProgram: tokenProgram,
          spendableQuoteIn: this.config.quoteLamports,
          minTokensOut: minOut,
          buybackFeeRecipient: recipient,
        }),
      ]);
    });

    if (!attempt.ok) {
      const landed = await this.tokenBalance(event.mint, this.config.wallet.publicKey, tokenProgram);
      if (landed <= 0n) {
        this.positions.delete(mint);
        return null;
      }
      logger.warn({ mint, tokens: landed.toString() }, 'Buy confirmation failed but the tokens arrived. The position stays open.');
      return { tokensOut: landed, position };
    }

    const filled = await this.fillFromSignature(attempt.signature, event.mint);
    const quoted = filled?.tokens ?? expected;
    const tokensOut = this.config.dryRun ? dryRunSellableTokens(quoted) : quoted;
    if (this.config.dryRun) {
      this.rememberPumpFunding(mint, event.mint, tokenProgram, recipient, tokensOut, quoted, protocolFeeBps, creatorFeeBps);
    }
    logger.info(
      {
        mint,
        creator: event.creator.toBase58(),
        tokensOut: tokensOut.toString(),
        ...this.entryFields(mint),
      },
      'Pump buy transaction confirmed',
    );
    this.rememberSellAccounts(
      mint,
      pumpSellIx({
        user: this.config.wallet.publicKey,
        mint: event.mint,
        baseTokenProgram: tokenProgram,
        amount: 1n,
        minQuoteOut: 0n,
        buybackFeeRecipient: recipient,
      }),
    );
    return { tokensOut, solIn: filled?.solIn, position };
  }

  async screenPool(event: CreatePoolEvent): Promise<{
    position: PumpSwapPosition;
    feeBps: bigint;
    expected: bigint;
    buybackAta: PublicKey;
  } | null> {
    const oriented = orientSolPair(event.baseMint, event.quoteMint);
    if (!oriented) {
      logger.debug(
        { baseMint: event.baseMint.toBase58(), quoteMint: event.quoteMint.toBase58() },
        'Skipping PumpSwap pool because neither mint is SOL',
      );
      return null;
    }
    const mint = oriented.tokenMint.toBase58();
    if (!this.firstSeen.has(mint)) {
      this.firstSeen.set(mint, Date.now());
    }
    if (this.skipRejected(mint) || this.blockReentry(mint)) {
      return null;
    }
    if (!oriented.tokenIsBase) {
      logger.debug(
        { mint, baseMint: event.baseMint.toBase58(), quoteMint: event.quoteMint.toBase58() },
        'PumpSwap pool has SOL on the base side. The token mint above is the quote.',
      );
    }

    const canonical = canonicalPumpPoolPda(oriented.tokenMint);
    const graduation =
      event.creator.equals(pumpPoolAuthorityPda(oriented.tokenMint)) || event.pool.equals(canonical);
    if (!event.pool.equals(canonical) && !graduation) {
      logger.debug({ mint }, 'Skipping PumpSwap pool that is not a pump.fun graduation');
      return null;
    }
    if (this.config.filters.skipMayhem && event.isMayhemMode) {
      const message =
        'Skipping PumpSwap pool: mayhem mode is enabled and PUMP_SKIP_MAYHEM=true. Set PUMP_SKIP_MAYHEM=false to buy these.';
      this.rememberReject(mint, message);
      logger.info({ mint }, message);
      return null;
    }
    if (this.blacklist.has(event.coinCreator.toBase58()) || this.blacklist.has(event.creator.toBase58())) {
      logger.info({ mint }, `Skipping ${mint}: creator is blacklisted`);
      return null;
    }
    if (this.config.quality.enabled && this.config.quality.waitMs > 0) {
      await sleep(this.config.quality.waitMs);
    }

    const [poolInfo, prefetchedMint] = await this.connection.getMultipleAccountsInfo(
      [event.pool, oriented.tokenMint],
      this.connection.commitment,
    );
    const pool = poolInfo ? decodePumpSwapPool(Buffer.from(poolInfo.data)) : null;
    if (!pool) {
      logger.debug({ mint }, 'Skipping PumpSwap pool because the account could not be decoded');
      return null;
    }

    const poolOrient = orientSolPair(pool.baseMint, pool.quoteMint);
    if (!poolOrient) {
      logger.debug(
        { mint, baseMint: pool.baseMint.toBase58(), quoteMint: pool.quoteMint.toBase58() },
        'Skipping PumpSwap pool because the pool account is not a SOL pair',
      );
      return null;
    }
    const tokenMint = poolOrient.tokenMint;
    const tokenProgram =
      prefetchedMint && isTokenProgram(prefetchedMint.owner)
        ? prefetchedMint.owner
        : await this.resolveTokenProgram(tokenMint, TOKEN_PROGRAM_ID);
    if (!tokenProgram) {
      return null;
    }

    const [baseInfo, quoteInfo] = await this.connection.getMultipleAccountsInfo(
      [pool.poolBaseTokenAccount, pool.poolQuoteTokenAccount],
      this.connection.commitment,
    );
    const virtualQuote = pool.virtualQuoteReserves > 0n ? pool.virtualQuoteReserves : 0n;
    const reserves = {
      base: tokenAccountAmount(baseInfo?.data),
      quote: tokenAccountAmount(quoteInfo?.data) + virtualQuote,
    };
    const realSolLamports = poolOrient.tokenIsBase ? reserves.quote - virtualQuote : reserves.base;
    const poolReason = await this.observePoolGuard(
      tokenMint.toBase58(),
      event.pool,
      pool.lpSupply,
      poolOrient.tokenIsBase,
      realSolLamports > 0n ? realSolLamports : 0n,
    );
    if (poolReason) {
      logger.info({ mint: tokenMint.toBase58() }, `Skipping ${tokenMint.toBase58()}: ${poolReason}`);
      return null;
    }
    const devBuyPct = await this.peakCreatorHoldPercent(tokenMint, tokenProgram);
    const qualityReason = await checkTokenQuality(this.connection, tokenMint, this.config.quality, this.buyers, {
      creator: event.coinCreator.toBase58(),
      devBuyPct,
      realSol: Number(realSolLamports > 0n ? realSolLamports : 0n) / 1_000_000_000,
      supply: 0n,
      excludeAccounts: [pool.poolBaseTokenAccount.toBase58(), pool.poolQuoteTokenAccount.toBase58()],
      activityAccount: bondingCurvePda(tokenMint),
      mintData: prefetchedMint ? Buffer.from(prefetchedMint.data) : undefined,
    });
    if (qualityReason) {
      this.rememberReject(tokenMint.toBase58(), qualityReason);
      logger.info({ mint: tokenMint.toBase58() }, `Skipping ${tokenMint.toBase58()}: ${qualityReason}`);
      return null;
    }
    if (!(await this.mintAllowed(tokenMint, prefetchedMint ? Buffer.from(prefetchedMint.data) : undefined))) {
      return null;
    }
    const feeBps = PUMPSWAP_LP_FEE_BPS + PUMPSWAP_PROTOCOL_FEE_BPS + higherFee(pool.creatorFeeBps, PUMPSWAP_CREATOR_FEE_BPS);
    const expected = poolOrient.tokenIsBase
      ? quotePumpSwapBuy(this.config.quoteLamports, reserves.base, reserves.quote, feeBps)
      : quotePumpSwapSell(this.config.quoteLamports, reserves.base, reserves.quote, feeBps);
    if (expected <= 0n) {
      logger.info({ mint: tokenMint.toBase58() }, 'Skipping PumpSwap buy because the quoted token output is zero');
      return null;
    }

    const buybackAta = await this.pumpSwapBuybackAta();
    if (!buybackAta) {
      logger.error({ mint }, 'No existing PumpSwap buyback WSOL account. Buy was not sent.');
      return null;
    }

    const position: PumpSwapPosition = {
      venue: 'pumpswap',
      mint: tokenMint,
      pool: event.pool,
      baseMint: pool.baseMint,
      quoteMint: pool.quoteMint,
      poolBaseTokenAccount: pool.poolBaseTokenAccount,
      poolQuoteTokenAccount: pool.poolQuoteTokenAccount,
      baseTokenProgram: poolOrient.tokenIsBase ? tokenProgram : TOKEN_PROGRAM_ID,
      quoteTokenProgram: poolOrient.tokenIsBase ? TOKEN_PROGRAM_ID : tokenProgram,
      coinCreator: pool.coinCreator,
      creatorFeeBps: pool.creatorFeeBps,
      virtualQuoteReserves: pool.virtualQuoteReserves > 0n ? pool.virtualQuoteReserves : 0n,
      tokenIsBase: poolOrient.tokenIsBase,
    };
    return { position, feeBps, expected, buybackAta };
  }

  async commitPool(screened: {
    position: PumpSwapPosition;
    feeBps: bigint;
    expected: bigint;
    buybackAta: PublicKey;
  }): Promise<{ tokensOut: bigint; solIn?: bigint; position: PumpSwapPosition } | null> {
    const { position, feeBps, expected, buybackAta } = screened;
    const mint = position.mint.toBase58();
    const balance = BigInt(await this.connection.getBalance(this.config.wallet.publicKey));
    const needed = this.config.quoteLamports + 6_000_000n + this.config.minSolReserveLamports;
    if (balance < needed) {
      logger.error(
        { mint, balance: balance.toString(), needed: needed.toString() },
        'Not enough SOL for the PumpSwap buy, rent, and the MIN_SOL_RESERVE kept for later sells. Buy was not sent.',
      );
      return null;
    }
    if (!(await this.confirmPoolEntry(position))) {
      return null;
    }
    this.sellStats.delete(mint);
    this.identicalSells.delete(mint);
    this.positions.set(position);
    const tokenProgram = position.tokenIsBase ? position.baseTokenProgram : position.quoteTokenProgram;
    const attempt = await this.execute(mint, 'buy', async (slippage) => {
      const live = await this.poolReserves(
        position.poolBaseTokenAccount,
        position.poolQuoteTokenAccount,
        position.virtualQuoteReserves,
      );
      const quoted = live
        ? position.tokenIsBase
          ? quotePumpSwapBuy(this.config.quoteLamports, live.base, live.quote, feeBps)
          : quotePumpSwapSell(this.config.quoteLamports, live.base, live.quote, feeBps)
        : expected;
      const minOut = applySlippage(quoted > 0n ? quoted : expected, slippage);
      const trade = position.tokenIsBase
        ? pumpSwapBuyIx({
            user: this.config.wallet.publicKey,
            pool: position.pool,
            baseMint: position.baseMint,
            quoteMint: position.quoteMint,
            poolBase: position.poolBaseTokenAccount,
            poolQuote: position.poolQuoteTokenAccount,
            baseTokenProgram: position.baseTokenProgram,
            quoteTokenProgram: position.quoteTokenProgram,
            spendableQuoteIn: this.config.quoteLamports,
            minBaseOut: minOut,
            buybackQuoteAta: buybackAta,
          })
        : pumpSwapSellIx({
            user: this.config.wallet.publicKey,
            pool: position.pool,
            baseMint: position.baseMint,
            quoteMint: position.quoteMint,
            poolBase: position.poolBaseTokenAccount,
            poolQuote: position.poolQuoteTokenAccount,
            baseTokenProgram: position.baseTokenProgram,
            quoteTokenProgram: position.quoteTokenProgram,
            baseAmountIn: this.config.quoteLamports,
            minQuoteOut: minOut,
            buybackQuoteAta: buybackAta,
          });
      return this.compile([
        ...this.priorityFeeIxs(),
        createBaseAtaIx(this.config.wallet.publicKey, position.mint, this.config.wallet.publicKey, tokenProgram),
        ...wrapSolIxs(this.config.wallet.publicKey, this.config.quoteLamports),
        trade,
        closeBaseAtaIx(NATIVE_MINT, this.config.wallet.publicKey, TOKEN_PROGRAM_ID),
      ]);
    });

    if (!attempt.ok) {
      const landed = await this.tokenBalance(position.mint, this.config.wallet.publicKey, tokenProgram);
      if (landed <= 0n) {
        this.positions.delete(mint);
        return null;
      }
      logger.warn({ mint, tokens: landed.toString() }, 'PumpSwap confirmation failed but the tokens arrived. The position stays open.');
      return { tokensOut: landed, position };
    }
    const filled = await this.fillFromSignature(attempt.signature, position.mint);
    const quoted = filled?.tokens ?? expected;
    const tokensOut = this.config.dryRun ? dryRunSellableTokens(quoted) : quoted;
    if (this.config.dryRun) {
      this.rememberPumpSwapFunding(mint, position, buybackAta, tokensOut, quoted);
    }
    logger.info({ mint, tokensOut: tokensOut.toString(), ...this.entryFields(mint) }, 'PumpSwap buy transaction confirmed');
    const tokenIsBase = position.tokenIsBase;
    this.rememberSellAccounts(
      mint,
      tokenIsBase
        ? pumpSwapSellIx({
            user: this.config.wallet.publicKey,
            pool: position.pool,
            baseMint: position.baseMint,
            quoteMint: position.quoteMint,
            poolBase: position.poolBaseTokenAccount,
            poolQuote: position.poolQuoteTokenAccount,
            baseTokenProgram: position.baseTokenProgram,
            quoteTokenProgram: position.quoteTokenProgram,
            baseAmountIn: 1n,
            minQuoteOut: 0n,
            buybackQuoteAta: buybackAta,
          })
        : pumpSwapBuyIx({
            user: this.config.wallet.publicKey,
            pool: position.pool,
            baseMint: position.baseMint,
            quoteMint: position.quoteMint,
            poolBase: position.poolBaseTokenAccount,
            poolQuote: position.poolQuoteTokenAccount,
            baseTokenProgram: position.baseTokenProgram,
            quoteTokenProgram: position.quoteTokenProgram,
            spendableQuoteIn: 1n,
            minBaseOut: 0n,
            buybackQuoteAta: buybackAta,
          }),
    );
    return { tokensOut, solIn: filled?.solIn, position };
  }

  async sellPump(position: PumpPosition, amount: bigint, options?: { skipWatch?: boolean }): Promise<boolean | 'dust' | 'partial' | 'abandoned' | 'stuck' | 'unsimulatable'> {
    if (amount <= 0n) {
      return false;
    }
    const curveNow = await this.readCurve(position.mint);
    if (curveNow?.complete) {
      logger.info({ mint: position.mint.toBase58() }, 'Bonding curve is complete. Trying the canonical PumpSwap pool.');
      const migrated = await this.positionFromCanonicalPool(position);
      if (!migrated) {
        return false;
      }
      return this.sellPumpSwap(migrated, amount, options);
    }
    if (this.config.autoSellDelay > 0 && !options?.skipWatch) {
      await sleep(this.config.autoSellDelay);
    }
    const global = await this.loadPumpGlobal();
    const protocolFeeBps = this.saneBps(global?.feeBasisPoints ?? 0n, BONDING_CURVE_PROTOCOL_FEE_BPS);
    const creatorFeeBps = this.saneBps(
      higherFee(curveNow?.creatorFeeBps ?? 0n, global?.creatorFeeBasisPoints ?? 0n),
      BONDING_CURVE_CREATOR_FEE_BPS,
    );
    const recipient = this.pickRecipient(global?.buybackFeeRecipients ?? []);
    if (!recipient) {
      logger.error({ mint: position.mint.toBase58() }, 'Pump Global has no buyback fee recipient. Sell was not sent.');
      return false;
    }
    if (!options?.skipWatch) {
      await this.holdForExit(position.bondingCurve, async () => {
        const live = await this.readCurve(position.mint);
        if (!live) {
          throw new Error('bonding curve missing');
        }
        const balance = await this.tokenBalance(position.mint, this.config.wallet.publicKey, position.baseTokenProgram);
        const selling = balance > 0n ? balance : amount;
        return cappedSellQuote(
          quoteBondingCurveSell(selling, live.virtualTokenReserves, live.virtualQuoteReserves, protocolFeeBps, creatorFeeBps),
          live.realQuoteReserves,
        );
      });
    }
    const cleared = await this.drainBalance(position.mint, position.baseTokenProgram, async (balance, slippage) => {
      const live = await this.readCurve(position.mint);
      if (!live) {
        return null;
      }
      if (live.complete) {
        return 'migrated';
      }
      const sellableTokens = maxPayableSellAmount(
        live.virtualTokenReserves,
        live.virtualQuoteReserves,
        live.realQuoteReserves,
      );
      const selling = sellableTokens < balance ? sellableTokens : balance;
      const quoted = quoteBondingCurveSell(
        selling,
        live.virtualTokenReserves,
        live.virtualQuoteReserves,
        protocolFeeBps,
        creatorFeeBps,
      );
      const solOut = quoted < live.realQuoteReserves ? quoted : live.realQuoteReserves;
      if (selling <= 0n || !sellCoversCost(solOut, this.sellTxCost(), this.config.minSellOutFeeMultiple)) {
        return this.noteDust(position.mint.toBase58(), solOut);
      }
      if (selling < balance) {
        logger.info(
          {
            mint: position.mint.toBase58(),
            balance: balance.toString(),
            selling: selling.toString(),
            outLamports: solOut.toString(),
            realSol: live.realQuoteReserves.toString(),
          },
          'Selling the most the curve can pay in one SellV3. Another sell waits until the curve holds more SOL.',
        );
      }
      return {
        instructions: [
          pumpSellIx({
            user: this.config.wallet.publicKey,
            mint: position.mint,
            baseTokenProgram: position.baseTokenProgram,
            amount: selling,
            minQuoteOut: applySlippage(solOut, slippage),
            buybackFeeRecipient: recipient,
          }),
        ],
        covered: selling,
        close: selling >= balance,
        stateKey: live.realQuoteReserves.toString(),
        outLamports: solOut,
      };
    });
    if (cleared === 'migrated') {
      const migrated = await this.positionFromCanonicalPool(position);
      if (!migrated) {
        return false;
      }
      const left = await this.tokenBalance(position.mint, this.config.wallet.publicKey, position.baseTokenProgram);
      return this.sellPumpSwap(migrated, left > 0n ? left : amount, { skipWatch: true });
    }
    if (cleared === true || cleared === 'unsimulatable') {
      this.positions.delete(position.mint.toBase58());
    }
    return cleared === true ? true : cleared === false ? false : cleared;
  }

  async sellPumpSwap(position: PumpSwapPosition, amount: bigint, options?: { skipWatch?: boolean }): Promise<boolean | 'dust' | 'partial' | 'abandoned' | 'stuck' | 'unsimulatable'> {
    if (amount <= 0n) {
      return false;
    }
    if (this.config.autoSellDelay > 0 && !options?.skipWatch) {
      await sleep(this.config.autoSellDelay);
    }

    const buybackAta = await this.pumpSwapBuybackAta();
    if (!buybackAta) {
      logger.error({ mint: position.mint.toBase58() }, 'No existing PumpSwap buyback WSOL account. Sell was not sent.');
      return false;
    }
    const feeBps = PUMPSWAP_LP_FEE_BPS + PUMPSWAP_PROTOCOL_FEE_BPS + higherFee(position.creatorFeeBps, PUMPSWAP_CREATOR_FEE_BPS);
    if (!position.tokenIsBase) {
      return this.sellFlippedPumpSwap(position, amount, buybackAta, feeBps, options);
    }

    if (!options?.skipWatch) {
      await this.holdForExit(position.poolQuoteTokenAccount, async () => {
        const reserves = await this.poolReserves(position.poolBaseTokenAccount, position.poolQuoteTokenAccount, position.virtualQuoteReserves);
        if (!reserves) {
          throw new Error('pool reserves missing');
        }
        return cappedSellQuote(quotePumpSwapSell(amount, reserves.base, reserves.quote, feeBps), reserves.realQuote);
      });
    }

    const tokenProgram = position.baseTokenProgram;
    const cleared = await this.drainBalance(position.mint, tokenProgram, async (balance, slippage) => {
      const reserves = await this.poolReserves(
        position.poolBaseTokenAccount,
        position.poolQuoteTokenAccount,
        position.virtualQuoteReserves,
      );
      if (!reserves) {
        return null;
      }
      const quoted = cappedSellQuote(
        quotePumpSwapSell(balance, reserves.base, reserves.quote, feeBps),
        reserves.realQuote,
      );
      if (!sellCoversCost(quoted, this.sellTxCost(), this.config.minSellOutFeeMultiple)) {
        return this.noteDust(position.mint.toBase58(), quoted);
      }
      const sells = [
        createBaseAtaIx(this.config.wallet.publicKey, NATIVE_MINT, this.config.wallet.publicKey, TOKEN_PROGRAM_ID),
        pumpSwapSellIx({
          user: this.config.wallet.publicKey,
          pool: position.pool,
          baseMint: position.baseMint,
          quoteMint: position.quoteMint,
          poolBase: position.poolBaseTokenAccount,
          poolQuote: position.poolQuoteTokenAccount,
          baseTokenProgram: position.baseTokenProgram,
          quoteTokenProgram: position.quoteTokenProgram,
          baseAmountIn: balance,
          minQuoteOut: applySlippage(quoted, slippage),
          buybackQuoteAta: buybackAta,
        }),
        closeBaseAtaIx(NATIVE_MINT, this.config.wallet.publicKey, TOKEN_PROGRAM_ID),
      ];
      return { instructions: sells, covered: balance, close: true, stateKey: `${reserves.realBase}:${reserves.realQuote}`, outLamports: quoted };
    });
    if (cleared === true || cleared === 'unsimulatable') {
      this.positions.delete(position.mint.toBase58());
    }
    return cleared === true ? true : cleared === false || cleared === 'migrated' ? false : cleared;
  }

  /** SOL is the pool base and the token is the quote. Spend the token to receive SOL. */
  private async sellFlippedPumpSwap(
    position: PumpSwapPosition,
    amount: bigint,
    buybackAta: PublicKey,
    feeBps: bigint,
    options?: { skipWatch?: boolean },
  ): Promise<boolean | 'dust' | 'partial' | 'abandoned' | 'stuck' | 'unsimulatable'> {
    if (!options?.skipWatch) {
    await this.holdForExit(position.poolBaseTokenAccount, async () => {
      const reserves = await this.poolReserves(
        position.poolBaseTokenAccount,
        position.poolQuoteTokenAccount,
        position.virtualQuoteReserves,
      );
      if (!reserves) {
        throw new Error('pool reserves missing');
      }
      return cappedSellQuote(quotePumpSwapBuy(amount, reserves.base, reserves.quote, feeBps), reserves.realBase);
    });
    }

    const cleared = await this.drainBalance(position.mint, position.quoteTokenProgram, async (balance, slippage) => {
      const reserves = await this.poolReserves(
        position.poolBaseTokenAccount,
        position.poolQuoteTokenAccount,
        position.virtualQuoteReserves,
      );
      if (!reserves) {
        return null;
      }
      const quoted = cappedSellQuote(
        quotePumpSwapBuy(balance, reserves.base, reserves.quote, feeBps),
        reserves.realBase,
      );
      if (!sellCoversCost(quoted, this.sellTxCost(), this.config.minSellOutFeeMultiple)) {
        return this.noteDust(position.mint.toBase58(), quoted);
      }
      const sells = [
        createBaseAtaIx(this.config.wallet.publicKey, NATIVE_MINT, this.config.wallet.publicKey, TOKEN_PROGRAM_ID),
        pumpSwapBuyIx({
          user: this.config.wallet.publicKey,
          pool: position.pool,
          baseMint: position.baseMint,
          quoteMint: position.quoteMint,
          poolBase: position.poolBaseTokenAccount,
          poolQuote: position.poolQuoteTokenAccount,
          baseTokenProgram: position.baseTokenProgram,
          quoteTokenProgram: position.quoteTokenProgram,
          spendableQuoteIn: balance,
          minBaseOut: applySlippage(quoted, slippage),
          buybackQuoteAta: buybackAta,
        }),
        closeBaseAtaIx(NATIVE_MINT, this.config.wallet.publicKey, TOKEN_PROGRAM_ID),
      ];
      return { instructions: sells, covered: balance, close: true, stateKey: `${reserves.realBase}:${reserves.realQuote}`, outLamports: quoted };
    });
    if (cleared === true || cleared === 'unsimulatable') {
      this.positions.delete(position.mint.toBase58());
    }
    return cleared === true ? true : cleared === false || cleared === 'migrated' ? false : cleared;
  }

  private async positionFromCanonicalPool(position: PumpPosition): Promise<PumpSwapPosition | null> {
    const poolAddress = canonicalPumpPoolPda(position.mint);
    const info = await this.connection.getAccountInfo(poolAddress, this.connection.commitment);
    const pool = info ? decodePumpSwapPool(info.data as Buffer) : null;
    if (!pool) {
      logger.error({ mint: position.mint.toBase58() }, 'Curve is complete and the canonical PumpSwap pool is not available yet');
      return null;
    }
    return {
      venue: 'pumpswap',
      mint: position.mint,
      pool: poolAddress,
      baseMint: pool.baseMint,
      quoteMint: NATIVE_MINT,
      poolBaseTokenAccount: pool.poolBaseTokenAccount,
      poolQuoteTokenAccount: pool.poolQuoteTokenAccount,
      baseTokenProgram: position.baseTokenProgram,
      quoteTokenProgram: TOKEN_PROGRAM_ID,
      coinCreator: pool.coinCreator,
      creatorFeeBps: pool.creatorFeeBps,
      virtualQuoteReserves: pool.virtualQuoteReserves > 0n ? pool.virtualQuoteReserves : 0n,
      tokenIsBase: orientSolPair(pool.baseMint, pool.quoteMint)?.tokenIsBase ?? true,
    };
  }

  private sellTxCost(): bigint {
    return transactionCostLamports(Math.max(this.config.unitLimit, 250_000), this.config.unitPrice);
  }

  private noteDust(mint: string, outLamports: bigint): 'dust' | 'abandoned' {
    const stats = this.sellStats.get(mint) ?? { dust: 0, fees: 0n };
    stats.dust += 1;
    this.sellStats.set(mint, stats);
    if (this.abandonIfCapped(mint, stats)) {
      return 'abandoned';
    }
    logger.info(
      { mint, outLamports: outLamports.toString(), dustSells: stats.dust },
      'Sell skipped. Expected SOL is below the fee multiple of the transaction cost.',
    );
    return 'dust';
  }

  private notePartial(mint: string): 'partial' | 'abandoned' {
    const stats = this.sellStats.get(mint) ?? { dust: 0, fees: 0n };
    stats.dust += 1;
    stats.fees += this.sellTxCost();
    this.sellStats.set(mint, stats);
    if (this.abandonIfCapped(mint, stats)) {
      return 'abandoned';
    }
    return 'partial';
  }

  private abandonIfCapped(mint: string, stats: { dust: number; fees: bigint }): boolean {
    const capped = shouldAbandonPosition({
      dustSells: stats.dust,
      maxDustSells: this.config.maxDustSells,
      feesSpentLamports: stats.fees,
      feeCapLamports: this.config.maxSellFeesLamports,
    });
    if (!capped) {
      return false;
    }
    logger.error(
      { mint, dustSells: stats.dust, feesLamports: stats.fees.toString() },
      'Position abandoned. More sells would only spend fees. It will not be retried.',
    );
    this.positions.delete(mint);
    this.sellStats.delete(mint);
    return true;
  }

  async attemptJupiterSell(mint: PublicKey, amount: bigint, nativeOut: bigint, nativeFailed: boolean): Promise<boolean> {
    const jupiter = this.config.jupiter;
    if (!jupiter?.enabled || amount <= 0n) {
      return false;
    }
    const quote = await jupiterQuote({
      inputMint: mint.toBase58(),
      amount,
      slippageBps: jupiter.slippageBps,
      apiBase: jupiter.apiBase,
      apiKey: jupiter.apiKey,
      timeoutMs: jupiter.timeoutMs,
    });
    const route = chooseSellRoute({
      nativeOut,
      jupiterOut: quote?.outAmount ?? null,
      nativeFailed,
      preferBps: jupiter.preferBps,
    });
    if (route !== 'jupiter') {
      if (nativeFailed && !quote) {
        logger.info({ mint: mint.toBase58() }, 'Jupiter has no route for this mint. The native sell stays in charge.');
      }
      return false;
    }
    const sold = await executeJupiterSell({
      connection: this.connection,
      wallet: this.config.wallet,
      executor: this.txExecutor,
      mint,
      amount,
      config: jupiter,
      dryRun: this.config.dryRun,
    });
    if (sold === true && this.config.dryRun) {
      this.dryRunBalances.settle(mint.toBase58());
      this.dryRunFunding.delete(mint.toBase58());
    }
    if (sold === true) {
      logger.info({ mint: mint.toBase58(), route: 'jupiter' }, 'Sell route: Jupiter');
    }
    return sold === true;
  }

  private async drainBalance(
    mint: PublicKey,
    tokenProgram: PublicKey,
    plan: (
      balance: bigint,
      slippage: number,
    ) => Promise<
      | { instructions: TransactionInstruction[]; covered: bigint; close: boolean; stateKey?: string; outLamports?: bigint }
      | 'migrated'
      | 'dust'
      | 'abandoned'
      | null
    >,
  ): Promise<boolean | 'migrated' | 'dust' | 'partial' | 'abandoned' | 'stuck' | 'unsimulatable'> {
    const mintText = mint.toBase58();
    let slippage = this.config.sellSlippage;
    let failures = 0;
    let jupiterTried = false;
    const max = Math.max(1, this.config.maxSellRetries);
    const tryJupiter = async (amount: bigint, nativeOut: bigint, nativeFailed: boolean): Promise<boolean> => {
      if (!this.config.jupiter?.enabled || jupiterTried) {
        return false;
      }
      const quote = await jupiterQuote({
        inputMint: mintText,
        amount,
        slippageBps: this.config.jupiter.slippageBps,
        apiBase: this.config.jupiter.apiBase,
        apiKey: this.config.jupiter.apiKey,
        timeoutMs: this.config.jupiter.timeoutMs,
      });
      const route = chooseSellRoute({
        nativeOut,
        jupiterOut: quote?.outAmount ?? null,
        nativeFailed,
        preferBps: this.config.jupiter.preferBps,
      });
      if (route !== 'jupiter') {
        if (nativeFailed && !quote) {
          logger.info({ mint: mintText }, 'Jupiter has no route for this mint. The native sell stays in charge.');
        }
        return false;
      }
      jupiterTried = true;
      const sold = await executeJupiterSell({
        connection: this.connection,
        wallet: this.config.wallet,
        executor: this.txExecutor,
        mint,
        amount,
        config: this.config.jupiter,
        dryRun: this.config.dryRun,
      });
      if (sold === true) {
        if (this.config.dryRun) {
          this.dryRunBalances.settle(mintText);
          this.dryRunFunding.delete(mintText);
        }
        logger.info({ mint: mintText, route: 'jupiter' }, 'Sell route: Jupiter');
        return true;
      }
      return false;
    };
    while (failures < max) {
      if (this.config.dryRun && this.dryRunFunding.has(mintText)) {
        await this.requoteDryRunSell(mint);
      }
      const balance = await this.tokenBalance(mint, this.config.wallet.publicKey, tokenProgram);
      if (balance <= 0n) {
        return true;
      }
      const planned = await plan(balance, slippage);
      if (planned === 'migrated' || planned === 'dust' || planned === 'abandoned') {
        return planned;
      }
      if (!planned) {
        logger.error({ mint: mintText }, 'Sell quote is unavailable. The balance was left in the wallet.');
        return false;
      }
      if (await tryJupiter(planned.covered, planned.outLamports ?? 0n, false)) {
        return true;
      }
      const funding = this.config.dryRun ? this.dryRunFunding.get(mintText) : undefined;
      const rawBody = funding ? bundleBuyThenSell(funding(planned.covered), planned.instructions) : planned.instructions;
      const body = rawBody.map((ix) => this.sellAccounts.apply(mintText, ix));
      const units = Math.min(1_400_000, Math.max(400_000, 60_000 * body.length + 40_000));
      const built = await this.compile(
        [
          ...this.priorityFeeIxs(units, true),
          ...body,
          ...(planned.close && this.config.closeEmptyTokenAccounts && !funding
            ? [closeBaseAtaIx(mint, this.config.wallet.publicKey, tokenProgram)]
            : []),
        ],
        true,
      );
        logger.info(
          { mint: mintText, tokens: planned.covered.toString(), slippage, bundled: Boolean(funding), route: 'native' },
          `Send sell transaction (${failures + 1}/${max})`,
        );
      const result = await this.txExecutor.executeAndConfirm(built.transaction, this.config.wallet, built.blockhash);
      if (result.confirmed) {
        if (this.config.dryRun) {
          const simulated = this.dryRunBalances.settle(mintText);
          this.dryRunFunding.delete(mintText);
          this.identicalSells.delete(mintText);
          logger.info(
            {
              mint: mintText,
              signature: result.signature,
              tokens: (simulated > 0n ? simulated : planned.covered).toString(),
              simulation: result.error ?? 'ok',
            },
            'DRY_RUN sell simulated. Nothing was broadcast.',
          );
          return true;
        }
        const left = await this.tokenBalance(mint, this.config.wallet.publicKey, tokenProgram);
        if (left <= 0n) {
          this.sellStats.delete(mintText);
          this.identicalSells.delete(mintText);
          logger.info({ mint: mintText, signature: result.signature }, 'Confirmed sell tx');
          return true;
        }
        const next = this.notePartial(mintText);
        logger.info(
          { mint: mintText, signature: result.signature, remaining: left.toString() },
          'Sell landed. Waiting for the curve to hold more SOL before another try.',
        );
        return next;
      }
      const failure = result.error ?? 'simulation failed';
      if (funding) {
        this.dryRunBalances.settle(mintText);
        this.dryRunFunding.delete(mintText);
        logger.error({ mint: mintText, error: failure }, `DRY_RUN sell not simulatable: ${failure}`);
        return 'unsimulatable';
      }
      logger.error(
        { mint: mintText, signature: result.signature, error: failure, attempt: failures + 1, max },
        'sell attempt failed',
      );
      if (await tryJupiter(planned.covered, planned.outLamports ?? 0n, jupiterFallbackAfterFailure(failure) || failures + 1 >= max)) {
        return true;
      }
      const klass = sellFailureClass(failure);
      const fingerprint = `${sellErrorFingerprint(failure)}|${balance.toString()}|${planned.stateKey ?? ''}|${slippage}`;
      const previous = this.identicalSells.get(mintText);
      const identicalCount = previous?.key === fingerprint ? previous.count + 1 : 1;
      this.identicalSells.set(mintText, { key: fingerprint, count: identicalCount });
      if (sellRetryExhausted({ fatal: klass === 'fatal', identicalCount })) {
        logger.error(
          { mint: mintText, error: failure, identicalCount },
          'Sell failed with a program error. It will not be sent again unchanged.',
        );
        return 'stuck';
      }
      if (klass === 'slippage') {
        const next = Math.min(100, slippage + Math.max(0, this.config.sellSlippageStep));
        logger.info({ mint: mintText, slippage: next }, 'Sell missed the minimum output. Requoting with wider slippage.');
        slippage = next;
        failures += 1;
        continue;
      }
      failures += 1;
    }
    const left = await this.tokenBalance(mint, this.config.wallet.publicKey, tokenProgram);
    return left <= 0n;
  }

  private async holdForExit(account: PublicKey, currentOut: () => Promise<bigint>) {
    const entry = this.config.quoteLamports;
    const takeProfit = (entry * BigInt(100 + this.config.takeProfit)) / 100n;
    const stopLoss = (entry * BigInt(Math.max(0, 100 - this.config.stopLoss))) / 100n;
    await watchAccountUntil(
      this.connection,
      account,
      this.config.priceCheckInterval,
      this.config.priceCheckDuration,
      this.config.priceCheckWebsocket,
      async () => {
        const out = await currentOut();
        logger.debug(
          `Take profit: ${lamportsToSol(takeProfit)} SOL | Stop loss: ${lamportsToSol(stopLoss)} SOL | Current: ${lamportsToSol(out)} SOL`,
        );
        return out < stopLoss || out > takeProfit;
      },
    );
  }

  private async execute(
    mint: string,
    direction: 'buy' | 'sell',
    build: (slippage: number, attempt: number, max: number) => Promise<BuiltTransaction | null>,
  ): Promise<{ ok: boolean; signature?: string }> {
    const max = direction === 'buy' ? this.config.maxBuyRetries : this.config.maxSellRetries;
    const base = direction === 'buy' ? this.config.buySlippage : this.config.sellSlippage;
    if (max <= 0) {
      return { ok: false };
    }

    for (let attempt = 0; attempt < max; attempt++) {
      if (attempt > 0 && this.config.retryBackoffMs > 0) {
        await sleep(this.config.retryBackoffMs * attempt);
      }
      const slippage = direction === 'sell' ? sellSlippageForAttempt(attempt, max, base, this.config.sellSlippageStep) : base;
      try {
        logger.info({ mint }, `Send ${direction} transaction attempt: ${attempt + 1}/${max} (slippage ${slippage}%)`);
        const built = await build(slippage, attempt, max);
        if (!built) {
          return { ok: false };
        }
        const result = await this.txExecutor.executeAndConfirm(built.transaction, this.config.wallet, built.blockhash);
        if (result.confirmed) {
          logger.info({ mint, signature: result.signature }, `Confirmed ${direction} tx`);
          return { ok: true, signature: result.signature };
        }
        logger.error(
          { mint, signature: result.signature, error: result.error, attempt: attempt + 1, max },
          `${direction} attempt failed`,
        );
        const stop =
          result.retryable === false ||
          /insufficient lamports|insufficient funds/i.test(result.error || '') ||
          (direction === 'buy' && buyFailureShouldStop(result.error)) ||
          (direction === 'sell' && sellFailureClass(result.error) === 'fatal');
        if (stop) {
          return { ok: false, signature: result.signature };
        }
      } catch (error) {
        logger.error({ mint, error, attempt: attempt + 1, max }, `${direction} attempt threw`);
      }
    }
    return { ok: false };
  }

  private async compile(instructions: TransactionInstruction[], sell = false): Promise<BuiltTransaction> {
    const blockhash =
      sell && this.blockhashes
        ? await this.blockhashes.get()
        : await this.connection.getLatestBlockhash(this.connection.commitment);
    const message = new TransactionMessage({
      payerKey: this.config.wallet.publicKey,
      recentBlockhash: blockhash.blockhash,
      instructions,
    }).compileToV0Message();
    const transaction = new VersionedTransaction(message);
    transaction.sign([this.config.wallet]);
    return { transaction, blockhash };
  }

  private priorityFeeIxs(units = Math.max(this.config.unitLimit, 250_000), sell = false) {
    const price = sell ? this.config.sellUnitPrice : this.config.unitPrice;
    return [
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price }),
      ComputeBudgetProgram.setComputeUnitLimit({ units }),
    ];
  }

  private async loadPumpGlobal(): Promise<PumpGlobalAccount | null> {
    if (this.config.staticGlobal) {
      return this.config.staticGlobal;
    }
    if (this.globalFetched) {
      return this.pumpGlobal;
    }
    try {
      const info = await this.connection.getAccountInfo(pumpGlobalPda(), this.connection.commitment);
      this.pumpGlobal = info ? decodePumpGlobal(Buffer.from(info.data)) : null;
      this.globalFetched = true;
    } catch (error) {
      if (!this.pumpGlobalWarned) {
        this.pumpGlobalWarned = true;
        logger.warn({ error }, 'Could not read pump Global. Fee quotes use the published fee schedule.');
      }
    }
    return this.pumpGlobal;
  }

  private pickRecipient(keys: PublicKey[]): PublicKey | null {
    // Buyback recipients are program-derived addresses. They are not ed25519
    // wallet keys, so an on-curve check rejects every entry in Global.
    const usable = keys.filter((key) => !key.equals(PublicKey.default));
    if (usable.length === 0) {
      return null;
    }
    return usable[Math.floor(Math.random() * usable.length)];
  }

  private async pumpSwapBuybackAta(): Promise<PublicKey | null> {
    if (this.cachedBuybackAta) {
      return this.cachedBuybackAta;
    }
    try {
      const info = await this.connection.getAccountInfo(pumpAmmGlobalConfigPda(), this.connection.commitment);
      const global = info ? decodePumpAmmGlobal(info.data as Buffer) : null;
      const recipients = (global?.buybackFeeRecipients ?? []).filter((key) => !key.equals(PublicKey.default));
      if (recipients.length === 0) {
        return null;
      }
      const atas = recipients.map((recipient) => getAssociatedTokenAddressSync(NATIVE_MINT, recipient, true, TOKEN_PROGRAM_ID));
      const accounts = await this.connection.getMultipleAccountsInfo(atas, this.connection.commitment);
      for (let i = 0; i < atas.length; i++) {
        if (accounts[i]) {
          this.cachedBuybackAta = atas[i];
          return atas[i];
        }
      }
    } catch (error) {
      logger.debug({ error }, 'Failed to resolve a PumpSwap buyback account');
    }
    return null;
  }

  private async readCurve(mint: PublicKey) {
    const info = await this.connection.getAccountInfo(bondingCurvePda(mint), this.connection.commitment);
    return info ? decodeBondingCurve(info.data as Buffer) : null;
  }

  private async poolReserves(
    base: PublicKey,
    quote: PublicKey,
    virtualQuote: bigint,
  ): Promise<{ base: bigint; quote: bigint; realBase: bigint; realQuote: bigint } | null> {
    try {
      const [baseBalance, quoteBalance] = await Promise.all([
        this.connection.getTokenAccountBalance(base, this.connection.commitment),
        this.connection.getTokenAccountBalance(quote, this.connection.commitment),
      ]);
      const realBase = BigInt(baseBalance.value.amount);
      const realQuote = BigInt(quoteBalance.value.amount);
      const quoteReserve = realQuote + (virtualQuote > 0n ? virtualQuote : 0n);
      return { base: realBase, quote: quoteReserve, realBase, realQuote };
    } catch (error) {
      logger.debug({ error }, 'Failed to read PumpSwap reserves');
      return null;
    }
  }

  private async fillFromSignature(signature: string | undefined, mint: PublicKey) {
    if (!signature || signature === 'dry-run') {
      return null;
    }
    try {
      const tx = await this.connection.getTransaction(signature, { maxSupportedTransactionVersion: 0 });
      if (!tx) {
        return null;
      }
      return fillFromTransaction(tx, this.config.wallet.publicKey, mint);
    } catch (error) {
      logger.debug({ mint: mint.toBase58(), error }, 'Could not read the buy fill. Entry falls back to the quote.');
      return null;
    }
  }

  attachBlockhashCache(cache: BlockhashCache) {
    this.blockhashes = cache;
  }

  noteClosed(mint: string, reason: string, pnlLamports: bigint | null) {
    this.reentry.noteExit(mint, Date.now(), reason);
    if (pnlLamports !== null) {
      this.stats.close(pnlLamports);
    }
    if (reason === 'stop-loss') {
      this.rejects.block(mint, 'stop-loss this session');
    }
    this.sellStats.delete(mint);
    this.identicalSells.delete(mint);
    this.sellAccounts.drop(mint);
  }

  private async confirmPumpEntry(mint: PublicKey): Promise<boolean> {
    const seenAt = this.firstSeen.get(mint.toBase58()) ?? Date.now();
    const spend = this.config.quoteLamports;
    return this.confirmEntry(mint.toBase58(), seenAt, async () => {
      const live = await this.readCurve(mint);
      if (!live) {
        return null;
      }
      const virtualToken = live.virtualTokenReserves;
      const virtualQuote = live.virtualQuoteReserves;
      const real = live.realQuoteReserves;
      const creatorFee = live.creatorFeeBps;
      const global = await this.loadPumpGlobal();
      const protocol = this.saneBps(global?.feeBasisPoints ?? 0n, BONDING_CURVE_PROTOCOL_FEE_BPS);
      const creator = this.saneBps(creatorFee, BONDING_CURVE_CREATOR_FEE_BPS);
      const valued = executablePumpBuyValue(spend, virtualToken, virtualQuote, real, protocol, creator);
      return {
        value: valued.sellLamports,
        price: formatTokenPrice(virtualQuote, virtualToken),
        priceScaled: scaledTokenPrice(virtualQuote, virtualToken),
        real,
        virtualQuote,
        virtualToken,
      };
    });
  }

  private async confirmPoolEntry(position: PumpSwapPosition): Promise<boolean> {
    const mint = position.mint.toBase58();
    const seenAt = this.firstSeen.get(mint) ?? Date.now();
    const spend = this.config.quoteLamports;
    const feeBps =
      PUMPSWAP_LP_FEE_BPS + PUMPSWAP_PROTOCOL_FEE_BPS + higherFee(position.creatorFeeBps, PUMPSWAP_CREATOR_FEE_BPS);
    return this.confirmEntry(mint, seenAt, async () => {
      const poolInfo = await this.connection.getAccountInfo(position.pool, this.connection.commitment);
      const pool = poolInfo ? decodePumpSwapPool(poolInfo.data as Buffer) : null;
      const virtualQuote = pool && pool.virtualQuoteReserves > 0n ? pool.virtualQuoteReserves : position.virtualQuoteReserves;
      const reserves = await this.poolReserves(position.poolBaseTokenAccount, position.poolQuoteTokenAccount, virtualQuote);
      if (!reserves) {
        return null;
      }
      const base = reserves.base;
      const quote = reserves.quote;
      const real = position.tokenIsBase ? reserves.realQuote : reserves.realBase;
      const valued = executablePumpSwapBuyValue(spend, base, quote, real, feeBps, position.tokenIsBase);
      const priceQuote = position.tokenIsBase ? quote : base;
      const priceToken = position.tokenIsBase ? base : quote;
      return {
        value: valued.sellLamports,
        price: formatTokenPrice(priceQuote, priceToken),
        priceScaled: scaledTokenPrice(priceQuote, priceToken),
        real,
        virtualQuote: quote,
        virtualToken: base,
      };
    });
  }

  private async confirmEntry(
    mint: string,
    seenAt: number,
    read: () => Promise<{
      value: bigint;
      price: string;
      priceScaled: bigint;
      real: bigint;
      virtualQuote: bigint;
      virtualToken: bigint;
    } | null>,
  ): Promise<boolean> {
    const first = await read();
    if (!first) {
      logger.info({ mint }, `Skipping ${mint}: could not read the entry price`);
      this.stats.skip('entry price unreadable');
      return false;
    }
    const delay = Math.max(0, this.config.entryConfirmDelayMs);
    if (delay > 0) {
      await sleep(delay);
    }
    const decision = delay > 0 ? await read() : first;
    if (!decision) {
      logger.info({ mint }, `Skipping ${mint}: could not re-quote the entry`);
      this.stats.skip('entry requote failed');
      return false;
    }
    const reason = entryMomentumReason({
      enabled: delay > 0,
      firstValue: first.value,
      decisionValue: decision.value,
      firstReal: first.real,
      decisionReal: decision.real,
      firstPrice: first.priceScaled,
      decisionPrice: decision.priceScaled,
      maxDropPct: this.config.entryMaxDropPct,
      maxRisePct: this.config.entryMaxRisePct,
    });
    const valueChange = first.value > 0n ? (Number(decision.value - first.value) * 100) / Number(first.value) : 0;
    const realChange = first.real > 0n ? (Number(decision.real - first.real) * 100) / Number(first.real) : 0;
    const priceChange =
      first.priceScaled > 0n ? (Number(decision.priceScaled - first.priceScaled) * 100) / Number(first.priceScaled) : 0;
    this.entrySnap.set(mint, { seenAt, firstPrice: first.price, decisionPrice: decision.price });
    logger.info(
      {
        mint,
        firstSeenPrice: first.price,
        decisionPrice: decision.price,
        firstValueLamports: first.value.toString(),
        decisionValueLamports: decision.value.toString(),
        firstRealLamports: first.real.toString(),
        decisionRealLamports: decision.real.toString(),
        firstVirtualQuote: first.virtualQuote.toString(),
        decisionVirtualQuote: decision.virtualQuote.toString(),
        firstVirtualToken: first.virtualToken.toString(),
        decisionVirtualToken: decision.virtualToken.toString(),
        valueChangePct: valueChange.toFixed(4),
        realSolChangePct: realChange.toFixed(4),
        priceChangePct: priceChange.toFixed(4),
        msFromFirstSeen: Date.now() - seenAt,
      },
      reason ? `Skipping ${mint}: ${reason}` : 'Entry quote confirmed',
    );
    if (reason) {
      this.stats.skip(reason);
      return false;
    }
    return true;
  }

  private entryFields(mint: string) {
    const snap = this.entrySnap.get(mint);
    if (!snap) {
      return {};
    }
    return {
      firstSeenPrice: snap.firstPrice.toString(),
      decisionPrice: snap.decisionPrice.toString(),
      msFromFirstSeen: Date.now() - snap.seenAt,
    };
  }

  private rememberSellAccounts(mint: string, ix: TransactionInstruction) {
    this.sellAccounts.save(mint, ix);
  }

  private blockReentry(mint: string): boolean {
    const reason = this.reentry.blockReason(mint, Date.now(), this.config.reentryCooldownMs);
    if (!reason) {
      return false;
    }
    logger.info({ mint }, `Skipping ${mint}: ${reason}`);
    this.stats.skip(reason);
    return true;
  }

  rejection(mint: string): string | undefined {
    return this.rejects.reason(mint);
  }

  private readonly dryRunCurve = new Map<string, { tokensRemoved: bigint; quoteAdded: bigint }>();

  dryRunCurveAdjust(mint: string): { tokensRemoved: bigint; quoteAdded: bigint } | undefined {
    return this.dryRunCurve.get(mint);
  }

  trackedDryRunTokens(mint: string): bigint | undefined {
    const amount = this.dryRunBalances.balance(mint);
    return amount !== undefined && amount > 0n ? amount : undefined;
  }

  /**
   * A dry-run sell still has to fund the token account inside the simulation, but the
   * buy uses minOut 0. The sell size is 98% of a fresh quote, so a curve that moved
   * after the original buy does not fail the simulation with a stale minimum.
   */
  private async requoteDryRunSell(mint: PublicKey): Promise<void> {
    const key = mint.toBase58();
    const position = this.positions.get(key);
    if (!position) {
      return;
    }
    try {
      const spend = this.config.quoteLamports;
      if (position.venue === 'pump') {
        const live = await this.readCurve(mint);
        if (!live || live.complete) {
          return;
        }
        const global = await this.loadPumpGlobal();
        const protocol = this.saneBps(global?.feeBasisPoints ?? 0n, BONDING_CURVE_PROTOCOL_FEE_BPS);
        const creator = this.saneBps(live.creatorFeeBps, BONDING_CURVE_CREATOR_FEE_BPS);
        const quoted = quoteBondingCurveBuy(
          spend,
          live.virtualTokenReserves,
          live.virtualQuoteReserves,
          protocol,
          creator,
        );
        const sellable = dryRunSellableTokens(quoted);
        if (sellable <= 0n) {
          return;
        }
        this.dryRunBalances.credit(key, sellable);
        this.dryRunCurve.set(key, {
          tokensRemoved: quoted,
          quoteAdded: bondingCurveQuoteAdded(spend, protocol, creator),
        });
        logger.info(
          { mint: key, tokens: sellable.toString(), quoted: quoted.toString() },
          'Dry-run sell requoted against the current curve',
        );
        return;
      }
      const poolInfo = await this.connection.getAccountInfo(position.pool, this.connection.commitment);
      const pool = poolInfo ? decodePumpSwapPool(poolInfo.data as Buffer) : null;
      const virtualQuote = pool && pool.virtualQuoteReserves > 0n ? pool.virtualQuoteReserves : position.virtualQuoteReserves;
      const reserves = await this.poolReserves(position.poolBaseTokenAccount, position.poolQuoteTokenAccount, virtualQuote);
      if (!reserves) {
        return;
      }
      const feeBps =
        PUMPSWAP_LP_FEE_BPS + PUMPSWAP_PROTOCOL_FEE_BPS + higherFee(position.creatorFeeBps, PUMPSWAP_CREATOR_FEE_BPS);
      const real = position.tokenIsBase ? reserves.realQuote : reserves.realBase;
      const valued = executablePumpSwapBuyValue(spend, reserves.base, reserves.quote, real, feeBps, position.tokenIsBase);
      const sellable = dryRunSellableTokens(valued.tokens);
      if (sellable <= 0n) {
        return;
      }
      this.dryRunBalances.credit(key, sellable);
      this.dryRunCurve.set(key, { tokensRemoved: valued.tokens, quoteAdded: pumpSwapQuoteAdded(spend, feeBps) });
      logger.info(
        { mint: key, tokens: sellable.toString(), quoted: valued.tokens.toString() },
        'Dry-run sell requoted against the current pool',
      );
    } catch (error) {
      logger.warn({ mint: key, error }, 'Dry-run sell kept the stored token amount. The bundled buy still uses minOut 0.');
    }
  }

  private rememberPumpFunding(
    mint: string,
    mintKey: PublicKey,
    tokenProgram: PublicKey,
    recipient: PublicKey,
    tokensOut: bigint,
    tokensRemoved: bigint,
    protocolFeeBps: bigint,
    creatorFeeBps: bigint,
  ) {
    this.dryRunBalances.credit(mint, tokensOut);
    this.dryRunCurve.set(mint, {
      tokensRemoved,
      quoteAdded: bondingCurveQuoteAdded(this.config.quoteLamports, protocolFeeBps, creatorFeeBps),
    });
    this.dryRunFunding.set(mint, () =>
      pumpFundingInstructions({
        user: this.config.wallet.publicKey,
        mint: mintKey,
        tokenProgram,
        spendLamports: this.config.quoteLamports,
        tokens: 0n,
        buybackFeeRecipient: recipient,
      }),
    );
  }

  private rememberPumpSwapFunding(
    mint: string,
    position: PumpSwapPosition,
    buybackAta: PublicKey,
    tokensOut: bigint,
    tokensRemoved: bigint,
  ) {
    const feeBps =
      PUMPSWAP_LP_FEE_BPS + PUMPSWAP_PROTOCOL_FEE_BPS + higherFee(position.creatorFeeBps, PUMPSWAP_CREATOR_FEE_BPS);
    this.dryRunBalances.credit(mint, tokensOut);
    this.dryRunCurve.set(mint, { tokensRemoved, quoteAdded: pumpSwapQuoteAdded(this.config.quoteLamports, feeBps) });
    this.dryRunFunding.set(mint, () =>
      pumpSwapFundingInstructions({
        user: this.config.wallet.publicKey,
        position,
        spendLamports: this.config.quoteLamports,
        tokens: 0n,
        buybackAta,
      }),
    );
  }

  private skipRejected(mint: string): boolean {
    const prior = this.rejects.reason(mint);
    if (!prior) {
      return false;
    }
    logger.info({ mint }, `Skipping ${mint}: rejected earlier this session (${prior})`);
    return true;
  }

  private rememberReject(mint: string, message: string) {
    this.rejects.remember(mint, message);
  }

  private async peakCreatorHoldPercent(mint: PublicKey, tokenProgram: PublicKey): Promise<number> {
    const remembered = this.buyers.peakDevBuy(mint.toBase58());
    const curveInfo = await this.connection.getAccountInfo(bondingCurvePda(mint), this.connection.commitment);
    const curve = curveInfo ? decodeBondingCurve(Buffer.from(curveInfo.data)) : null;
    if (!curve || curve.tokenTotalSupply <= 0n) {
      return remembered;
    }
    const creatorAta = getAssociatedTokenAddressSync(mint, curve.creator, true, tokenProgram);
    const creatorInfo = await this.connection.getAccountInfo(creatorAta, this.connection.commitment);
    const tokens = tokenAccountAmount(creatorInfo?.data);
    const current = Number((tokens * 10_000n) / curve.tokenTotalSupply) / 100;
    const peak = Math.max(remembered, current);
    this.buyers.noteDevBuy(mint.toBase58(), peak);
    return peak;
  }

  private async tokenBalance(mint: PublicKey, owner: PublicKey, tokenProgram: PublicKey): Promise<bigint> {
    if (this.config.dryRun) {
      const virtual = this.dryRunBalances.balance(mint.toBase58());
      if (virtual !== undefined && virtual > 0n) {
        return virtual;
      }
    }
    try {
      const ata = getAssociatedTokenAddressSync(mint, owner, true, tokenProgram);
      const balance = await this.connection.getTokenAccountBalance(ata, this.connection.commitment);
      return BigInt(balance.value.amount);
    } catch {
      return 0n;
    }
  }

  private async resolveTokenProgram(mint: PublicKey, hinted: PublicKey): Promise<PublicKey | null> {
    if (isTokenProgram(hinted)) {
      return hinted;
    }
    const info = await this.connection.getAccountInfo(mint, this.connection.commitment);
    if (info && isTokenProgram(info.owner)) {
      return info.owner;
    }
    return null;
  }

  private async mintAllowed(mint: PublicKey, prefetched?: Buffer): Promise<boolean> {
    if (!this.config.checkRenounced && !this.config.checkFreezable && !this.config.checkMutable) {
      return true;
    }
    if (prefetched && prefetched.length >= MintLayout.span) {
      const decoded = MintLayout.decode(prefetched);
      if (this.config.checkRenounced && decoded.mintAuthorityOption !== 0) {
        logger.debug({ mint: mint.toBase58() }, 'Skipping because mint authority is set');
        return false;
      }
      if (this.config.checkFreezable && decoded.freezeAuthorityOption !== 0) {
        logger.debug({ mint: mint.toBase58() }, 'Skipping because the mint is freezable');
        return false;
      }
      if (!this.config.checkMutable) {
        return true;
      }
    }
    const flags = await readMintFlags(this.connection, mint);
    if (!flags) {
      logger.debug({ mint: mint.toBase58() }, 'Skipping because mint account could not be read');
      return false;
    }
    if (this.config.checkRenounced && !flags.renounced) {
      logger.debug({ mint: mint.toBase58() }, 'Skipping because mint authority is set');
      return false;
    }
    if (this.config.checkFreezable && flags.freezable) {
      logger.debug({ mint: mint.toBase58() }, 'Skipping because the mint is freezable');
      return false;
    }
    if (this.config.checkMutable && flags.mutable) {
      logger.debug({ mint: mint.toBase58() }, 'Skipping because metadata is mutable');
      return false;
    }
    return true;
  }

  startMomentumWatch(hooks: { canBuy: (mint: string) => boolean; buy: (event: PumpCreateEvent) => Promise<void> }) {
    if (!momentumEnabled(this.config.momentum) || this.momentumTimer) {
      return;
    }
    this.momentumCanBuy = hooks.canBuy;
    this.momentumBuy = hooks.buy;
    const every = Math.max(500, this.config.momentum?.pollMs ?? 2_000);
    this.momentumTimer = setInterval(() => {
      void this.pollMomentum();
    }, every);
    this.momentumTimer.unref?.();
  }

  private deferSoft(event: PumpCreateEvent, message: string, progress: number, realSol: bigint): boolean {
    if (!momentumEnabled(this.config.momentum) || !isSoftSkip(message)) {
      return false;
    }
    const row = this.noteMomentum(event, progress, realSol);
    if (row) {
      this.parkMomentum(row, message);
    }
    return true;
  }

  private hardCreatorBlock(mint: string, creator: string, creatorTokens: bigint, realSol: bigint): string | null {
    if (this.config.bundle?.enabled) {
      const bundled = bundleReject(this.buyers.bundle(mint, this.config.bundle.slots), realSol, this.config.bundle);
      if (bundled) {
        return bundled;
      }
    }
    if (this.config.dev) {
      const history = creatorReject(this.creators.get(creator), this.config.dev);
      if (history) {
        return history;
      }
      const sold = devSoldReason(this.buyers.creatorSoldPct(mint, creatorTokens), this.config.dev);
      if (sold) {
        return sold;
      }
    }
    return null;
  }

  private momentumReady(event: PumpCreateEvent, progress: number, realSol: bigint): boolean {
    if (!momentumEnabled(this.config.momentum)) {
      return true;
    }
    const row = this.noteMomentum(event, progress, realSol);
    if (!row) {
      return false;
    }
    if (row.armed || momentumBlockers(this.config.momentum!, row.startedAt, row.points).length === 0) {
      return true;
    }
    this.parkMomentum(row, momentumBlockers(this.config.momentum!, row.startedAt, row.points).join('; '));
    return false;
  }

  private noteMomentum(event: PumpCreateEvent, progress: number, realSol: bigint) {
    const mint = event.mint.toBase58();
    let row = this.momentumRows.get(mint);
    if (!row) {
      const cap = Math.max(1, this.config.momentum?.maxWatched ?? 1);
      if (this.momentumRows.size >= cap) {
        logger.info({ mint, watching: this.momentumRows.size }, `Skipping ${mint}: momentum watchlist is full`);
        return null;
      }
      row = {
        event,
        startedAt: this.firstSeen.get(mint) ?? Date.now(),
        points: [],
        armed: false,
        logged: false,
      };
      this.momentumRows.set(mint, row);
    }
    const stats = this.buyers.stats(mint);
    row.points.push({
      ts: Date.now(),
      realSol,
      progressPct: progress,
      uniqueBuyers: stats.unique,
      buys: stats.buys,
      sells: stats.sells,
    });
    if (row.points.length > 80) {
      row.points.splice(0, row.points.length - 80);
    }
    return row;
  }

  private parkMomentum(row: { event: PumpCreateEvent; armed: boolean; logged: boolean }, reason: string) {
    row.armed = false;
    if (row.logged) {
      return;
    }
    row.logged = true;
    logger.info(
      { mint: row.event.mint.toBase58(), reason, watchMs: this.config.momentum?.watchMs },
      `Skipping ${row.event.mint.toBase58()}: momentum watch (${reason})`,
    );
  }

  private async pollMomentum() {
    if (this.momentumBusy || !momentumEnabled(this.config.momentum)) {
      return;
    }
    this.momentumBusy = true;
    try {
      const now = Date.now();
      const config = this.config.momentum!;
      for (const [mint, row] of [...this.momentumRows.entries()]) {
        if (!this.momentumInflight.has(mint) && now - row.startedAt > config.watchMs) {
          this.finishMomentum(mint, row);
        }
      }
      const open = [...this.momentumRows.entries()].filter(([mint]) => !this.momentumInflight.has(mint)).slice(0, 16);
      if (open.length === 0) {
        return;
      }
      const infos = await this.connection.getMultipleAccountsInfo(
        open.map(([, row]) => bondingCurvePda(row.event.mint)),
        this.connection.commitment,
      );
      for (let i = 0; i < open.length; i += 1) {
        const [mint, row] = open[i];
        if (!this.momentumRows.has(mint)) {
          continue;
        }
        const info = infos[i];
        const curve = info ? decodeBondingCurve(Buffer.from(info.data)) : null;
        if (!curve || curve.complete) {
          if (curve?.complete) {
            this.momentumRows.delete(mint);
          }
          continue;
        }
        const initial = row.event.realTokenReserves > 0n ? row.event.realTokenReserves : DEFAULT_INITIAL_REAL_TOKEN_RESERVES;
        const progress = curveProgressPercent(initial, curve.realTokenReserves, curve.complete);
        const noted = this.noteMomentum(row.event, progress, curve.realQuoteReserves);
        if (!noted || momentumBlockers(config, noted.startedAt, noted.points).length > 0) {
          continue;
        }
        if (this.positions.get(mint)) {
          this.momentumRows.delete(mint);
          continue;
        }
        if (this.momentumCanBuy && !this.momentumCanBuy(mint)) {
          continue;
        }
        if (!this.momentumBuy) {
          continue;
        }
        noted.armed = true;
        this.momentumInflight.add(mint);
        try {
          await this.momentumBuy(row.event);
        } finally {
          this.momentumInflight.delete(mint);
          noted.armed = false;
        }
        if (this.positions.get(mint)) {
          this.momentumRows.delete(mint);
        }
      }
    } catch (error) {
      logger.warn({ error }, 'Momentum watch poll failed');
    } finally {
      this.momentumBusy = false;
    }
  }

  private finishMomentum(
    mint: string,
    row: { event: PumpCreateEvent; startedAt: number; points: FlowPoint[] },
  ) {
    if (this.config.dev?.enabled) {
      let peak = 0n;
      for (const point of row.points) {
        if (point.realSol > peak) {
          peak = point.realSol;
        }
      }
      const end = row.points.length > 0 ? row.points[row.points.length - 1].realSol : 0n;
      this.creators.noteOutcomes(
        row.event.creator.toBase58(),
        classifyOutcomes({
          peakSol: peak,
          endSol: end,
          ageMs: Date.now() - row.startedAt,
          devSold: false,
          devSoldAgeMs: null,
          ruggedDropPct: this.config.dev.ruggedDropPct,
          deadDropPct: this.config.dev.deadDropPct,
          deadWindowMs: this.config.dev.deadWindowMs,
          devSoldEarlyMs: this.config.dev.devSoldEarlyMs,
        }),
      );
    }
    this.momentumRows.delete(mint);
    logger.info({ mint }, `Skipping ${mint}: momentum watch expired`);
  }

  private async observePoolGuard(
    mint: string,
    poolPk: PublicKey,
    lpSupply: bigint,
    tokenIsBase: boolean,
    realSol: bigint,
  ): Promise<string | null> {
    if (!poolGuardEnabled(this.config.pool)) {
      return null;
    }
    let sol = realSol;
    let lp = lpSupply;
    let missing = false;
    if (this.config.pool!.observeMs > 0) {
      await sleep(this.config.pool!.observeMs);
      const info = await this.connection.getAccountInfo(poolPk, this.connection.commitment);
      const fresh = info ? decodePumpSwapPool(Buffer.from(info.data)) : null;
      if (!fresh) {
        missing = true;
      } else {
        lp = fresh.lpSupply;
        const [baseInfo, quoteInfo] = await this.connection.getMultipleAccountsInfo(
          [fresh.poolBaseTokenAccount, fresh.poolQuoteTokenAccount],
          this.connection.commitment,
        );
        const base = tokenAccountAmount(baseInfo?.data);
        const quote = tokenAccountAmount(quoteInfo?.data);
        sol = tokenIsBase ? quote : base;
      }
    }
    return this.notePoolGuard(mint, sol, lp, missing);
  }

  private notePoolGuard(mint: string, sol: bigint, lp: bigint, missing: boolean): string | null {
    const config = this.config.pool;
    if (!poolGuardEnabled(config)) {
      return null;
    }
    const prev = this.poolPeaks.get(mint);
    const reason = poolGuardReason({
      peakSol: prev?.peak ?? sol,
      sol,
      lpSupply: lp,
      sawLp: prev?.sawLp ?? false,
      poolMissing: missing,
      drainPct: config.drainPct,
      lpCheck: config.lpCheck,
    });
    const peak = !prev || sol > prev.peak ? sol : prev.peak;
    this.poolPeaks.set(mint, { peak, sawLp: Boolean(prev?.sawLp) || lp > 0n });
    return reason;
  }

  private saneBps(value: bigint, floor: bigint): bigint {
    if (value < 0n || value > 2_000n) {
      return floor;
    }
    return value > floor ? value : floor;
  }
}
