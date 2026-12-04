export interface BundleConfig {
  enabled: boolean;
  slots: number;
  maxWallets: number;
  maxSolSharePct: number;
}

export interface BundleStats {
  wallets: number;
  sol: bigint;
}

/** Reject when too many wallets buy in the create slot or the next few slots, or they own too much of the SOL. */
export function bundleReject(stats: BundleStats, realSol: bigint, config: BundleConfig): string | null {
  if (!config.enabled) {
    return null;
  }
  if (config.maxWallets > 0 && stats.wallets > config.maxWallets) {
    return `bundled launch: ${stats.wallets} wallets in the first ${Math.max(1, config.slots)} slots`;
  }
  if (config.maxSolSharePct > 0 && stats.sol > 0n) {
    const base = realSol > 0n ? realSol : stats.sol;
    const share = Number((stats.sol * 10_000n) / base) / 100;
    if (share > config.maxSolSharePct) {
      return `snipers hold ${share.toFixed(2)}% of the SOL in the first ${Math.max(1, config.slots)} slots`;
    }
  }
  return null;
}
