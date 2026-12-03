import fs from 'fs';
import path from 'path';
import { cappedSellQuote } from './sell-guard';
import {
  quoteBondingCurveBuy,
  quoteBondingCurveSell,
  quotePumpSwapBuy,
  quotePumpSwapSell,
} from './quotes';
import { RecordLine, SampleRecord, SightRecord } from './record-format';

export const BACKTEST_SPEND_LAMPORTS = 20_000_000n;
export const BACKTEST_FEE_LAMPORTS = 300_000n;
export const BACKTEST_ENTRY_SLIPPAGE_PCT = 5;
const FEE_BPS = 95n + 30n;

export interface EntryRule {
  name: string;
  minProgress: number;
  maxProgress: number;
  minMarketCapSol: number;
  skipMayhem: boolean;
  minUniqueBuyers: number;
  minBuys: number;
  minBuySellRatio: number;
  minRealSol: number;
  minAgeMs: number;
  riseWindowMs: number;
  minRisePct: number;
  buyersMustRise: boolean;
}

export interface ExitRule {
  name: string;
  stopLossPct: number;
  takeProfitPct: number;
  trailActivatePct: number;
  trailPct: number;
  maxHoldMs: number;
}

export interface SimTrade {
  mint: string;
  entryTs: number;
  exitTs: number;
  pnlLamports: bigint;
  holdMs: number;
}

export interface RuleStats {
  entry: string;
  exit: string;
  trades: number;
  winRate: number;
  avgWinSol: number;
  avgLossSol: number;
  netSol: number;
  maxDrawdownSol: number;
  medianHoldMs: number;
}

export interface RankedRule {
  entry: EntryRule;
  exit: ExitRule;
  train: RuleStats;
  test: RuleStats;
}

interface LoadedMint {
  sight: SightRecord;
  samples: SampleRecord[];
}

export function baselineEntry(overrides: Partial<EntryRule> = {}): EntryRule {
  return {
    name: 'baseline sniper',
    minProgress: 5,
    maxProgress: 100,
    minMarketCapSol: 35,
    skipMayhem: true,
    minUniqueBuyers: 3,
    minBuys: 3,
    minBuySellRatio: 1,
    minRealSol: 2,
    minAgeMs: 0,
    riseWindowMs: 0,
    minRisePct: 0,
    buyersMustRise: false,
    ...overrides,
  };
}

export function momentumEntry(input: {
  minProgress: number;
  maxProgress: number;
  riseWindowMs: number;
  minRisePct: number;
  minAgeMs?: number;
}): EntryRule {
  const age = input.minAgeMs ?? 20_000;
  return {
    name: `momentum p${input.minProgress}-${input.maxProgress} rise${input.minRisePct}/${input.riseWindowMs / 1000}s age${age / 1000}s`,
    minProgress: input.minProgress,
    maxProgress: input.maxProgress,
    minMarketCapSol: 0,
    skipMayhem: false,
    minUniqueBuyers: 1,
    minBuys: 1,
    minBuySellRatio: 1.2,
    minRealSol: 0,
    minAgeMs: age,
    riseWindowMs: input.riseWindowMs,
    minRisePct: input.minRisePct,
    buyersMustRise: true,
  };
}

export function entryGrid(): EntryRule[] {
  const rules = [baselineEntry()];
  for (const band of [
    [20, 40],
    [30, 70],
  ] as const) {
    for (const windowMs of [10_000, 30_000]) {
      for (const rise of [10, 25]) {
        rules.push(
          momentumEntry({
            minProgress: band[0],
            maxProgress: band[1],
            riseWindowMs: windowMs,
            minRisePct: rise,
          }),
        );
      }
    }
  }
  return rules;
}

export function exitGrid(): ExitRule[] {
  const rules: ExitRule[] = [];
  for (const stop of [20, 25, 30]) {
    for (const trail of [
      [15, 6],
      [15, 10],
    ] as const) {
      for (const take of [0, 40]) {
        for (const hold of [120_000, 300_000]) {
          rules.push({
            name: `sl${stop} tp${take} trail${trail[0]}/${trail[1]} hold${hold / 1000}s`,
            stopLossPct: stop,
            takeProfitPct: take,
            trailActivatePct: trail[0],
            trailPct: trail[1],
            maxHoldMs: hold,
          });
        }
      }
    }
  }
  return rules;
}

