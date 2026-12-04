import { Connection, PublicKey, TransactionInstruction } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, NATIVE_MINT, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { logger } from '../helpers/logger';
import { closeBaseAtaIx, createBaseAtaIx, wrapSolIxs } from './instructions';
import { tokenAccountAmount } from './static-accounts';

/**
 * Raydium buy: create the WSOL account, wrap the spend, swap, then close WSOL
 * in the same transaction. Nothing is required to exist beforehand.
 */
export function raydiumBuyInstructions(user: PublicKey, spendLamports: bigint, swap: TransactionInstruction[]): TransactionInstruction[] {
  return [...wrapSolIxs(user, spendLamports), ...swap, closeBaseAtaIx(NATIVE_MINT, user, TOKEN_PROGRAM_ID)];
}

/** Raydium sell: create WSOL if needed, swap into it, then close it back to native SOL. */
export function raydiumSellInstructions(user: PublicKey, swap: TransactionInstruction[]): TransactionInstruction[] {
  return [createBaseAtaIx(user, NATIVE_MINT, user, TOKEN_PROGRAM_ID), ...swap, closeBaseAtaIx(NATIVE_MINT, user, TOKEN_PROGRAM_ID)];
}

export function unwrapWsolInstruction(owner: PublicKey): TransactionInstruction {
  return closeBaseAtaIx(NATIVE_MINT, owner, TOKEN_PROGRAM_ID);
}

/** Lamports currently wrapped. Zero when the account does not exist. */
export async function leftoverWsol(connection: Connection, owner: PublicKey): Promise<{ ata: PublicKey; tokenAmount: bigint; lamports: bigint } | null> {
  const ata = getAssociatedTokenAddressSync(NATIVE_MINT, owner, false, TOKEN_PROGRAM_ID);
  const info = await connection.getAccountInfo(ata, connection.commitment);
  if (!info) {
    return null;
  }
  return { ata, tokenAmount: tokenAccountAmount(info.data), lamports: BigInt(info.lamports) };
}

/**
 * Close a leftover WSOL account back to native SOL. A missing account is normal
 * and is not an error. Dry run only logs.
 */
export async function sweepWrappedSol(
  connection: Connection,
  owner: PublicKey,
  send: (instruction: TransactionInstruction) => Promise<boolean>,
  dryRun: boolean,
): Promise<void> {
  let found: { ata: PublicKey; tokenAmount: bigint; lamports: bigint } | null = null;
  try {
    found = await leftoverWsol(connection, owner);
  } catch (error) {
    logger.warn({ error }, 'Could not read the WSOL account. Startup continues without one.');
    return;
  }
  if (!found || (found.tokenAmount === 0n && found.lamports === 0n)) {
    logger.info('No WSOL account is open. Buys wrap SOL inside the swap and do not need one at startup.');
    return;
  }
  logger.info(
    { ata: found.ata.toBase58(), wrappedSol: found.tokenAmount.toString(), lamports: found.lamports.toString() },
    'Leftover WSOL found. Closing it back to native SOL.',
  );
  if (dryRun) {
    logger.info('DRY_RUN: leftover WSOL was not closed.');
    return;
  }
  const closed = await send(unwrapWsolInstruction(owner));
  if (!closed) {
    logger.warn('Could not close the leftover WSOL account. Trading continues; the next sell still closes WSOL inside its own transaction.');
  }
}
