/** Signature fee plus priority fee (micro-lamports × compute units / 1_000_000). */
export function transactionCostLamports(unitLimit: number, microLamports: number): bigint {
  const units = BigInt(Math.max(0, Math.floor(unitLimit)));
  const price = BigInt(Math.max(0, Math.floor(microLamports)));
  return 5_000n + (units * price) / 1_000_000n;
}

/** A sell that pays less than this multiple of the transaction cost is not worth sending. */
export function sellCoversCost(expectedOutLamports: bigint, txCostLamports: bigint, multiple = 2): boolean {
  const factor = BigInt(Math.max(1, Math.floor(multiple)));
  return expectedOutLamports >= txCostLamports * factor;
}

/** What can actually be paid, never more than the SOL sitting in the curve or pool. */
export function cappedSellQuote(quotedLamports: bigint, realQuoteLamports: bigint): bigint {
  if (quotedLamports <= 0n || realQuoteLamports <= 0n) {
    return 0n;
  }
  return quotedLamports < realQuoteLamports ? quotedLamports : realQuoteLamports;
}

export function shouldAbandonPosition(input: {
  dustSells: number;
  maxDustSells: number;
  feesSpentLamports: bigint;
  feeCapLamports: bigint;
}): boolean {
  if (input.maxDustSells > 0 && input.dustSells >= input.maxDustSells) {
    return true;
  }
  if (input.feeCapLamports > 0n && input.feesSpentLamports >= input.feeCapLamports) {
    return true;
  }
  return false;
}