/** Tokens bought after 5% slippage, then the SOL those tokens sell for on these reserves. */
export function roundTripLamports(input: {
  venue: 'pump' | 'pumpswap';
  virtualSol: bigint;
  virtualToken: bigint;
  realSol: bigint;
  mayhem: boolean;
  spend?: bigint;
}): { tokens: bigint; sellLamports: bigint; pnlLamports: bigint } {
  const spend = input.spend ?? BACKTEST_SPEND_LAMPORTS;
  const quoted =
    input.venue === 'pump'
      ? quoteBondingCurveBuy(spend, input.virtualToken, input.virtualSol, 95n, 30n)
      : quotePumpSwapBuy(spend, input.virtualToken, input.virtualSol, FEE_BPS);
  const tokens = (quoted * BigInt(100 - BACKTEST_ENTRY_SLIPPAGE_PCT)) / 100n;
  const gross =
    input.venue === 'pump'
      ? quoteBondingCurveSell(tokens, input.virtualToken, input.virtualSol, 95n, 30n)
      : quotePumpSwapSell(tokens, input.virtualToken, input.virtualSol, FEE_BPS);
  const sellLamports = input.mayhem ? cappedSellQuote(gross, input.realSol) : gross;
  return { tokens, sellLamports, pnlLamports: sellLamports - spend - BACKTEST_FEE_LAMPORTS };
}

function lamports(value: string): bigint {
  return BigInt(value);
}

function pnlPct(pnl: bigint, spend: bigint): number {
  return Number((pnl * 10_000n) / spend) / 100;
}

function atOrBefore(samples: SampleRecord[], ts: number): SampleRecord | undefined {
  let found: SampleRecord | undefined;
  for (const sample of samples) {
    if (sample.ts <= ts) {
      found = sample;
    } else {
      break;
    }
  }
  return found;
}

function entryMatches(rule: EntryRule, sight: SightRecord, samples: SampleRecord[], index: number): boolean {
  const sample = samples[index];
  const age = sample.ts - sight.createdAtMs;
  if (age < rule.minAgeMs) {
    return false;
  }
  if (sample.complete || sample.migrated) {
    return false;
  }
  if (rule.skipMayhem && sight.mayhem) {
    return false;
  }
  if (sample.progressPct < rule.minProgress || sample.progressPct > rule.maxProgress) {
    return false;
  }
  if (rule.minMarketCapSol > 0 && sample.marketCapSol < rule.minMarketCapSol) {
    return false;
  }
  if (sample.uniqueBuyers < rule.minUniqueBuyers || sample.buys < rule.minBuys) {
    return false;
  }
  if (rule.minRealSol > 0 && Number(lamports(sample.realSol)) / 1_000_000_000 < rule.minRealSol) {
    return false;
  }
  const ratio = sample.sells === 0 ? (sample.buys > 0 ? Number.POSITIVE_INFINITY : 0) : sample.buys / sample.sells;
  if (ratio < rule.minBuySellRatio) {
    return false;
  }
  if (rule.riseWindowMs > 0 && rule.minRisePct > 0) {
    const then = atOrBefore(samples, sample.ts - rule.riseWindowMs);
    if (!then) {
      return false;
    }
    const before = lamports(then.realSol);
    const after = lamports(sample.realSol);
    if (before <= 0n) {
      return false;
    }
    const rise = Number(((after - before) * 10_000n) / before) / 100;
    if (rise < rule.minRisePct) {
      return false;
    }
    if (rule.buyersMustRise && sample.uniqueBuyers <= then.uniqueBuyers) {
      return false;
    }
  }
  return true;
}

