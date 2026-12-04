import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PublicKey } from '@solana/web3.js';
import dotenv from 'dotenv';
import { baselineEntry, momentumEntry, rankRules, roundTripLamports, simulateMint } from '../pump/backtest';
import { logFileName } from '../helpers/log-path';
import { recordMinIntervalMs, rejectWalletRpc } from '../helpers/rpc-limit';
import {
  buildSample,
  dueForSample,
  fallbackRpcPerSec,
  netSolSince,
  RecordWriter,
  recordRejectReason,
  SampleRecord,
  SightRecord,
} from '../pump/record-format';

assert.strictEqual(fallbackRpcPerSec(40, 2000), 20);
assert.strictEqual(recordMinIntervalMs(8), 125);
assert.strictEqual(logFileName(false, '2026-12-03'), '2026-12-03.log');
assert.strictEqual(logFileName(true, '2026-12-03'), 'record-2026-12-03.log');
const guarded = rejectWalletRpc({
  getBalance: () => 'wallet',
  getParsedTokenAccountsByOwner: () => 'tokens',
  getAccountInfo: () => 'market',
});
assert.throws(() => guarded.getBalance(), /RECORD_MODE tried to call getBalance/);
assert.throws(() => guarded.getParsedTokenAccountsByOwner(), /getParsedTokenAccountsByOwner/);
assert.strictEqual(guarded.getAccountInfo(), 'market');

const previousRecordMode = process.env.RECORD_MODE;
const envDir = fs.mkdtempSync(path.join(os.tmpdir(), 'record-env-'));
const envFile = path.join(envDir, '.env');
fs.writeFileSync(envFile, 'RECORD_MODE=false\n');
process.env.RECORD_MODE = 'true';
dotenv.config({ path: envFile, override: false });
assert.strictEqual(process.env.RECORD_MODE, 'true');
delete process.env.RECORD_MODE;
dotenv.config({ path: envFile, override: false });
assert.strictEqual(process.env.RECORD_MODE, 'false');
if (previousRecordMode === undefined) {
  delete process.env.RECORD_MODE;
} else {
  process.env.RECORD_MODE = previousRecordMode;
}
fs.rmSync(envDir, { recursive: true, force: true });
assert.strictEqual(dueForSample(0, 500, 2000), true);
assert.strictEqual(dueForSample(1_000, 2_999, 2000), false);
assert.strictEqual(dueForSample(1_000, 3_000, 2000), true);
assert.strictEqual(netSolSince(null, 5n), 0n);
assert.strictEqual(netSolSince(1_000n, 1_400n), 400n);

const sample = buildSample({
  ts: 5_000,
  mint: 'mint',
  venue: 'pump',
  virtualSol: 30_000_000_000n,
  virtualToken: 1_073_000_000_000_000n,
  realSol: 2_000_000_000n,
  realToken: 700_000_000_000_000n,
  supply: 1_000_000_000_000_000n,
  initialRealToken: 793_100_000_000_000n,
  previousRealSol: 1_500_000_000n,
  buys: 4,
  sells: 1,
  uniqueBuyers: 3,
  complete: false,
  migrated: false,
});
assert.strictEqual(sample.kind, 'sample');
assert.strictEqual(sample.netSolFlow, '500000000');
assert.ok(sample.progressPct > 0);
assert.ok(sample.price.startsWith('0.'));
assert.ok(sample.marketCapSol > 0);

const creator = PublicKey.unique();
const mayhem = recordRejectReason(
  {
    minCurveProgress: 0,
    maxCurveProgress: 100,
    minMarketCapSol: 0,
    maxMarketCapSol: 0,
    minDevBuySol: 0,
    maxDevBuySol: 0,
    maxCreatorHoldPercent: 0,
    minUniqueBuyers: 0,
    maxRealSol: 0,
    skipMayhem: true,
    allowNonSolQuote: false,
  },
  {
    creator,
    quoteMint: PublicKey.default,
    mayhem: true,
    complete: false,
    progressPercent: 10,
    marketCapLamports: 40_000_000_000n,
    devBuyLamports: 1n,
    creatorHoldPercent: 0,
    uniqueBuyers: 1,
    realQuoteLamports: 1n,
    blacklisted: false,
  },
  0,
  2,
);
assert.match(mayhem ?? '', /mayhem/);

