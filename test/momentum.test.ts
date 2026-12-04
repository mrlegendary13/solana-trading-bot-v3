import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Keypair } from '@solana/web3.js';
import { bundleReject } from '../pump/bundle';
import { momentumEntry, simulateMint } from '../pump/backtest';
import { classifyOutcomes, CreatorHistory, creatorReject, devSoldReason } from '../pump/creator-history';
import { parsePumpAmmTrade } from '../pump/events';
import { isSoftSkip, momentumBlockers, MomentumConfig } from '../pump/momentum';
import { poolGuardReason, solDropPct } from '../pump/pool-guard';
import { SampleRecord, SightRecord } from '../pump/record-format';
import { BuyerTracker } from '../pump/tracking';

const rule: MomentumConfig = {
  watchMs: 180_000,
  pollMs: 2_000,
  maxWatched: 40,
  minAgeMs: 20_000,
  minProgress: 20,
  maxProgress: 70,
  risePct: 10,
  windowMs: 30_000,
  minUniqueBuyers: 20,
  minNewBuyers: 5,
  minBuySellRatio: 1.2,
};

const early = { ts: 0, realSol: 1_000_000_000n, progressPct: 5, uniqueBuyers: 3, buys: 4, sells: 1 };
const later = { ts: 30_000, realSol: 1_200_000_000n, progressPct: 27, uniqueBuyers: 34, buys: 40, sells: 10 };
assert.deepStrictEqual(momentumBlockers(rule, 0, [early, later]), []);
const young = momentumBlockers(rule, 20_000, [early, { ...later, ts: 30_000 }]);
assert.ok(young.some((line) => line.includes('age')));
const flat = momentumBlockers(rule, 0, [early, { ...later, realSol: 1_050_000_000n }]);
assert.ok(flat.some((line) => line.includes('real SOL')));
const quiet = momentumBlockers(rule, 0, [early, { ...later, uniqueBuyers: 6 }]);
assert.ok(quiet.some((line) => line.includes('new buyers')));
assert.ok(momentumBlockers(rule, 0, [later]).some((line) => line.includes('window')));
assert.strictEqual(isSoftSkip('Pump -> progress 1 < 20'), true);
assert.strictEqual(isSoftSkip('Skipping pump buy: mayhem mode is enabled'), false);
assert.strictEqual(isSoftSkip('creator rugged 2 coins'), false);

assert.strictEqual(
  bundleReject({ wallets: 6, sol: 1_000n }, 10_000n, { enabled: true, slots: 3, maxWallets: 4, maxSolSharePct: 50 }),
  'bundled launch: 6 wallets in the first 3 slots',
);
assert.ok(
  bundleReject({ wallets: 2, sol: 4_000n }, 10_000n, { enabled: true, slots: 3, maxWallets: 4, maxSolSharePct: 30 })!.includes(
    'snipers hold 40.00%',
  ),
);
assert.strictEqual(bundleReject({ wallets: 9, sol: 9n }, 10n, { enabled: false, slots: 3, maxWallets: 1, maxSolSharePct: 1 }), null);

const dev = {
  enabled: true,
  file: 'unused',
  maxRugged: 2,
  maxDeadFast: 3,
  maxSoldEarly: 2,
  ruggedDropPct: 90,
  deadDropPct: 70,
  deadWindowMs: 300_000,
  devSoldEarlyMs: 120_000,
  soldCheck: true,
  soldPct: 50,
};
assert.ok(creatorReject({ launches: 4, rugged: 2, deadFast: 0, devSoldEarly: 0 }, dev)!.includes('rugged'));
assert.strictEqual(creatorReject({ launches: 1, rugged: 0, deadFast: 1, devSoldEarly: 0 }, dev), null);
assert.ok(devSoldReason(55, dev)!.includes('dev sold'));
assert.strictEqual(devSoldReason(10, dev), null);
assert.deepStrictEqual(
  classifyOutcomes({
    peakSol: 1_000n,
    endSol: 10n,
    ageMs: 60_000,
    devSold: true,
    devSoldAgeMs: 30_000,
    ruggedDropPct: 90,
    deadDropPct: 70,
    deadWindowMs: 300_000,
    devSoldEarlyMs: 120_000,
  }),
  ['rugged', 'dev-sold-early'],
);
assert.deepStrictEqual(
  classifyOutcomes({
    peakSol: 1_000n,
    endSol: 200n,
    ageMs: 60_000,
    devSold: false,
    devSoldAgeMs: null,
    ruggedDropPct: 90,
    deadDropPct: 70,
    deadWindowMs: 300_000,
    devSoldEarlyMs: 120_000,
  }),
  ['dead-fast'],
);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creators-'));
const history = new CreatorHistory(path.join(dir, 'creator-history.json'));
history.noteLaunch('dev');
history.noteOutcomes('dev', ['rugged']);
const again = new CreatorHistory(path.join(dir, 'creator-history.json'));
assert.strictEqual(again.get('dev')?.rugged, 1);
assert.strictEqual(again.get('dev')?.launches, 1);
fs.rmSync(dir, { recursive: true, force: true });

