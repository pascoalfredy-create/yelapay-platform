import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { api, auth, balanceOf, closeDb, createUser, resetDb } from "./helpers";

beforeEach(resetDb);
afterAll(closeDb);

describe("top-up", () => {
  it("is admin-only", async () => {
    const p = await createUser("passenger");
    await api().post(`/api/wallets/${p.walletId}/topup`).set(auth(p)).send({ amount: 1000 }).expect(403);
    expect(await balanceOf(p.walletId)).toBe("0.00");

    const admin = await createUser("admin");
    const res = await api()
      .post(`/api/wallets/${p.walletId}/topup`)
      .set(auth(admin))
      .send({ amount: 1000.5 })
      .expect(200);
    expect(res.body.balance).toBe(1000.5);
  });

  it("rejects more than 2 decimal places and absurd amounts", async () => {
    const admin = await createUser("admin");
    const p = await createUser("passenger");
    await api().post(`/api/wallets/${p.walletId}/topup`).set(auth(admin)).send({ amount: 1.005 }).expect(400);
    await api().post(`/api/wallets/${p.walletId}/topup`).set(auth(admin)).send({ amount: 1e12 }).expect(400);
  });
});

describe("transfer", () => {
  it("can only move money out of your own wallet", async () => {
    const victim = await createUser("passenger", { balance: "500.00" });
    const thief = await createUser("passenger");
    await api()
      .post("/api/wallets/transfer")
      .set(auth(thief))
      .send({ fromWalletId: victim.walletId, toWalletId: thief.walletId, amount: 500 })
      .expect(403);
    expect(await balanceOf(victim.walletId)).toBe("500.00");
  });

  it("moves exact amounts and refuses overdrafts", async () => {
    const a = await createUser("passenger", { balance: "100.00" });
    const b = await createUser("passenger");
    // JS float noise (1.1 + 2.2 = 3.3000000000000003) is moved as exactly 3.30
    await api()
      .post("/api/wallets/transfer")
      .set(auth(a))
      .send({ fromWalletId: a.walletId, toWalletId: b.walletId, amount: 1.1 + 2.2 })
      .expect(200);
    await api()
      .post("/api/wallets/transfer")
      .set(auth(a))
      .send({ fromWalletId: a.walletId, toWalletId: b.walletId, amount: 96.69 })
      .expect(200);
    expect(await balanceOf(a.walletId)).toBe("0.01");
    expect(await balanceOf(b.walletId)).toBe("99.99");
    await api()
      .post("/api/wallets/transfer")
      .set(auth(a))
      .send({ fromWalletId: a.walletId, toWalletId: b.walletId, amount: 1 })
      .expect(400);
  });

  it("concurrent transfers can never overdraw the wallet", async () => {
    const a = await createUser("passenger", { balance: "100.00" });
    const b = await createUser("passenger");
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        api()
          .post("/api/wallets/transfer")
          .set(auth(a))
          .send({ fromWalletId: a.walletId, toWalletId: b.walletId, amount: 30 }),
      ),
    );
    const ok = results.filter((r) => r.status === 200).length;
    const refused = results.filter((r) => r.status === 400).length;
    expect(ok).toBe(3);
    expect(refused).toBe(7);
    expect(await balanceOf(a.walletId)).toBe("10.00");
    expect(await balanceOf(b.walletId)).toBe("90.00");
  });

  it("opposite-direction concurrent transfers do not deadlock and conserve money", async () => {
    const a = await createUser("passenger", { balance: "1000.00" });
    const b = await createUser("passenger", { balance: "1000.00" });
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => {
        const [from, to] = i % 2 === 0 ? [a, b] : [b, a];
        return api()
          .post("/api/wallets/transfer")
          .set(auth(from))
          .send({ fromWalletId: from.walletId, toWalletId: to.walletId, amount: 10 });
      }),
    );
    expect(results.every((r) => r.status === 200)).toBe(true);
    const total = Number(await balanceOf(a.walletId)) + Number(await balanceOf(b.walletId));
    expect(total).toBe(2000);
  });
});

it("replays a keyed top-up and transfer without repeating either movement", async () => {
  const admin=await createUser("admin");
  const payer=await createUser("passenger");
  const driver=await createUser("driver");
  const key="audit-operation-0001";
  const topup=(amount:number)=>api().post("/api/wallets/"+payer.walletId+"/topup").set(auth(admin))
    .set("Idempotency-Key",key).send({amount});
  await Promise.all([topup(500).expect(200),topup(500).expect(200)]);
  await topup(501).expect(409);
  const send=(amount:number)=>api().post("/api/wallets/transfer").set(auth(payer)).set("Idempotency-Key",key)
    .send({fromWalletId:payer.walletId,toWalletId:driver.walletId,amount});
  const [a,b]=await Promise.all([send(300).expect(200),send(300).expect(200)]);
  expect(a.body.id).toEqual(b.body.id);
  await send(301).expect(409);
  expect(await balanceOf(payer.walletId)).toBe("200.00");
  expect(await balanceOf(driver.walletId)).toBe("300.00");
});