const open = roundTripLamports({
  venue: 'pump',
  virtualSol: 30_000_000_000n,
  virtualToken: 1_073_000_000_000_000n,
  realSol: 5_000_000_000n,
  mayhem: false,
});
const capped = roundTripLamports({
  venue: 'pump',
  virtualSol: 30_000_000_000n,
  virtualToken: 1_073_000_000_000_000n,
  realSol: 1_000_000n,
  mayhem: true,
});
assert.ok(open.tokens > 0n);
assert.ok(capped.sellLamports < open.sellLamports);
assert.strictEqual(capped.sellLamports, 1_000_000n);

function row(ts: number, virtualSol: bigint, realSol: bigint, progress: number, unique: number): SampleRecord {
  return {
    kind: 'sample',
    ts,
    mint: 'mint',
    venue: 'pump',
    virtualSol: virtualSol.toString(),
    virtualToken: (1_073_000_000_000_000n).toString(),
    realSol: realSol.toString(),
    realToken: (700_000_000_000_000n).toString(),
    progressPct: progress,
    price: '0.000000028',
    marketCapSol: 40,
    buys: 6,
    sells: 2,
    uniqueBuyers: unique,
    netSolFlow: '0',
    complete: false,
    migrated: false,
  };
}

function sight(mint: string, ts: number): SightRecord {
  return {
    kind: 'sight',
    ts,
    mint,
    venue: 'pump',
    creator: 'creator',
    createdAtMs: ts,
    mayhem: false,
    reject: null,
    initialBuyLamports: '2000000000',
    bundled: false,
    supply: '1000000000000000',
  };
}

const exitFast = {
  name: 'sl30 tp0 trail0/0 hold10s',
  stopLossPct: 30,
  takeProfitPct: 0,
  trailActivatePct: 0,
  trailPct: 0,
  maxHoldMs: 10_000,
};
const momentum = momentumEntry({ minProgress: 20, maxProgress: 40, riseWindowMs: 10_000, minRisePct: 10, minAgeMs: 20_000 });
const baseline = baselineEntry();

const trainMint = {
  sight: sight('train', 0),
  samples: [
    row(0, 30_000_000_000n, 2_000_000_000n, 25, 2),
    row(10_000, 30_000_000_000n, 2_000_000_000n, 25, 2),
    row(20_000, 32_000_000_000n, 2_600_000_000n, 25, 4),
    row(23_000, 33_000_000_000n, 2_700_000_000n, 25, 4),
    row(33_000, 50_000_000_000n, 4_000_000_000n, 25, 5),
  ].map((item) => ({ ...item, mint: 'train', marketCapSol: 10 })),
};
const testMint = {
  sight: sight('test', 100_000),
  samples: [
    row(100_000, 30_000_000_000n, 3_000_000_000n, 10, 3),
    row(103_000, 30_000_000_000n, 3_000_000_000n, 10, 3),
    row(113_000, 45_000_000_000n, 4_000_000_000n, 10, 6),
  ].map((item) => ({ ...item, mint: 'test', marketCapSol: 40 })),
};

const trained = simulateMint(trainMint, momentum, exitFast, 3_000);
assert.ok(trained);
assert.strictEqual(trained.entryTs, 23_000);
assert.ok(trained.pnlLamports > 0n);

const tested = simulateMint(testMint, baseline, exitFast, 3_000);
assert.ok(tested);
assert.strictEqual(tested.entryTs, 103_000);
assert.ok(tested.pnlLamports > 0n);
assert.strictEqual(simulateMint(testMint, momentum, exitFast, 3_000), null);

const ranked = rankRules([trainMint, testMint], [baseline, momentum], [exitFast], 3_000);
assert.strictEqual(ranked[0].entry.name, baseline.name);
assert.ok(ranked[0].test.netSol > ranked[1].test.netSol);
assert.ok(ranked[0].train.netSol < ranked[1].train.netSol);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'records-'));
let clock = new Date('2026-12-03T12:00:00.000Z');
const writer = new RecordWriter(dir, () => clock);
writer.append(sight('a', 1));
clock = new Date('2026-12-04T00:00:00.000Z');
writer.append(sample);
writer.close();
const first = fs.readFileSync(path.join(dir, '2026-12-03.jsonl'), 'utf8').trim().split('\n');
const second = fs.readFileSync(path.join(dir, '2026-12-04.jsonl'), 'utf8').trim().split('\n');
assert.strictEqual(JSON.parse(first[0]).mint, 'a');
assert.strictEqual(JSON.parse(second[0]).kind, 'sample');
fs.rmSync(dir, { recursive: true, force: true });

console.log('record tests passed');
