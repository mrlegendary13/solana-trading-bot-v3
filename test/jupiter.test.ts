import assert from 'assert';
import { Keypair, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { chooseSellRoute, jupiterBeatsNative, jupiterFallbackAfterFailure } from '../pump/jupiter';
import { raydiumBuyInstructions, raydiumSellInstructions, unwrapWsolInstruction } from '../pump/wsol-route';

assert.strictEqual(jupiterBeatsNative(1_100n, 1_000n, 100), true);
assert.strictEqual(jupiterBeatsNative(1_005n, 1_000n, 100), false);
assert.strictEqual(
  chooseSellRoute({ nativeOut: 1_000n, jupiterOut: 1_100n, nativeFailed: false, preferBps: 100 }),
  'jupiter',
);
assert.strictEqual(
  chooseSellRoute({ nativeOut: 1_000n, jupiterOut: 1_005n, nativeFailed: false, preferBps: 100 }),
  'native',
);
assert.strictEqual(
  chooseSellRoute({ nativeOut: 1_000n, jupiterOut: 1_005n, nativeFailed: true, preferBps: 100 }),
  'jupiter',
);
assert.strictEqual(
  chooseSellRoute({ nativeOut: 1_000n, jupiterOut: null, nativeFailed: true, preferBps: 100 }),
  'native',
);
assert.strictEqual(jupiterFallbackAfterFailure('simulation failed: custom program error 6042'), true);
assert.strictEqual(jupiterFallbackAfterFailure('BuySlippageBelowMinBaseAmountOut 6040'), true);
assert.strictEqual(jupiterFallbackAfterFailure('ok'), false);

const user = Keypair.generate().publicKey;
const swap = new TransactionInstruction({ programId: SystemProgram.programId, keys: [], data: Buffer.from([9]) });
const buy = raydiumBuyInstructions(user, 20_000_000n, [swap]);
assert.ok(buy.some((ix) => ix.programId.equals(SystemProgram.programId)));
assert.strictEqual(buy[buy.length - 1].programId.equals(TOKEN_PROGRAM_ID), true);
const swapAt = buy.findIndex((ix) => ix.data.equals(Buffer.from([9])));
assert.ok(swapAt > 0 && swapAt < buy.length - 1);

const sell = raydiumSellInstructions(user, [swap]);
const sellSwap = sell.findIndex((ix) => ix.data.equals(Buffer.from([9])));
assert.ok(sellSwap > 0 && sellSwap < sell.length - 1);
assert.strictEqual(sell[sell.length - 1].programId.equals(TOKEN_PROGRAM_ID), true);

const close = unwrapWsolInstruction(user);
assert.strictEqual(close.programId.equals(TOKEN_PROGRAM_ID), true);
assert.ok(close.keys.some((key) => key.pubkey.equals(user)));

console.log('jupiter tests passed');
