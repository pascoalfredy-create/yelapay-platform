import { Router, type IRouter } from "express";
import { and, eq, isNull } from "drizzle-orm";
import { db, usersTable, walletsTable } from "@workspace/db";
import { LoginBody, RegisterBody, SetPinBody, SetupPinBody } from "@workspace/api-zod";
import { signToken, hashPin, verifyPin } from "../lib/auth";
import { requireAuth } from "../middleware/auth";
import { pgCode, PG_UNIQUE_VIOLATION } from "../lib/http";

const router: IRouter = Router();

function stripPin<T extends { pin?: string | null }>(user: T): Omit<T, "pin"> {
  const { pin: _pin, ...safe } = user;
  return safe;
}

/**
 * POST /auth/login
 * Authenticate with phone + PIN, returns a JWT.
 */
router.post("/auth/login", async (req, res): Promise<void> => {
  const parsed = LoginBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const { phone, pin } = parsed.data;

  const [user] = await db
    .select()
    .from(usersTable)
    .where(eq(usersTable.phone, phone));

  if (!user) {
    res.status(401).json({ error: "Invalid phone or PIN" });
    return;
  }

  if (!user.pin) {
    res.status(401).json({ error: "No PIN set. Use /auth/setup-pin to create one." });
    return;
  }

  if (user.status === "suspended") {
    res.status(401).json({ error: "Account is suspended" });
    return;
  }

  const valid = await verifyPin(pin, user.pin);
  if (!valid) {
    res.status(401).json({ error: "Invalid phone or PIN" });
    return;
  }

  const token = signToken({ userId: user.id, role: user.role, sessionVersion: user.sessionVersion });
  res.json({ token, user: stripPin(user) });
});

/**
 * POST /auth/register
 * Public self-registration. Only passenger or driver can be chosen here;
 * admins are created by other admins via POST /users.
 */
router.post("/auth/register", async (req, res): Promise<void> => {
  const parsed = RegisterBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const { phone, name, pin, role } = parsed.data;
  const hashedPin = await hashPin(pin);

  let user: typeof usersTable.$inferSelect;
  try {
    user = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(usersTable)
        .values({ phone, name, role, pin: hashedPin, status: "active" })
        .returning();
      await tx.insert(walletsTable).values({ userId: created.id, balance: "0.00" });
      return created;
    });
  } catch (err) {
    if (pgCode(err) === PG_UNIQUE_VIOLATION) {
      res.status(409).json({ error: "Phone number already registered" });
      return;
    }
    throw err;
  }

  const token = signToken({ userId: user.id, role: user.role, sessionVersion: user.sessionVersion });
  res.status(201).json({ token, user: stripPin(user) });
});

/**
 * POST /auth/setup-pin
 * Set a PIN for the first time (no existing PIN on account).
 * Returns a JWT so the user is immediately logged in.
 */
router.post("/auth/setup-pin", async (req, res): Promise<void> => {
  const parsed = SetupPinBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const { phone, pin } = parsed.data;

  const [user] = await db
    .select()
    .from(usersTable)
    .where(eq(usersTable.phone, phone));

  if (!user) {
    res.status(404).json({ error: "User not found" });
    return;
  }

  if (user.pin) {
    res.status(400).json({ error: "PIN already set. Use /auth/set-pin to change it." });
    return;
  }

  if (user.status === "suspended") {
    res.status(400).json({ error: "Account is suspended" });
    return;
  }

  const hashedPin = await hashPin(pin);
  const [updated] = await db
    .update(usersTable)
    .set({ pin: hashedPin })
    .where(and(eq(usersTable.id, user.id), eq(usersTable.status, "active"), isNull(usersTable.pin)))
    .returning();

  if (!updated) { res.status(409).json({ error: "Account changed. Sign in again." }); return; }

  const token = signToken({ userId: updated.id, role: updated.role, sessionVersion: updated.sessionVersion });
  res.json({ token, user: stripPin(updated) });
});

/**
 * GET /auth/me
 * Return the currently authenticated user.
 */
router.get("/auth/me", requireAuth, async (req, res): Promise<void> => {
  const [user] = await db
    .select()
    .from(usersTable)
    .where(eq(usersTable.id, req.user!.userId));

  if (!user) {
    res.status(401).json({ error: "User not found" });
    return;
  }

  res.json(stripPin(user));
});

/**
 * POST /auth/set-pin
 * Change an existing PIN. Requires Bearer token + current PIN.
 */
router.post("/auth/set-pin", requireAuth, async (req, res): Promise<void> => {
  const parsed = SetPinBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const [user] = await db
    .select()
    .from(usersTable)
    .where(eq(usersTable.id, req.user!.userId));

  if (!user) {
    res.status(401).json({ error: "User not found" });
    return;
  }

  if (!user.pin) {
    res.status(400).json({ error: "No PIN set. Use /auth/setup-pin first." });
    return;
  }

  const validCurrent = await verifyPin(parsed.data.currentPin, user.pin);
  if (!validCurrent) {
    res.status(400).json({ error: "currentPin is incorrect" });
    return;
  }

  const hashedPin = await hashPin(parsed.data.pin);
  const [updated] = await db
    .update(usersTable)
    .set({ pin: hashedPin })
    .where(and(eq(usersTable.id, user.id), eq(usersTable.status, "active"), eq(usersTable.pin, user.pin)))
    .returning();

  if (!updated) { res.status(409).json({ error: "Account changed. Sign in again." }); return; }

  res.json(stripPin(updated));
});

export default router;
