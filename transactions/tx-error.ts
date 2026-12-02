import { SendTransactionError } from '@solana/web3.js';

export function errorText(error: unknown): string {
  if (error instanceof SendTransactionError) {
    const logs = error.logs?.slice(-12).join(' | ');
    return logs ? `${error.message} | ${logs}` : error.message;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

export function simulationFailure(err: unknown, logs: string[] | null | undefined): string {
  const tail = (logs || []).slice(-15).join(' | ');
  const summary = `simulation failed: ${JSON.stringify(err)}`;
  return tail ? `${summary} | ${tail}` : summary;
}

/** Slippage can be widened. Overflow is retried only when reserves change. These cannot. */
export function sellFailureClass(error?: string): 'slippage' | 'fatal' | 'retry' {
  if (!error) {
    return 'retry';
  }
  if (/6003|TooLittleSolReceived/i.test(error)) {
    return 'slippage';
  }
  if (/3012|0xbc4|AccountNotInitialized|invalid account data/i.test(error)) {
    return 'fatal';
  }
  if (/6023|NotEnoughTokens/i.test(error)) {
    return /Left:\s*[1-9]/i.test(error) ? 'retry' : 'fatal';
  }
  if (/6024|0x1788|Overflow/i.test(error)) {
    return 'retry';
  }
  if (/6004|6005|6006|6022|BondingCurveComplete|insufficient lamports|insufficient funds/i.test(error)) {
    return 'fatal';
  }
  if (/InstructionError|custom program error/i.test(error)) {
    return 'fatal';
  }
  return 'retry';
}

/** How many identical sells (same error, balance, reserves, and slippage) are sent before the position is stuck. */
export const IDENTICAL_SELL_RETRY_CAP = 2;

export function sellErrorFingerprint(error: string): string {
  const custom = error.match(/Custom["']?\s*:\s*(\d+)/);
  if (custom) {
    return `custom:${custom[1]}`;
  }
  if (/AccountNotInitialized/i.test(error)) {
    return '3012';
  }
  if (/invalid account data/i.test(error)) {
    return 'invalid-account-data';
  }
  if (/TooLittleSolReceived|6003/i.test(error)) {
    return 'slippage';
  }
  return error.slice(0, 80);
}

export function sellRetryExhausted(input: { fatal: boolean; identicalCount: number }): boolean {
  if (input.fatal) {
    return true;
  }
  return input.identicalCount >= IDENTICAL_SELL_RETRY_CAP;
}

/** Buy retries cannot fix these. 6042 is a buy slippage miss and is retried once with a fresh quote. */
export function buyFailureShouldStop(error?: string): boolean {
  if (!error) {
    return false;
  }
  if (/6042|BuySlippageBelowMinTokensOut/i.test(error)) {
    return false;
  }
  return /insufficient lamports|custom program error|InstructionError|AccountNotFound|insufficient funds/i.test(error);
}