assert.strictEqual(solDropPct(100n, 40n), 60);
assert.ok(poolGuardReason({
  peakSol: 100n,
  sol: 40n,
  lpSupply: 10n,
  sawLp: true,
  poolMissing: false,
  drainPct: 40,
  lpCheck: true,
})!.includes('dropped 60.00%'));
assert.strictEqual(
  poolGuardReason({ peakSol: 100n, sol: 70n, lpSupply: 0n, sawLp: true, poolMissing: false, drainPct: 40, lpCheck: true }),
  'LP was removed',
);
assert.strictEqual(
  poolGuardReason({ peakSol: 100n, sol: 100n, lpSupply: 5n, sawLp: false, poolMissing: false, drainPct: 0, lpCheck: false }),
  null,
);

const tracker = new BuyerTracker();
tracker.noteCreate('mint', 'creator', 10);
tracker.record('mint', 'creator', true, 10, 2_000_000_000n, 1_000n);
tracker.record('mint', 'sniper-a', true, 10, 1_000_000_000n, 10n);
tracker.record('mint', 'sniper-b', true, 12, 500_000_000n, 10n);
tracker.record('mint', 'later', true, 40, 9_000_000_000n, 10n);
assert.deepStrictEqual(tracker.bundle('mint', 3), { wallets: 3, sol: 3_500_000_000n });
assert.strictEqual(tracker.creatorSoldPct('mint', 400n), 60);
assert.strictEqual(tracker.creatorSoldPct('mint', 1_000n), 0);

const user = Keypair.generate().publicKey;
const pool = Keypair.generate().publicKey;
const buy = Buffer.alloc(184);
Buffer.from([103, 244, 82, 31, 44, 245, 119, 119]).copy(buy, 0);
buy.writeBigUInt64LE(2_500_000_000n, 112);
pool.toBuffer().copy(buy, 120);
user.toBuffer().copy(buy, 152);
const parsed = parsePumpAmmTrade(buy);
assert.ok(parsed);
assert.strictEqual(parsed.isBuy, true);
assert.strictEqual(parsed.solAmount, 2_500_000_000n);
assert.ok(parsed.user.equals(user));
assert.ok(parsed.pool.equals(pool));
tracker.notePool(pool.toBase58(), 'mint');
assert.strictEqual(tracker.mintOfPool(pool.toBase58()), 'mint');

function sample(partial: Partial<SampleRecord> & Pick<SampleRecord, 'ts' | 'venue' | 'realSol' | 'uniqueBuyers'>): SampleRecord {
  return {
    kind: 'sample',
    mint: 'pool',
    virtualSol: '30000000000',
    virtualToken: '1000000000000',
    realToken: '500000000000',
    progressPct: 0,
    price: '0.000000030000',
    marketCapSol: 0,
    buys: partial.uniqueBuyers,
    sells: 1,
    netSolFlow: '0',
    complete: false,
    migrated: partial.venue === 'pumpswap',
    ...partial,
  };
}
const sight: SightRecord = {
  kind: 'sight',
  ts: 0,
  mint: 'pool',
  venue: 'pumpswap',
  creator: 'creator',
  createdAtMs: 0,
  mayhem: false,
  reject: null,
  initialBuyLamports: '10000000000',
  bundled: false,
  supply: '0',
};
const swapRule = momentumEntry({
  name: 'pumpswap buyers10 rise10/30s',
  minProgress: 0,
  maxProgress: 100,
  riseWindowMs: 30_000,
  minRisePct: 10,
  minAgeMs: 0,
  minUniqueBuyers: 10,
  minNewBuyers: 3,
  venue: 'pumpswap',
});
const traded = simulateMint(
  {
    sight,
    samples: [
      sample({ ts: 0, venue: 'pumpswap', realSol: '10000000000', uniqueBuyers: 4 }),
      sample({ ts: 30_000, venue: 'pumpswap', realSol: '14000000000', uniqueBuyers: 16 }),
      sample({ ts: 40_000, venue: 'pumpswap', realSol: '2000000000', uniqueBuyers: 16 }),
    ],
  },
  swapRule,
  { name: 'drain', stopLossPct: 80, takeProfitPct: 0, trailActivatePct: 0, trailPct: 0, maxHoldMs: 300_000, poolDrainPct: 40 },
  0,
);
assert.ok(traded);
assert.strictEqual(traded.exitTs, 40_000);
assert.strictEqual(
  simulateMint(
    {
      sight: { ...sight, venue: 'pump' },
      samples: [sample({ ts: 30_000, venue: 'pump', realSol: '14000000000', uniqueBuyers: 16, migrated: false })],
    },
    swapRule,
    { name: 'drain', stopLossPct: 80, takeProfitPct: 0, trailActivatePct: 0, trailPct: 0, maxHoldMs: 300_000 },
    0,
  ),
  null,
);

console.log('momentum tests passed');
