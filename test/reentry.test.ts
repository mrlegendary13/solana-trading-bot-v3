import assert from 'assert';
import { Keypair, PublicKey, TransactionInstruction } from '@solana/web3.js';
import { ExitLock } from '../pump/exit-lock';
import { evaluateExit } from '../pump/exit';
import { entryMomentumReason, formatTokenPrice, relativeDropPct } from '../pump/entry-check';
import { positionId, ReentryBook } from '../pump/reentry';
import { SessionRejects } from '../pump/reject-cache';
import { SellAccountCache } from '../pump/sell-accounts';
import { SessionStats } from '../pump/session-stats';
import { executablePumpBuyValue, quoteBondingCurveSell } from '../pump/quotes';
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

const spend = 20_000_000n;
const virtualToken = 1_073_000_000_000_000n;
const virtualQuote = 35_000_000_000n;
const roundTrip = executablePumpBuyValue(spend, virtualToken, virtualQuote, 14_200_000n, 95n, 30n);
const hair = (roundTrip.tokens * 98n) / 100n;
const preBuy = cappedSellQuote(quoteBondingCurveSell(hair, virtualToken, virtualQuote, 95n, 30n), 14_200_000n);
const pnl = (quote: bigint) => Number(((quote - spend) * 10_000n) / spend) / 100;
assert.strictEqual(preBuy, 14_200_000n);
assert.ok(Math.abs(pnl(preBuy) + 29) < 0.01, `pre-buy cap pnl ${pnl(preBuy)}`);
assert.ok(pnl(roundTrip.sellLamports) > -6 && pnl(roundTrip.sellLamports) < -2, `post-buy pnl ${pnl(roundTrip.sellLamports)}`);

const stats = new SessionStats();
stats.skip('executable sell value dropped 4.63%');
stats.skip('executable sell value dropped 6.20%');
stats.skip('real SOL dropped 1.18%');
stats.skip('Skipping buy because one token at a time is on: pending entry confirm for mint');
const summary = stats.summary();
assert.match(summary, /2 executable value dropped/);
assert.match(summary, /1 real SOL dropped/);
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
