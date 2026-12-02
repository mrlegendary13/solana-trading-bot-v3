/** Counts closed trades and skip reasons for the periodic session line. */
export class SessionStats {
  trades = 0;
  wins = 0;
  pnlLamports = 0n;
  private readonly skips = new Map<string, number>();

  skip(reason: string) {
    const key = reason.replace(/\s+/g, ' ').slice(0, 96);
    this.skips.set(key, (this.skips.get(key) ?? 0) + 1);
  }

  close(pnlLamports: bigint) {
    this.trades += 1;
    this.pnlLamports += pnlLamports;
    if (pnlLamports > 0n) {
      this.wins += 1;
    }
  }

  summary(): string {
    const skips = [...this.skips.entries()].map(([reason, count]) => `${count} ${reason}`).join('; ');
    const sol = (Number(this.pnlLamports) / 1_000_000_000).toFixed(6);
    return `Session: ${this.trades} trades, ${this.wins} wins, pnl ${sol} SOL. Skips: ${skips || 'none'}`;
  }
}
