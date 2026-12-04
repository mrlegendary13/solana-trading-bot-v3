import { Connection, PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import fs from 'fs';
import path from 'path';
import { logger, serializeLogError } from '../helpers/logger';
import { isTransientRpcError } from '../helpers/rpc-error';
import { withRpcPriority } from '../helpers/rpc-limit';
import { evaluateExit, exitShouldSend, ExitDecision } from './exit';
import { PumpTrader } from './trader';
import { decodeBondingCurve, decodePumpSwapPool } from './layout';
import { bondingCurvePda, canonicalPumpPoolPda } from './pda';
import { PumpPosition, PumpSwapPosition } from './positions';
import { quoteBondingCurveSell, quotePumpSwapBuy, quotePumpSwapSell } from './quotes';
import { cappedSellQuote } from './sell-guard';
import { ExitLock } from './exit-lock';
import { fillFromTransaction } from './fill';
import { positionId } from './reentry';
import { BONDING_CURVE_CREATOR_FEE_BPS, BONDING_CURVE_PROTOCOL_FEE_BPS, isSolQuoteMint, PUMPSWAP_CREATOR_FEE_BPS, PUMPSWAP_LP_FEE_BPS, PUMPSWAP_PROTOCOL_FEE_BPS } from './constants';
import { poolGuardReason } from './pool-guard';

export interface MonitorConfig {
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
}

interface Watched {
  mint: PublicKey;
  tokenProgram: PublicKey;
  tokens: bigint;
  solIn: bigint;
  openedAtMs: number;
  streak: number;
  pump?: PumpPosition;
  swap?: PumpSwapPosition;
  raydium?: { baseVault: PublicKey; quoteVault: PublicKey };
  selling: boolean;
  nextSellAtMs: number;
  lastPnlLogMs: number;
  lastRepeatLogMs: number;
  lastRealLamports: bigint;
  holdForGrowth: boolean;
  quietSkips: number;
  pendingExit: ExitDecision | null;
  stuck: boolean;
  stuckReal: bigint;
  id: string;
  peakQuote: bigint;
  peakPnlBps: number;
  lastQuoteAtMs: number;
  quoting: boolean;
  lastQuote: bigint;
  extended: boolean;
  exitAttempted: boolean;
  dropped: boolean;
  peakPoolSol: bigint;
  sawLp: boolean;
}

const FILE = path.join(process.cwd(), 'data', 'positions.json');

export class PositionMonitor {
  private readonly watched = new Map<string, Watched>();
  private readonly subs = new Map<string, number>();
  private readonly exitLock = new ExitLock();
  private timer?: NodeJS.Timeout;
  private reconcileTimer?: NodeJS.Timeout;
  private exitTimer?: NodeJS.Timeout;

  constructor(
    private readonly connection: Connection,
    private readonly trader: PumpTrader,
    private readonly owner: PublicKey,
    private readonly config: MonitorConfig,
  ) {}

  start() {
    const interval = Math.max(250, this.config.priceCheckIntervalMs || 1000);
    this.timer = setInterval(() => {
      void this.tickAll();
    }, interval);
    this.exitTimer = setInterval(() => {
      void this.recheckExits();
    }, 2_000);
    const reconcileEvery = this.config.reconcileIntervalMs;
    if (reconcileEvery > 0) {
      this.reconcileTimer = setInterval(() => {
        void this.reconcile(true);
      }, reconcileEvery);
    }
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
    }
    if (this.exitTimer) {
      clearInterval(this.exitTimer);
    }
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
    }
    for (const sub of this.subs.values()) {
      this.connection.removeAccountChangeListener(sub).catch(() => undefined);
    }
  }

  private onClosed?: () => void;

  setOnClosed(callback: () => void) {
    this.onClosed = callback;
  }

  isWatching(mint: string): boolean {
    return this.watched.has(mint);
  }

  openCount(): number {
    return this.watched.size;
  }

  async onBuy(input: {
    mint: PublicKey;
    tokenProgram: PublicKey;
    tokens: bigint;
    solIn: bigint;
    pump?: PumpPosition;
    swap?: PumpSwapPosition;
    raydium?: { baseVault: PublicKey; quoteVault: PublicKey };
  }) {
    const openedAtMs = Date.now();
    const venue = input.raydium ? 'raydium' : input.swap ? 'pumpswap' : 'pump';
    const row: Watched = {
      mint: input.mint,
      tokenProgram: input.tokenProgram,
      tokens: input.tokens,
      solIn: input.solIn > 0n ? input.solIn : 1n,
      openedAtMs,
      streak: 0,
      pump: input.pump,
      swap: input.swap,
      raydium: input.raydium,
      selling: false,
      nextSellAtMs: 0,
      lastPnlLogMs: 0,
      lastRepeatLogMs: 0,
      lastRealLamports: 0n,
      holdForGrowth: false,
      quietSkips: 0,
      pendingExit: null,
      stuck: false,
      stuckReal: 0n,
      id: positionId(input.mint.toBase58(), venue, openedAtMs),
      peakQuote: input.solIn > 0n ? input.solIn : 1n,
      peakPnlBps: 0,
      lastQuoteAtMs: 0,
      quoting: false,
      lastQuote: input.solIn > 0n ? input.solIn : 1n,
      extended: false,
      exitAttempted: false,
      dropped: false,
      peakPoolSol: 0n,
      sawLp: false,
    };
    this.watched.set(input.mint.toBase58(), row);
    this.persist();
    this.subscribe(row);
    this.logOpened(row);
  }

  async reconcile(periodic = false) {
    const programs = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];
    let adopted = 0;
    for (const program of programs) {
      const accounts = await this.connection.getParsedTokenAccountsByOwner(this.owner, { programId: program });
      for (const account of accounts.value) {
        const info = account.account.data.parsed.info;
        const amount = BigInt(info.tokenAmount.amount);
        if (amount <= 0n || info.mint === NATIVE_MINT.toBase58()) {
          continue;
        }
        if (await this.adopt(new PublicKey(info.mint), program, amount)) {
          adopted += 1;
        }
      }
    }
    if (!periodic || adopted > 0) {
      logger.info({ open: this.watched.size, adopted }, 'Rebuilt open positions from the wallet');
    }
  }

  private async adopt(mint: PublicKey, tokenProgram: PublicKey, tokens: bigint): Promise<boolean> {
    const key = mint.toBase58();
    if (this.watched.has(key)) {
      this.watched.get(key)!.tokens = tokens;
      return false;
    }
    const curveInfo = await this.connection.getAccountInfo(bondingCurvePda(mint));
    const curve = curveInfo ? decodeBondingCurve(curveInfo.data as Buffer) : null;
    const poolPk = canonicalPumpPoolPda(mint);
    const poolInfo = !curve || curve.complete ? await this.connection.getAccountInfo(poolPk) : null;
    const pool = poolInfo ? decodePumpSwapPool(poolInfo.data as Buffer) : null;
    if (!curve && !pool) {
      return false;
    }
    const marked = await mark(this.connection, mint, tokens, curve, pool);
    if (marked < this.config.minRecoveredValueLamports) {
      logger.info(
        { mint: key, valueSol: solToString(marked), tokens: tokens.toString() },
        'Recovered position is below MIN_RECOVERED_VALUE_SOL. It will not be watched or sold.',
      );
      return false;
    }
    const basis = await this.buyCostBasis(mint, tokenProgram);
    const solIn = basis ?? marked;
    const openedAtMs = Date.now();
    const venue = pool && (!curve || curve.complete) ? 'pumpswap' : 'pump';
    const row: Watched = {
      mint,
      tokenProgram,
      tokens,
      solIn,
      openedAtMs,
      streak: 0,
      selling: false,
      nextSellAtMs: 0,
      lastPnlLogMs: 0,
      lastRepeatLogMs: 0,
      lastRealLamports: 0n,
      holdForGrowth: false,
      quietSkips: 0,
      pendingExit: null,
      stuck: false,
      stuckReal: 0n,
      id: positionId(key, venue, openedAtMs),
      peakQuote: solIn,
      peakPnlBps: 0,
      lastQuoteAtMs: 0,
      quoting: false,
      lastQuote: solIn,
      extended: false,
      exitAttempted: false,
      dropped: false,
      peakPoolSol: 0n,
      sawLp: false,
    };
    if (pool && (!curve || curve.complete)) {
      row.swap = swapFromPool(mint, poolPk, pool, tokenProgram);
    } else if (curve) {
      row.pump = {
        venue: 'pump',
        mint,
        bondingCurve: bondingCurvePda(mint),
        quoteMint: NATIVE_MINT,
        baseTokenProgram: tokenProgram,
        creator: curve.creator,
        initialRealTokenReserves: curve.realTokenReserves,
      };
    }
    this.watched.set(key, row);
    this.persist();
    this.subscribe(row);
    if (basis === null) {
      logger.info(
        { mint: key, tokens: tokens.toString(), entrySol: solToString(solIn), markSol: solToString(marked) },
        'Recovered open position. No buy transaction was found, so entry is the current sell value.',
      );
    } else {
      logger.info(
        { mint: key, tokens: tokens.toString(), entrySol: solToString(solIn), markSol: solToString(marked) },
        'Recovered open position. Entry is the SOL from the buy transaction.',
      );
    }
    return true;
  }

  private async buyCostBasis(mint: PublicKey, tokenProgram: PublicKey): Promise<bigint | null> {
    try {
      const ata = getAssociatedTokenAddressSync(mint, this.owner, false, tokenProgram);
      const signatures = await this.connection.getSignaturesForAddress(ata, { limit: 20 });
      let looked = 0;
      for (const row of signatures) {
        if (row.err || looked >= 8) {
          continue;
        }
        looked += 1;
        const tx = await this.connection.getTransaction(row.signature, { maxSupportedTransactionVersion: 0 });
        if (!tx) {
          continue;
        }
        const fill = fillFromTransaction(tx, this.owner, mint);
        if (fill && fill.solIn > 0n && fill.tokens > 0n) {
          return fill.solIn;
        }
      }
    } catch (error) {
      logger.debug({ mint: mint.toBase58(), error }, 'Could not read a buy cost basis for a recovered bag');
    }
    return null;
  }

  private raydiumSeller?: (mint: PublicKey, amount: bigint) => Promise<boolean>;

  setRaydiumSeller(seller: (mint: PublicKey, amount: bigint) => Promise<boolean>) {
    this.raydiumSeller = seller;
  }

  private async sellRaydium(row: Watched, amount: bigint): Promise<boolean> {
    if (!row.raydium || !this.raydiumSeller) {
      return false;
    }
    const sold = await this.raydiumSeller(row.mint, amount);
    if (sold) {
      logger.info({ mint: row.mint.toBase58(), route: 'raydium' }, 'Sell route: Raydium');
    }
    return sold;
  }

  private subscribe(row: Watched) {
    if (!this.config.useWebsocket) {
      return;
    }
    const key = row.mint.toBase58();
    if (this.subs.has(key)) {
      return;
    }
    const account = row.raydium
      ? row.raydium.quoteVault
      : row.swap
        ? row.swap.poolQuoteTokenAccount
        : bondingCurvePda(row.mint);
    try {
      const sub = this.connection.onAccountChange(account, () => {
        void this.tick(key);
      });
      this.subs.set(key, sub);
    } catch (error) {
      logger.debug({ mint: key, error }, 'Price subscription failed. Polling will continue.');
    }
  }

  private async tickAll() {
    const mints = [...this.watched.keys()];
    if (mints.length === 0) {
      return;
    }
    await Promise.all(mints.map((mint) => this.tick(mint)));
  }

  private async tick(mint: string) {
    const row = this.watched.get(mint);
    if (!row) {
      return;
    }
    try {
      if (row.quoting) {
        this.warnQuoteGap(row, Date.now());
        return;
      }
      row.quoting = true;
      let quote: { sol: bigint; real: bigint; lpSupply?: bigint; poolMissing?: boolean } | null;
      try {
        quote = await withRpcPriority(() => this.quote(row));
      } finally {
        row.quoting = false;
      }
      const now = Date.now();
      if (row.dropped || !this.watched.has(mint)) {
        return;
      }
      if (!quote) {
        this.warnQuoteGap(row, now);
        return;
      }
      if (row.lastQuoteAtMs > 0 && now - row.lastQuoteAtMs > 3_000) {
        logger.warn(
          { mint, gapMs: now - row.lastQuoteAtMs },
          'No fresh price quote for more than 3s',
        );
      }
      row.lastQuoteAtMs = now;
      const decision = evaluateExit({
        solIn: row.solIn,
        quoteSol: quote.sol,
        takeProfitPercent: this.config.takeProfitPercent,
        stopLossPercent: this.config.stopLossPercent,
        belowStopStreak: row.streak,
        confirmations: this.config.confirmations,
        openedAtMs: row.openedAtMs,
        nowMs: Date.now(),
        graceMs: this.config.graceMs,
        durationMs: this.config.priceCheckDurationMs,
        peakQuoteSol: row.peakQuote,
        trailingActivatePct: this.config.trailingActivatePct,
        trailingStopPct: this.config.trailingStopPct,
        trailLockMinPnlPct: this.config.trailLockMinPnlPct,
        extendMinPnlPct: this.config.extendMinPnlPct,
        maxHoldMs: this.config.maxHoldMs,
      });
      row.streak = decision.streak;
      row.peakQuote = decision.peakQuoteSol;
      row.peakPnlBps = Math.max(row.peakPnlBps, decision.pnlBps);
      if (quote.sol > 0n) {
        row.lastQuote = quote.sol;
      }
      if (row.dropped || !this.watched.has(mint)) {
        return;
      }
      if (row.selling) {
        return;
      }
      if (decision.extended) {
        row.extended = true;
      }
      const deadline = row.extended ? this.config.maxHoldMs : this.config.priceCheckDurationMs;
      const forced = this.forcedPoolExit(row, quote);
      let exitDecision = forced ?? decision.decision;
      if (!row.exitAttempted && deadline > 0 && now - row.openedAtMs > deadline + 30_000) {
        exitDecision = 'watchdog';
        logger.error(
          { mint, position: row.id, ageMs: now - row.openedAtMs, deadlineMs: deadline },
          'Watchdog: position is past the price-check window with no exit attempt. Forcing a sell.',
        );
      }
      const pnlPercent = (decision.pnlBps / 100).toFixed(2);
      const pnlEvery = Math.max(0, this.config.pnlLogIntervalMs);
      if (quote.sol > 0n && pnlEvery > 0 && now - row.lastPnlLogMs >= pnlEvery) {
        row.lastPnlLogMs = now;
        logger.info(
          { mint, pnlPercent, valueSol: solToString(quote.sol), entrySol: solToString(row.solIn), tokens: row.tokens.toString() },
          'Position PnL',
        );
      }
      if (exitDecision === 'hold') {
        return;
      }
      if (row.stuck && (quote.real !== row.stuckReal || now >= row.nextSellAtMs)) {
        row.stuck = false;
      }
      const action = exitShouldSend({
        decision: exitDecision,
        pending: row.pendingExit,
        nowMs: now,
        nextSellAtMs: row.nextSellAtMs,
        stuck: row.stuck,
      });
      if (action === 'wait') {
        this.repeat(
          row,
          row.stuck
            ? 'Exit is due, but the sell is stuck on a program error and will not be resent unchanged.'
            : 'Exit is due, but the last sell is still in its retry wait.',
          {
            reason: exitDecision,
            pnlPercent,
            retryInMs: Math.max(0, row.nextSellAtMs - now),
          },
        );
        return;
      }
      if (row.holdForGrowth && quote.real <= row.lastRealLamports && exitDecision === 'timeout') {
        row.quietSkips += 1;
        if (this.config.maxDustSells > 0 && row.quietSkips >= this.config.maxDustSells) {
          if (!this.exitLock.tryEnter(row.id)) {
            return;
          }
          try {
            logger.error(
              { mint, realSol: solToString(quote.real), quietSkips: row.quietSkips },
              'Position abandoned. Real SOL did not grow, so another sell would only spend fees.',
            );
            this.forget(mint, 'abandoned');
          } finally {
            this.exitLock.finish(row.id, true);
          }
          return;
        }
        const delay = Math.min(300_000, this.config.sellRetryIntervalMs * Math.max(1, row.quietSkips));
        row.nextSellAtMs = now + delay;
        this.repeat(row, 'Curve SOL has not grown. The sell waits instead of sending again.', {
          realSol: solToString(quote.real),
          retryInMs: delay,
        });
        return;
      }
      if (!this.exitLock.tryEnter(row.id, now)) {
        this.releaseStaleExitLock(row, now);
        if (!this.exitLock.tryEnter(row.id, now)) {
          this.repeat(row, 'Exit is due, but another sell still holds the exit lock.', {
            lock: this.exitLock.phase(row.id),
            ageMs: this.exitLock.ageMs(row.id, now),
          });
          return;
        }
      }
      let closed = false;
      try {
        logger.info(
          { mint, reason: exitDecision, pnlPercent, valueSol: solToString(quote.sol), entrySol: solToString(row.solIn) },
          exitDecision === 'take-profit'
            ? 'Take profit triggered. Sending the sell.'
            : exitDecision === 'stop-loss'
              ? 'Stop loss triggered. Sending the sell.'
              : exitDecision === 'trailing-stop'
                ? 'Trailing stop triggered. Sending the sell.'
                : exitDecision === 'pool-drain'
                  ? 'Pool drain triggered. Sending the sell.'
                  : exitDecision === 'pool-lp-removed'
                    ? 'LP removed. Sending the sell.'
                    : exitDecision === 'watchdog'
                      ? 'Watchdog triggered. Sending the sell.'
                      : 'Price check timed out. Sending the sell.',
        );
        row.exitAttempted = true;
        row.pendingExit = exitDecision;
        // Trailing stops use the same send as every other exit: cached blockhash,
        // cached sell accounts, and SELL_COMPUTE_UNIT_PRICE.
        closed = await this.sell(row, exitDecision, quote.real);
      } finally {
        this.exitLock.finish(row.id, closed);
      }
    } catch (error) {
      this.warnQuoteGap(row, Date.now());
      if (isTransientRpcError(error)) {
        return;
      }
      this.repeat(
        row,
        'Price check failed. The position stays open and polling will continue.',
        { err: serializeLogError(error) },
        'error',
      );
    }
  }

  private warnQuoteGap(row: Watched, now: number) {
    if (row.lastQuoteAtMs <= 0 || now - row.lastQuoteAtMs <= 3_000) {
      return;
    }
    this.repeat(row, 'No fresh price quote for more than 3s', { gapMs: now - row.lastQuoteAtMs }, 'error');
  }

  private forcedPoolExit(
    row: Watched,
    quote: { sol: bigint; real: bigint; lpSupply?: bigint; poolMissing?: boolean },
  ): ExitDecision | null {
    const drainPct = this.config.poolDrainPct ?? 0;
    const lpCheck = this.config.poolLpCheck ?? false;
    if (!row.swap && quote.lpSupply === undefined && !quote.poolMissing) {
      return null;
    }
    if (quote.poolMissing && lpCheck) {
      return 'pool-lp-removed';
    }
    const peak = row.peakPoolSol > 0n ? row.peakPoolSol : quote.real;
    const reason = poolGuardReason({
      peakSol: peak,
      sol: quote.real,
      lpSupply: quote.lpSupply ?? null,
      sawLp: row.sawLp,
      poolMissing: false,
      drainPct,
      lpCheck,
    });
    if (quote.real > row.peakPoolSol) {
      row.peakPoolSol = quote.real;
    }
    if ((quote.lpSupply ?? 0n) > 0n) {
      row.sawLp = true;
    }
    if (reason === 'LP was removed') {
      return 'pool-lp-removed';
    }
    if (reason) {
      return 'pool-drain';
    }
    return null;
  }

  private async quote(row: Watched): Promise<{ sol: bigint; real: bigint; lpSupply?: bigint; poolMissing?: boolean } | null> {
    if (row.raydium) {
      const [base, quote] = await Promise.all([
        this.connection.getTokenAccountBalance(row.raydium.baseVault, this.connection.commitment),
        this.connection.getTokenAccountBalance(row.raydium.quoteVault, this.connection.commitment),
      ]);
      const baseAmount = BigInt(base.value.amount);
      const quoteAmount = BigInt(quote.value.amount);
      const gross = baseAmount + row.tokens <= 0n ? 0n : (quoteAmount * row.tokens) / (baseAmount + row.tokens);
      const fee = (gross * 25n) / 10_000n;
      return { sol: gross > fee ? gross - fee : 0n, real: quoteAmount };
    }
    const curvePk = bondingCurvePda(row.mint);
    const curveInfo = await this.connection.getAccountInfo(curvePk);
    const curve = curveInfo ? decodeBondingCurve(curveInfo.data as Buffer) : null;
    if (curve && !curve.complete) {
      const protocol = curveFee(curve.creatorFeeBps);
      const adjust = this.config.dryRun ? this.trader.dryRunCurveAdjust(row.mint.toBase58()) : undefined;
      let virtualToken = curve.virtualTokenReserves;
      let virtualQuote = curve.virtualQuoteReserves;
      let realQuote = curve.realQuoteReserves;
      if (adjust && virtualToken > adjust.tokensRemoved) {
        virtualToken -= adjust.tokensRemoved;
        virtualQuote += adjust.quoteAdded;
        realQuote += adjust.quoteAdded;
      }
      const virtual = quoteBondingCurveSell(row.tokens, virtualToken, virtualQuote, BONDING_CURVE_PROTOCOL_FEE_BPS, protocol);
      const sol = cappedSellQuote(virtual, realQuote);
      return { sol, real: realQuote };
    }
    const poolPk = row.swap?.pool ?? canonicalPumpPoolPda(row.mint);
    const poolInfo = await this.connection.getAccountInfo(poolPk);
    const pool = poolInfo ? decodePumpSwapPool(poolInfo.data as Buffer) : null;
    if (!poolInfo && row.swap && this.config.poolLpCheck) {
      return { sol: 0n, real: 0n, poolMissing: true };
    }
    if (!pool || (!isSolQuoteMint(pool.baseMint) && !isSolQuoteMint(pool.quoteMint))) {
      if (curve?.complete) {
        this.repeat(row, 'Bonding curve graduated and the PumpSwap pool is not available yet.', {});
      }
      return null;
    }
    if (!row.swap) {
      row.swap = swapFromPool(row.mint, poolPk, pool, row.tokenProgram);
      row.pump = undefined;
      this.persist();
      logger.info({ mint: row.mint.toBase58(), pool: poolPk.toBase58() }, 'Position graduated to PumpSwap. Price and sells now use the pool.');
    }
    const [base, quote] = await Promise.all([
      this.connection.getTokenAccountBalance(pool.poolBaseTokenAccount),
      this.connection.getTokenAccountBalance(pool.poolQuoteTokenAccount),
    ]);
    const realBase = BigInt(base.value.amount);
    const realQuote = BigInt(quote.value.amount);
    const adjust = this.config.dryRun ? this.trader.dryRunCurveAdjust(row.mint.toBase58()) : undefined;
    let baseReserve = realBase;
    let quoteReserve = realQuote + (pool.virtualQuoteReserves > 0n ? pool.virtualQuoteReserves : 0n);
    let real = !isSolQuoteMint(pool.baseMint) ? realQuote : realBase;
    if (adjust) {
      if (!isSolQuoteMint(pool.baseMint)) {
        if (baseReserve > adjust.tokensRemoved) baseReserve -= adjust.tokensRemoved;
        quoteReserve += adjust.quoteAdded;
        real += adjust.quoteAdded;
      } else {
        if (quoteReserve > adjust.tokensRemoved) quoteReserve -= adjust.tokensRemoved;
        baseReserve += adjust.quoteAdded;
        real += adjust.quoteAdded;
      }
    }
    const fee = PUMPSWAP_LP_FEE_BPS + PUMPSWAP_PROTOCOL_FEE_BPS + (pool.creatorFeeBps > 0n ? pool.creatorFeeBps : PUMPSWAP_CREATOR_FEE_BPS);
    const tokenIsBase = !isSolQuoteMint(pool.baseMint);
    const virtual = tokenIsBase
      ? quotePumpSwapSell(row.tokens, baseReserve, quoteReserve, fee)
      : quotePumpSwapBuy(row.tokens, baseReserve, quoteReserve, fee);
    return { sol: cappedSellQuote(virtual, real), real, lpSupply: pool.lpSupply };
  }

  private async sell(row: Watched, reason: ExitDecision, realLamports: bigint): Promise<boolean> {
    row.selling = true;
    try {
      const balance = await this.tokenBalance(row);
      if (balance <= 0n) {
        this.forget(row.mint.toBase58(), 'balance is already zero');
        return true;
      }
      row.tokens = balance;
      if (await this.trader.attemptJupiterSell(row.mint, balance, row.lastQuote, false)) {
        logger.info({ mint: row.mint.toBase58(), route: 'jupiter', reason }, 'Sell route: Jupiter');
        this.forget(row.mint.toBase58(), reason);
        return true;
      }
      const sold = row.raydium
        ? await this.sellRaydium(row, balance)
        : row.swap
          ? await this.trader.sellPumpSwap(row.swap, balance, { skipWatch: true })
          : row.pump
            ? await this.trader.sellPump(row.pump, balance, { skipWatch: true })
            : false;
      if (sold !== true && (await this.trader.attemptJupiterSell(row.mint, balance, row.lastQuote, true))) {
        logger.info({ mint: row.mint.toBase58(), route: 'jupiter', reason }, 'Sell route: Jupiter');
        this.forget(row.mint.toBase58(), reason);
        return true;
      }
      const left = await this.tokenBalance(row);
      row.tokens = left;
      if (sold === 'abandoned' || sold === 'unsimulatable') {
        this.forget(row.mint.toBase58(), sold);
        return true;
      }
      if (sold === 'stuck') {
        row.stuck = true;
        row.stuckReal = realLamports;
        row.pendingExit = reason;
        row.nextSellAtMs = Date.now() + 600_000;
        return false;
      }
      if (left <= 0n || (this.config.dryRun && sold === true)) {
        logger.info({ mint: row.mint.toBase58(), reason, entrySol: solToString(row.solIn) }, 'Position sold');
        this.forget(row.mint.toBase58(), reason);
        return true;
      }
      row.pendingExit = reason;
      const delay = this.config.sellRetryIntervalMs;
      row.nextSellAtMs = Date.now() + delay;
      if (sold === 'dust' || sold === 'partial') {
        if (sold === 'dust') {
          row.holdForGrowth = true;
          row.lastRealLamports = realLamports;
          row.quietSkips = 0;
        } else {
          row.holdForGrowth = false;
        }
        this.repeat(
          row,
          sold === 'dust'
            ? 'Sell is waiting for the curve to hold more SOL. It will not be retried immediately.'
            : 'Partial sell landed. The next sell waits out the retry interval.',
          {
            remaining: left.toString(),
            realSol: solToString(realLamports),
            retryInMs: delay,
          },
        );
        return false;
      }
      this.repeat(row, 'Sell did not clear the balance. It will be retried.', { retryInMs: delay }, 'error');
      return false;
    } finally {
      row.selling = false;
    }
  }

  private async tokenBalance(row: Watched): Promise<bigint> {
    if (this.config.dryRun) {
      const virtual = this.trader.trackedDryRunTokens(row.mint.toBase58());
      if (virtual !== undefined && virtual > 0n) {
        return virtual;
      }
    }
    try {
      const ata = getAssociatedTokenAddressSync(row.mint, this.owner, false, row.tokenProgram);
      const balance = await this.connection.getTokenAccountBalance(ata);
      return BigInt(balance.value.amount);
    } catch {
      return 0n;
    }
  }

  private repeat(row: Watched, message: string, extra: Record<string, unknown>, level: 'info' | 'error' = 'info') {
    const every = Math.max(1_000, this.config.repeatLogMs || 60_000);
    const now = Date.now();
    if (now - row.lastRepeatLogMs < every) {
      return;
    }
    row.lastRepeatLogMs = now;
    logger[level]({ mint: row.mint.toBase58(), ...extra }, message);
  }

  private async recheckExits() {
    const now = Date.now();
    for (const [mint, row] of this.watched) {
      if (row.dropped || row.selling) {
        continue;
      }
      const phase = this.exitLock.phase(row.id);
      const due = row.pendingExit !== null && now >= row.nextSellAtMs;
      if (!phase && !due) {
        continue;
      }
      await this.tick(mint);
    }
  }

  private releaseStaleExitLock(row: Watched, now: number) {
    const phase = this.exitLock.phase(row.id);
    if (!phase) {
      return;
    }
    const age = this.exitLock.ageMs(row.id, now);
    const closedWhileOpen = phase === 'closed';
    const exitFinished = phase === 'exiting' && !row.selling && age >= 15_000;
    if (!closedWhileOpen && !exitFinished) {
      return;
    }
    logger.warn(
      { mint: row.mint.toBase58(), position: row.id, lock: phase, ageMs: age },
      'Released a stale exit lock so the sell can be sent.',
    );
    this.exitLock.release(row.id);
  }

  private forget(mint: string, reason: string) {
    const row = this.watched.get(mint);
    if (!row || row.dropped) {
      return;
    }
    row.dropped = true;
    const sub = this.subs.get(mint);
    if (sub !== undefined) {
      this.connection.removeAccountChangeListener(sub).catch(() => undefined);
      this.subs.delete(mint);
    }
    this.watched.delete(mint);
    this.exitLock.release(row.id);
    this.persist();
    this.onClosed?.();
    const record = positionCloseRecord(reason);
    const holdMs = Date.now() - row.openedAtMs;
    if (!record.fills) {
      logger.info(
        { mint, position: row.id, reason, solIn: solToString(row.solIn), holdMs },
        record.message,
      );
      this.trader.noteClosed(mint, reason, null);
      return;
    }
    const solOut = row.lastQuote;
    const pnlLamports = solOut - row.solIn;
    const pnlPct = row.solIn > 0n ? (Number(pnlLamports) * 100) / Number(row.solIn) : 0;
    const peakPct = (row.peakPnlBps / 100).toFixed(2);
    logger.info(
      {
        mint,
        position: row.id,
        reason,
        solIn: solToString(row.solIn),
        solOut: solToString(solOut),
        pnlPct: pnlPct.toFixed(2),
        peakPnlPct: peakPct,
        holdMs,
      },
      record.message,
    );
    this.trader.noteClosed(mint, reason, pnlLamports);
  }

  private persist() {
    const dir = path.dirname(FILE);
    fs.mkdirSync(dir, { recursive: true });
    const rows = [...this.watched.values()].map((row) => ({
      mint: row.mint.toBase58(),
      tokenProgram: row.tokenProgram.toBase58(),
      tokens: row.tokens.toString(),
      solIn: row.solIn.toString(),
      openedAtMs: row.openedAtMs,
      pool: row.swap?.pool.toBase58(),
    }));
    fs.writeFileSync(FILE, JSON.stringify(rows, null, 2));
  }

  private logOpened(row: Watched) {
    const take = row.solIn + (row.solIn * BigInt(this.config.takeProfitPercent)) / 100n;
    const stop = row.solIn - (row.solIn * BigInt(this.config.stopLossPercent)) / 100n;
    logger.info(
      {
        mint: row.mint.toBase58(),
        tokens: row.tokens.toString(),
        entrySol: solToString(row.solIn),
        takeProfitSol: solToString(take),
        stopLossSol: solToString(stop),
      },
      'Position opened',
    );
  }
}

