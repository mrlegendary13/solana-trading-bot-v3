import assert from 'assert';
import { Keypair, PublicKey, Connection } from '@solana/web3.js';
import { NATIVE_MINT, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { enqueueRetry, nextRetry, OneTokenSlot, ScreenLimiter } from '../pump/entry-slot';
import { PumpCreateEvent } from '../pump/events';
import { PumpTrader } from '../pump/trader';
import { PositionBook } from '../pump/positions';
import { BuyerTracker, CreatorBlacklist } from '../pump/tracking';
import { DEFAULT_QUALITY } from '../pump/quality';

const busy = new OneTokenSlot(true, () => false);
assert.strictEqual(busy.pending, null, 'screening has not claimed the slot');
assert.strictEqual(busy.slotFree('after-close'), true);
assert.strictEqual(busy.beginPosition('held'), true);
assert.strictEqual(busy.pending, 'held');
assert.strictEqual(busy.holding, 'held');
assert.strictEqual(busy.beginPosition('other'), false);
assert.strictEqual(busy.pending, 'held');
busy.endPosition('held');
assert.strictEqual(busy.pending, null);
assert.strictEqual(busy.holding, null);
assert.strictEqual(busy.slotFree('after-close'), true);
assert.strictEqual(busy.beginPosition('after-close'), true);
assert.strictEqual(busy.beginPosition('second-open'), false);

let queue = enqueueRetry([], { mint: 'after-close', at: 1_000, value: 'screened' });
queue = enqueueRetry(queue, { mint: 'later', at: 1_200, value: 'screened' });
const ready = nextRetry(queue, 2_000, 10_000);
assert.strictEqual(ready.expired.length, 0);
assert.strictEqual(ready.next?.mint, 'after-close');
assert.strictEqual(ready.rest[0]?.mint, 'later');
const stale = nextRetry(queue, 12_000, 10_000);
assert.strictEqual(stale.next, null);
assert.strictEqual(stale.expired.length, 2);

const slot = new OneTokenSlot(true, () => false);
assert.ok(slot.beginPosition('held'));
let waiting = enqueueRetry([], { mint: 'queued', at: 5_000, value: 'passed' });
assert.strictEqual(slot.beginPosition('queued'), false);
slot.endPosition('held');
assert.strictEqual(slot.slotFree('queued'), true);
const resumed = nextRetry(waiting, 6_000, 10_000);
assert.strictEqual(resumed.next?.mint, 'queued');
assert.ok(slot.beginPosition(resumed.next!.mint));
assert.strictEqual(slot.beginPosition('third'), false);
const tooLate = nextRetry(waiting, 20_000, 10_000);
assert.strictEqual(tooLate.next, null);

async function main() {
const limiter = new ScreenLimiter(3);
let openGate: () => void = () => undefined;
const gate = new Promise<void>((resolve) => {
  openGate = resolve;
});
let started = 0;
const runs = [0, 1, 2, 3].map(() =>
  limiter.run(async () => {
    started += 1;
    await gate;
  }),
);
await new Promise((resolve) => setTimeout(resolve, 30));
assert.strictEqual(started, 3);
assert.strictEqual(limiter.inFlight, 3);
openGate();
await Promise.all(runs);
assert.strictEqual(started, 4);
assert.strictEqual(limiter.inFlight, 0);

const wallet = Keypair.generate();
const creator = Keypair.generate().publicKey;
const calls: string[] = [];
const connection = {
  commitment: 'confirmed',
  getAccountInfo() {
    calls.push('getAccountInfo');
    throw new Error('screen should not read the RPC for a mayhem create');
  },
  getMultipleAccountsInfo() {
    calls.push('getMultipleAccountsInfo');
    throw new Error('screen should not read the RPC for a mayhem create');
  },
} as unknown as Connection;
const trader = new PumpTrader(
  connection,
  {} as never,
  {
    wallet,
    quoteLamports: 20_000_000n,
    buySlippage: 5,
    sellSlippage: 5,
    sellSlippageStep: 5,
    maxBuyRetries: 1,
    maxSellRetries: 1,
    retryBackoffMs: 0,
    unitLimit: 200_000,
    unitPrice: 1,
    takeProfit: 40,
    stopLoss: 20,
    priceCheckInterval: 1_000,
    priceCheckDuration: 10_000,
    priceCheckWebsocket: false,
    dryRun: true,
    closeEmptyTokenAccounts: false,
    autoSellDelay: 0,
    buyerWaitMs: 0,
    filters: {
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
    checkRenounced: false,
    checkFreezable: false,
    checkMutable: false,
    quality: { ...DEFAULT_QUALITY, waitMs: 3_000, enabled: true },
    staticGlobal: null,
    minSellOutFeeMultiple: 2,
    maxDustSells: 3,
    maxSellFeesLamports: 0n,
    minSolReserveLamports: 0n,
    entryConfirmDelayMs: 0,
    entryMaxDropPct: 5,
    entryMaxRisePct: 15,
    reentryCooldownMs: 0,
    sellUnitPrice: 1,
  },
  new PositionBook(),
  new BuyerTracker(),
  new CreatorBlacklist('missing-blacklist.txt'),
);
const event: PumpCreateEvent = {
  mint: Keypair.generate().publicKey,
  bondingCurve: PublicKey.unique(),
  user: creator,
  creator,
  virtualTokenReserves: 1n,
  virtualSolReserves: 1n,
  realTokenReserves: 1n,
  tokenTotalSupply: 1n,
  tokenProgram: TOKEN_PROGRAM_ID,
  isMayhemMode: true,
  quoteMint: NATIVE_MINT,
  virtualQuoteReserves: 1n,
  creatorFeeBps: 0n,
};
const startedAt = Date.now();
const screened = await trader.screenCreate(event);
assert.strictEqual(screened, null);
assert.ok(Date.now() - startedAt < 500, 'mayhem create waited for QUALITY_WAIT_MS');
assert.deepStrictEqual(calls, []);
assert.ok(trader.rejection(event.mint.toBase58())?.toLowerCase().includes('mayhem'));

console.log('entry slot tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
