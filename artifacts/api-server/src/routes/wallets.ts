import { Router, type IRouter } from "express";
import { db, transactionsTable } from "@workspace/db";
import {
  TopUpWalletBody,
  TopUpWalletParams,
  TransferFundsBody,
} from "@workspace/api-zod";
import { randomUUID } from "crypto";
import { requireRole } from "../middleware/auth";
import { credit, debit, InsufficientFundsError, lockWallets } from "../lib/ledger";
import { toMoneyString } from "../lib/money";

const router: IRouter = Router();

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

  const updated = await db.transaction(async (tx) => {
    const wallets = await lockWallets(tx, [params.data.id]);
    if (!wallets.has(params.data.id)) return null;

    const wallet = await credit(tx, params.data.id, amount);
    await tx.insert(transactionsTable).values({
      toWalletId: wallet.id,
      amount,
      type: "topup",
      status: "completed",
      reference: randomUUID(),
      description: `Top-up of ${amount} AOA by admin #${req.user!.userId}`,
    });
    return wallet;
  });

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

  type Outcome =
    | { status: 200; body: typeof transactionsTable.$inferSelect }
    | { status: 400 | 403 | 404; error: string };

  const outcome: Outcome = await db.transaction(async (tx): Promise<Outcome> => {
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
        reference: randomUUID(),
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
