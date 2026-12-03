import assert from 'assert';
import { Keypair, PublicKey, TransactionInstruction } from '@solana/web3.js';
import { ExitLock } from '../pump/exit-lock';
import { evaluateExit } from '../pump/exit';
import { entryMomentumReason, formatTokenPrice, relativeDropPct } from '../pump/entry-check';
import { positionId, ReentryBook } from '../pump/reentry';
import { SessionRejects } from '../pump/reject-cache';
import { SellAccountCache } from '../pump/sell-accounts';
import { SessionStats } from '../pump/session-stats';
import { executablePumpBuyValue, executablePumpSwapBuyValue, quoteBondingCurveSell } from '../pump/quotes';
import { cappedSellQuote } from '../pump/sell-guard';
import { isQuoteAssetMint, PUMP_PROGRAM_ID, SELL_V3 } from '../pump/constants';

const mint = 'CzxG1QKvexample';
const pumpPosition = positionId(mint, 'pump', 1_000);
const swapPosition = positionId(mint, 'pumpswap', 12_000);
assert.notStrictEqual(pumpPosition, swapPosition);

const lock = new ExitLock();
assert.strictEqual(lock.tryEnter(pumpPosition), true);
lock.finish(pumpPosition, true);
assert.strictEqual(lock.tryEnter(pumpPosition), false);
assert.strictEqual(lock.tryEnter(swapPosition), true);

const book = new ReentryBook();
book.noteExit(mint, 0, 'stop-loss');
assert.strictEqual(book.blockReason(mint, 11_000, 1_800_000), 'stop-loss this session');
assert.strictEqual(book.stoppedForSession(mint), true);

const cooled = new ReentryBook();
cooled.noteExit(mint, 0, 'timeout');
assert.ok(cooled.blockReason(mint, 11_000, 1_800_000)?.startsWith('re-entry cooldown'));
assert.strictEqual(cooled.blockReason(mint, 1_800_000, 1_800_000), null);

const rejects = new SessionRejects();
assert.strictEqual(
  rejects.remember(mint, 'Skipping pump buy: mayhem mode is enabled and PUMP_SKIP_MAYHEM=true.'),
  true,
);
assert.strictEqual(rejects.reason(mint), 'mayhem mode');
rejects.block('stopped', 'stop-loss this session');
assert.strictEqual(rejects.reason('stopped'), 'stop-loss this session');

const entry = {
  solIn: 20_000_000n,
  quoteSol: 20_000_000n,
  takeProfitPercent: 40,
  stopLossPercent: 20,
  belowStopStreak: 0,
  confirmations: 2,
  openedAtMs: 0,
  nowMs: 4_000,
  graceMs: 2_000,
  durationMs: 120_000,
  trailingActivatePct: 15,
  trailingStopPct: 10,
  extendMinPnlPct: 10,
  maxHoldMs: 600_000,
};
const rising = evaluateExit({ ...entry, quoteSol: 24_000_000n, nowMs: 10_000 });
assert.strictEqual(rising.decision, 'hold');
const trailed = evaluateExit({
  ...entry,
  quoteSol: 21_600_000n,
  peakQuoteSol: rising.peakQuoteSol,
  nowMs: 20_000,
});
assert.strictEqual(trailed.decision, 'trailing-stop');
assert.ok(rising.peakQuoteSol > entry.solIn);

