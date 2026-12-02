/**
 * One in-flight exit per mint. A second trigger while a sell is running, or after
 * the position has closed, does not start another sell.
 */
export class ExitLock {
  private readonly state = new Map<string, 'exiting' | 'closed'>();

  tryEnter(mint: string): boolean {
    const state = this.state.get(mint);
    if (state === 'exiting' || state === 'closed') {
      return false;
    }
    this.state.set(mint, 'exiting');
    return true;
  }

  finish(mint: string, closed: boolean) {
    if (closed) {
      this.state.set(mint, 'closed');
      return;
    }
    if (this.state.get(mint) === 'exiting') {
      this.state.delete(mint);
    }
  }
}
