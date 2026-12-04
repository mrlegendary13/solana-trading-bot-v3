/** Lamports of quote per raw token, scaled by 1e12 so small moves stay visible. */
export function scaledTokenPrice(quoteLamports: bigint, tokenAmount: bigint): bigint {
  if (quoteLamports <= 0n || tokenAmount <= 0n) {
    return 0n;
  }
  return (quoteLamports * 1_000_000_000_000n) / tokenAmount;
}

/** Lamports of quote per raw token, with 12 decimal places. */
export function formatTokenPrice(quoteLamports: bigint, tokenAmount: bigint): string {
  const scaled = scaledTokenPrice(quoteLamports, tokenAmount);
  if (scaled <= 0n) {
    return '0';
  }
  const scale = 1_000_000_000_000n;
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

/** How far `after` rose from `before`, in percent. Zero when it did not rise. */
export function relativeRisePct(before: bigint, after: bigint): number {
  if (before <= 0n || after <= before) {
    return 0;
  }
  return Number(((after - before) * 10_000n) / before) / 100;
}

/**
 * Skip when the executable sell value or the curve's real SOL is down by more
 * than maxDropPct, or when value, real SOL, or price rose by more than
 * maxRisePct. A rise limit of 0 disables only the chase guard. A disabled
 * check (delay 0) never skips.
 */
export function entryMomentumReason(input: {
  enabled: boolean;
  firstValue: bigint;
  decisionValue: bigint;
  firstReal: bigint;
  decisionReal: bigint;
  firstPrice?: bigint;
  decisionPrice?: bigint;
  maxDropPct: number;
  maxRisePct?: number;
}): string | null {
  if (!input.enabled) {
    return null;
  }
  const dropLimit = Math.max(0, input.maxDropPct);
  const valueDrop = relativeDropPct(input.firstValue, input.decisionValue);
  if (dropLimit > 0 && valueDrop > dropLimit) {
    return `executable sell value dropped ${valueDrop.toFixed(2)}%`;
  }
  const realDrop = relativeDropPct(input.firstReal, input.decisionReal);
  if (dropLimit > 0 && realDrop > dropLimit) {
    return `real SOL dropped ${realDrop.toFixed(2)}%`;
  }
  const priceDrop = relativeDropPct(input.firstPrice ?? 0n, input.decisionPrice ?? 0n);
  if (dropLimit > 0 && priceDrop > dropLimit) {
    return `price dropped ${priceDrop.toFixed(2)}%`;
  }
  const riseLimit = Math.max(0, input.maxRisePct ?? 0);
  if (riseLimit <= 0) {
    return null;
  }
  const valueRise = relativeRisePct(input.firstValue, input.decisionValue);
  if (valueRise > riseLimit) {
    return `executable sell value rose ${valueRise.toFixed(2)}%`;
  }
  const realRise = relativeRisePct(input.firstReal, input.decisionReal);
  if (realRise > riseLimit) {
    return `real SOL rose ${realRise.toFixed(2)}%`;
  }
  const priceRise = relativeRisePct(input.firstPrice ?? 0n, input.decisionPrice ?? 0n);
  if (priceRise > riseLimit) {
    return `price rose ${priceRise.toFixed(2)}%`;
  }
  return null;
}
