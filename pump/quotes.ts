import {
  BONDING_CURVE_CREATOR_FEE_BPS,
  BONDING_CURVE_PROTOCOL_FEE_BPS,
  PUMPSWAP_CREATOR_FEE_BPS,
  PUMPSWAP_LP_FEE_BPS,
  PUMPSWAP_PROTOCOL_FEE_BPS,
} from './constants';
import { cappedSellQuote } from './sell-guard';

function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator;
}

/**
 * SOL → tokens quote from the buy_exact_sol_in docs in pump-public-docs:
 * net quote is the spendable amount after protocol and creator fees,
 * then tokens_out = floor((net - 1) * virtualToken / (virtualQuote + net - 1)).
 */
export function quoteBondingCurveBuy(
  spendableQuoteIn: bigint,
  virtualTokenReserves: bigint,
  virtualQuoteReserves: bigint,
  protocolFeeBps = BONDING_CURVE_PROTOCOL_FEE_BPS,
  creatorFeeBps = BONDING_CURVE_CREATOR_FEE_BPS,
): bigint {
  const totalFeeBps = protocolFeeBps + creatorFeeBps;
  if (spendableQuoteIn <= 0n || virtualTokenReserves <= 1n || virtualQuoteReserves <= 0n || totalFeeBps < 0n) {
    return 0n;
  }

  let net = (spendableQuoteIn * 10_000n) / (10_000n + totalFeeBps);
  const fees = ceilDiv(net * protocolFeeBps, 10_000n) + ceilDiv(net * creatorFeeBps, 10_000n);
  if (net + fees > spendableQuoteIn) {
    net -= net + fees - spendableQuoteIn;
  }
  if (net <= 1n) {
    return 0n;
  }

  return ((net - 1n) * virtualTokenReserves) / (virtualQuoteReserves + net - 1n);
}

/** SOL the bonding-curve buy adds to the virtual and real quote reserves. */
export function bondingCurveQuoteAdded(
  spendableQuoteIn: bigint,
  protocolFeeBps = BONDING_CURVE_PROTOCOL_FEE_BPS,
  creatorFeeBps = BONDING_CURVE_CREATOR_FEE_BPS,
): bigint {
  const totalFeeBps = protocolFeeBps + creatorFeeBps;
  if (spendableQuoteIn <= 0n || totalFeeBps < 0n) {
    return 0n;
  }
  let net = (spendableQuoteIn * 10_000n) / (10_000n + totalFeeBps);
  const fees = ceilDiv(net * protocolFeeBps, 10_000n) + ceilDiv(net * creatorFeeBps, 10_000n);
  if (net + fees > spendableQuoteIn) {
    net -= net + fees - spendableQuoteIn;
  }
  return net > 1n ? net - 1n : 0n;
}

/**
 * Tokens bought with `spend`, then the SOL those tokens sell for after the buy
 * has moved the curve. The sell is capped at the real SOL the curve can pay.
 */
export function executablePumpBuyValue(
  spend: bigint,
  virtualToken: bigint,
  virtualQuote: bigint,
  realQuote: bigint,
  protocolFeeBps = BONDING_CURVE_PROTOCOL_FEE_BPS,
  creatorFeeBps = BONDING_CURVE_CREATOR_FEE_BPS,
): { tokens: bigint; sellLamports: bigint } {
  const tokens = quoteBondingCurveBuy(spend, virtualToken, virtualQuote, protocolFeeBps, creatorFeeBps);
  if (tokens <= 0n) {
    return { tokens: 0n, sellLamports: 0n };
  }
  const added = bondingCurveQuoteAdded(spend, protocolFeeBps, creatorFeeBps);
  const postToken = virtualToken > tokens ? virtualToken - tokens : 1n;
  const postQuote = virtualQuote + added;
  const postReal = realQuote + added;
  const sold = quoteBondingCurveSell(tokens, postToken, postQuote, protocolFeeBps, creatorFeeBps);
  return { tokens, sellLamports: cappedSellQuote(sold, postReal) };
}

/** Largest raw sell whose gross quote out does not exceed the SOL actually in the curve. */
export function maxPayableSellAmount(virtualToken: bigint, virtualQuote: bigint, realQuote: bigint): bigint {
  if (virtualToken <= 0n || virtualQuote <= 0n || realQuote <= 0n) {
    return 0n;
  }
  if (virtualQuote <= realQuote) {
    return virtualToken;
  }
  const amount = (realQuote * virtualToken) / (virtualQuote - realQuote);
  if (amount <= 1n) {
    return amount;
  }
  const gross = (amount * virtualQuote) / (virtualToken + amount);
  return gross > realQuote ? amount - 1n : amount;
}

/** Tokens → quote. Fees are taken out of the constant-product output. */
export function quoteBondingCurveSell(
  tokenAmountIn: bigint,
  virtualTokenReserves: bigint,
  virtualQuoteReserves: bigint,
  protocolFeeBps = BONDING_CURVE_PROTOCOL_FEE_BPS,
  creatorFeeBps = BONDING_CURVE_CREATOR_FEE_BPS,
): bigint {
  if (tokenAmountIn <= 0n || virtualTokenReserves <= 0n || virtualQuoteReserves <= 0n) {
    return 0n;
  }

  const gross = (tokenAmountIn * virtualQuoteReserves) / (virtualTokenReserves + tokenAmountIn);
  const fee = ceilDiv(gross * protocolFeeBps, 10_000n) + ceilDiv(gross * creatorFeeBps, 10_000n);
  return gross > fee ? gross - fee : 0n;
}

