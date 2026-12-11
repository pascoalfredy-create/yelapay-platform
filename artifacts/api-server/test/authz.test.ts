import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { api, auth, closeDb, createUser, resetDb } from "./helpers";

beforeEach(resetDb);
afterAll(closeDb);

describe("public vs protected endpoints", () => {
  it("health is public", async () => {
    await api().get("/api/healthz").expect(200);
  });

  it.each([
    ["get", "/api/users"],
    ["post", "/api/users"],
    ["patch", "/api/users/1"],
    ["delete", "/api/users/1"],
    ["get", "/api/users/1/wallet"],
    ["get", "/api/stats"],
    ["get", "/api/vehicles"],
    ["post", "/api/vehicles"],
    ["get", "/api/routes"],
    ["post", "/api/routes"],
    ["get", "/api/trips"],
    ["post", "/api/trips"],
    ["patch", "/api/trips/1"],
    ["get", "/api/transactions"],
    ["post", "/api/transactions"],
    ["post", "/api/wallets/1/topup"],
    ["post", "/api/wallets/transfer"],
  ] as const)("%s %s requires a token", async (method, path) => {
    await api()[method](path).send({}).expect(401);
  });

  it("rejects a forged token", async () => {
    await api().get("/api/trips").set("Authorization", "Bearer abc.def.ghi").expect(401);
  });

  it("locks out a suspended user even with a valid token", async () => {
    const u = await createUser("passenger", { status: "suspended" });
    await api().get("/api/auth/me").set(auth(u)).expect(401);
    await api().get("/api/trips").set(auth(u)).expect(401);
  });
});

describe("registration", () => {
  it("lets a passenger self-register, with a wallet, and log in", async () => {
    const res = await api()
      .post("/api/auth/register")
      .send({ phone: "923111222", name: "Ana", pin: "654321", role: "passenger" })
      .expect(201);
    expect(res.body.token).toBeTruthy();
    expect(res.body.user.pin).toBeUndefined();

    const wallet = await api()
      .get(`/api/users/${res.body.user.id}/wallet`)
      .set("Authorization", `Bearer ${res.body.token}`)
      .expect(200);
    expect(wallet.body.balance).toBe(0);

    await api().post("/api/auth/login").send({ phone: "923111222", pin: "654321" }).expect(200);
  });

  it("cannot self-register as admin", async () => {
    await api()
      .post("/api/auth/register")
      .send({ phone: "923111223", name: "Mallory", pin: "123456", role: "admin" })
      .expect(400);
  });

  it("rejects PINs that are not exactly 6 digits, and duplicate phones", async () => {
    for (const pin of ["abcdef", "1234", "12345", "1234567"]) {
      await api()
        .post("/api/auth/register")
        .send({ phone: "923111224", name: "X", pin, role: "passenger" })
        .expect(400);
    }
    const body = { phone: "923111225", name: "X", pin: "123456", role: "driver" };
    await api().post("/api/auth/register").send(body).expect(201);
    await api().post("/api/auth/register").send(body).expect(409);
  });
});

describe("user management", () => {
  it("only admins can list or create users", async () => {
    const p = await createUser("passenger");
    const admin = await createUser("admin");
    await api().get("/api/users").set(auth(p)).expect(403);
    await api()
      .post("/api/users")
      .set(auth(p))
      .send({ phone: "923999000", name: "Evil", role: "admin" })
      .expect(403);
    await api().get("/api/users").set(auth(admin)).expect(200);
    await api()
      .post("/api/users")
      .set(auth(admin))
      .send({ phone: "923999001", name: "Ops", role: "admin", pin: "999999" })
      .expect(201);
  });

  it("a user cannot read, edit or take over another account", async () => {
    const a = await createUser("passenger");
    const b = await createUser("passenger");
    await api().get(`/api/users/${b.id}`).set(auth(a)).expect(403);
    await api().get(`/api/users/${b.id}/wallet`).set(auth(a)).expect(403);
    await api().patch(`/api/users/${b.id}`).set(auth(a)).send({ pin: "000000" }).expect(403);
    await api().patch(`/api/users/${b.id}`).set(auth(a)).send({ name: "pwned" }).expect(403);
    await api().delete(`/api/users/${b.id}`).set(auth(a)).expect(403);
  });

  it("a user can rename themselves but not change their own status or PIN here", async () => {
    const a = await createUser("passenger");
    await api().patch(`/api/users/${a.id}`).set(auth(a)).send({ name: "Novo Nome" }).expect(200);
    await api().patch(`/api/users/${a.id}`).set(auth(a)).send({ pin: "000000" }).expect(403);
    await api().patch(`/api/users/${a.id}`).set(auth(a)).send({ status: "active" }).expect(403);
  });

  it("admin cannot delete a user that still has money", async () => {
    const admin = await createUser("admin");
    const rich = await createUser("passenger", { balance: "10.00" });
    await api().delete(`/api/users/${rich.id}`).set(auth(admin)).expect(409);
    const empty = await createUser("passenger");
    await api().delete(`/api/users/${empty.id}`).set(auth(admin)).expect(204);
  });

  it("stats and route management are admin-only", async () => {
    const d = await createUser("driver");
    await api().get("/api/stats").set(auth(d)).expect(403);
    await api()
      .post("/api/routes")
      .set(auth(d))
      .send({ name: "R", origin: "A", destination: "B", fare: 1 })
      .expect(403);
    await api().get("/api/routes").set(auth(d)).expect(200);
  });
});

describe("six-digit PINs and vehicle types", () => {
  it("logs in only with the full 6-digit PIN", async () => {
    const u = await createUser("passenger");
    await api().post("/api/auth/login").send({ phone: u.phone, pin: "1234" }).expect(400);
    await api().post("/api/auth/login").send({ phone: u.phone, pin: "123456" }).expect(200);
  });

  it("refuses a 4-digit PIN when changing it", async () => {
    const u = await createUser("passenger");
    await api().post("/api/auth/set-pin").set(auth(u)).send({ currentPin: "123456", pin: "4321" }).expect(400);
    await api().post("/api/auth/set-pin").set(auth(u)).send({ currentPin: "123456", pin: "654321" }).expect(200);
  });

  it("only accepts taxi and moto as vehicle types", async () => {
    const d = await createUser("driver");
    for (const type of ["candongueiro", "candongue", "kupapata", "mototaxi", "carro"]) {
      await api().post("/api/vehicles").set(auth(d)).send({ plate: "LD-01-01-AA", type, capacity: 4 }).expect(400);
    }
    await api().post("/api/vehicles").set(auth(d)).send({ plate: "LD-01-01-AA", type: "taxi", capacity: 4 }).expect(201);
    await api().post("/api/vehicles").set(auth(d)).send({ plate: "MT-0473", type: "moto", capacity: 1 }).expect(201);
  });
});

it("checks schema connectivity without exposing account data", async () => {
  const res = await api().get("/api/healthz").expect(200);
  expect(res.body).toEqual({ status: "ok" });
  expect(res.headers["cache-control"]).toBe("no-store");
});

it("limits repeated login attempts and returns a neutral error for an unknown account", async () => {
  const login=()=>api().post("/api/auth/login").send({phone:"+244900888123",pin:"999999"});
  await login().expect(401,{error:"Invalid phone or PIN"});
  for(let i=0;i<11;i++) await login().expect(401);
  await login().expect(429);
});