function curveFee(creatorFeeBps: bigint): bigint {
  if (creatorFeeBps > 0n && creatorFeeBps <= 2_000n) {
    return creatorFeeBps;
  }
  return BONDING_CURVE_CREATOR_FEE_BPS;
}

function swapFromPool(mint: PublicKey, poolPk: PublicKey, pool: ReturnType<typeof decodePumpSwapPool>, tokenProgram: PublicKey): PumpSwapPosition {
  const decoded = pool!;
  const tokenIsBase = !isSolQuoteMint(decoded.baseMint);
  return {
    venue: 'pumpswap',
    mint,
    pool: poolPk,
    baseMint: decoded.baseMint,
    quoteMint: decoded.quoteMint,
    poolBaseTokenAccount: decoded.poolBaseTokenAccount,
    poolQuoteTokenAccount: decoded.poolQuoteTokenAccount,
    baseTokenProgram: tokenIsBase ? tokenProgram : TOKEN_PROGRAM_ID,
    quoteTokenProgram: tokenIsBase ? TOKEN_PROGRAM_ID : tokenProgram,
    coinCreator: decoded.coinCreator,
    creatorFeeBps: decoded.creatorFeeBps,
    virtualQuoteReserves: decoded.virtualQuoteReserves > 0n ? decoded.virtualQuoteReserves : 0n,
    tokenIsBase,
  };
}

