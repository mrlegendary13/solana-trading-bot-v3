/**
 * Tokens a dry-run buy would have received. The chain balance stays zero, so sells
 * read this amount, simulate once, then zero it so the position cannot sell again.
 */
export class DryRunBalances {
  private readonly tokens = new Map<string, bigint>();

  credit(mint: string, amount: bigint) {
    if (amount <= 0n) {
      return;
    }
    this.tokens.set(mint, amount);
  }

  balance(mint: string): bigint | undefined {
    return this.tokens.get(mint);
  }

  /** Returns the balance that was simulated, then records zero. */
  settle(mint: string): bigint {
    const amount = this.tokens.get(mint) ?? 0n;
    if (amount > 0n) {
      this.tokens.set(mint, 0n);
    }
    return amount;
  }
}
