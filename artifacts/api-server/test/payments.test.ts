import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "crypto";
import { api, auth, balanceOf, closeDb, createRoute, createUser, createVehicle, resetDb } from "./helpers";

beforeEach(resetDb);
afterAll(closeDb);

const ref = () => `YP-${randomUUID()}`;

describe("ride payment (POST /transactions)", () => {
  it("debits passenger, credits driver, and ignores client-supplied commission/status/driver", async () => {
    const driver = await createUser("driver");
    const other = await createUser("driver");
    await createVehicle(driver.id, "LD-12-34-AB");
    const p = await createUser("passenger", { balance: "1000.00" });

    const charge = { plate: "LD-12-34-AB", pax: 2, valPerPax: 250 };
    await api().post("/api/charges").set(auth(p)).send(charge).expect(403);
    await api().post("/api/charges").set(auth(other)).send(charge).expect(404);
    const qr = await api().post("/api/charges").set(auth(driver)).send(charge).expect(201);
    const reference = qr.body.reference;
    const res = await api()
      .post("/api/transactions")
      .set(auth(p))
      .send({
        reference,
        driver_plate: "ld 12 34 ab", // normalised server-side
        amount: 500,
        pax: 2,
        val_per_pax: 250,
        channel: "qr",
        // attacker-controlled fields that must be ignored:
        commission: 0,
        commission_rate: 0,
        status: "pending",
        driver_id: other.id,
        passenger_id: other.id,
      })
      .expect(201);

    expect(res.body).toMatchObject({
      driver_id: driver.id,
      passenger_id: p.id,
      amount: 500,
      commission: 7.5, // 500 × 1.5%
      commission_rate: 0.015,
      status: "completed",
      pax: 2,
      driver_plate: "LD-12-34-AB",
    });
    expect(await balanceOf(p.walletId)).toBe("500.00");
    expect(await balanceOf(driver.walletId)).toBe("500.00");
    expect(await balanceOf(other.walletId)).toBe("0.00");
  });

  it("rejects changed or expired QR charges without moving money", async () => {
    const d = await createUser("driver");
    const plate = "LD-11-22-AB";
    await createVehicle(d.id, plate);
    const p = await createUser("passenger", { balance: "500.00" });
    const qr = await api().post("/api/charges").set(auth(d)).send({ plate, pax: 1, valPerPax: 200 }).expect(201);
    const reference = qr.body.reference;
    const body = { reference, amount: 200, pax: 1, val_per_pax: 200, channel: "qr", driver_plate: plate };
    for (const change of [
      { amount: 300, val_per_pax: 300 }, { pax: 2, val_per_pax: 100 }, { channel: "manual" },
      { reference: reference.replace(/\d{13}/, "1000000000000") }, { reference: ref() },
    ]) {
      await api().post("/api/transactions").set(auth(p)).send({ ...body, ...change }).expect(400);
    }
    expect(await balanceOf(p.walletId)).toBe("500.00");
    await api().post("/api/transactions").set(auth(p)).send(body).expect(201);
    await api().post("/api/transactions").set(auth(p)).send(body).expect(200);
    expect(await balanceOf(d.walletId)).toBe("200.00");
  });

  it("refuses when balance is insufficient and records nothing", async () => {
    const driver = await createUser("driver");
    await createVehicle(driver.id, "LD-00-00-AA");
    const p = await createUser("passenger", { balance: "100.00" });
    await api()
      .post("/api/transactions")
      .set(auth(p))
      .send({ reference: ref(), driver_plate: "LD-00-00-AA", amount: 300 })
      .expect(400);
    expect(await balanceOf(p.walletId)).toBe("100.00");
    const list = await api().get("/api/transactions").set(auth(p)).expect(200);
    expect(list.body).toHaveLength(0);
  });

  it("rejects inconsistent pax × val_per_pax", async () => {
    const driver = await createUser("driver");
    await createVehicle(driver.id, "LD-00-00-AB");
    const p = await createUser("passenger", { balance: "1000.00" });
    await api()
      .post("/api/transactions")
      .set(auth(p))
      .send({ reference: ref(), driver_plate: "LD-00-00-AB", amount: 100, pax: 3, val_per_pax: 300 })
      .expect(400);
  });

  it("is idempotent per reference (offline queue retries never double-charge)", async () => {
    const driver = await createUser("driver");
    await createVehicle(driver.id, "LD-11-11-AA");
    const p = await createUser("passenger", { balance: "1000.00" });
    const body = { reference: ref(), driver_plate: "LD-11-11-AA", amount: 200 };

    const results = await Promise.all(
      Array.from({ length: 5 }, () => api().post("/api/transactions").set(auth(p)).send(body)),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 200)).toHaveLength(4);
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    expect(await balanceOf(p.walletId)).toBe("800.00");

    const other = await createUser("passenger", { balance: "1000.00" });
    await api().post("/api/transactions").set(auth(other)).send(body).expect(409);
    expect(await balanceOf(other.walletId)).toBe("1000.00");
  });

  it("replays the final balance once and rejects changed payment details", async () => {
    const d = await createUser("driver");
    await createVehicle(d.id, "LD-11-11-AA");
    const p = await createUser("passenger", { balance: "200.00" });
    const body = { reference: ref(), driver_plate: "LD-11-11-AA", amount: 200 };
    const send = (changes = {}) => api().post("/api/transactions").set(auth(p)).send({ ...body, ...changes });
    const results = await Promise.all([send(), send(), send()]);
    expect(results.map(r => r.status).sort()).toEqual([200, 200, 201]);
    await send({ driver_plate: "ld 11 11 aa" }).expect(200);
    for (const change of [{ amount: 100 }, { driver_plate: "LD-22-11-AA" }, { pax: 2 }, { channel: "qr" }]) {
      await send(change).expect(409);
    }
    expect(await balanceOf(p.walletId)).toBe("0.00");
    expect(await balanceOf(d.walletId)).toBe("200.00");
  });

  it("only shows each user their own transactions", async () => {
    const d1 = await createUser("driver");
    const d2 = await createUser("driver");
    await createVehicle(d1.id, "AAA1");
    await createVehicle(d2.id, "BBB2");
    const p = await createUser("passenger", { balance: "1000.00" });
    const t1 = await api().post("/api/transactions").set(auth(p)).send({ reference: ref(), driver_plate: "AAA1", amount: 100 });
    await api().post("/api/transactions").set(auth(p)).send({ reference: ref(), driver_plate: "BBB2", amount: 100 });

    const asD2 = await api().get("/api/transactions").set(auth(d2)).expect(200);
    expect(asD2.body.map((t: { driver_id: number }) => t.driver_id)).toEqual([d2.id]);
    await api().get(`/api/transactions/${t1.body.id}`).set(auth(d2)).expect(404);
    const asP = await api().get("/api/transactions").set(auth(p)).expect(200);
    expect(asP.body).toHaveLength(2);
  });

  it("cannot pay an unknown or inactive vehicle, or your own", async () => {
    const driver = await createUser("driver", { balance: "1000.00" });
    await createVehicle(driver.id, "MINE1");
    await api().post("/api/transactions").set(auth(driver)).send({ reference: ref(), driver_plate: "MINE1", amount: 100 }).expect(400);
    await api().post("/api/transactions").set(auth(driver)).send({ reference: ref(), driver_plate: "NOPE", amount: 100 }).expect(404);
  });
});

