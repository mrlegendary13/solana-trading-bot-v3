import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { evaluateExit } from '../pump/exit';
import { cappedSellQuote, sellCoversCost, shouldAbandonPosition, transactionCostLamports } from '../pump/sell-guard';
import { acquireProcessLock, ProcessLockError, recordLockPath, tradingLockPath } from '../helpers/process-lock';
import { isTransientRpcError } from '../helpers/rpc-error';

const cost = transactionCostLamports(250_000, 200_000);
assert.strictEqual(cost, 55_000n);

assert.strictEqual(sellCoversCost(1n, cost, 2), false);
assert.strictEqual(sellCoversCost(109_999n, cost, 2), false);
assert.strictEqual(sellCoversCost(110_000n, cost, 2), true);
assert.strictEqual(sellCoversCost(0n, cost, 2), false);

const virtualQuote = 128_510_536_696n;
const realQuote = 19_897_463n;
assert.strictEqual(cappedSellQuote(virtualQuote, realQuote), realQuote);
assert.strictEqual(cappedSellQuote(1n, realQuote), 1n);
assert.strictEqual(cappedSellQuote(virtualQuote, 0n), 0n);
assert.strictEqual(cappedSellQuote(0n, realQuote), 0n);
assert.strictEqual(cappedSellQuote(-1n, realQuote), 0n);

const entry = 50_000_000n;
const drained = cappedSellQuote(virtualQuote, 1n);
assert.strictEqual(drained, 1n);
assert.strictEqual(
  evaluateExit({
    solIn: entry,
    quoteSol: virtualQuote,
    takeProfitPercent: 40,
    stopLossPercent: 20,
    belowStopStreak: 0,
    confirmations: 2,
    openedAtMs: 0,
    nowMs: 5_000,
    graceMs: 2_000,
    durationMs: 120_000,
  }).decision,
  'take-profit',
);
assert.strictEqual(
  evaluateExit({
    solIn: entry,
    quoteSol: drained,
    takeProfitPercent: 40,
    stopLossPercent: 20,
    belowStopStreak: 1,
    confirmations: 2,
    openedAtMs: 0,
    nowMs: 5_000,
    graceMs: 2_000,
    durationMs: 120_000,
  }).decision,
  'stop-loss',
);

assert.strictEqual(
  shouldAbandonPosition({ dustSells: 2, maxDustSells: 3, feesSpentLamports: 0n, feeCapLamports: 2_000_000n }),
  false,
);
assert.strictEqual(
  shouldAbandonPosition({ dustSells: 3, maxDustSells: 3, feesSpentLamports: 0n, feeCapLamports: 2_000_000n }),
  true,
);
assert.strictEqual(
  shouldAbandonPosition({ dustSells: 1, maxDustSells: 3, feesSpentLamports: 2_000_000n, feeCapLamports: 2_000_000n }),
  true,
);
assert.strictEqual(
  shouldAbandonPosition({ dustSells: 100, maxDustSells: 0, feesSpentLamports: 9_000n, feeCapLamports: 0n }),
  false,
);

for (const sample of [
  Object.assign(new Error('getaddrinfo ENOTFOUND mainnet.helius-rpc.com'), { code: 'ENOTFOUND' }),
  Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }),
  Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
  Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }),
  Object.assign(new Error('connect timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
]) {
  assert.strictEqual(isTransientRpcError(sample), true, sample.code);
}
assert.strictEqual(isTransientRpcError(new Error('Custom program error: 6024')), false);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-lock-'));
const lockPath = path.join(dir, 'bot.lock');
const recordPath = path.join(dir, 'record.lock');
assert.notStrictEqual(tradingLockPath(dir), recordLockPath(dir));
assert.strictEqual(path.basename(tradingLockPath(dir)), 'bot.lock');
assert.strictEqual(path.basename(recordLockPath(dir)), 'record.lock');
const trader = acquireProcessLock(tradingLockPath(dir), 'trader');
const recorder = acquireProcessLock(recordLockPath(dir), 'recorder');
assert.throws(() => acquireProcessLock(tradingLockPath(dir), 'trader'), (error: unknown) => {
  assert.ok(error instanceof ProcessLockError);
  assert.match((error as Error).message, /trader/);
  return true;
});
assert.throws(() => acquireProcessLock(recordLockPath(dir), 'recorder'), (error: unknown) => {
  assert.ok(error instanceof ProcessLockError);
  assert.match((error as Error).message, /recorder/);
  return true;
});
trader.release();
recorder.release();
assert.strictEqual(fs.existsSync(tradingLockPath(dir)), false);
assert.strictEqual(fs.existsSync(recordLockPath(dir)), false);

const first = acquireProcessLock(lockPath);
assert.throws(() => acquireProcessLock(lockPath), ProcessLockError);
first.release();
assert.strictEqual(fs.existsSync(lockPath), false);

fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: 1 }));
assert.throws(() => acquireProcessLock(lockPath), ProcessLockError);
fs.unlinkSync(lockPath);

fs.writeFileSync(lockPath, JSON.stringify({ pid: 2_147_483_646, startedAt: 1 }));
const recovered = acquireProcessLock(lockPath);
const held = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid: number };
assert.strictEqual(held.pid, process.pid);
recovered.release();
assert.strictEqual(fs.existsSync(lockPath), false);

fs.writeFileSync(lockPath, 'not json');
const replaced = acquireProcessLock(lockPath);
replaced.release();
assert.strictEqual(fs.existsSync(lockPath), false);

fs.rmSync(dir, { recursive: true, force: true });
console.log('guards ok');
