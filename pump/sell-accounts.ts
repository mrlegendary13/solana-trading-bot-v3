import { AccountMeta, PublicKey, TransactionInstruction } from '@solana/web3.js';

/** Account metas for a sell, captured when the position opens. */
export class SellAccountCache {
  private readonly byPosition = new Map<string, { programId: PublicKey; keys: AccountMeta[]; disc: Buffer }>();

  save(positionId: string, ix: TransactionInstruction) {
    this.byPosition.set(positionId, {
      programId: ix.programId,
      keys: ix.keys,
      disc: Buffer.from(ix.data.subarray(0, 8)),
    });
  }

  apply(positionId: string, ix: TransactionInstruction): TransactionInstruction {
    const cached = this.byPosition.get(positionId);
    if (!cached || !cached.programId.equals(ix.programId) || !cached.disc.equals(ix.data.subarray(0, 8))) {
      return ix;
    }
    return new TransactionInstruction({ programId: ix.programId, keys: cached.keys, data: ix.data });
  }

  drop(positionId: string) {
    this.byPosition.delete(positionId);
  }
}
