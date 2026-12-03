import { AccountInfo, Connection, PublicKey } from '@solana/web3.js';
import { logger } from '../helpers/logger';
import { isSolQuoteMint, orientSolPair } from './constants';
import { CreatePoolEvent, PumpCreateEvent } from './events';
import { PumpFilterConfig } from './filters';
import { decodeBondingCurve, decodePumpSwapPool } from './layout';
import { bondingCurvePda } from './pda';
import { buildSample, dueForSample, RecordWriter, recordRejectReason, SightRecord } from './record-format';
import { curveProgressPercent, marketCapLamports } from './quotes';
import { tokenAccountAmount } from './static-accounts';
import { BuyerTracker } from './tracking';

export interface RecorderConfig {
  dir: string;
  sampleMs: number;
  durationMs: number;
  maxConcurrent: number;
  filters: PumpFilterConfig;
  maxSameSlotBuys: number;
}

interface Tracked {
  mint: PublicKey;
  venue: 'pump' | 'pumpswap';
  creator: string;
  seenAt: number;
  mayhem: boolean;
  supply: bigint;
  initialRealToken: bigint;
  lastSampleAt: number;
  lastNotifyAt: number;
  lastRealSol: bigint | null;
  virtualSol: bigint;
  virtualToken: bigint;
  realSol: bigint;
  realToken: bigint;
  complete: boolean;
  migrated: boolean;
  subs: number[];
  haveReserves: boolean;
}

/**
 * Watches new pump.fun and PumpSwap coins and appends samples.
 * Websocket account notifications supply the reserves. A poll runs only when a
 * mint has gone a full sample interval with no notification.
 */
export class MintRecorder {
  private readonly tracked = new Map<string, Tracked>();
  private readonly writer: RecordWriter;
  private sweep?: NodeJS.Timeout;
  private summary?: NodeJS.Timeout;
  private mintsRecorded = 0;
  private samplesWritten = 0;
  private rpcReads = 0;
  private windowRpc = 0;
  private windowStarted = Date.now();
  private stopped = false;

  constructor(
    private readonly connection: Connection,
    private readonly buyers: BuyerTracker,
    private readonly config: RecorderConfig,
  ) {
    this.writer = new RecordWriter(config.dir);
  }

  start() {
    const every = Math.max(250, this.config.sampleMs);
    this.sweep = setInterval(() => {
      void this.sweepOnce();
    }, every);
    this.summary = setInterval(() => this.logSummary(), 600_000);
    logger.info(
      {
        dir: this.config.dir,
        sampleMs: this.config.sampleMs,
        durationMs: this.config.durationMs,
        maxConcurrent: this.config.maxConcurrent,
      },
      'RECORD_MODE is on. Detection only: no buys, no sells, no private key.',
    );
  }

  stop() {
    this.stopped = true;
    if (this.sweep) {
      clearInterval(this.sweep);
    }
    if (this.summary) {
      clearInterval(this.summary);
    }
    for (const row of this.tracked.values()) {
      this.dropSubs(row);
    }
    this.tracked.clear();
    this.writer.close();
    this.logSummary();
  }