function markPnl(sight: SightRecord, tokens: bigint, sample: SampleRecord): bigint {
  const gross =
    sample.venue === 'pump'
      ? quoteBondingCurveSell(tokens, lamports(sample.virtualToken), lamports(sample.virtualSol), 95n, 30n)
      : quotePumpSwapSell(tokens, lamports(sample.virtualToken), lamports(sample.virtualSol), FEE_BPS);
  const out = sight.mayhem ? cappedSellQuote(gross, lamports(sample.realSol)) : gross;
  return out - BACKTEST_SPEND_LAMPORTS - BACKTEST_FEE_LAMPORTS;
}

export function simulateMint(mint: LoadedMint, entry: EntryRule, exit: ExitRule, latencyMs: number): SimTrade | null {
  const samples = mint.samples;
  let signal = -1;
  for (let i = 0; i < samples.length; i += 1) {
    if (entryMatches(entry, mint.sight, samples, i)) {
      signal = i;
      break;
    }
  }
  if (signal < 0) {
    return null;
  }
  const readyAt = samples[signal].ts + Math.max(0, latencyMs);
  let fill = -1;
  for (let i = signal; i < samples.length; i += 1) {
    if (samples[i].ts >= readyAt && !samples[i].complete && !samples[i].migrated) {
      fill = i;
      break;
    }
  }
  if (fill < 0) {
    return null;
  }
  const bought = roundTripLamports({
    venue: samples[fill].venue,
    virtualSol: lamports(samples[fill].virtualSol),
    virtualToken: lamports(samples[fill].virtualToken),
    realSol: lamports(samples[fill].realSol),
    mayhem: mint.sight.mayhem,
  });
  if (bought.tokens <= 0n) {
    return null;
  }
  let peakPct = 0;
  let exitIndex = samples.length - 1;
  for (let i = fill; i < samples.length; i += 1) {
    const pnl = markPnl(mint.sight, bought.tokens, samples[i]);
    const pct = pnlPct(pnl, BACKTEST_SPEND_LAMPORTS);
    if (pct > peakPct) {
      peakPct = pct;
    }
    const age = samples[i].ts - samples[fill].ts;
    const stop = pct <= -exit.stopLossPct;
    const take = exit.takeProfitPct > 0 && pct >= exit.takeProfitPct;
    const trailed = exit.trailActivatePct > 0 && peakPct >= exit.trailActivatePct && pct <= peakPct - exit.trailPct;
    const held = exit.maxHoldMs > 0 && age >= exit.maxHoldMs;
    const migrated = samples[i].complete || samples[i].migrated;
    if ((i > fill && (stop || take || trailed || held)) || migrated) {
      exitIndex = i;
      break;
    }
  }
  const exitPnl = markPnl(mint.sight, bought.tokens, samples[exitIndex]);
  return {
    mint: mint.sight.mint,
    entryTs: samples[fill].ts,
    exitTs: samples[exitIndex].ts,
    pnlLamports: exitPnl,
    holdMs: samples[exitIndex].ts - samples[fill].ts,
  };
}

export function summarize(entry: EntryRule, exit: ExitRule, trades: SimTrade[]): RuleStats {
  const wins = trades.filter((trade) => trade.pnlLamports > 0n);
  const losses = trades.filter((trade) => trade.pnlLamports <= 0n);
  const mean = (rows: SimTrade[]) =>
    rows.length === 0 ? 0 : rows.reduce((sum, trade) => sum + Number(trade.pnlLamports), 0) / rows.length / 1_000_000_000;
  const ordered = [...trades].sort((a, b) => a.exitTs - b.exitTs);
  let equity = 0;
  let peak = 0;
  let maxDd = 0;
  for (const trade of ordered) {
    equity += Number(trade.pnlLamports) / 1_000_000_000;
    if (equity > peak) {
      peak = equity;
    }
    maxDd = Math.max(maxDd, peak - equity);
  }
  const holds = trades.map((trade) => trade.holdMs).sort((a, b) => a - b);
  const mid = Math.floor(holds.length / 2);
  const medianHoldMs = holds.length === 0 ? 0 : holds.length % 2 ? holds[mid] : (holds[mid - 1] + holds[mid]) / 2;
  const net = trades.reduce((sum, trade) => sum + trade.pnlLamports, 0n);
  return {
    entry: entry.name,
    exit: exit.name,
    trades: trades.length,
    winRate: trades.length === 0 ? 0 : wins.length / trades.length,
    avgWinSol: mean(wins),
    avgLossSol: mean(losses),
    netSol: Number(net) / 1_000_000_000,
    maxDrawdownSol: maxDd,
    medianHoldMs,
  };
}

