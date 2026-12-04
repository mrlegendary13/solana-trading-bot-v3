import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { NATIVE_MINT, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import {
  closeBaseAtaIx,
  createBaseAtaIx,
  pumpBuyExactQuoteIx,
  pumpSwapBuyIx,
  pumpSwapSellIx,
  wrapSolIxs,
} from './instructions';
import { PumpSwapPosition } from './positions';

/** Buy instructions first, so a dry-run simulation creates and funds the token account before the sell. */
export function bundleBuyThenSell(buy: TransactionInstruction[], sell: TransactionInstruction[]): TransactionInstruction[] {
  return [...buy, ...sell];
}

/** The same funding instructions a pump.fun buy sends, asking for at least `tokens` back. */
export function pumpFundingInstructions(input: {
  user: PublicKey;
  mint: PublicKey;
  tokenProgram: PublicKey;
  spendLamports: bigint;
  tokens: bigint;
  buybackFeeRecipient: PublicKey;
}): TransactionInstruction[] {
  return [
    createBaseAtaIx(input.user, input.mint, input.user, input.tokenProgram),
    pumpBuyExactQuoteIx({
      user: input.user,
      mint: input.mint,
      baseTokenProgram: input.tokenProgram,
      spendableQuoteIn: input.spendLamports,
      minTokensOut: input.tokens,
      buybackFeeRecipient: input.buybackFeeRecipient,
    }),
  ];
}

/**
 * PumpSwap funding: create the token account, wrap native SOL, swap, and close the
 * wrapped-SOL account. Token-2022 uses `tokenProgram` for the mint account.
 */
export function pumpSwapFundingInstructions(input: {
  user: PublicKey;
  position: PumpSwapPosition;
  spendLamports: bigint;
  tokens: bigint;
  buybackAta: PublicKey;
}): TransactionInstruction[] {
  const { user, position, spendLamports, tokens, buybackAta } = input;
  const tokenProgram = position.tokenIsBase ? position.baseTokenProgram : position.quoteTokenProgram;
  const trade = position.tokenIsBase
    ? pumpSwapBuyIx({
        user,
        pool: position.pool,
        baseMint: position.baseMint,
        quoteMint: position.quoteMint,
        poolBase: position.poolBaseTokenAccount,
        poolQuote: position.poolQuoteTokenAccount,
        baseTokenProgram: position.baseTokenProgram,
        quoteTokenProgram: position.quoteTokenProgram,
        spendableQuoteIn: spendLamports,
        minBaseOut: tokens,
        buybackQuoteAta: buybackAta,
      })
    : pumpSwapSellIx({
        user,
        pool: position.pool,
        baseMint: position.baseMint,
        quoteMint: position.quoteMint,
        poolBase: position.poolBaseTokenAccount,
        poolQuote: position.poolQuoteTokenAccount,
        baseTokenProgram: position.baseTokenProgram,
        quoteTokenProgram: position.quoteTokenProgram,
        baseAmountIn: spendLamports,
        minQuoteOut: tokens,
        buybackQuoteAta: buybackAta,
      });
  return [
    createBaseAtaIx(user, position.mint, user, tokenProgram),
    ...wrapSolIxs(user, spendLamports),
    trade,
    closeBaseAtaIx(NATIVE_MINT, user, TOKEN_PROGRAM_ID),
  ];
}

export function dryRunSellableTokens(quoted: bigint): bigint {
  if (quoted <= 100n) {
    return quoted;
  }
  return (quoted * 98n) / 100n;
}

export function isWrapTransfer(ix: TransactionInstruction): boolean {
  return ix.programId.equals(SystemProgram.programId);
}
