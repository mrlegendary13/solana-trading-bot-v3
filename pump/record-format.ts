import fs from 'fs';
import path from 'path';
import { formatTokenPrice } from './entry-check';
import { PumpFilterConfig, PumpFilterSnapshot, evaluatePumpFilters } from './filters';
import { curveProgressPercent, lamportsToSol, marketCapLamports } from './quotes';

export interface SightRecord {
  kind: 'sight';
  ts: number;
  mint: string;
  venue: 'pump' | 'pumpswap';
  creator: string;
  createdAtMs: number;
  mayhem: boolean;
  reject: string | null;
  initialBuyLamports: string;
  bundled: boolean;
  supply: string;
  bundleWallets?: number;
  bundleSolLamports?: string;
  creatorHoldPct?: number;
  devSold?: boolean;
  creatorRugged?: number;
  creatorDeadFast?: number;
  creatorDevSoldEarly?: number;
}

export interface SampleRecord {
  kind: 'sample';
  ts: number;
  mint: string;
  venue: 'pump' | 'pumpswap';
  virtualSol: string;
  virtualToken: string;
  realSol: string;
  realToken: string;
  progressPct: number;
  price: string;
  marketCapSol: number;
  buys: number;
  sells: number;
  uniqueBuyers: number;
  netSolFlow: string;
  complete: boolean;
  migrated: boolean;
  top1Pct?: number;
  top10Pct?: number;
  creatorHoldPct?: number;
  devSold?: boolean;
  bundleWallets?: number;
  bundleSolLamports?: string;
  creatorRugged?: number;
  creatorDeadFast?: number;
  creatorDevSoldEarly?: number;
}

export type RecordLine = SightRecord | SampleRecord;

/** Lamports of real SOL added since the previous sample. Negative when SOL left the curve. */
export function netSolSince(previousReal: bigint | null, real: bigint): bigint {
  if (previousReal === null) {
    return 0n;
  }
  return real - previousReal;
}

/** True when a new sample is due. The first sample (lastMs 0) is always due. */
export function dueForSample(lastMs: number, now: number, intervalMs: number): boolean {
  if (lastMs <= 0) {
    return true;
  }
  return now - lastMs >= Math.max(1, intervalMs);
}

/**
 * Fallback polls if every tracked mint misses the websocket.
 * Account notifications themselves do not use a read.
 */
export function fallbackRpcPerSec(maxConcurrent: number, sampleMs: number): number {
  const every = Math.max(1, sampleMs) / 1000;
  return Math.max(0, maxConcurrent) / every;
}

export function buildSample(input: {
  ts: number;
  mint: string;
  venue: 'pump' | 'pumpswap';
  virtualSol: bigint;
  virtualToken: bigint;
  realSol: bigint;
  realToken: bigint;
  supply: bigint;
  initialRealToken: bigint;
  previousRealSol: bigint | null;
  buys: number;
  sells: number;
  uniqueBuyers: number;
  complete: boolean;
  migrated: boolean;
  extra?: Partial<SampleRecord>;
}): SampleRecord {
  return {
    ts: input.ts,
    mint: input.mint,
    venue: input.venue,
    virtualSol: input.virtualSol.toString(),
    virtualToken: input.virtualToken.toString(),
    realSol: input.realSol.toString(),
    realToken: input.realToken.toString(),
    progressPct: curveProgressPercent(input.initialRealToken, input.realToken, input.complete),
    price: formatTokenPrice(input.virtualSol, input.virtualToken),
    marketCapSol: lamportsToSol(marketCapLamports(input.virtualSol, input.virtualToken, input.supply)),
    buys: input.buys,
    sells: input.sells,
    uniqueBuyers: input.uniqueBuyers,
    netSolFlow: netSolSince(input.previousRealSol, input.realSol).toString(),
    complete: input.complete,
    migrated: input.migrated,
    ...input.extra,
    kind: 'sample',
  };
}

/** Current on-chain filters, plus a bundled launch, as the reason stored on the sight line. */
export function recordRejectReason(
  filters: PumpFilterConfig,
  snapshot: PumpFilterSnapshot,
  sameSlotBuys: number,
  maxSameSlotBuys: number,
): string | null {
  const decision = evaluatePumpFilters(filters, snapshot);
  if (!decision.ok) {
    return decision.message ?? 'filtered';
  }
  if (maxSameSlotBuys > 0 && sameSlotBuys > maxSameSlotBuys) {
    return `bundled launch: ${sameSlotBuys} buys in the create slot`;
  }
  return null;
}

/** Append-only JSONL. Each line is fsynced so a crash keeps the previous lines. */
export class RecordWriter {
  private fd: number | null = null;
  private openDay = '';

  constructor(
    private readonly dir: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  append(row: RecordLine) {
    const day = this.now().toISOString().slice(0, 10);
    if (day !== this.openDay) {
      this.close();
      fs.mkdirSync(this.dir, { recursive: true });
      this.fd = fs.openSync(path.join(this.dir, `${day}.jsonl`), 'a');
      this.openDay = day;
    }
    const line = `${JSON.stringify(row)}\n`;
    fs.writeSync(this.fd as number, line);
    fs.fsyncSync(this.fd as number);
  }

  close() {
    if (this.fd !== null) {
      fs.closeSync(this.fd);
      this.fd = null;
      this.openDay = '';
    }
  }
}
