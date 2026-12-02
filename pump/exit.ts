export type ExitDecision = 'hold' | 'take-profit' | 'stop-loss' | 'timeout';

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
}

export function pnlBps(solIn: bigint, quoteSol: bigint): number {
  if (solIn <= 0n) {
    return 0;
  }
  return Number(((quoteSol - solIn) * 10_000n) / solIn);
}

/**
 * Take profit and stop loss outrank the duration timeout, so a coin that is
 * already due to time out still sells for profit or for the stop.
 * Stop loss needs `confirmations` reads in a row, and only after `graceMs`.
 * A duration of 0 disables the timeout.
 */
export function evaluateExit(state: ExitState): { decision: ExitDecision; streak: number; pnlBps: number } {
  const pnl = pnlBps(state.solIn, state.quoteSol);
  const age = state.nowMs - state.openedAtMs;
  const take = state.solIn + (state.solIn * BigInt(Math.max(0, Math.floor(state.takeProfitPercent)))) / 100n;
  if (state.quoteSol > take) {
    return { decision: 'take-profit', streak: 0, pnlBps: pnl };
  }

  const loss = (state.solIn * BigInt(Math.max(0, Math.floor(state.stopLossPercent)))) / 100n;
  const stop = state.solIn - loss;
  const below = state.quoteSol < stop;
  let streak = below ? state.belowStopStreak : 0;
  if (below && age >= state.graceMs) {
    streak = state.belowStopStreak + 1;
    const need = Math.max(1, state.confirmations);
    if (streak >= need) {
      return { decision: 'stop-loss', streak, pnlBps: pnl };
    }
  }

  if (state.durationMs > 0 && age >= state.durationMs) {
    return { decision: 'timeout', streak, pnlBps: pnl };
  }
  return { decision: 'hold', streak, pnlBps: pnl };
}

/**
 * A take-profit or stop-loss replaces a timeout that is still waiting to retry.
 * A stuck program error does not send again. One caller still has to hold the exit lock.
 */
export function exitShouldSend(input: {
  decision: ExitDecision;
  pending: ExitDecision | null;
  nowMs: number;
  nextSellAtMs: number;
  stuck: boolean;
}): 'send' | 'wait' | 'hold' {
  if (input.decision === 'hold') {
    return 'hold';
  }
  if (input.stuck) {
    return 'wait';
  }
  const preemptsTimeout =
    (input.decision === 'take-profit' || input.decision === 'stop-loss') && input.pending === 'timeout';
  if (input.nextSellAtMs > input.nowMs && !preemptsTimeout) {
    return 'wait';
  }
  return 'send';
}
