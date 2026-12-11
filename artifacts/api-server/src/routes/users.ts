import { Router, type IRouter } from "express";
import { eq, ilike, or, and } from "drizzle-orm";
import { db, usersTable, walletsTable } from "@workspace/db";
import {
  CreateUserBody,
  UpdateUserBody,
  GetUserParams,
  UpdateUserParams,
  DeleteUserParams,
  GetUserWalletParams,
  ListUsersQueryParams,
} from "@workspace/api-zod";
import { hashPin } from "../lib/auth";
import { requireRole } from "../middleware/auth";
import { isAdmin, isSelfOrAdmin, pgCode, PG_FOREIGN_KEY_VIOLATION, PG_UNIQUE_VIOLATION } from "../lib/http";

const router: IRouter = Router();

function stripPin<T extends { pin?: string | null }>(user: T): Omit<T, "pin"> {
  const { pin: _pin, ...safe } = user;
  return safe;
}

router.get("/users", requireRole("admin"), async (req, res): Promise<void> => {
  const query = ListUsersQueryParams.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: query.error.message });
    return;
  }
  const { role, status, search } = query.data;

  const conditions = [];
  if (role) conditions.push(eq(usersTable.role, role));
  if (status) conditions.push(eq(usersTable.status, status));
  if (search) {
    conditions.push(
      or(
        ilike(usersTable.name, `%${search}%`),
        ilike(usersTable.phone, `%${search}%`),
      )!,
    );
  }

  const users = await db
    .select()
    .from(usersTable)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(usersTable.createdAt);

  res.json(users.map(stripPin));
});

/** Admin-only: create any user, including admins. Self-registration is POST /auth/register. */
router.post("/users", requireRole("admin"), async (req, res): Promise<void> => {
  const parsed = CreateUserBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const values: typeof parsed.data = { ...parsed.data };
  if (values.pin) {
    values.pin = await hashPin(values.pin);
  }

  try {
    const user = await db.transaction(async (tx) => {
      const [created] = await tx.insert(usersTable).values(values).returning();
      await tx.insert(walletsTable).values({ userId: created.id, balance: "0.00" });
      return created;
    });
    res.status(201).json(stripPin(user));
  } catch (err) {
    if (pgCode(err) === PG_UNIQUE_VIOLATION) {
      res.status(409).json({ error: "Phone number already registered" });
      return;
    }
    throw err;
  }
});

router.get("/users/:id", async (req, res): Promise<void> => {
  const params = GetUserParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  if (!isSelfOrAdmin(req, params.data.id)) {
    res.status(403).json({ error: "Insufficient permissions" });
    return;
  }

  const [user] = await db
    .select()
    .from(usersTable)
    .where(eq(usersTable.id, params.data.id));

  if (!user) {
    res.status(404).json({ error: "User not found" });
    return;
  }

  res.json(stripPin(user));
});

/**
 * Admins may change name and status. PIN recovery has its own workflow.
 * A user may only change their own name (PIN changes go through
 * POST /auth/set-pin, which requires the current PIN).
 */
router.patch("/users/:id", async (req, res): Promise<void> => {
  const params = UpdateUserParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const parsed = UpdateUserBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  if (!isSelfOrAdmin(req, params.data.id)) {
    res.status(403).json({ error: "Insufficient permissions" });
    return;
  }
  if (!isAdmin(req) && (parsed.data.status !== undefined || parsed.data.pin !== undefined)) {
    res.status(403).json({ error: "Only admins can change status or PIN here; use /auth/set-pin" });
    return;
  }

  const updateData: typeof parsed.data = { ...parsed.data };
  if (updateData.pin !== undefined) {
    res.status(403).json({ error: "Use the account recovery workflow or change the PIN while signed in." });
    return;
  }
  if (Object.keys(updateData).length === 0) {
    res.status(400).json({ error: "Nothing to update" });
    return;
  }

  const [user] = await db
    .update(usersTable)
    .set(updateData)
    .where(eq(usersTable.id, params.data.id))
    .returning();

  if (!user) {
    res.status(404).json({ error: "User not found" });
    return;
  }

  res.json(stripPin(user));
});

/**
 * Admin-only. Refuses to delete a user whose wallet still holds money or who
 * has payment history (that would destroy the ledger) — suspend them instead.
 */
router.delete("/users/:id", requireRole("admin"), async (req, res): Promise<void> => {
  const params = DeleteUserParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  try {
    const outcome = await db.transaction(async (tx) => {
      const [wallet] = await tx
        .select()
        .from(walletsTable)
        .where(eq(walletsTable.userId, params.data.id))
        .for("update");
      if (wallet && parseFloat(wallet.balance) !== 0) return "has_balance" as const;

      const [user] = await tx
        .delete(usersTable)
        .where(eq(usersTable.id, params.data.id))
        .returning();
      return user ? ("deleted" as const) : ("not_found" as const);
    });

    if (outcome === "not_found") {
      res.status(404).json({ error: "User not found" });
    } else if (outcome === "has_balance") {
      res.status(409).json({ error: "Wallet balance is not zero; suspend the user instead" });
    } else {
      res.sendStatus(204);
    }
  } catch (err) {
    if (pgCode(err) === PG_FOREIGN_KEY_VIOLATION) {
      res.status(409).json({ error: "User has transaction or trip history; suspend the user instead" });
      return;
    }
    throw err;
  }
});

router.get("/users/:userId/wallet", async (req, res): Promise<void> => {
  const params = GetUserWalletParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  if (!isSelfOrAdmin(req, params.data.userId)) {
    res.status(403).json({ error: "Insufficient permissions" });
    return;
  }

  const [wallet] = await db
    .select()
    .from(walletsTable)
    .where(eq(walletsTable.userId, params.data.userId));

  if (!wallet) {
    res.status(404).json({ error: "Wallet not found for user" });
    return;
  }

  res.json({
    ...wallet,
    balance: parseFloat(wallet.balance),
  });
});

export default router;
