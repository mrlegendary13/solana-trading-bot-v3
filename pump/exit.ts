export type ExitDecision =
  | 'hold'
  | 'take-profit'
  | 'stop-loss'
  | 'timeout'
  | 'trailing-stop'
  | 'max-hold'
  | 'watchdog'
  | 'pool-drain'
  | 'pool-lp-removed';

export interface ExitState {
  solIn: bigint;
  quoteSol: bigint;
  takeProfitPercent: number;
  stopLossPercent: number;
  belowStopStreak: number;
  confirmations: number;
  openedAtMs: number;
  nowMs: number;
  graceMs: number;
  durationMs: number;
  /** Highest quote seen after the trailing stop armed. */
  peakQuoteSol?: bigint;
  trailingActivatePct?: number;
  trailingStopPct?: number;
  /** Once the trail is armed, the stop is at least this PnL percent. 0 disables the floor. */
  trailLockMinPnlPct?: number;
  extendMinPnlPct?: number;
  maxHoldMs?: number;
}

export interface ExitResult {
  decision: ExitDecision;
  streak: number;
  pnlBps: number;
  peakQuoteSol: bigint;
  extended: boolean;
}

export function pnlBps(solIn: bigint, quoteSol: bigint): number {
  if (solIn <= 0n) {
    return 0;
  }
  return Number(((quoteSol - solIn) * 10_000n) / solIn);
}

function pnlPoints(bps: number): number {
  return bps / 100;
}

/**
 * Stop loss and an enabled take profit outrank the timeout.
 * Take profit percent 0 disables the hard target.
 * Once PnL reaches the trailing activation, sell when it falls to
 * max(peak - trailingStopPct, trailLockMinPnlPct). The hard stop loss still wins below that.
 * A timeout with PnL still above the extend floor becomes a hold until maxHoldMs, with the trailing stop live.
 */
export function evaluateExit(state: ExitState): ExitResult {
  const pnl = pnlBps(state.solIn, state.quoteSol);
  const age = state.nowMs - state.openedAtMs;
  const activate = state.trailingActivatePct ?? 0;
  const trailGap = state.trailingStopPct ?? 0;
  const trailFloor = state.trailLockMinPnlPct ?? 0;
  let peak = state.peakQuoteSol && state.peakQuoteSol > 0n ? state.peakQuoteSol : state.solIn;
  if (state.quoteSol > peak) {
    peak = state.quoteSol;
  }
  const peakBps = pnlBps(state.solIn, peak);
  const armed = activate > 0 && pnlPoints(peakBps) >= activate;

  const loss = (state.solIn * BigInt(Math.max(0, Math.floor(state.stopLossPercent)))) / 100n;
  const stop = state.solIn - loss;
  const below = state.quoteSol < stop;
  let streak = below ? state.belowStopStreak : 0;
  if (below && age >= state.graceMs) {
    streak = state.belowStopStreak + 1;
    const need = Math.max(1, state.confirmations);
    if (streak >= need) {
      return { decision: 'stop-loss', streak, pnlBps: pnl, peakQuoteSol: peak, extended: false };
    }
  }

  if (state.takeProfitPercent > 0) {
    const take = state.solIn + (state.solIn * BigInt(Math.floor(state.takeProfitPercent))) / 100n;
    if (state.quoteSol > take) {
      return { decision: 'take-profit', streak: 0, pnlBps: pnl, peakQuoteSol: peak, extended: false };
    }
  }

  const trailStop = trailFloor > 0 ? Math.max(pnlPoints(peakBps) - trailGap, trailFloor) : pnlPoints(peakBps) - trailGap;
  if (armed && trailGap > 0 && pnlPoints(pnl) <= trailStop) {
    return { decision: 'trailing-stop', streak: 0, pnlBps: pnl, peakQuoteSol: peak, extended: false };
  }

  const maxHold = state.maxHoldMs ?? 0;
  if (maxHold > 0 && age >= maxHold) {
    return { decision: 'max-hold', streak, pnlBps: pnl, peakQuoteSol: peak, extended: true };
  }

  if (state.durationMs > 0 && age >= state.durationMs) {
    const extendFloor = state.extendMinPnlPct ?? 0;
    if (extendFloor > 0 && pnlPoints(pnl) >= extendFloor && (maxHold <= 0 || age < maxHold)) {
      return { decision: 'hold', streak, pnlBps: pnl, peakQuoteSol: peak, extended: true };
    }
    return { decision: 'timeout', streak, pnlBps: pnl, peakQuoteSol: peak, extended: false };
  }
  return { decision: 'hold', streak, pnlBps: pnl, peakQuoteSol: peak, extended: false };
}

/**
 * A take-profit, stop-loss, or trailing stop replaces a timeout that is still waiting to retry.
 * A watchdog sell always sends. A stuck program error does not send again.
 */
export function exitShouldSend(input: {
  decision: ExitDecision;
  pending: ExitDecision | null;
  nowMs: number;
  nextSellAtMs: number;
  stuck: boolean;
}): 'send' | 'wait' | 'hold' {
  if (input.decision === 'watchdog') {
    return 'send';
  }
  if (input.decision === 'hold') {
    return 'hold';
  }
  if (input.stuck) {
    return 'wait';
  }
  const preemptsTimeout =
    input.pending === 'timeout' &&
    (input.decision === 'take-profit' ||
      input.decision === 'stop-loss' ||
      input.decision === 'trailing-stop' ||
      input.decision === 'max-hold' ||
      input.decision === 'pool-drain' ||
      input.decision === 'pool-lp-removed');
  if (input.nextSellAtMs > input.nowMs && !preemptsTimeout) {
    return 'wait';
  }
  return 'send';
}
