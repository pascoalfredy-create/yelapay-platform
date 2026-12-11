import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { requireRole } from "../middleware/auth";
import { Router, type IRouter, type Request } from "express";
import { eq, and, desc, lte, sql } from "drizzle-orm";
import {
  db,
  rideTransactionsTable,
  transactionsTable,
  usersTable,
  vehiclesTable,
  walletsTable,
} from "@workspace/db";
import {
  ListTransactionsQueryParams,
  CreateTransactionBody,
  GetTransactionParams,
} from "@workspace/api-zod";
import { isAdmin, normalizePlate, pgCode, PG_UNIQUE_VIOLATION } from "../lib/http";
import { credit, debit, InsufficientFundsError, lockWallets } from "../lib/ledger";
import { centsToString, COMMISSION_RATE, commissionCents, toCents } from "../lib/money";

const router: IRouter = Router();

type RideTxn = typeof rideTransactionsTable.$inferSelect;

function serializeRideTxn(t: RideTxn, redactCommission = false) {
  return {
    id: t.id,
    reference: t.reference,
    driver_id: t.driverId,
    driver_name: t.driverName,
    driver_plate: t.driverPlate,
    passenger_id: t.passengerId,
    amount: parseFloat(t.amount),
    commission: !redactCommission && t.commission != null ? parseFloat(t.commission) : null,
    commission_rate: !redactCommission && t.commissionRate != null ? parseFloat(t.commissionRate) : null,
    channel: t.channel,
    model: t.model,
    status: t.status,
    pax: t.pax,
    val_per_pax: t.valPerPax != null ? parseFloat(t.valPerPax) : null,
    created_at: t.createdAt,
  };
}

/** Admins see everything; drivers see payments they received; passengers see payments they made. */
function canSee(req: Request, t: RideTxn): boolean {
  if (isAdmin(req)) return true;
  const me = req.user!.userId;
  return t.driverId === me || t.passengerId === me;
}

router.get("/transactions", async (req, res): Promise<void> => {
  const query = ListTransactionsQueryParams.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: query.error.message });
    return;
  }

  const { status, driverId, passengerId, channel, model, limit, offset } = query.data;
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) {
    res.status(400).json({error:"Invalid pagination"});
    return;
  }
  const conditions: ReturnType<typeof eq>[] = [];
  if (req.query.throughId !== undefined) {
    const throughId = Number(req.query.throughId);
    if (!isAdmin(req) || !Number.isSafeInteger(throughId) || throughId < 1) {
      res.status(400).json({ error: "Invalid transaction snapshot" });
      return;
    }
    conditions.push(lte(rideTransactionsTable.id, throughId));
  }

  if (!isAdmin(req)) {
    const me = req.user!.userId;
    if (req.user!.role === "driver") conditions.push(eq(rideTransactionsTable.driverId, me));
    else conditions.push(eq(rideTransactionsTable.passengerId, me));
  }

  if (status) conditions.push(eq(rideTransactionsTable.status, status));
  if (driverId) conditions.push(eq(rideTransactionsTable.driverId, driverId));
  if (passengerId) conditions.push(eq(rideTransactionsTable.passengerId, passengerId));
  if (channel) conditions.push(eq(rideTransactionsTable.channel, channel));
  if (model) conditions.push(eq(rideTransactionsTable.model, model));

  const txns = await db
    .select()
    .from(rideTransactionsTable)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(rideTransactionsTable.id))
    .limit(Math.min(limit ?? 50, 500))
    .offset(offset ?? 0);

  res.json(txns.map(t => serializeRideTxn(t, req.user!.role === "driver")));
});

// A short MAC fits the existing 64-character unique reference. The signed
// fields bind a single amount and passenger count to the current vehicle owner.
function signature(prefix: string, driver: number, plate: string, cents: number, pax: number) {
  return createHmac("sha256", process.env.SESSION_SECRET!)
    .update(JSON.stringify(["yelapay-charge-v1", prefix, driver, normalizePlate(plate), cents, pax]))
    .digest("base64url").slice(0, 22);
}

