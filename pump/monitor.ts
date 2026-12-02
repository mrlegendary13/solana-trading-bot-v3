import { Connection, PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import fs from 'fs';
import path from 'path';
import { logger, serializeLogError } from '../helpers/logger';
import { isTransientRpcError } from '../helpers/rpc-error';
import { evaluateExit, exitShouldSend, ExitDecision } from './exit';
import { PumpTrader } from './trader';
import { decodeBondingCurve, decodePumpSwapPool } from './layout';
import { bondingCurvePda, canonicalPumpPoolPda } from './pda';
import { PumpPosition, PumpSwapPosition } from './positions';
import { quoteBondingCurveSell, quotePumpSwapBuy, quotePumpSwapSell } from './quotes';
import { cappedSellQuote } from './sell-guard';
import { ExitLock } from './exit-lock';
import { BONDING_CURVE_CREATOR_FEE_BPS, BONDING_CURVE_PROTOCOL_FEE_BPS, isSolQuoteMint, PUMPSWAP_CREATOR_FEE_BPS, PUMPSWAP_LP_FEE_BPS, PUMPSWAP_PROTOCOL_FEE_BPS } from './constants';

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
}

const FILE = path.join(process.cwd(), 'data', 'positions.json');

export class PositionMonitor {
  private readonly watched = new Map<string, Watched>();
  private readonly subs = new Map<string, number>();
  private readonly exitLock = new ExitLock();
  private timer?: NodeJS.Timeout;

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
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
    }
    for (const sub of this.subs.values()) {
      this.connection.removeAccountChangeListener(sub).catch(() => undefined);
    }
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
  }) {
    const row: Watched = {
      mint: input.mint,
      tokenProgram: input.tokenProgram,
      tokens: input.tokens,
      solIn: input.solIn > 0n ? input.solIn : 1n,
      openedAtMs: Date.now(),
      streak: 0,
      pump: input.pump,
      swap: input.swap,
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
    };
    this.watched.set(input.mint.toBase58(), row);
    this.persist();
    this.subscribe(row);
    this.logOpened(row);
  }

  async reconcile() {
    const programs = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];
    for (const program of programs) {
      const accounts = await this.connection.getParsedTokenAccountsByOwner(this.owner, { programId: program });
      for (const account of accounts.value) {
        const info = account.account.data.parsed.info;
        const amount = BigInt(info.tokenAmount.amount);
        if (amount <= 0n || info.mint === NATIVE_MINT.toBase58()) {
          continue;
        }
        await this.adopt(new PublicKey(info.mint), program, amount);
      }
    }
    logger.info({ open: this.watched.size }, 'Rebuilt open positions from the wallet');
  }

  private async adopt(mint: PublicKey, tokenProgram: PublicKey, tokens: bigint) {
    const key = mint.toBase58();
    if (this.watched.has(key)) {
      this.watched.get(key)!.tokens = tokens;
      return;
    }
    const curveInfo = await this.connection.getAccountInfo(bondingCurvePda(mint));
    const curve = curveInfo ? decodeBondingCurve(curveInfo.data as Buffer) : null;
    const poolPk = canonicalPumpPoolPda(mint);
    const poolInfo = !curve || curve.complete ? await this.connection.getAccountInfo(poolPk) : null;
    const pool = poolInfo ? decodePumpSwapPool(poolInfo.data as Buffer) : null;
    if (!curve && !pool) {
      return;
    }
    const marked = await mark(this.connection, mint, tokens, curve, pool);
    if (marked < this.config.minRecoveredValueLamports) {
      logger.info(
        { mint: key, valueSol: solToString(marked), tokens: tokens.toString() },
        'Recovered position is below MIN_RECOVERED_VALUE_SOL. It will not be watched or sold.',
      );
      return;
    }
    const solIn = marked;
    const row: Watched = {
      mint,
      tokenProgram,
      tokens,
      solIn,
      openedAtMs: Date.now(),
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
    logger.info(
      { mint: key, tokens: tokens.toString(), entrySol: solToString(solIn) },
      'Recovered open position. Entry is marked to the current sell value so an old coin is not stop-sold immediately.',
    );
  }

  private subscribe(row: Watched) {
    if (!this.config.useWebsocket) {
      return;
    }
    const key = row.mint.toBase58();
    if (this.subs.has(key)) {
      return;
    }
    const account = row.swap ? row.swap.poolQuoteTokenAccount : bondingCurvePda(row.mint);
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
    if (!row || row.selling) {
      return;
    }
    try {
      const quote = await this.quote(row);
      if (!quote) {
        return;
      }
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
      });
      row.streak = decision.streak;
      const pnlPercent = (decision.pnlBps / 100).toFixed(2);
      const now = Date.now();
      const pnlEvery = Math.max(0, this.config.pnlLogIntervalMs);
      if (pnlEvery > 0 && now - row.lastPnlLogMs >= pnlEvery) {
        row.lastPnlLogMs = now;
        logger.info(
          { mint, pnlPercent, valueSol: solToString(quote.sol), entrySol: solToString(row.solIn), tokens: row.tokens.toString() },
          'Position PnL',
        );
      }
      if (decision.decision === 'hold') {
        return;
      }
      if (row.stuck && (quote.real !== row.stuckReal || now >= row.nextSellAtMs)) {
        row.stuck = false;
      }
      const action = exitShouldSend({
        decision: decision.decision,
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
            reason: decision.decision,
            pnlPercent,
            retryInMs: Math.max(0, row.nextSellAtMs - now),
          },
        );
        return;
      }
      if (row.holdForGrowth && quote.real <= row.lastRealLamports && decision.decision === 'timeout') {
        row.quietSkips += 1;
        if (this.config.maxDustSells > 0 && row.quietSkips >= this.config.maxDustSells) {
          if (!this.exitLock.tryEnter(mint)) {
            return;
          }
          try {
            logger.error(
              { mint, realSol: solToString(quote.real), quietSkips: row.quietSkips },
              'Position abandoned. Real SOL did not grow, so another sell would only spend fees.',
            );
            this.forget(mint, 'abandoned');
          } finally {
            this.exitLock.finish(mint, true);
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
      if (!this.exitLock.tryEnter(mint)) {
        return;
      }
      let closed = false;
      try {
        logger.info(
          { mint, reason: decision.decision, pnlPercent, valueSol: solToString(quote.sol), entrySol: solToString(row.solIn) },
          decision.decision === 'take-profit'
            ? 'Take profit triggered. Sending the sell.'
            : decision.decision === 'stop-loss'
              ? 'Stop loss triggered. Sending the sell.'
              : 'Price check timed out. Sending the sell.',
        );
        row.pendingExit = decision.decision;
        closed = await this.sell(row, decision.decision, quote.real);
      } finally {
        this.exitLock.finish(mint, closed);
      }
    } catch (error) {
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

  private async quote(row: Watched): Promise<{ sol: bigint; real: bigint } | null> {
    const curvePk = bondingCurvePda(row.mint);
    const curveInfo = await this.connection.getAccountInfo(curvePk);
    const curve = curveInfo ? decodeBondingCurve(curveInfo.data as Buffer) : null;
    if (curve && !curve.complete) {
      const protocol = curveFee(curve.creatorFeeBps);
      const virtual = quoteBondingCurveSell(
        row.tokens,
        curve.virtualTokenReserves,
        curve.virtualQuoteReserves,
        BONDING_CURVE_PROTOCOL_FEE_BPS,
        protocol,
      );
      const sol = cappedSellQuote(virtual, curve.realQuoteReserves);
      return { sol, real: curve.realQuoteReserves };
    }
    const poolPk = row.swap?.pool ?? canonicalPumpPoolPda(row.mint);
    const poolInfo = await this.connection.getAccountInfo(poolPk);
    const pool = poolInfo ? decodePumpSwapPool(poolInfo.data as Buffer) : null;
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
    const quoteReserve = realQuote + (pool.virtualQuoteReserves > 0n ? pool.virtualQuoteReserves : 0n);
    const fee = PUMPSWAP_LP_FEE_BPS + PUMPSWAP_PROTOCOL_FEE_BPS + (pool.creatorFeeBps > 0n ? pool.creatorFeeBps : PUMPSWAP_CREATOR_FEE_BPS);
    const tokenIsBase = !isSolQuoteMint(pool.baseMint);
    const virtual = tokenIsBase
      ? quotePumpSwapSell(row.tokens, realBase, quoteReserve, fee)
      : quotePumpSwapBuy(row.tokens, realBase, quoteReserve, fee);
    const real = tokenIsBase ? realQuote : realBase;
    return { sol: cappedSellQuote(virtual, real), real };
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
      const sold = row.swap
        ? await this.trader.sellPumpSwap(row.swap, balance, { skipWatch: true })
        : row.pump
          ? await this.trader.sellPump(row.pump, balance, { skipWatch: true })
          : false;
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

  private forget(mint: string, reason: string) {
    if (!this.watched.has(mint)) {
      return;
    }
    const sub = this.subs.get(mint);
    if (sub !== undefined) {
      this.connection.removeAccountChangeListener(sub).catch(() => undefined);
      this.subs.delete(mint);
    }
    this.watched.delete(mint);
    this.persist();
    if (reason !== 'abandoned' && reason !== 'unsimulatable') {
      logger.info({ mint, reason }, 'Position closed');
    }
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
