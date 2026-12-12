import { Router, type IRouter, type Request } from "express";
import { db, transactionsTable, walletsTable } from "@workspace/db";
import {
  TopUpWalletBody,
  TopUpWalletParams,
  TransferFundsBody,
} from "@workspace/api-zod";
import { createHash, randomUUID } from "crypto";
import { eq, sql } from "drizzle-orm";
import { requireRole } from "../middleware/auth";
import { credit, debit, InsufficientFundsError, lockWallets } from "../lib/ledger";
import { toMoneyString } from "../lib/money";

const router: IRouter = Router();

function operationReference(req: Request, kind: string): string | null {
  const key = req.get("Idempotency-Key");
  if (key === undefined) return randomUUID();
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(key)) return null;
  return "wallet-" + createHash("sha256").update(JSON.stringify([kind,req.user!.userId,key])).digest("hex").slice(0,48);
}

/**
 * Admin-only until a real funding source (Multicaixa Express, bank reference,
 * agent cash-in) is integrated: crediting a wallet creates money, so it must
 * never be callable by the wallet owner.
 */
router.post("/wallets/:id/topup", requireRole("admin"), async (req, res): Promise<void> => {
  const params = TopUpWalletParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const parsed = TopUpWalletBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const amount = toMoneyString(parsed.data.amount);
  if (!amount) {
    res.status(400).json({ error: "Amount must be positive with at most 2 decimal places" });
    return;
  }

  const reference = operationReference(req, "topup");
  if (!reference) { res.status(400).json({error:"Invalid Idempotency-Key"}); return; }
  const updated = await db.transaction(async (tx) => {
    if (reference.startsWith("wallet-")) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${reference}, 0))`);
      const [existing] = await tx.select().from(transactionsTable).where(eq(transactionsTable.reference,reference));
      if (existing) {
        if (existing.toWalletId !== params.data.id || existing.amount !== amount) return "conflict" as const;
        const [wallet] = await tx.select().from(walletsTable).where(eq(walletsTable.id,params.data.id));
        return wallet ?? null;
      }
    }
    const wallets = await lockWallets(tx, [params.data.id]);
    if (!wallets.has(params.data.id)) return null;

    const wallet = await credit(tx, params.data.id, amount);
    await tx.insert(transactionsTable).values({
      toWalletId: wallet.id,
      amount,
      type: "topup",
      status: "completed",
      reference,
      description: `Top-up of ${amount} AOA by admin #${req.user!.userId}`,
    });
    return wallet;
  });

  if (updated === "conflict") { res.status(409).json({error:"Operation reference already used"}); return; }
  if (!updated) {
    res.status(404).json({ error: "Wallet not found" });
    return;
  }

  res.json({ ...updated, balance: parseFloat(updated.balance) });
});

/**
 * Transfers from the caller's own wallet. Balance check, debit, credit and the
 * ledger entry happen in one database transaction with both wallets locked.
 */
router.post("/wallets/transfer", async (req, res): Promise<void> => {
  const parsed = TransferFundsBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const { fromWalletId, toWalletId, description } = parsed.data;
  const amount = toMoneyString(parsed.data.amount);
  if (!amount) {
    res.status(400).json({ error: "Amount must be positive with at most 2 decimal places" });
    return;
  }

  if (fromWalletId === toWalletId) {
    res.status(400).json({ error: "Cannot transfer to the same wallet" });
    return;
  }

  const reference = operationReference(req, "transfer");
  if (!reference) { res.status(400).json({error:"Invalid Idempotency-Key"}); return; }

  type Outcome =
    | { status: 200; body: typeof transactionsTable.$inferSelect }
    | { status: 400 | 403 | 404 | 409; error: string };

  const outcome: Outcome = await db.transaction(async (tx): Promise<Outcome> => {
    if (reference.startsWith("wallet-")) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${reference}, 0))`);
      const [existing] = await tx.select().from(transactionsTable).where(eq(transactionsTable.reference,reference));
      if (existing) {
        if (existing.fromWalletId !== fromWalletId || existing.toWalletId !== toWalletId || existing.amount !== amount)
          return {status:409,error:"Operation reference already used"};
        return {status:200,body:existing};
      }
    }
    const wallets = await lockWallets(tx, [fromWalletId, toWalletId]);
    const from = wallets.get(fromWalletId);
    const to = wallets.get(toWalletId);

    if (!from) return { status: 404, error: "Source wallet not found" };
    if (from.userId !== req.user!.userId) {
      return { status: 403, error: "You can only transfer from your own wallet" };
    }
    if (!to) return { status: 404, error: "Destination wallet not found" };

    try {
      await debit(tx, fromWalletId, amount);
    } catch (err) {
      if (err instanceof InsufficientFundsError) return { status: 400, error: err.message };
      throw err;
    }
    await credit(tx, toWalletId, amount);

    const [transaction] = await tx
      .insert(transactionsTable)
      .values({
        fromWalletId,
        toWalletId,
        amount,
        type: "transfer",
        status: "completed",
        reference,
        description: description ?? `Transfer of ${amount} AOA`,
      })
      .returning();
    return { status: 200, body: transaction };
  });

  if ("error" in outcome) {
    res.status(outcome.status).json({ error: outcome.error });
    return;
  }

  res.json({
    ...outcome.body,
    amount: parseFloat(outcome.body.amount),
  });
});

export default router;
