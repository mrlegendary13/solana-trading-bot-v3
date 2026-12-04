/**
 * The one-token slot and the screen cap. Screening must not claim the slot.
 * The slot is claimed only after a screen passes, and released when that attempt ends.
 */
export class OneTokenSlot {
  pending: string | null = null;
  holding: string | null = null;

  constructor(
    private readonly enabled: boolean,
    private readonly extraBusy: () => boolean = () => false,
  ) {}

  /** True when this mint may take the slot. Does not claim it. */
  slotFree(mint: string): boolean {
    if (!this.enabled) {
      return true;
    }
    if (this.pending === mint || this.holding === mint) {
      return true;
    }
    if (this.pending !== null || this.holding !== null || this.extraBusy()) {
      return false;
    }
    return true;
  }

  /** Claim the slot after a screen has passed. A second mint fails while the first holds it. */
  beginPosition(mint: string): boolean {
    if (!this.slotFree(mint)) {
      return false;
    }
    if (this.enabled) {
      this.pending = mint;
      this.holding = mint;
    }
    return true;
  }

  endPosition(mint: string) {
    if (this.pending === mint) {
      this.pending = null;
    }
    if (this.holding === mint) {
      this.holding = null;
    }
  }
}

export class ScreenLimiter {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly max: number) {}

  get inFlight(): number {
    return this.active;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    const limit = Math.max(1, this.max);
    if (this.active >= limit) {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
    this.active += 1;
    try {
      return await task();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) {
        next();
      }
    }
  }
}

/** Keep one fresh entry per mint. A newer pass replaces the older one. */
export function enqueueRetry<T extends { mint: string }>(queue: T[], item: T): T[] {
  return [...queue.filter((row) => row.mint !== item.mint), item];
}

/** Drop entries older than maxAgeMs. The first remaining entry is the one to try. */
export function nextRetry<T extends { at: number }>(
  queue: T[],
  now: number,
  maxAgeMs: number,
): { next: T | null; rest: T[]; expired: T[] } {
  const expired: T[] = [];
  const rest: T[] = [];
  for (const row of queue) {
    if (now - row.at > maxAgeMs) {
      expired.push(row);
    } else {
      rest.push(row);
    }
  }
  const next = rest.shift() ?? null;
  return { next, rest, expired };
}
