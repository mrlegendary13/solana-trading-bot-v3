import { Connection } from '@solana/web3.js';
import { logger } from './logger';

export interface CachedBlockhash {
  blockhash: string;
  lastValidBlockHeight: number;
}

/** A recent blockhash refreshed in the background so a sell does not wait on getLatestBlockhash. */
export class BlockhashCache {
  private current?: CachedBlockhash & { at: number };
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly connection: Connection,
    private readonly everyMs = 2_000,
  ) {}

  start() {
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), this.everyMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
    }
  }

  async get(): Promise<CachedBlockhash> {
    if (this.current && Date.now() - this.current.at < 30_000) {
      return this.current;
    }
    return this.refresh();
  }

  private async refresh(): Promise<CachedBlockhash> {
    try {
      const next = await this.connection.getLatestBlockhash(this.connection.commitment);
      this.current = { ...next, at: Date.now() };
      return next;
    } catch (error) {
      if (this.current) {
        return this.current;
      }
      logger.warn({ error }, 'Blockhash refresh failed');
      throw error;
    }
  }
}
