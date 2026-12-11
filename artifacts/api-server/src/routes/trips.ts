import { Router, type IRouter } from "express";
import { eq, and, sql } from "drizzle-orm";
import {
  db,
  tripsTable,
  tripPaymentsTable,
  transactionsTable,
  walletsTable,
  routesTable,
  vehiclesTable,
} from "@workspace/db";
import {
  ListTripsQueryParams,
  CreateTripBody,
  GetTripParams,
  UpdateTripBody,
  UpdateTripParams,
  PayForTripParams,
  ListTripPaymentsParams,
} from "@workspace/api-zod";
import { randomUUID } from "crypto";
import { isAdmin, isSelfOrAdmin } from "../lib/http";
import { credit, debit, InsufficientFundsError, lockWallets } from "../lib/ledger";

const router: IRouter = Router();

const serializeTrip = (t: typeof tripsTable.$inferSelect) => ({
  ...t,
  totalCollected: parseFloat(t.totalCollected),
  endedAt: t.endedAt?.toISOString() ?? null,
});

router.get("/trips", async (req, res): Promise<void> => {
  const query = ListTripsQueryParams.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: query.error.message });
    return;
  }

  const { routeId, driverId, vehicleId, status, limit, offset } = query.data;
  const conditions = [];
  if (routeId) conditions.push(eq(tripsTable.routeId, routeId));
  if (driverId) conditions.push(eq(tripsTable.driverId, driverId));
  if (vehicleId) conditions.push(eq(tripsTable.vehicleId, vehicleId));
  if (status) conditions.push(eq(tripsTable.status, status));

  const trips = await db
    .select()
    .from(tripsTable)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(tripsTable.createdAt)
    .limit(Math.min(limit ?? 50, 500))
    .offset(offset ?? 0);

  res.json(trips.map(serializeTrip));
});

/** Drivers start trips as themselves, on their own active vehicle and an active route. */
router.post("/trips", async (req, res): Promise<void> => {
  const parsed = CreateTripBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  let driverId: number;
  if (isAdmin(req)) {
    if (parsed.data.driverId == null) {
      res.status(400).json({ error: "driverId is required for admins" });
      return;
    }
    driverId = parsed.data.driverId;
  } else if (req.user!.role === "driver") {
    if (parsed.data.driverId != null && parsed.data.driverId !== req.user!.userId) {
      res.status(403).json({ error: "Drivers can only start their own trips" });
      return;
    }
    driverId = req.user!.userId;
  } else {
    res.status(403).json({ error: "Only drivers can start trips" });
    return;
  }

  const [vehicle] = await db
    .select()
    .from(vehiclesTable)
    .where(eq(vehiclesTable.id, parsed.data.vehicleId));
  if (!vehicle || vehicle.driverId !== driverId || vehicle.status !== "active") {
    res.status(400).json({ error: "Vehicle not found, inactive, or not registered to this driver" });
    return;
  }

  const [route] = await db.select().from(routesTable).where(eq(routesTable.id, parsed.data.routeId));
  if (!route || route.status !== "active") {
    res.status(400).json({ error: "Route not found or inactive" });
    return;
  }

  const [activeTrip] = await db
    .select({ id: tripsTable.id })
    .from(tripsTable)
    .where(and(eq(tripsTable.vehicleId, vehicle.id), eq(tripsTable.status, "active")));
  if (activeTrip) {
    res.status(409).json({ error: `Vehicle already has an active trip (#${activeTrip.id})` });
    return;
  }

  const [trip] = await db
    .insert(tripsTable)
    .values({
      vehicleId: vehicle.id,
      routeId: route.id,
      driverId,
      status: "active",
    })
    .returning();

  res.status(201).json(serializeTrip(trip));
});

router.get("/trips/:id", async (req, res): Promise<void> => {
  const params = GetTripParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const [trip] = await db
    .select()
    .from(tripsTable)
    .where(eq(tripsTable.id, params.data.id));

  if (!trip) {
    res.status(404).json({ error: "Trip not found" });
    return;
  }

  res.json(serializeTrip(trip));
});