export function splitHalves<T>(rows: T[]): { train: T[]; test: T[] } {
  const mid = Math.floor(rows.length / 2);
  return { train: rows.slice(0, mid), test: rows.slice(mid) };
}

export function loadRecordFiles(files: string[]): LoadedMint[] {
  const sights = new Map<string, SightRecord>();
  const samples = new Map<string, SampleRecord[]>();
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const line of text.split('\n')) {
      if (!line.trim()) {
        continue;
      }
      const row = JSON.parse(line) as RecordLine;
      if (row.kind === 'sight') {
        sights.set(row.mint, row);
      } else if (row.kind === 'sample') {
        const list = samples.get(row.mint) ?? [];
        list.push(row);
        samples.set(row.mint, list);
      }
    }
  }
  const mints: LoadedMint[] = [];
  for (const [mint, sight] of sights) {
    const rows = (samples.get(mint) ?? []).sort((a, b) => a.ts - b.ts);
    if (rows.length > 0) {
      mints.push({ sight, samples: rows });
    }
  }
  mints.sort((a, b) => a.sight.ts - b.sight.ts);
  return mints;
}

export function expandRecordArgs(args: string[]): string[] {
  const files: string[] = [];
  for (const arg of args) {
    if (arg.includes('*')) {
      const dir = path.dirname(arg);
      const pattern = path.basename(arg).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      const re = new RegExp(`^${pattern}$`);
      if (!fs.existsSync(dir)) {
        continue;
      }
      for (const name of fs.readdirSync(dir)) {
        if (re.test(name)) {
          files.push(path.join(dir, name));
        }
      }
    } else if (fs.existsSync(arg) && fs.statSync(arg).isDirectory()) {
      for (const name of fs.readdirSync(arg)) {
        if (name.endsWith('.jsonl')) {
          files.push(path.join(arg, name));
        }
      }
    } else {
      files.push(arg);
    }
  }
  return files;
}

export function rankRules(mints: LoadedMint[], entries: EntryRule[], exits: ExitRule[], latencyMs: number): RankedRule[] {
  const { train, test } = splitHalves(mints);
  const ranked: RankedRule[] = [];
  for (const entry of entries) {
    for (const exit of exits) {
      const run = (rows: LoadedMint[]) =>
        summarize(
          entry,
          exit,
          rows
            .map((mint) => simulateMint(mint, entry, exit, latencyMs))
            .filter((trade): trade is SimTrade => trade !== null),
        );
      ranked.push({ entry, exit, train: run(train), test: run(test) });
    }
  }
  ranked.sort((a, b) => b.test.netSol - a.test.netSol || b.test.trades - a.test.trades);
  return ranked;
}

export function formatResults(ranked: RankedRule[]): string {
  const header = [
    'rank',
    'entry',
    'exit',
    'testTrades',
    'testWin',
    'testAvgWin',
    'testAvgLoss',
    'testNet',
    'testMaxDD',
    'testMedianHoldMs',
    'trainTrades',
    'trainNet',
  ];
  const lines = [header.join('\t')];
  ranked.forEach((row, index) => {
    const test = row.test;
    lines.push(
      [
        String(index + 1),
        test.entry,
        test.exit,
        String(test.trades),
        test.winRate.toFixed(4),
        test.avgWinSol.toFixed(6),
        test.avgLossSol.toFixed(6),
        test.netSol.toFixed(6),
        test.maxDrawdownSol.toFixed(6),
        String(test.medianHoldMs),
        String(row.train.trades),
        row.train.netSol.toFixed(6),
      ].join('\t'),
    );
  });
  return lines.join('\n');
}
