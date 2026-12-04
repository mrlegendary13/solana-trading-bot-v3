/**
 * Reasons that cannot become acceptable later in the same session.
 * A mint rejected for one of these is not bought on the bonding curve or after graduation.
 */
export function stickyRejectReason(message: string): string | null {
  const text = message.toLowerCase();
  if (text.includes('mayhem')) {
    return 'mayhem mode';
  }
  if (
    text.includes('creator initial buy') ||
    text.includes('bundled launch') ||
    text.includes('creator has launched') ||
    text.includes('creator rugged') ||
    text.includes('creator dead') ||
    text.includes('creator sold early') ||
    text.includes('dev sold') ||
    text.includes('sniper') ||
    text.includes('rugcheck') ||
    text.includes('stop-loss this session')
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

  block(mint: string, reason: string) {
    if (!this.reasons.has(mint)) {
      this.reasons.set(mint, reason);
    }
  }

  reason(mint: string): string | undefined {
    return this.reasons.get(mint);
  }
}