export function quotePumpSwapBuy(
  spendableQuoteIn: bigint,
  baseReserve: bigint,
  quoteReserve: bigint,
  totalFeeBps = PUMPSWAP_LP_FEE_BPS + PUMPSWAP_PROTOCOL_FEE_BPS + PUMPSWAP_CREATOR_FEE_BPS,
): bigint {
  if (spendableQuoteIn <= 0n || baseReserve <= 0n || quoteReserve <= 0n) {
    return 0n;
  }
  const net = (spendableQuoteIn * 10_000n) / (10_000n + totalFeeBps);
  if (net <= 0n) {
    return 0n;
  }
  return (baseReserve * net) / (quoteReserve + net);
}

/** Quote added to a PumpSwap pool by a buy, after the pool fee. */
export function pumpSwapQuoteAdded(spendableQuoteIn: bigint, totalFeeBps: bigint): bigint {
  if (spendableQuoteIn <= 0n || totalFeeBps < 0n) {
    return 0n;
  }
  return (spendableQuoteIn * 10_000n) / (10_000n + totalFeeBps);
}

/** Tokens bought, then the SOL those tokens sell for after the pool has taken the buy. */
export function executablePumpSwapBuyValue(
  spend: bigint,
  baseReserve: bigint,
  quoteReserve: bigint,
  realSol: bigint,
  totalFeeBps: bigint,
  tokenIsBase: boolean,
): { tokens: bigint; sellLamports: bigint } {
  const tokens = tokenIsBase
    ? quotePumpSwapBuy(spend, baseReserve, quoteReserve, totalFeeBps)
    : quotePumpSwapSell(spend, baseReserve, quoteReserve, totalFeeBps);
  if (tokens <= 0n) {
    return { tokens: 0n, sellLamports: 0n };
  }
  const added = pumpSwapQuoteAdded(spend, totalFeeBps);
  if (tokenIsBase) {
    const postBase = baseReserve > tokens ? baseReserve - tokens : 1n;
    const postQuote = quoteReserve + added;
    const sold = quotePumpSwapSell(tokens, postBase, postQuote, totalFeeBps);
    return { tokens, sellLamports: cappedSellQuote(sold, realSol + added) };
  }
  const postQuote = quoteReserve > tokens ? quoteReserve - tokens : 1n;
  const postBase = baseReserve + added;
  const sold = quotePumpSwapBuy(tokens, postBase, postQuote, totalFeeBps);
  return { tokens, sellLamports: cappedSellQuote(sold, realSol + added) };
}

export function quotePumpSwapSell(
  baseAmountIn: bigint,
  baseReserve: bigint,
  quoteReserve: bigint,
  totalFeeBps = PUMPSWAP_LP_FEE_BPS + PUMPSWAP_PROTOCOL_FEE_BPS + PUMPSWAP_CREATOR_FEE_BPS,
): bigint {
  if (baseAmountIn <= 0n || baseReserve <= 0n || quoteReserve <= 0n) {
    return 0n;
  }
  const gross = (quoteReserve * baseAmountIn) / (baseReserve + baseAmountIn);
  const fee = ceilDiv(gross * totalFeeBps, 10_000n);
  return gross > fee ? gross - fee : 0n;
}

export function applySlippage(amount: bigint, slippagePercent: number): bigint {
  const pct = Math.min(100, Math.max(0, Math.floor(slippagePercent)));
  return (amount * BigInt(100 - pct)) / 100n;
}

/** Last attempt accepts any output. Earlier attempts step up from the configured sell slippage. */
export function sellSlippageForAttempt(attempt: number, maxAttempts: number, base: number, step: number): number {
  if (maxAttempts > 0 && attempt >= maxAttempts - 1) {
    return 100;
  }
  return Math.min(99, base + attempt * Math.max(0, step));
}

export function marketCapLamports(virtualQuote: bigint, virtualToken: bigint, supply: bigint): bigint {
  if (virtualToken <= 0n || supply <= 0n) {
    return 0n;
  }
  return (virtualQuote * supply) / virtualToken;
}

export function curveProgressPercent(initialRealToken: bigint, realToken: bigint, complete: boolean): number {
  if (complete) {
    return 100;
  }
  if (initialRealToken <= 0n || realToken >= initialRealToken) {
    return 0;
  }
  return Number(((initialRealToken - realToken) * 10_000n) / initialRealToken) / 100;
}

export function solToLamports(sol: number): bigint {
  if (!Number.isFinite(sol) || sol <= 0) {
    return 0n;
  }
  return BigInt(Math.round(sol * 1_000_000_000));
}

export function lamportsToSol(lamports: bigint): number {
  return Number(lamports) / 1_000_000_000;
}

export function higherFee(configured: bigint, floor: bigint): bigint {
  return configured > floor ? configured : floor;
}
