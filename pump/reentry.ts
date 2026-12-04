/**
 * Blocks a second buy of a mint that just exited, on either venue.
 * A stop-loss stays blocked for the whole session. Any other exit waits out the cooldown.
 */
export class ReentryBook {
  private readonly exitedAt = new Map<string, number>();
  private readonly stopped = new Set<string>();

  noteExit(mint: string, atMs: number, reason: string) {
    this.exitedAt.set(mint, atMs);
    if (reason === 'stop-loss') {
      this.stopped.add(mint);
    }
  }

  stoppedForSession(mint: string): boolean {
    return this.stopped.has(mint);
  }

  /** Null when a buy is allowed. */
  blockReason(mint: string, nowMs: number, cooldownMs: number): string | null {
    if (this.stopped.has(mint)) {
      return 'stop-loss this session';
    }
    const at = this.exitedAt.get(mint);
    if (at == null || cooldownMs <= 0) {
      return null;
    }
    const left = cooldownMs - (nowMs - at);
    if (left > 0) {
      return `re-entry cooldown ${left}ms`;
    }
    return null;
  }
}

/** A new venue or a new buy is a new position, even when the mint is the same. */
export function positionId(mint: string, venue: string, openedAtMs: number): string {
  return `${mint}:${venue}:${openedAtMs}`;
}