const FILLED_EXITS = new Set([
  'take-profit',
  'stop-loss',
  'trailing-stop',
  'timeout',
  'max-hold',
  'watchdog',
  'pool-drain',
  'pool-lp-removed',
]);

/** A filled exit books proceeds. Abandoned, unsimulatable, and empty balances do not. */
export function positionCloseRecord(reason: string): { message: string; fills: boolean } {
  if (FILLED_EXITS.has(reason)) {
    return { message: 'Position closed', fills: true };
  }
  return { message: `Position not sold: ${reason}`, fills: false };
}

function solToString(lamports: bigint): string {
  return (Number(lamports) / 1_000_000_000).toFixed(6);
}

async function mark(
  connection: Connection,
  mint: PublicKey,
  tokens: bigint,
  curve: ReturnType<typeof decodeBondingCurve>,
  pool: ReturnType<typeof decodePumpSwapPool>,
): Promise<bigint> {
  if (curve && !curve.complete) {
    return cappedSellQuote(
      quoteBondingCurveSell(tokens, curve.virtualTokenReserves, curve.virtualQuoteReserves),
      curve.realQuoteReserves,
    );
  }
  if (!pool) {
    return 0n;
  }
  const [base, quote] = await Promise.all([
    connection.getTokenAccountBalance(pool.poolBaseTokenAccount),
    connection.getTokenAccountBalance(pool.poolQuoteTokenAccount),
  ]);
  const fee = PUMPSWAP_LP_FEE_BPS + PUMPSWAP_PROTOCOL_FEE_BPS + PUMPSWAP_CREATOR_FEE_BPS;
  const baseReserve = BigInt(base.value.amount);
  const quoteReserve = BigInt(quote.value.amount);
  const virtualQuote = quoteReserve + (pool.virtualQuoteReserves > 0n ? pool.virtualQuoteReserves : 0n);
  const solIsBase = isSolQuoteMint(pool.baseMint);
  const virtual = solIsBase
    ? quotePumpSwapBuy(tokens, baseReserve, virtualQuote, fee)
    : quotePumpSwapSell(tokens, baseReserve, virtualQuote, fee);
  return cappedSellQuote(virtual, solIsBase ? baseReserve : quoteReserve);
}
