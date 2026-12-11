import request from "supertest";
import { sql } from "drizzle-orm";
import { db, pool, usersTable, walletsTable, vehiclesTable, routesTable } from "@workspace/db";
import app from "../src/app";
import { hashPin, signToken } from "../src/lib/auth";

export const api = () => request(app);

export async function resetDb(): Promise<void> {
  await db.execute(sql`
    TRUNCATE recovery_limits, recovery_requests, trip_payments, trips, ride_transactions, transactions, vehicles, routes, wallets, users
    RESTART IDENTITY CASCADE
  `);
}

export async function closeDb(): Promise<void> {
  await pool.end();
}

let phoneSeq = 0;
const nextPhone = () => `92300${String(++phoneSeq).padStart(4, "0")}`;

export interface TestUser {
  id: number;
  walletId: number;
  token: string;
  phone: string;
}

/** Inserts a user + wallet directly (the only way to get an admin) and returns a token. */
export async function createUser(
  role: "passenger" | "driver" | "admin",
  opts: { balance?: string; status?: "active" | "suspended" } = {},
): Promise<TestUser> {
  const phone = nextPhone();
  const [user] = await db
    .insert(usersTable)
    .values({ phone, name: `${role} ${phone}`, role, status: opts.status ?? "active", pin: await hashPin("123456") })
    .returning();
  const [wallet] = await db
    .insert(walletsTable)
    .values({ userId: user.id, balance: opts.balance ?? "0.00" })
    .returning();
  return { id: user.id, walletId: wallet.id, token: signToken({ userId: user.id, role }), phone };
}

export async function createVehicle(driverId: number, plate: string, routeId?: number) {
  const [v] = await db
    .insert(vehiclesTable)
    .values({ driverId, plate, type: "taxi", capacity: 15, status: "active", routeId })
    .returning();
  return v;
}

export async function createRoute(fare: string) {
  const [r] = await db
    .insert(routesTable)
    .values({ name: "Mutamba - Viana", origin: "Mutamba", destination: "Viana", fare })
    .returning();
  return r;
}

export async function balanceOf(walletId: number): Promise<string> {
  const rows = await db.execute<{ balance: string }>(sql`SELECT balance FROM wallets WHERE id = ${walletId}`);
  return rows.rows[0]!.balance;
}

export const auth = (u: TestUser) => ({ Authorization: `Bearer ${u.token}` });
