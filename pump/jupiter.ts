import { Connection, Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import { NATIVE_MINT } from '@solana/spl-token';
import { logger } from '../helpers/logger';
import { TransactionExecutor } from '../transactions';

export const JUPITER_API_BASE = 'https://lite-api.jup.ag/swap/v1';

export interface JupiterConfig {
  enabled: boolean;
  slippageBps: number;
  timeoutMs: number;
  preferBps: number;
  apiKey: string;
  apiBase: string;
  unitPriceMicroLamports: number;
}

/** True when Jupiter's out-amount is more than `preferBps` better than the native quote. */
export function jupiterBeatsNative(jupiterOut: bigint, nativeOut: bigint, preferBps: number): boolean {
  if (jupiterOut <= 0n || nativeOut <= 0n || preferBps < 0) {
    return false;
  }
  return jupiterOut * 10_000n > nativeOut * BigInt(10_000 + Math.floor(preferBps));
}

/**
 * Native first. Jupiter only when it beats the native quote, or the native attempt failed
 * and a route exists. No route keeps the native retry.
 */
export function chooseSellRoute(input: {
  nativeOut: bigint;
  jupiterOut: bigint | null;
  nativeFailed: boolean;
  preferBps: number;
}): 'native' | 'jupiter' {
  if (input.jupiterOut === null || input.jupiterOut <= 0n) {
    return 'native';
  }
  if (jupiterBeatsNative(input.jupiterOut, input.nativeOut, input.preferBps)) {
    return 'jupiter';
  }
  if (input.nativeFailed) {
    return 'jupiter';
  }
  return 'native';
}

export function jupiterFallbackAfterFailure(error: string): boolean {
  const text = error.toLowerCase();
  return (
    text.includes('simulation') ||
    text.includes('slippage') ||
    text.includes('6042') ||
    text.includes('6040') ||
    text.includes('0x179a') ||
    text.includes('0x1798') ||
    text.includes('account') ||
    text.includes('not confirmed') ||
    text.includes('blockhash') ||
    text.includes('timeout')
  );
}

interface QuoteResponse {
  outAmount?: string;
  error?: string;
}

export async function jupiterQuote(input: {
  inputMint: string;
  amount: bigint;
  slippageBps: number;
  apiBase: string;
  apiKey: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}): Promise<{ outAmount: bigint; raw: unknown } | null> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const url = new URL(`${input.apiBase.replace(/\/$/, '')}/quote`);
  url.searchParams.set('inputMint', input.inputMint);
  url.searchParams.set('outputMint', NATIVE_MINT.toBase58());
  url.searchParams.set('amount', input.amount.toString());
  url.searchParams.set('slippageBps', String(Math.max(0, Math.floor(input.slippageBps))));
  url.searchParams.set('restrictIntermediateTokens', 'true');
  const headers: Record<string, string> = { accept: 'application/json' };
  if (input.apiKey) {
    headers['x-api-key'] = input.apiKey;
  }
  try {
    const response = await fetchImpl(url, {
      headers,
      signal: AbortSignal.timeout(Math.max(1, input.timeoutMs)),
    });
    const body = (await response.json()) as QuoteResponse;
    if (!response.ok || !body.outAmount) {
      return null;
    }
    const outAmount = BigInt(body.outAmount);
    return outAmount > 0n ? { outAmount, raw: body } : null;
  } catch {
    return null;
  }
}

export async function jupiterSwapTransaction(input: {
  quote: unknown;
  user: PublicKey;
  apiBase: string;
  apiKey: string;
  timeoutMs: number;
  unitPriceMicroLamports: number;
  fetchImpl?: typeof fetch;
}): Promise<VersionedTransaction | null> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const headers: Record<string, string> = { accept: 'application/json', 'content-type': 'application/json' };
  if (input.apiKey) {
    headers['x-api-key'] = input.apiKey;
  }
  try {
    const response = await fetchImpl(`${input.apiBase.replace(/\/$/, '')}/swap`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        quoteResponse: input.quote,
        userPublicKey: input.user.toBase58(),
        wrapAndUnwrapSol: true,
        dynamicComputeUnitLimit: true,
        computeUnitPriceMicroLamports: Math.max(0, Math.floor(input.unitPriceMicroLamports)),
      }),
      signal: AbortSignal.timeout(Math.max(1, input.timeoutMs)),
    });
    const body = (await response.json()) as { swapTransaction?: string };
    if (!response.ok || !body.swapTransaction) {
      return null;
    }
    return VersionedTransaction.deserialize(Buffer.from(body.swapTransaction, 'base64'));
  } catch {
    return null;
  }
}

export async function executeJupiterSell(input: {
  connection: Connection;
  wallet: Keypair;
  executor: TransactionExecutor;
  mint: PublicKey;
  amount: bigint;
  config: JupiterConfig;
  dryRun: boolean;
  fetchImpl?: typeof fetch;
}): Promise<true | 'no-route' | false> {
  const quote = await jupiterQuote({
    inputMint: input.mint.toBase58(),
    amount: input.amount,
    slippageBps: input.config.slippageBps,
    apiBase: input.config.apiBase,
    apiKey: input.config.apiKey,
    timeoutMs: input.config.timeoutMs,
    fetchImpl: input.fetchImpl,
  });
  if (!quote) {
    logger.info(
      { mint: input.mint.toBase58() },
      'Jupiter has no route for this mint. The native sell stays in charge.',
    );
    return 'no-route';
  }
  const tx = await jupiterSwapTransaction({
    quote: quote.raw,
    user: input.wallet.publicKey,
    apiBase: input.config.apiBase,
    apiKey: input.config.apiKey,
    timeoutMs: input.config.timeoutMs,
    unitPriceMicroLamports: input.config.unitPriceMicroLamports,
    fetchImpl: input.fetchImpl,
  });
  if (!tx) {
    logger.info({ mint: input.mint.toBase58() }, 'Jupiter did not return a swap transaction. The native sell stays in charge.');
    return 'no-route';
  }
  tx.sign([input.wallet]);
  const blockhash = await input.connection.getLatestBlockhash(input.connection.commitment);
  const result = await input.executor.executeAndConfirm(tx, input.wallet, blockhash);
  if (result.confirmed) {
    logger.info(
      { mint: input.mint.toBase58(), route: 'jupiter', signature: result.signature, outLamports: quote.outAmount.toString(), dryRun: input.dryRun },
      input.dryRun ? 'DRY_RUN Jupiter sell simulated. Nothing was broadcast.' : 'Sold via Jupiter',
    );
    return true;
  }
  logger.error(
    { mint: input.mint.toBase58(), route: 'jupiter', error: result.error },
    'Jupiter sell failed. The native route can still retry.',
  );
  return false;
}