router.post("/charges", requireRole("driver"), async (req, res): Promise<void> => {
  const { plate, pax, valPerPax } = req.body ?? {};
  const amount = Number.isSafeInteger(valPerPax) && Number.isInteger(pax) ? pax * valPerPax : 0;
  const cents = toCents(amount);
  if (!cents || pax < 1 || pax > 5 || typeof plate !== "string" || !/^[A-Z0-9 -]{1,20}$/i.test(plate)) {
    res.status(400).json({ error: "Invalid charge" });
    return;
  }
  const driver = req.user!.userId;
  const [vehicle] = await db.select().from(vehiclesTable).where(and(
    eq(vehiclesTable.driverId, driver), eq(vehiclesTable.plate, plate), eq(vehiclesTable.status, "active"),
  ));
  if (!vehicle) {
    res.status(404).json({ error: "Vehicle not found or inactive" });
    return;
  }
  const prefix = `YQ.${Date.now() + 600000}.${randomBytes(12).toString("base64url")}`;
  const reference = prefix + "." + signature(prefix, driver, plate, cents, pax);
  res.status(201).json({ reference, plate, pax, valPerPax });
});

/**
 * The authenticated user pays the driver of the vehicle with `driver_plate`.
 *
 * - Payer = the token's user (never taken from the body).
 * - Driver, commission, model and status are decided here, not by the client.
 * - Passenger wallet is debited the full amount and the driver wallet credited
 *   the full amount in one DB transaction; the platform commission is recorded
 *   on the ride transaction for settlement (as the dashboard already does).
 * - `reference` is unique: retrying the same payment (offline queue) returns
 *   the original result with 200 instead of charging twice.
 */
