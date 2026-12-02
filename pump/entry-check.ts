/** Lamports of quote per raw token, with 12 decimal places. */
export function formatTokenPrice(quoteLamports: bigint, tokenAmount: bigint): string {
  if (quoteLamports <= 0n || tokenAmount <= 0n) {
    return '0';
  }
  const scale = 1_000_000_000_000n;
  const scaled = (quoteLamports * scale) / tokenAmount;
  const whole = scaled / scale;
  const frac = (scaled % scale).toString().padStart(12, '0').replace(/0+$/, '') || '0';
  return `${whole}.${frac}`;
}

/** How far `after` fell from `before`, in percent. Zero when it did not fall. */
export function relativeDropPct(before: bigint, after: bigint): number {
  if (before <= 0n || after >= before) {
    return 0;
  }
  return Number(((before - after) * 10_000n) / before) / 100;
}

/**
 * Skip only when the executable sell value, or the curve's real SOL, is down by
 * more than maxDropPct percent. A disabled check (delay 0) never skips.
 */
export function entryMomentumReason(input: {
  enabled: boolean;
  firstValue: bigint;
  decisionValue: bigint;
  firstReal: bigint;
  decisionReal: bigint;
  maxDropPct: number;
}): string | null {
  if (!input.enabled) {
    return null;
  }
  const limit = Math.max(0, input.maxDropPct);
  const valueDrop = relativeDropPct(input.firstValue, input.decisionValue);
  if (limit > 0 && valueDrop > limit) {
    return `executable sell value dropped ${valueDrop.toFixed(2)}%`;
  }
  const realDrop = relativeDropPct(input.firstReal, input.decisionReal);
  if (limit > 0 && realDrop > limit) {
    return `real SOL dropped ${realDrop.toFixed(2)}%`;
  }
  return null;
}
