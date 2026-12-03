import assert from 'assert';
import { Keypair, PublicKey } from '@solana/web3.js';
import { NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { evaluateExit, exitShouldSend } from '../pump/exit';
import { ExitLock } from '../pump/exit-lock';
import { AMM_BUY_EXACT_QUOTE_IN_V2, AMM_SELL_V2, BUY_EXACT_QUOTE_IN_V3, PUMP_AMM_PROGRAM_ID, PUMP_PROGRAM_ID, SELL_V3 } from '../pump/constants';
import { positionCloseRecord } from '../pump/monitor';
import { bundleBuyThenSell, dryRunSellableTokens, isWrapTransfer, pumpFundingInstructions, pumpSwapFundingInstructions } from '../pump/round-trip';
import { sellFailureClass, sellRetryExhausted } from '../transactions/tx-error';
import { PumpSwapPosition } from '../pump/positions';

const initialized = 'simulation failed: {"InstructionError":[4,{"Custom":3012}]} | AccountNotInitialized';
assert.strictEqual(sellFailureClass(initialized), 'fatal');
assert.strictEqual(sellFailureClass('invalid account data for instruction'), 'fatal');
assert.strictEqual(sellFailureClass('Custom: 6023 NotEnoughTokensToSell Left: 0'), 'fatal');
assert.strictEqual(sellFailureClass('NotEnoughTokensToSell Left: 12'), 'retry');
assert.strictEqual(sellRetryExhausted({ fatal: true, identicalCount: 1 }), true);
assert.strictEqual(sellRetryExhausted({ fatal: false, identicalCount: 1 }), false);
assert.strictEqual(sellRetryExhausted({ fatal: false, identicalCount: 2 }), true);

const timedOut = {
  solIn: 50_000_000n,
  quoteSol: 71_325_000n,
  takeProfitPercent: 40,
  stopLossPercent: 20,
  belowStopStreak: 0,
  confirmations: 2,
  openedAtMs: 0,
  nowMs: 120_000,
  graceMs: 2_000,
  durationMs: 120_000,
};
assert.strictEqual(evaluateExit(timedOut).decision, 'take-profit');
assert.strictEqual(evaluateExit({ ...timedOut, quoteSol: 40_000_000n }).decision, 'timeout');

assert.strictEqual(
  exitShouldSend({ decision: 'timeout', pending: 'timeout', nowMs: 1_000, nextSellAtMs: 16_000, stuck: false }),
  'wait',
);
assert.strictEqual(
  exitShouldSend({ decision: 'take-profit', pending: 'timeout', nowMs: 1_000, nextSellAtMs: 16_000, stuck: false }),
  'send',
);
assert.strictEqual(
  exitShouldSend({ decision: 'stop-loss', pending: 'timeout', nowMs: 1_000, nextSellAtMs: 16_000, stuck: false }),
  'send',
);
assert.strictEqual(
  exitShouldSend({ decision: 'trailing-stop', pending: 'timeout', nowMs: 1_000, nextSellAtMs: 16_000, stuck: false }),
  'send',
);
assert.strictEqual(
  exitShouldSend({ decision: 'take-profit', pending: 'timeout', nowMs: 1_000, nextSellAtMs: 16_000, stuck: true }),
  'wait',
);

async function main() {
  const lock = new ExitLock();
  let sends = 0;
  let pending: 'timeout' | 'take-profit' | 'stop-loss' | null = 'timeout';
  async function trigger(decision: 'timeout' | 'take-profit' | 'stop-loss') {
    const action = exitShouldSend({
      decision,
      pending,
      nowMs: 1_000,
      nextSellAtMs: 16_000,
      stuck: false,
    });
    if (action !== 'send') {
      return;
    }
    if (!lock.tryEnter('mint')) {
      return;
    }
    sends += 1;
    pending = decision;
    await new Promise((resolve) => setTimeout(resolve, 15));
    lock.finish('mint', false);
  }
  await Promise.all([trigger('take-profit'), trigger('take-profit'), trigger('timeout')]);
  assert.strictEqual(sends, 1);
  assert.strictEqual(pending, 'take-profit');

  const user = Keypair.generate().publicKey;
  const mint = Keypair.generate().publicKey;
  const recipient = Keypair.generate().publicKey;
  const pump = pumpFundingInstructions({
    user,
    mint,
    tokenProgram: TOKEN_2022_PROGRAM_ID,
    spendLamports: 50_000_000n,
    tokens: 113_207_289_044n,
    buybackFeeRecipient: recipient,
  });
  const sell = pump[1];
  const bundled = bundleBuyThenSell(pump, [
    {
      ...sell,
      data: Buffer.concat([SELL_V3, sell.data.subarray(8)]),
    },
  ]);
  assert.ok(bundled.length > pump.length);
  assert.ok(bundled[1].data.subarray(0, 8).equals(BUY_EXACT_QUOTE_IN_V3));
  assert.ok(bundled[bundled.length - 1].data.subarray(0, 8).equals(SELL_V3));
  assert.ok(bundled[1].programId.equals(PUMP_PROGRAM_ID));
  assert.strictEqual(dryRunSellableTokens(113_207_289_044n), (113_207_289_044n * 98n) / 100n);
  const loose = pumpFundingInstructions({
    user,
    mint,
    tokenProgram: TOKEN_2022_PROGRAM_ID,
    spendLamports: 50_000_000n,
    tokens: 0n,
    buybackFeeRecipient: recipient,
  });
  assert.strictEqual(loose[1].data.readBigUInt64LE(8), 50_000_000n);
  assert.strictEqual(loose[1].data.readBigUInt64LE(16), 0n);
  const moved = dryRunSellableTokens(80_000_000_000n);
  assert.notStrictEqual(moved, dryRunSellableTokens(113_207_289_044n));
  assert.strictEqual(positionCloseRecord('stop-loss').message, 'Position closed');
  assert.strictEqual(positionCloseRecord('stop-loss').fills, true);
  assert.strictEqual(positionCloseRecord('abandoned').fills, false);
  assert.strictEqual(positionCloseRecord('unsimulatable').message, 'Position not sold: unsimulatable');
  assert.strictEqual(positionCloseRecord('balance is already zero').fills, false);

  const stale = new ExitLock();
  assert.strictEqual(stale.tryEnter('CzxG1QKv:pump:1'), true);
  stale.finish('CzxG1QKv:pump:1', true);
  assert.strictEqual(stale.tryEnter('CzxG1QKv:pump:1'), false);
  stale.release('CzxG1QKv:pump:1');
  assert.strictEqual(stale.tryEnter('CzxG1QKv:pump:1'), true);
  stale.finish('CzxG1QKv:pump:1', false);
  assert.strictEqual(stale.phase('CzxG1QKv:pump:1'), undefined);

  const position: PumpSwapPosition = {
    venue: 'pumpswap',
    mint,
    pool: Keypair.generate().publicKey,
    baseMint: mint,
    quoteMint: NATIVE_MINT,
    poolBaseTokenAccount: Keypair.generate().publicKey,
    poolQuoteTokenAccount: Keypair.generate().publicKey,
    baseTokenProgram: TOKEN_PROGRAM_ID,
    quoteTokenProgram: TOKEN_PROGRAM_ID,
    coinCreator: Keypair.generate().publicKey,
    creatorFeeBps: 0n,
    virtualQuoteReserves: 0n,
    tokenIsBase: true,
  };
  const swapBuy = pumpSwapFundingInstructions({
    user,
    position,
    spendLamports: 50_000_000n,
    tokens: 113_207_289_044n,
    buybackAta: Keypair.generate().publicKey,
  });
  assert.ok(swapBuy.some((ix) => isWrapTransfer(ix)));
  assert.ok(swapBuy.some((ix) => ix.programId.equals(PUMP_AMM_PROGRAM_ID) && ix.data.subarray(0, 8).equals(AMM_BUY_EXACT_QUOTE_IN_V2)));
  const swapBundle = bundleBuyThenSell(swapBuy, [
    {
      programId: PUMP_AMM_PROGRAM_ID,
      keys: swapBuy[swapBuy.length - 2].keys,
      data: Buffer.concat([AMM_SELL_V2, Buffer.alloc(16)]),
    },
  ]);
  assert.ok(swapBundle[swapBundle.length - 1].data.subarray(0, 8).equals(AMM_SELL_V2));
  assert.ok(swapBundle.findIndex((ix) => ix.data.subarray(0, 8).equals(AMM_SELL_V2)) > swapBundle.findIndex((ix) => ix.programId.equals(PUMP_AMM_PROGRAM_ID)));

  console.log('retry tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
