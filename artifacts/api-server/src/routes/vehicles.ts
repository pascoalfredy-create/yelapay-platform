import { Router, type IRouter } from "express";
import { eq, and } from "drizzle-orm";
import { db, usersTable, vehiclesTable } from "@workspace/db";
import {
  ListVehiclesQueryParams,
  CreateVehicleBody,
  GetVehicleParams,
  UpdateVehicleBody,
  UpdateVehicleParams,
  DeleteVehicleParams,
} from "@workspace/api-zod";
import { isAdmin, isSelfOrAdmin, pgCode, PG_FOREIGN_KEY_VIOLATION, PG_UNIQUE_VIOLATION } from "../lib/http";

const router: IRouter = Router();

/** Admins list all vehicles; everyone else only their own. */
router.get("/vehicles", async (req, res): Promise<void> => {
  const query = ListVehiclesQueryParams.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: query.error.message });
    return;
  }

  const { driverId, routeId, status, type } = query.data;
  const conditions = [];
  if (!isAdmin(req)) conditions.push(eq(vehiclesTable.driverId, req.user!.userId));
  if (driverId) conditions.push(eq(vehiclesTable.driverId, driverId));
  if (routeId) conditions.push(eq(vehiclesTable.routeId, routeId));
  if (status) conditions.push(eq(vehiclesTable.status, status));
  if (type) conditions.push(eq(vehiclesTable.type, type));

  const vehicles = await db
    .select()
    .from(vehiclesTable)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(vehiclesTable.createdAt);

  res.json(vehicles);
});

/** Drivers register vehicles to themselves; admins must name the driver. */
router.post("/vehicles", async (req, res): Promise<void> => {
  const parsed = CreateVehicleBody.safeParse(req.body);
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
      res.status(403).json({ error: "Drivers can only register their own vehicles" });
      return;
    }
    driverId = req.user!.userId;
  } else {
    res.status(403).json({ error: "Only drivers can register vehicles" });
    return;
  }

  const [driver] = await db.select().from(usersTable).where(eq(usersTable.id, driverId));
  if (!driver || driver.role !== "driver") {
    res.status(400).json({ error: "driverId must reference a driver" });
    return;
  }

  const plate = parsed.data.plate.trim().toUpperCase();
  try {
    const [vehicle] = await db
      .insert(vehiclesTable)
      .values({ ...parsed.data, plate, driverId })
      .returning();
    res.status(201).json(vehicle);
  } catch (err) {
    if (pgCode(err) === PG_UNIQUE_VIOLATION) {
      res.status(409).json({ error: "License plate already registered" });
      return;
    }
    throw err;
  }
});

router.get("/vehicles/:id", async (req, res): Promise<void> => {
  const params = GetVehicleParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const [vehicle] = await db
    .select()
    .from(vehiclesTable)
    .where(eq(vehiclesTable.id, params.data.id));

  if (!vehicle) {
    res.status(404).json({ error: "Vehicle not found" });
    return;
  }

  res.json(vehicle);
});

/** Owner or admin. Only admins can reassign a vehicle to another driver. */
router.patch("/vehicles/:id", async (req, res): Promise<void> => {
  const params = UpdateVehicleParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const parsed = UpdateVehicleBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const [existing] = await db.select().from(vehiclesTable).where(eq(vehiclesTable.id, params.data.id));
  if (!existing) {
    res.status(404).json({ error: "Vehicle not found" });
    return;
  }
  if (!isSelfOrAdmin(req, existing.driverId)) {
    res.status(403).json({ error: "Insufficient permissions" });
    return;
  }
  if (!isAdmin(req) && parsed.data.driverId != null && parsed.data.driverId !== existing.driverId) {
    res.status(403).json({ error: "Only admins can reassign a vehicle" });
    return;
  }

  const updateData = { ...parsed.data };
  if (updateData.plate != null) updateData.plate = updateData.plate.trim().toUpperCase();
  if (Object.keys(updateData).length === 0) {
    res.status(400).json({ error: "Nothing to update" });
    return;
  }

  try {
    const [vehicle] = await db
      .update(vehiclesTable)
      .set(updateData)
      .where(eq(vehiclesTable.id, existing.id))
      .returning();
    res.json(vehicle);
  } catch (err) {
    if (pgCode(err) === PG_UNIQUE_VIOLATION) {
      res.status(409).json({ error: "License plate already registered" });
      return;
    }
    throw err;
  }
});

router.delete("/vehicles/:id", async (req, res): Promise<void> => {
  const params = DeleteVehicleParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const [existing] = await db.select().from(vehiclesTable).where(eq(vehiclesTable.id, params.data.id));
  if (!existing) {
    res.status(404).json({ error: "Vehicle not found" });
    return;
  }
  if (!isSelfOrAdmin(req, existing.driverId)) {
    res.status(403).json({ error: "Insufficient permissions" });
    return;
  }

  try {
    await db.delete(vehiclesTable).where(eq(vehiclesTable.id, existing.id));
  } catch (err) {
    if (pgCode(err) === PG_FOREIGN_KEY_VIOLATION) {
      res.status(409).json({ error: "Vehicle has trip history; set status to inactive instead" });
      return;
    }
    throw err;
  }

  res.sendStatus(204);
});

export default router;