  async observeCreate(event: PumpCreateEvent) {
    const mint = event.mint.toBase58();
    if (this.tracked.has(mint) || this.stopped) {
      return;
    }
    if (this.tracked.size >= this.config.maxConcurrent) {
      logger.info({ mint, tracking: this.tracked.size }, 'Record cap is full. This mint was not tracked.');
      return;
    }
    const curvePk = bondingCurvePda(event.mint);
    const info = await this.readAccount(curvePk);
    const curve = info ? decodeBondingCurve(info.data as Buffer) : null;
    const stats = this.buyers.stats(mint);
    const mayhem = curve?.isMayhemMode ?? event.isMayhemMode;
    const supply = curve?.tokenTotalSupply ?? event.tokenTotalSupply;
    const initialReal = event.realTokenReserves > 0n ? event.realTokenReserves : 793_100_000_000_000n;
    const realSol = curve?.realQuoteReserves ?? 0n;
    const reject = curve
      ? recordRejectReason(
          this.config.filters,
          {
            creator: event.creator,
            quoteMint: curve.quoteMint,
            mayhem,
            complete: curve.complete,
            progressPercent: curveProgressPercent(initialReal, curve.realTokenReserves, curve.complete),
            marketCapLamports: marketCapLamports(curve.virtualQuoteReserves, curve.virtualTokenReserves, supply),
            devBuyLamports: realSol,
            creatorHoldPercent: 0,
            uniqueBuyers: stats.unique,
            realQuoteLamports: realSol,
            blacklisted: false,
          },
          stats.sameSlotBuys,
          this.config.maxSameSlotBuys,
        )
      : 'bonding curve account is missing';
    this.writeSight({
      kind: 'sight',
      ts: Date.now(),
      mint,
      venue: 'pump',
      creator: event.creator.toBase58(),
      createdAtMs: Date.now(),
      mayhem,
      reject,
      initialBuyLamports: realSol.toString(),
      bundled: this.config.maxSameSlotBuys > 0 && stats.sameSlotBuys > this.config.maxSameSlotBuys,
      supply: supply.toString(),
    });
    if (!curve) {
      return;
    }
    const row: Tracked = {
      mint: event.mint,
      venue: 'pump',
      creator: event.creator.toBase58(),
      seenAt: Date.now(),
      mayhem,
      supply,
      initialRealToken: initialReal,
      lastSampleAt: 0,
      lastNotifyAt: Date.now(),
      lastRealSol: null,
      virtualSol: curve.virtualQuoteReserves,
      virtualToken: curve.virtualTokenReserves,
      realSol,
      realToken: curve.realTokenReserves,
      complete: curve.complete,
      migrated: curve.complete,
      subs: [],
      haveReserves: true,
    };
    this.tracked.set(mint, row);
    this.sample(row, Date.now());
    const sub = this.connection.onAccountChange(curvePk, (account) => {
      this.applyCurve(mint, account);
    });
    row.subs.push(sub);
  }

  async observePool(event: CreatePoolEvent) {
    const oriented = orientSolPair(event.baseMint, event.quoteMint);
    if (!oriented) {
      return;
    }
    const mint = oriented.tokenMint.toBase58();
    if (this.tracked.has(mint) || this.stopped) {
      return;
    }
    if (this.tracked.size >= this.config.maxConcurrent) {
      logger.info({ mint, tracking: this.tracked.size }, 'Record cap is full. This mint was not tracked.');
      return;
    }
    const info = await this.readAccount(event.pool);
    const pool = info ? decodePumpSwapPool(info.data as Buffer) : null;
    const mayhem = pool?.isMayhemMode ?? event.isMayhemMode;
    const reject = !isSolQuoteMint(oriented.solMint)
      ? 'quote mint is not SOL'
      : mayhem && this.config.filters.skipMayhem
        ? 'mayhem mode'
        : null;
    const [baseInfo, quoteInfo] = await Promise.all([
      pool ? this.readAccount(pool.poolBaseTokenAccount) : Promise.resolve(null),
      pool ? this.readAccount(pool.poolQuoteTokenAccount) : Promise.resolve(null),
    ]);
    const baseAmount = tokenAccountAmount(baseInfo?.data);
    const quoteAmount = tokenAccountAmount(quoteInfo?.data);
    const tokenIsBase = oriented.tokenIsBase;
    this.writeSight({
      kind: 'sight',
      ts: Date.now(),
      mint,
      venue: 'pumpswap',
      creator: event.creator.toBase58(),
      createdAtMs: Date.now(),
      mayhem,
      reject,
      initialBuyLamports: (tokenIsBase ? quoteAmount : baseAmount).toString(),
      bundled: false,
      supply: '0',
    });
    if (!pool) {
      return;
    }
    const row: Tracked = {
      mint: oriented.tokenMint,
      venue: 'pumpswap',
      creator: event.creator.toBase58(),
      seenAt: Date.now(),
      mayhem,
      supply: 0n,
      initialRealToken: 0n,
      lastSampleAt: 0,
      lastNotifyAt: Date.now(),
      lastRealSol: null,
      virtualSol: (tokenIsBase ? quoteAmount : baseAmount) + (pool.virtualQuoteReserves > 0n ? pool.virtualQuoteReserves : 0n),
      virtualToken: tokenIsBase ? baseAmount : quoteAmount,
      realSol: tokenIsBase ? quoteAmount : baseAmount,
      realToken: tokenIsBase ? baseAmount : quoteAmount,
      complete: false,
      migrated: true,
      subs: [],
      haveReserves: true,
    };
    this.tracked.set(mint, row);
    this.sample(row, Date.now());
    const onVault = (which: 'base' | 'quote') => (account: AccountInfo<Buffer>) => {
      const amount = tokenAccountAmount(account.data);
      if (which === 'base') {
        if (tokenIsBase) {
          row.virtualToken = amount;
          row.realToken = amount;
        } else {
          row.realSol = amount;
          row.virtualSol = amount + (pool.virtualQuoteReserves > 0n ? pool.virtualQuoteReserves : 0n);
        }
      } else if (tokenIsBase) {
        row.realSol = amount;
        row.virtualSol = amount + (pool.virtualQuoteReserves > 0n ? pool.virtualQuoteReserves : 0n);
      } else {
        row.virtualToken = amount;
        row.realToken = amount;
      }
      row.haveReserves = true;
      row.lastNotifyAt = Date.now();
      const now = Date.now();
      if (dueForSample(row.lastSampleAt, now, this.config.sampleMs)) {
        this.sample(row, now);
      }
    };
    row.subs.push(this.connection.onAccountChange(pool.poolBaseTokenAccount, onVault('base')));
    row.subs.push(this.connection.onAccountChange(pool.poolQuoteTokenAccount, onVault('quote')));
  }

