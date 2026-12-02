/**
 * Reasons that cannot become acceptable later in the same session.
 * A mint rejected for one of these is not bought on the bonding curve or after graduation.
 */
export function stickyRejectReason(message: string): string | null {
  const text = message.toLowerCase();
  if (
    text.includes('creator initial buy') ||
    text.includes('bundled launch') ||
    text.includes('creator has launched') ||
    text.includes('mayhem') ||
    text.includes('rugcheck')
  ) {
    return message;
  }
  return null;
}

export class SessionRejects {
  private readonly reasons = new Map<string, string>();

  remember(mint: string, message: string): boolean {
    const sticky = stickyRejectReason(message);
    if (!sticky) {
      return false;
    }
    if (!this.reasons.has(mint)) {
      this.reasons.set(mint, sticky);
    }
    return true;
  }

  reason(mint: string): string | undefined {
    return this.reasons.get(mint);
  }
}
