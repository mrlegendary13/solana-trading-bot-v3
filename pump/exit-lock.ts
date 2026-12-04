/**
 * One in-flight exit per mint. A second trigger while a sell is running, or after
 * the position has closed, does not start another sell.
 */
export class ExitLock {
  private readonly state = new Map<string, { phase: 'exiting' | 'closed'; at: number }>();

  tryEnter(id: string, now = Date.now()): boolean {
    const current = this.state.get(id);
    if (current?.phase === 'exiting' || current?.phase === 'closed') {
      return false;
    }
    this.state.set(id, { phase: 'exiting', at: now });
    return true;
  }

  finish(id: string, closed: boolean, now = Date.now()) {
    if (closed) {
      this.state.set(id, { phase: 'closed', at: now });
      return;
    }
    if (this.state.get(id)?.phase === 'exiting') {
      this.state.delete(id);
    }
  }

  phase(id: string): 'exiting' | 'closed' | undefined {
    return this.state.get(id)?.phase;
  }

  ageMs(id: string, now = Date.now()): number {
    const at = this.state.get(id)?.at;
    return at === undefined ? 0 : Math.max(0, now - at);
  }

  /** Drop a lock that is blocking a position that is still open. */
  release(id: string) {
    this.state.delete(id);
  }
}