  private applyCurve(mint: string, account: AccountInfo<Buffer>) {
    const row = this.tracked.get(mint);
    const curve = row ? decodeBondingCurve(account.data as Buffer) : null;
    if (!row || !curve) {
      return;
    }
    row.virtualSol = curve.virtualQuoteReserves;
    row.virtualToken = curve.virtualTokenReserves;
    row.realSol = curve.realQuoteReserves;
    row.realToken = curve.realTokenReserves;
    row.complete = curve.complete;
    row.migrated = curve.complete;
    row.haveReserves = true;
    row.lastNotifyAt = Date.now();
    if (curve.tokenTotalSupply > 0n) {
      row.supply = curve.tokenTotalSupply;
    }
    const now = Date.now();
    if (dueForSample(row.lastSampleAt, now, this.config.sampleMs)) {
      this.sample(row, now);
    }
  }

  private async sweepOnce() {
    const now = Date.now();
    const quiet: Tracked[] = [];
    for (const [mint, row] of this.tracked) {
      if (now - row.seenAt >= this.config.durationMs) {
        this.drop(mint, row);
        continue;
      }
      if (row.venue === 'pump' && now - row.lastNotifyAt >= this.config.sampleMs) {
        quiet.push(row);
      }
    }
    quiet.sort((a, b) => a.lastNotifyAt - b.lastNotifyAt);
    for (const row of quiet.slice(0, 8)) {
      const info = await this.readAccount(bondingCurvePda(row.mint));
      if (info) {
        this.applyCurve(row.mint.toBase58(), info);
      }
    }
    const after = Date.now();
    for (const row of this.tracked.values()) {
      if (dueForSample(row.lastSampleAt, after, this.config.sampleMs) && row.haveReserves) {
        this.sample(row, after);
      }
    }
  }

  private sample(row: Tracked, now: number) {
    const stats = this.buyers.stats(row.mint.toBase58());
    const record = buildSample({
      ts: now,
      mint: row.mint.toBase58(),
      venue: row.venue,
      virtualSol: row.virtualSol,
      virtualToken: row.virtualToken,
      realSol: row.realSol,
      realToken: row.realToken,
      supply: row.supply,
      initialRealToken: row.initialRealToken,
      previousRealSol: row.lastRealSol,
      buys: stats.buys,
      sells: stats.sells,
      uniqueBuyers: stats.unique,
      complete: row.complete,
      migrated: row.migrated,
    });
    this.writer.append(record);
    row.lastSampleAt = now;
    row.lastRealSol = row.realSol;
    this.samplesWritten += 1;
  }

  private writeSight(row: SightRecord) {
    this.writer.append(row);
    this.mintsRecorded += 1;
  }

  private drop(mint: string, row: Tracked) {
    this.dropSubs(row);
    this.tracked.delete(mint);
  }

  private dropSubs(row: Tracked) {
    for (const sub of row.subs) {
      this.connection.removeAccountChangeListener(sub).catch(() => undefined);
    }
    row.subs = [];
  }

  private async readAccount(key: PublicKey) {
    this.rpcReads += 1;
    this.windowRpc += 1;
    return this.connection.getAccountInfo(key, this.connection.commitment);
  }

  private logSummary() {
    const seconds = Math.max(1, (Date.now() - this.windowStarted) / 1000);
    logger.info(
      {
        mintsRecorded: this.mintsRecorded,
        samplesWritten: this.samplesWritten,
        tracking: this.tracked.size,
        rpcPerSec: Number((this.windowRpc / seconds).toFixed(3)),
      },
      'Record summary',
    );
    this.windowRpc = 0;
    this.windowStarted = Date.now();
  }
}
