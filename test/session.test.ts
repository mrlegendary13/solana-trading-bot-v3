import assert from 'assert';
import { SessionRejects } from '../pump/reject-cache';
import { ExitLock } from '../pump/exit-lock';
import { DryRunBalances } from '../pump/dry-run-balance';
import { BuyerTracker } from '../pump/tracking';

const rejects = new SessionRejects();
assert.strictEqual(rejects.remember('flow', 'only 1 trades after create, need 3'), false);
assert.strictEqual(rejects.reason('flow'), undefined);
assert.strictEqual(rejects.remember('curve-sol', 'curve holds 0.100 SOL, need 2'), false);

assert.strictEqual(rejects.remember('dev', 'creator initial buy is 29.62% of supply'), true);
assert.strictEqual(rejects.remember('bundle', 'bundled launch: 13 buys in the create slot'), true);
assert.strictEqual(rejects.remember('launches', 'creator has launched 4 tokens this session'), true);
assert.strictEqual(
  rejects.remember('mayhem', 'Skipping pump buy: mayhem mode is enabled on this coin and PUMP_SKIP_MAYHEM=true.'),
  true,
);
assert.strictEqual(rejects.remember('rug', 'rugcheck score 5000 is above 1000'), true);
for (const mint of ['dev', 'bundle', 'launches', 'mayhem', 'rug']) {
  assert.ok(rejects.reason(mint), mint);
}
assert.strictEqual(rejects.remember('dev', 'only 4 unique buyers, need 3'), false);
assert.match(rejects.reason('dev') ?? '', /29\.62%/);

const tracker = new BuyerTracker();
tracker.noteCreate('bundled', 'creator', 10);
tracker.record('bundled', 'a', true, 10);
tracker.record('bundled', 'b', true, 10);
tracker.record('bundled', 'c', true, 10);
tracker.noteDevBuy('bundled', 29.62);
tracker.noteSlot('bundled', 99);
assert.strictEqual(tracker.stats('bundled').createSlot, 10);
assert.strictEqual(tracker.stats('bundled').sameSlotBuys, 3);
assert.strictEqual(tracker.peakDevBuy('bundled'), 29.62);
tracker.noteDevBuy('bundled', 4);
assert.strictEqual(tracker.peakDevBuy('bundled'), 29.62);

async function main() {
  const lock = new ExitLock();
  let sells = 0;
  async function trigger(mint: string) {
    if (!lock.tryEnter(mint)) {
      return;
    }
    sells += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    lock.finish(mint, true);
  }
  await Promise.all([trigger('HxFy'), trigger('HxFy'), trigger('HxFy')]);
  assert.strictEqual(sells, 1);
  assert.strictEqual(lock.tryEnter('HxFy'), false);

  const book = new DryRunBalances();
  const flow = new ExitLock();
  const mint = 'simulated-buy';
  book.credit(mint, 1_000_000n);
  assert.strictEqual(book.balance(mint), 1_000_000n);
  let simulations = 0;
  let closes = 0;
  async function dryExit() {
    if (!flow.tryEnter(mint)) {
      return;
    }
    const amount = book.balance(mint) ?? 0n;
    if (amount <= 0n) {
      flow.finish(mint, true);
      return;
    }
    simulations += 1;
    const settled = book.settle(mint);
    assert.strictEqual(settled, 1_000_000n);
    closes += 1;
    flow.finish(mint, true);
  }
  await Promise.all([dryExit(), dryExit(), dryExit()]);
  assert.strictEqual(simulations, 1);
  assert.strictEqual(closes, 1);
  assert.strictEqual(book.balance(mint), 0n);
  assert.strictEqual(book.settle(mint), 0n);
  assert.strictEqual(flow.tryEnter(mint), false);
  console.log('session tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
