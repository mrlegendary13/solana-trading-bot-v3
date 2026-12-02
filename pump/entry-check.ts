/** Spot price in lamports per 1e6 raw tokens. A lower number is a cheaper coin. */
export function spotPrice(quoteReserve: bigint, tokenReserve: bigint): bigint {
  if (quoteReserve <= 0n || tokenReserve <= 0n) {
    return 0n;
  }
  return (quoteReserve * 1_000_000n) / tokenReserve;
}

/**
 * Skip when the decision price is more than maxDropPct below the first price,
 * or when real SOL in the curve or pool fell. A delay of 0 disables the check.
 */
export function entryMomentumReason(input: {
  enabled: boolean;
  firstPrice: bigint;
  decisionPrice: bigint;
  firstReal: bigint;
  decisionReal: bigint;
  maxDropPct: number;
}): string | null {
  if (!input.enabled) {
    return null;
  }
  if (input.decisionReal < input.firstReal) {
    return `real SOL fell from ${input.firstReal.toString()} to ${input.decisionReal.toString()} lamports`;
  }
  const drop = Math.max(0, Math.min(100, Math.floor(input.maxDropPct)));
  if (drop > 0 && input.firstPrice > 0n) {
    const floor = (input.firstPrice * BigInt(100 - drop)) / 100n;
    if (input.decisionPrice < floor) {
      return `price dropped more than ${drop}% since the coin was first seen`;
    }
  }
  return null;
}