const peak37 = evaluateExit({
  ...entry,
  trailingStopPct: 6,
  trailLockMinPnlPct: 5,
  quoteSol: 27_400_000n,
  nowMs: 10_000,
});
assert.strictEqual(peak37.decision, 'hold');
const locked = evaluateExit({
  ...entry,
  trailingStopPct: 6,
  trailLockMinPnlPct: 5,
  quoteSol: 26_200_000n,
  peakQuoteSol: peak37.peakQuoteSol,
  nowMs: 20_000,
});
assert.strictEqual(locked.decision, 'trailing-stop');
const aboveGap = evaluateExit({
  ...entry,
  trailingStopPct: 6,
  trailLockMinPnlPct: 5,
  quoteSol: 26_400_000n,
  peakQuoteSol: peak37.peakQuoteSol,
  nowMs: 20_000,
});
assert.strictEqual(aboveGap.decision, 'hold');
const floored = evaluateExit({
  ...entry,
  trailingStopPct: 12,
  trailLockMinPnlPct: 5,
  quoteSol: 21_200_000n,
  peakQuoteSol: 23_200_000n,
  nowMs: 20_000,
});
assert.strictEqual(floored.decision, 'hold');
const atFloor = evaluateExit({
  ...entry,
  trailingStopPct: 12,
  trailLockMinPnlPct: 5,
  quoteSol: 21_000_000n,
  peakQuoteSol: 23_200_000n,
  nowMs: 20_000,
});
assert.strictEqual(atFloor.decision, 'trailing-stop');
const hardStop = evaluateExit({
  ...entry,
  confirmations: 1,
  graceMs: 0,
  trailingStopPct: 6,
  trailLockMinPnlPct: 5,
  quoteSol: 15_000_000n,
  peakQuoteSol: 27_400_000n,
  nowMs: 20_000,
});
assert.strictEqual(hardStop.decision, 'stop-loss');

const hard = evaluateExit({ ...entry, takeProfitPercent: 0, quoteSol: 40_000_000n, nowMs: 4_000 });
assert.notStrictEqual(hard.decision, 'take-profit');
const capped = evaluateExit({ ...entry, quoteSol: 23_000_000n, nowMs: 600_000 });
assert.strictEqual(capped.decision, 'max-hold');

assert.strictEqual(
  entryMomentumReason({
    enabled: true,
    firstValue: 20_000_000n,
    decisionValue: 19_000_000n,
    firstReal: 2_000_000_000n,
    decisionReal: 1_996_600_000n,
    maxDropPct: 5,
  }),
  null,
);
assert.strictEqual(
  entryMomentumReason({
    enabled: true,
    firstValue: 20_000_000n,
    decisionValue: 18_000_000n,
    firstReal: 2_000_000_000n,
    decisionReal: 2_000_000_000n,
    maxDropPct: 5,
  }),
  'executable sell value dropped 10.00%',
);
assert.strictEqual(
  entryMomentumReason({
    enabled: true,
    firstValue: 20_000_000n,
    decisionValue: 20_000_000n,
    firstReal: 2_000_000_000n,
    decisionReal: 1_800_000_000n,
    maxDropPct: 5,
  }),
  'real SOL dropped 10.00%',
);
assert.strictEqual(relativeDropPct(2_000_000_000n, 1_990_800_000n) < 5, true);
assert.strictEqual(formatTokenPrice(35_000_000_000n, 1_000_000_000_000_000n).startsWith('0.'), true);
for (const drop of [0.17, 1.18, 3.01, 4.63]) {
  const after = 2_000_000_000n - BigInt(Math.round((2_000_000_000 * drop) / 100));
  assert.strictEqual(
    entryMomentumReason({
      enabled: true,
      firstValue: 20_000_000n,
      decisionValue: 20_000_000n,
      firstReal: 2_000_000_000n,
      decisionReal: after,
      maxDropPct: 5,
    }),
    null,
    `a ${drop}% real SOL dip must pass`,
  );
}
assert.strictEqual(
  entryMomentumReason({
    enabled: true,
    firstValue: 20_000_000n,
    decisionValue: 18_900_000n,
    firstReal: 2_000_000_000n,
    decisionReal: 2_000_000_000n,
    maxDropPct: 5,
  }),
  'executable sell value dropped 5.50%',
);
assert.strictEqual(
  entryMomentumReason({
    enabled: true,
    firstValue: 19_000_000n,
    decisionValue: 19_000_000n,
    firstReal: 2_000_000_000n,
    decisionReal: 2_480_000_000n,
    firstPrice: 1_000_000n,
    decisionPrice: 1_000_000n,
    maxDropPct: 5,
    maxRisePct: 15,
  }),
  'real SOL rose 24.00%',
);
assert.strictEqual(
  entryMomentumReason({
    enabled: true,
    firstValue: 19_000_000n,
    decisionValue: 19_000_000n,
    firstReal: 2_000_000_000n,
    decisionReal: 2_000_000_000n,
    firstPrice: 1_000_000n,
    decisionPrice: 1_380_000n,
    maxDropPct: 5,
    maxRisePct: 15,
  }),
  'price rose 38.00%',
);
assert.strictEqual(
  entryMomentumReason({
    enabled: true,
    firstValue: 19_000_000n,
    decisionValue: 22_800_000n,
    firstReal: 2_000_000_000n,
    decisionReal: 2_000_000_000n,
    maxDropPct: 5,
    maxRisePct: 15,
  }),
  'executable sell value rose 20.00%',
);
assert.strictEqual(
  entryMomentumReason({
    enabled: true,
    firstValue: 19_000_000n,
    decisionValue: 30_000_000n,
    firstReal: 1_000_000_000n,
    decisionReal: 1_380_000_000n,
    firstPrice: 1_000_000n,
    decisionPrice: 1_340_000n,
    maxDropPct: 5,
    maxRisePct: 0,
  }),
  null,
);