/** Only the trip's driver (or an admin) can end/cancel it, and only while it is active. */
router.patch("/trips/:id", async (req, res): Promise<void> => {
  const params = UpdateTripParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const parsed = UpdateTripBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const [existing] = await db.select().from(tripsTable).where(eq(tripsTable.id, params.data.id));
  if (!existing) {
    res.status(404).json({ error: "Trip not found" });
    return;
  }
  if (!isSelfOrAdmin(req, existing.driverId)) {
    res.status(403).json({ error: "Only the trip's driver can update it" });
    return;
  }

  const { status } = parsed.data;
  if (status !== "completed" && status !== "cancelled") {
    res.status(400).json({ error: "status must be 'completed' or 'cancelled'" });
    return;
  }

  const [trip] = await db
    .update(tripsTable)
    .set({ status, endedAt: new Date() })
    .where(and(eq(tripsTable.id, existing.id), eq(tripsTable.status, "active")))
    .returning();

  if (!trip) {
    res.status(409).json({ error: "Trip is not active" });
    return;
  }

  res.json(serializeTrip(trip));
});

/**
 * The authenticated user pays the route fare (always read from the route,
 * never from the client). Runs in one DB transaction with the trip row and
 * both wallets locked, so the trip can't be ended mid-payment and the
 * passenger can't overspend with concurrent requests.
 */
router.post("/trips/:id/pay", async (req, res): Promise<void> => {
  const params = PayForTripParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const passengerId = req.user!.userId;

  type Outcome =
    | { status: 201; payment: typeof tripPaymentsTable.$inferSelect }
    | { status: 400 | 404; error: string };

  const outcome = await db.transaction(async (tx): Promise<Outcome> => {
    const [trip] = await tx
      .select()
      .from(tripsTable)
      .where(eq(tripsTable.id, params.data.id))
      .for("update");

    if (!trip) return { status: 404, error: "Trip not found" };
    if (trip.status !== "active") return { status: 400, error: "Trip is not active" };
    if (trip.driverId === passengerId) return { status: 400, error: "Drivers cannot pay for their own trip" };

    const [route] = await tx.select().from(routesTable).where(eq(routesTable.id, trip.routeId));
    if (!route || !(parseFloat(route.fare) > 0)) {
      return { status: 400, error: "Route has no valid fare" };
    }
    const fare = route.fare; // exact numeric string from the DB

    const [passengerWallet] = await tx.select().from(walletsTable).where(eq(walletsTable.userId, passengerId));
    if (!passengerWallet) return { status: 404, error: "Passenger wallet not found" };
    const [driverWallet] = await tx.select().from(walletsTable).where(eq(walletsTable.userId, trip.driverId));
    if (!driverWallet) return { status: 404, error: "Driver wallet not found" };

    await lockWallets(tx, [passengerWallet.id, driverWallet.id]);
    try {
      await debit(tx, passengerWallet.id, fare);
    } catch (err) {
      if (err instanceof InsufficientFundsError) return { status: 400, error: err.message };
      throw err;
    }
    await credit(tx, driverWallet.id, fare);

    const [txn] = await tx
      .insert(transactionsTable)
      .values({
        fromWalletId: passengerWallet.id,
        toWalletId: driverWallet.id,
        amount: fare,
        type: "payment",
        status: "completed",
        reference: randomUUID(),
        description: `Trip #${trip.id} fare payment`,
      })
      .returning();

    const [payment] = await tx
      .insert(tripPaymentsTable)
      .values({
        tripId: trip.id,
        passengerId,
        amount: fare,
        status: "completed",
        transactionId: txn.id,
      })
      .returning();

    await tx
      .update(tripsTable)
      .set({
        passengerCount: sql`${tripsTable.passengerCount} + 1`,
        totalCollected: sql`${tripsTable.totalCollected} + ${fare}`,
      })
      .where(eq(tripsTable.id, trip.id));

    return { status: 201, payment };
  });

  if ("error" in outcome) {
    res.status(outcome.status).json({ error: outcome.error });
    return;
  }

  res.status(201).json({
    ...outcome.payment,
    amount: parseFloat(outcome.payment.amount),
  });
});

/** The trip's driver and admins see all payments; anyone else only their own. */
router.get("/trips/:id/payments", async (req, res): Promise<void> => {
  const params = ListTripPaymentsParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const [trip] = await db
    .select()
    .from(tripsTable)
    .where(eq(tripsTable.id, params.data.id));

  if (!trip) {
    res.status(404).json({ error: "Trip not found" });
    return;
  }

  const conditions = [eq(tripPaymentsTable.tripId, params.data.id)];
  if (!isSelfOrAdmin(req, trip.driverId)) {
    conditions.push(eq(tripPaymentsTable.passengerId, req.user!.userId));
  }

  const payments = await db
    .select()
    .from(tripPaymentsTable)
    .where(and(...conditions))
    .orderBy(tripPaymentsTable.createdAt);

  res.json(payments.map((p) => ({ ...p, amount: parseFloat(p.amount) })));
});

export default router;
