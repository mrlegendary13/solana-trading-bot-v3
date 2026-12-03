export interface PoolGuardConfig {
  drainPct: number;
  observeMs: number;
  lpCheck: boolean;
}

export function poolGuardEnabled(config: PoolGuardConfig | undefined): config is PoolGuardConfig {
  return !!config && (config.drainPct > 0 || config.lpCheck);
}

/** Percent of peak SOL that has left. 0 when the pool is at its peak. */
export function solDropPct(peak: bigint, current: bigint): number {
  if (peak <= 0n || current >= peak) {
    return 0;
  }
  return Number(((peak - current) * 10_000n) / peak) / 100;
}

/**
 * Skip a buy or exit a hold when pool SOL falls more than drainPct from the
 * peak already observed, or when LP that was there is gone.
 */
export function poolGuardReason(input: {
  peakSol: bigint;
  sol: bigint;
  lpSupply: bigint | null;
  sawLp: boolean;
  poolMissing: boolean;
  drainPct: number;
  lpCheck: boolean;
}): string | null {
  if (input.lpCheck && input.poolMissing) {
    return 'LP was removed';
  }
  if (input.lpCheck && input.sawLp && input.lpSupply === 0n) {
    return 'LP was removed';
  }
  if (input.drainPct > 0) {
    const drop = solDropPct(input.peakSol, input.sol);
    if (drop > input.drainPct) {
      return `pool SOL dropped ${drop.toFixed(2)}% from the peak`;
    }
  }
  return null;
}