router.post("/transactions", async (req, res): Promise<void> => {
  const body = CreateTransactionBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }

  const { reference, driver_plate, pax, val_per_pax, channel } = body.data;
  const payerId = req.user!.userId;
  if (reference.startsWith("wallet-")) {
    res.status(400).json({error:"Reserved transaction reference"});
    return;
  }

  const amountCents = toCents(body.data.amount);
  if (amountCents == null) {
    res.status(400).json({ error: "Amount must be positive with at most 2 decimal places" });
    return;
  }
  if (pax != null && !Number.isInteger(pax)) {
    res.status(400).json({ error: "pax must be an integer" });
    return;
  }
  let valPerPaxCents: number | null = null;
  if (val_per_pax != null) {
    valPerPaxCents = toCents(val_per_pax);
    if (valPerPaxCents == null || valPerPaxCents * (pax ?? 1) !== amountCents) {
      res.status(400).json({ error: "amount must equal pax × val_per_pax" });
      return;
    }
  }

  // Idempotent replay: same reference already stored.
  const replay = async (): Promise<boolean> => {
    const [existing] = await db
      .select()
      .from(rideTransactionsTable)
      .where(eq(rideTransactionsTable.reference, reference));
    if (!existing) return false;
    if (
      existing.passengerId !== payerId ||
      normalizePlate(existing.driverPlate ?? "") !== normalizePlate(driver_plate) ||
      toCents(Number(existing.amount)) !== amountCents ||
      existing.pax !== (pax ?? 1) ||
      existing.channel !== (channel ?? "manual")
    ) {
      res.status(409).json({ error: "Reference already used by another payment" });
    } else {
      res.status(200).json(serializeRideTxn(existing));
    }
    return true;
  };
  if (await replay()) return;

  const plate = normalizePlate(driver_plate);
  const [vehicle] = await db
    .select()
    .from(vehiclesTable)
    .where(sql`upper(regexp_replace(${vehiclesTable.plate}, '[[:space:]-]', '', 'g')) = ${plate}`);

  if (!vehicle || vehicle.status !== "active") {
    res.status(404).json({ error: "Vehicle not found or inactive" });
    return;
  }
  if (channel === "qr" || reference.startsWith("YQ.")) {
    const [tag, expires, nonce, mac] = reference.split(".");
    const prefix = [tag, expires, nonce].join(".");
    if (channel !== "qr" || !/^YQ\.\d{13}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}$/.test(reference) ||
        Number(expires) <= Date.now() || !valPerPaxCents ||
        !timingSafeEqual(Buffer.from(mac!), Buffer.from(signature(prefix, vehicle.driverId, plate, amountCents, pax ?? 1)))) {
      res.status(400).json({ error: "Invalid or expired QR" });
      return;
    }
  }
  if (vehicle.driverId === payerId) {
    res.status(400).json({ error: "You cannot pay your own vehicle" });
    return;
  }

  const [driver] = await db.select().from(usersTable).where(eq(usersTable.id, vehicle.driverId));
  if (!driver || driver.status !== "active") {
    res.status(404).json({ error: "Driver not available" });
    return;
  }

  const [payerWallet] = await db.select().from(walletsTable).where(eq(walletsTable.userId, payerId));
  const [driverWallet] = await db.select().from(walletsTable).where(eq(walletsTable.userId, driver.id));
  if (!payerWallet || !driverWallet) {
    res.status(404).json({ error: "Wallet not found" });
    return;
  }

  const amount = centsToString(amountCents);
  const commission = centsToString(commissionCents(amountCents));

  type Outcome = { ok: true; txn: RideTxn } | { ok: false; error: string };
  let outcome: Outcome;
  try {
    outcome = await db.transaction(async (tx): Promise<Outcome> => {
      await lockWallets(tx, [payerWallet.id, driverWallet.id]);
      try {
        await debit(tx, payerWallet.id, amount);
      } catch (err) {
        if (err instanceof InsufficientFundsError) return { ok: false, error: err.message };
        throw err;
      }
      await credit(tx, driverWallet.id, amount);

      await tx.insert(transactionsTable).values({
        fromWalletId: payerWallet.id,
        toWalletId: driverWallet.id,
        amount,
        type: "payment",
        status: "completed",
        reference,
        description: `Ride payment to ${vehicle.plate} (commission ${commission} AOA)`,
      });

      const [txn] = await tx
        .insert(rideTransactionsTable)
        .values({
          reference,
          driverId: driver.id,
          driverName: driver.name,
          driverPlate: vehicle.plate,
          passengerId: payerId,
          amount,
          commission,
          commissionRate: String(COMMISSION_RATE),
          channel: channel ?? "manual",
          model: "b2c",
          status: "completed",
          pax: pax ?? 1,
          valPerPax: valPerPaxCents != null ? centsToString(valPerPaxCents) : centsToString(amountCents / (pax ?? 1)),
        })
        .returning();
      return { ok: true, txn };
    });
  } catch (err) {
    // Two concurrent requests with the same reference: the loser hits the unique index.
    if (pgCode(err) === PG_UNIQUE_VIOLATION && (await replay())) return;
    throw err;
  }

  if (!outcome.ok) {
    // Another request may have consumed the last available balance while we waited.
    if (await replay()) return;
    res.status(400).json({ error: outcome.error });
    return;
  }
  res.status(201).json(serializeRideTxn(outcome.txn));
});

router.get("/transactions/:id", async (req, res): Promise<void> => {
  const params = GetTransactionParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const [txn] = await db
    .select()
    .from(rideTransactionsTable)
    .where(eq(rideTransactionsTable.id, params.data.id));

  // 404 (not 403) for other people's transactions, so ids can't be probed.
  if (!txn || !canSee(req, txn)) {
    res.status(404).json({ error: "Transaction not found" });
    return;
  }

  res.json(serializeRideTxn(txn, req.user!.role === "driver"));
});

export default router;
