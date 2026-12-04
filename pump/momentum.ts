export interface MomentumConfig {
  watchMs: number;
  pollMs: number;
  maxWatched: number;
  minAgeMs: number;
  minProgress: number;
  maxProgress: number;
  risePct: number;
  windowMs: number;
  minUniqueBuyers: number;
  minNewBuyers: number;
  minBuySellRatio: number;
}

export interface FlowPoint {
  ts: number;
  realSol: bigint;
  progressPct: number;
  uniqueBuyers: number;
  buys: number;
  sells: number;
}

export function momentumEnabled(config: MomentumConfig | undefined): boolean {
  return !!config && config.watchMs > 0;
}

/** Progress, flow, and age misses can clear later. Mayhem, creator, and safety misses do not. */
export function isSoftSkip(message: string): boolean {
  const text = message.toLowerCase();
  if (
    text.includes('mayhem') ||
    text.includes('blacklist') ||
    text.includes('creator') ||
    text.includes('bundled') ||
    text.includes('sniper') ||
    text.includes('rugcheck') ||
    text.includes('freeze') ||
    text.includes('token-2022') ||
    text.includes('top holder') ||
    text.includes('top 10') ||
    text.includes('dev sold') ||
    text.includes('mint account') ||
    text.includes('quote mint') ||
    text.includes('complete')
  ) {
    return false;
  }
  return (
    text.includes('progress') ||
    text.includes('market cap') ||
    text.includes('unique buyers') ||
    text.includes('trades after create') ||
    text.includes('buy/sell ratio') ||
    text.includes('curve holds') ||
    text.includes('could not read recent trades') ||
    text.includes('more sol than') ||
    text.includes('momentum')
  );
}

export function pointAtOrBefore(history: FlowPoint[], ts: number): FlowPoint | undefined {
  let found: FlowPoint | undefined;
  for (const point of history) {
    if (point.ts <= ts) {
      found = point;
    } else {
      break;
    }
  }
  return found;
}

/** Empty means every enabled momentum rule passed. A 0 threshold turns that rule off. */
export function momentumBlockers(config: MomentumConfig, createdAt: number, history: FlowPoint[]): string[] {
  const point = history[history.length - 1];
  if (!point) {
    return ['no curve sample yet'];
  }
  const reasons: string[] = [];
  const age = point.ts - createdAt;
  if (config.minAgeMs > 0 && age < config.minAgeMs) {
    reasons.push(`age ${age}ms is under ${config.minAgeMs}ms`);
  }
  if (config.minProgress > 0 && point.progressPct < config.minProgress) {
    reasons.push(`progress ${point.progressPct.toFixed(2)} < ${config.minProgress}`);
  }
  if (config.maxProgress > 0 && point.progressPct > config.maxProgress) {
    reasons.push(`progress ${point.progressPct.toFixed(2)} > ${config.maxProgress}`);
  }
  if (config.minUniqueBuyers > 0 && point.uniqueBuyers < config.minUniqueBuyers) {
    reasons.push(`unique buyers ${point.uniqueBuyers} < ${config.minUniqueBuyers}`);
  }
  const needsWindow = config.risePct > 0 || config.minNewBuyers > 0 || config.minBuySellRatio > 0;
  const then = needsWindow && config.windowMs > 0 ? pointAtOrBefore(history, point.ts - config.windowMs) : undefined;
  if (config.risePct > 0) {
    if (!then || then.realSol <= 0n) {
      reasons.push('real SOL window is not full');
    } else {
      const rise = Number(((point.realSol - then.realSol) * 10_000n) / then.realSol) / 100;
      if (rise < config.risePct) {
        reasons.push(`real SOL rise ${rise.toFixed(2)}% < ${config.risePct}%`);
      }
    }
  }
  if (config.minNewBuyers > 0) {
    if (!then) {
      reasons.push('buyer window is not full');
    } else if (point.uniqueBuyers - then.uniqueBuyers < config.minNewBuyers) {
      reasons.push(`new buyers ${point.uniqueBuyers - then.uniqueBuyers} < ${config.minNewBuyers}`);
    }
  }
  if (config.minBuySellRatio > 0) {
    const buys = then ? point.buys - then.buys : point.buys;
    const sells = then ? point.sells - then.sells : point.sells;
    const ratio = sells <= 0 ? (buys > 0 ? Number.POSITIVE_INFINITY : 0) : buys / sells;
    if (!(ratio >= config.minBuySellRatio)) {
      const shown = ratio === Number.POSITIVE_INFINITY ? 'inf' : ratio.toFixed(2);
      reasons.push(`buy/sell ratio ${shown} < ${config.minBuySellRatio}`);
    }
  }
  return reasons;
}
