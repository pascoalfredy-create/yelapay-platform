import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db, walletsTable } from "@workspace/db";

/** A Drizzle transaction handle, as passed to `db.transaction(async (tx) => ...)`. */
export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export class InsufficientFundsError extends Error {
  constructor() {
    super("Insufficient wallet balance");
  }
}

export class WalletNotFoundError extends Error {
  constructor(public readonly which: string) {
    super(`${which} wallet not found`);
  }
}

type WalletRow = typeof walletsTable.$inferSelect;

/**
 * Locks the given wallets (SELECT … FOR UPDATE) in ascending id order, so two
 * concurrent movements between the same pair of wallets can never deadlock.
 * Must be called inside a transaction; locks are held until it commits.
 */
export async function lockWallets(tx: Tx, walletIds: number[]): Promise<Map<number, WalletRow>> {
  const ids = [...new Set(walletIds)];
  const rows = await tx
    .select()
    .from(walletsTable)
    .where(inArray(walletsTable.id, ids))
    .orderBy(asc(walletsTable.id))
    .for("update");
  return new Map(rows.map((w) => [w.id, w]));
}

/**
 * Debits a wallet only if it has enough balance. The check and the update are
 * one atomic statement, so concurrent debits can never take the balance below
 * zero (the CHECK constraint on wallets.balance is the backstop).
 */
export async function debit(tx: Tx, walletId: number, amount: string): Promise<WalletRow> {
  const [row] = await tx
    .update(walletsTable)
    .set({ balance: sql`${walletsTable.balance} - ${amount}` })
    .where(and(eq(walletsTable.id, walletId), sql`${walletsTable.balance} >= ${amount}`))
    .returning();
  if (!row) throw new InsufficientFundsError();
  return row;
}

export async function credit(tx: Tx, walletId: number, amount: string): Promise<WalletRow> {
  const [row] = await tx
    .update(walletsTable)
    .set({ balance: sql`${walletsTable.balance} + ${amount}` })
    .where(eq(walletsTable.id, walletId))
    .returning();
  if (!row) throw new WalletNotFoundError("Destination");
  return row;
}
