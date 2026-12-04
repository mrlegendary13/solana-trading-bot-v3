/** Counts closed trades and skip reasons for the periodic session line. */
export class SessionStats {
  trades = 0;
  wins = 0;
  pnlLamports = 0n;
  private readonly skips = new Map<string, number>();

  skip(reason: string) {
    const key = skipBucket(reason);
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
    const skips = [...this.skips.entries()].map(([reason, count]) => `${count} ${reason}`).join(', ');
    const sol = (Number(this.pnlLamports) / 1_000_000_000).toFixed(6);
    return `Session: ${this.trades} trades, ${this.wins} wins, pnl ${sol} SOL. Skips: ${skips || 'none'}`;
  }
}

function skipBucket(reason: string): string {
  const text = reason.toLowerCase();
  if (text.includes('executable sell value rose')) return 'executable value rose';
  if (text.includes('real sol rose')) return 'real SOL rose';
  if (text.includes('price rose')) return 'price rose';
  if (text.includes('price dropped')) return 'price dropped';
  if (text.includes('executable sell value')) return 'executable value dropped';
  if (text.includes('real sol dropped') || text.includes('real sol fell')) return 'real SOL dropped';
  if (text.includes('re-entry')) return 're-entry cooldown';
  if (text.includes('stop-loss')) return 'stop-loss';
  if (text.includes('one token')) return 'one token at a time';
  if (text.includes('creator initial buy')) return 'creator initial buy';
  if (text.includes('bundled')) return 'bundled launch';
  if (text.includes('mayhem')) return 'mayhem';
  if (text.includes('rugcheck')) return 'rugcheck';
  if (text.includes('entry')) return 'entry quote failed';
  return 'other';
}
