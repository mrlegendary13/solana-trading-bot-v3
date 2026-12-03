import fs from 'fs';
import { logger } from '../helpers/logger';

export class CreatorBlacklist {
  private mtime = -1;
  private values = new Set<string>();

  constructor(private readonly file: string) {}

  has(creator: string): boolean {
    this.refresh();
    return this.values.has(creator);
  }

  private refresh() {
    try {
      const stat = fs.statSync(this.file);
      if (stat.mtimeMs === this.mtime) {
        return;
      }
      const data = fs.readFileSync(this.file, 'utf8');
      this.values = new Set(
        data
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line.length > 0 && !line.startsWith('#')),
      );
      this.mtime = stat.mtimeMs;
      logger.info(`Loaded ${this.values.size} blacklisted pump creators`);
    } catch {
      this.values = new Set();
      this.mtime = -1;
    }
  }
}

interface EarlyBuy {
  wallet: string;
  slot: number;
  sol: bigint;
}

interface MintFlow {
  buyers: Set<string>;
  buys: number;
  sells: number;
  createSlot: number;
  buySlots: number[];
  creator: string;
  creatorBought: bigint;
  early: EarlyBuy[];
}

export class BuyerTracker {
  private readonly byMint = new Map<string, MintFlow>();
  private readonly launchesByCreator = new Map<string, number>();
  private readonly peakDevBuyPct = new Map<string, number>();
  private readonly poolMints = new Map<string, string>();

  noteCreate(mint: string, creator: string, slot: number) {
    const flow = this.flow(mint);
    flow.createSlot = slot;
    flow.creator = creator;
    this.launchesByCreator.set(creator, (this.launchesByCreator.get(creator) ?? 0) + 1);
  }

  notePool(pool: string, mint: string) {
    this.poolMints.set(pool, mint);
  }

  mintOfPool(pool: string): string | undefined {
    return this.poolMints.get(pool);
  }

  record(mint: string, user: string, isBuy = true, slot = 0, solLamports = 0n, tokenAmount = 0n) {
    const flow = this.flow(mint);
    if (isBuy) {
      flow.buys += 1;
      flow.buyers.add(user);
      if (slot > 0 && flow.buySlots.length < 50) {
        flow.buySlots.push(slot);
      }
      if (slot > 0 && flow.early.length < 80) {
        flow.early.push({ wallet: user, slot, sol: solLamports > 0n ? solLamports : 0n });
      }
      if (flow.creator && user === flow.creator && tokenAmount > 0n) {
        flow.creatorBought += tokenAmount;
      }
    } else {
      flow.sells += 1;
    }
  }

  /** Unique wallets and their SOL in the create slot plus the next `slots - 1` slots. */
  bundle(mint: string, slots: number): { wallets: number; sol: bigint } {
    const flow = this.byMint.get(mint);
    if (!flow || flow.createSlot <= 0) {
      return { wallets: 0, sol: 0n };
    }
    const last = flow.createSlot + Math.max(1, slots) - 1;
    const byWallet = new Map<string, bigint>();
    for (const buy of flow.early) {
      if (buy.slot < flow.createSlot || buy.slot > last) {
        continue;
      }
      byWallet.set(buy.wallet, (byWallet.get(buy.wallet) ?? 0n) + buy.sol);
    }
    let sol = 0n;
    for (const amount of byWallet.values()) {
      sol += amount;
    }
    return { wallets: byWallet.size, sol };
  }

  /** How much of the creator's own buy is no longer in the creator account. 0 when the buy was not seen. */
  creatorSoldPct(mint: string, currentTokens: bigint): number {
    const bought = this.byMint.get(mint)?.creatorBought ?? 0n;
    if (bought <= 0n || currentTokens >= bought) {
      return 0;
    }
    return Number(((bought - currentTokens) * 10_000n) / bought) / 100;
  }

  count(mint: string): number {
    return this.byMint.get(mint)?.buyers.size ?? 0;
  }

  launches(creator: string): number {
    return this.launchesByCreator.get(creator) ?? 0;
  }

  noteDevBuy(mint: string, percent: number) {
    const prev = this.peakDevBuyPct.get(mint) ?? 0;
    if (percent > prev) {
      this.peakDevBuyPct.set(mint, percent);
    }
  }

  peakDevBuy(mint: string): number {
    return this.peakDevBuyPct.get(mint) ?? 0;
  }

  /** Records the create slot without counting another launch. The bonding-curve slot is kept. */
  noteSlot(mint: string, slot: number) {
    const flow = this.flow(mint);
    if (flow.createSlot === 0) {
      flow.createSlot = slot;
    }
  }

  stats(mint: string): { buys: number; sells: number; unique: number; sameSlotBuys: number; createSlot: number } {
    const flow = this.byMint.get(mint);
    if (!flow) {
      return { buys: 0, sells: 0, unique: 0, sameSlotBuys: 0, createSlot: 0 };
    }
    const sameSlotBuys = flow.createSlot > 0 ? flow.buySlots.filter((slot) => slot === flow.createSlot).length : 0;
    return {
      buys: flow.buys,
      sells: flow.sells,
      unique: flow.buyers.size,
      sameSlotBuys,
      createSlot: flow.createSlot,
    };
  }

  private flow(mint: string): MintFlow {
    let flow = this.byMint.get(mint);
    if (!flow) {
      flow = { buyers: new Set(), buys: 0, sells: 0, createSlot: 0, buySlots: [], creator: '', creatorBought: 0n, early: [] };
      this.byMint.set(mint, flow);
    }
    return flow;
  }
}