describe("trips", () => {
  async function setup() {
    const route = await createRoute("150.00");
    const driver = await createUser("driver");
    const vehicle = await createVehicle(driver.id, "LD-22-22-BB", route.id);
    const trip = await api()
      .post("/api/trips")
      .set(auth(driver))
      .send({ vehicleId: vehicle.id, routeId: route.id })
      .expect(201);
    return { route, driver, vehicle, tripId: trip.body.id as number };
  }

  it("only drivers start trips, on their own vehicle", async () => {
    const { route, vehicle } = await setup();
    const p = await createUser("passenger");
    await api().post("/api/trips").set(auth(p)).send({ vehicleId: vehicle.id, routeId: route.id }).expect(403);
    const otherDriver = await createUser("driver");
    await api().post("/api/trips").set(auth(otherDriver)).send({ vehicleId: vehicle.id, routeId: route.id }).expect(400);
  });

  it("charges the route fare, to the authenticated passenger, whatever the body says", async () => {
    const { driver, tripId } = await setup();
    const p = await createUser("passenger", { balance: "1000.00" });
    const victim = await createUser("passenger", { balance: "1000.00" });

    const res = await api()
      .post(`/api/trips/${tripId}/pay`)
      .set(auth(p))
      .send({ amount: 1, passengerId: victim.id })
      .expect(201);
    expect(res.body).toMatchObject({ amount: 150, passengerId: p.id });
    expect(await balanceOf(p.walletId)).toBe("850.00");
    expect(await balanceOf(victim.walletId)).toBe("1000.00");
    expect(await balanceOf(driver.walletId)).toBe("150.00");

    const trip = await api().get(`/api/trips/${tripId}`).set(auth(p)).expect(200);
    expect(trip.body).toMatchObject({ passengerCount: 1, totalCollected: 150 });
  });

  it("concurrent trip payments cannot overdraw", async () => {
    const { tripId } = await setup();
    const p = await createUser("passenger", { balance: "400.00" });
    const results = await Promise.all(
      Array.from({ length: 6 }, () => api().post(`/api/trips/${tripId}/pay`).set(auth(p))),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(2);
    expect(await balanceOf(p.walletId)).toBe("100.00");
  });

  it("only the trip's driver can end it, and an ended trip can't be paid or reopened", async () => {
    const { driver, tripId } = await setup();
    const other = await createUser("driver");
    await api().patch(`/api/trips/${tripId}`).set(auth(other)).send({ status: "completed" }).expect(403);
    await api().patch(`/api/trips/${tripId}`).set(auth(driver)).send({ status: "completed" }).expect(200);
    await api().patch(`/api/trips/${tripId}`).set(auth(driver)).send({ status: "active" }).expect(400);

    const p = await createUser("passenger", { balance: "1000.00" });
    await api().post(`/api/trips/${tripId}/pay`).set(auth(p)).expect(400);
    expect(await balanceOf(p.walletId)).toBe("1000.00");
  });
});

describe("vehicles", () => {
  it("drivers register vehicles to themselves; passengers cannot", async () => {
    const d = await createUser("driver");
    const other = await createUser("driver");
    const p = await createUser("passenger");
    const body = { plate: "ld-33-33-cc", type: "taxi", capacity: 4 };
    await api().post("/api/vehicles").set(auth(p)).send(body).expect(403);
    await api().post("/api/vehicles").set(auth(d)).send({ ...body, driverId: other.id }).expect(403);
    const v = await api().post("/api/vehicles").set(auth(d)).send(body).expect(201);
    expect(v.body).toMatchObject({ driverId: d.id, plate: "LD-33-33-CC" });
    await api().post("/api/vehicles").set(auth(other)).send(body).expect(409);
    await api().patch(`/api/vehicles/${v.body.id}`).set(auth(other)).send({ status: "inactive" }).expect(403);
    await api().patch(`/api/vehicles/${v.body.id}`).set(auth(d)).send({ driverId: other.id }).expect(403);
    const mine = await api().get("/api/vehicles").set(auth(other)).expect(200);
    expect(mine.body).toHaveLength(0);
  });
});

it("reports only the payments of the requested route", async () => {
  const a=await createRoute("300.00"), b=await createRoute("500.00");
  const admin=await createUser("admin"), p=await createUser("passenger",{balance:"1000.00"});
  for(const [route,plate] of [[a,"LD-10-10-AR"],[b,"LD-20-20-AR"]] as const){
    const d=await createUser("driver"), v=await createVehicle(d.id,plate,route.id);
    const trip=await api().post("/api/trips").set(auth(d)).send({vehicleId:v.id,routeId:route.id}).expect(201);
    await api().post("/api/trips/"+trip.body.id+"/pay").set(auth(p)).expect(201);
  }
  const stats=await api().get("/api/routes/"+a.id+"/stats").set(auth(admin)).expect(200);
  expect(stats.body.totalRevenue).toBe(300);
  const report=await api().get("/api/admin/route-finance").set(auth(admin)).expect(200);
  expect(report.body).toEqual(expect.arrayContaining([
    expect.objectContaining({routeId:a.id,revenue:300}),expect.objectContaining({routeId:b.id,revenue:500}),
  ]));
});
