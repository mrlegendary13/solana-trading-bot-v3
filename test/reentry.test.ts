import assert from 'assert';
import { Keypair, PublicKey, TransactionInstruction } from '@solana/web3.js';
import { ExitLock } from '../pump/exit-lock';
import { evaluateExit } from '../pump/exit';
import { entryMomentumReason, spotPrice } from '../pump/entry-check';
import { positionId, ReentryBook } from '../pump/reentry';
import { SessionRejects } from '../pump/reject-cache';
import { SellAccountCache } from '../pump/sell-accounts';
import { PUMP_PROGRAM_ID, SELL_V3 } from '../pump/constants';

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
const rising = evaluateExit({ ...entry, quoteSol: 26_800_000n, nowMs: 120_000 });
assert.strictEqual(rising.decision, 'hold');
assert.strictEqual(rising.extended, true);
const trailed = evaluateExit({
  ...entry,
  quoteSol: 24_000_000n,
  peakQuoteSol: rising.peakQuoteSol,
  nowMs: 130_000,
});
assert.strictEqual(trailed.decision, 'trailing-stop');
const hard = evaluateExit({ ...entry, takeProfitPercent: 0, quoteSol: 40_000_000n });
assert.notStrictEqual(hard.decision, 'take-profit');
const capped = evaluateExit({ ...entry, quoteSol: 23_000_000n, nowMs: 600_000 });
assert.strictEqual(capped.decision, 'max-hold');

assert.strictEqual(
  entryMomentumReason({
    enabled: true,
    firstPrice: 1_000n,
    decisionPrice: 940n,
    firstReal: 2_000n,
    decisionReal: 2_000n,
    maxDropPct: 5,
  }),
  'price dropped more than 5% since the coin was first seen',
);
assert.strictEqual(
  entryMomentumReason({
    enabled: true,
    firstPrice: 1_000n,
    decisionPrice: 1_000n,
    firstReal: 2_000n,
    decisionReal: 1_900n,
    maxDropPct: 5,
  })?.includes('real SOL fell'),
  true,
);
assert.strictEqual(
  entryMomentumReason({
    enabled: false,
    firstPrice: 1_000n,
    decisionPrice: 1n,
    firstReal: 2_000n,
    decisionReal: 1n,
    maxDropPct: 5,
  }),
  null,
);
assert.strictEqual(spotPrice(2_000_000n, 1_000_000n), 2_000_000n);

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