const spend = 20_000_000n;
const virtualToken = 1_073_000_000_000_000n;
const virtualQuote = 30_000_000_000n;
const calm = executablePumpBuyValue(spend, virtualToken, virtualQuote, 2_000_000_000n, 95n, 30n);
const added = 760_000_000n;
const bought = (added * virtualToken) / (virtualQuote + added);
const pumped = executablePumpBuyValue(spend, virtualToken - bought, virtualQuote + added, 2_760_000_000n, 95n, 30n);
assert.notStrictEqual(calm.sellLamports, pumped.sellLamports);
const thin = executablePumpBuyValue(spend, virtualToken, virtualQuote, 5_000_000n, 95n, 30n);
assert.ok(thin.sellLamports < calm.sellLamports);
const swapCalm = executablePumpSwapBuyValue(spend, 1_000_000_000_000n, 5_000_000_000n, 5_000_000_000n, 125n, true);
const swapPumped = executablePumpSwapBuyValue(spend, 800_000_000_000n, 8_000_000_000n, 8_000_000_000n, 125n, true);
assert.notStrictEqual(swapCalm.sellLamports, swapPumped.sellLamports);
const hair = (calm.tokens * 98n) / 100n;
const preBuy = cappedSellQuote(quoteBondingCurveSell(hair, virtualToken, 35_000_000_000n, 95n, 30n), 14_200_000n);
assert.strictEqual(preBuy, 14_200_000n);

const stats = new SessionStats();
stats.skip('executable sell value dropped 4.63%');
stats.skip('executable sell value dropped 6.20%');
stats.skip('real SOL dropped 1.18%');
stats.skip('real SOL rose 24.00%');
stats.skip('real SOL rose 34.00%');
stats.skip('price rose 38.00%');
stats.skip('Skipping buy because one token at a time is on: pending entry confirm for mint');
const summary = stats.summary();
assert.match(summary, /2 executable value dropped/);
assert.match(summary, /1 real SOL dropped/);
assert.match(summary, /2 real SOL rose/);
assert.match(summary, /1 price rose/);
assert.match(summary, /1 one token at a time/);
assert.strictEqual(summary.includes('4.63%'), false);
assert.strictEqual(isQuoteAssetMint('So11111111111111111111111111111111111111112'), true);
assert.strictEqual(isQuoteAssetMint('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'), true);
assert.strictEqual(isQuoteAssetMint('CzxG1QKvexample'), false);

const cache = new SellAccountCache();
const ix = new TransactionInstruction({
  programId: PUMP_PROGRAM_ID,
  keys: [{ pubkey: Keypair.generate().publicKey, isSigner: true, isWritable: true }],
  data: Buffer.concat([SELL_V3, Buffer.alloc(16)]),
});
cache.save(swapPosition, ix);
const rebuilt = cache.apply(
  swapPosition,
  new TransactionInstruction({
    programId: PUMP_PROGRAM_ID,
    keys: [{ pubkey: PublicKey.default, isSigner: false, isWritable: false }],
    data: Buffer.concat([SELL_V3, Buffer.alloc(16, 7)]),
  }),
);
assert.ok(rebuilt.keys[0].pubkey.equals(ix.keys[0].pubkey));
assert.strictEqual(rebuilt.data[rebuilt.data.length - 1], 7);

console.log('reentry tests passed');
