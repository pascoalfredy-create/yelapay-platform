import { afterAll, beforeEach, it, expect } from "vitest";
import { api, auth, balanceOf, closeDb, createUser, resetDb } from "./helpers";

beforeEach(resetDb);
afterAll(closeDb);

it("lets a passenger use a recovery code once and revokes prior sessions", async () => {
  const passenger = await createUser("passenger", {balance:"400.00"});
  const issued = await api().post("/api/auth/recovery/codes").set(auth(passenger)).send({pin:"123456"}).expect(201);
  expect(issued.body.codes).toHaveLength(5);
  const payload = {phone:passenger.phone,code:issued.body.codes[0],pin:"851304"};
  const results = await Promise.all([1,2].map(() => api().post("/api/auth/recovery/complete").send(payload)));
  expect(results.map(r=>r.status).sort()).toEqual([200,400]);
  await api().get("/api/auth/me").set(auth(passenger)).expect(401);
  const login = await api().post("/api/auth/login").send({phone:passenger.phone,pin:"851304"}).expect(200);
  expect(login.body.user.id).toBe(passenger.id);
  await api().get("/api/auth/me").set("Authorization","Bearer "+login.body.token).expect(200);
  expect(await balanceOf(passenger.walletId)).toBe("400.00");
});

it("requires administrative verification before number recovery and keeps the wallet", async () => {
  const driver=await createUser("driver",{balance:"100.00"});
  const admin=await createUser("admin");
  const contact="+244900800700";
  const request=await api().post("/api/auth/recovery/requests").send({phone:driver.phone,contact,reason:"lost_phone"}).expect(201);
  const path="/api/admin/recovery/requests/"+request.body.reference.split("-").at(-1)+"/review";
  const review={decision:"approved",userId:driver.id,note:"Verificação presencial simulada",accountVerified:true,identityVerified:true,deliveryVerified:true};
  await api().post(path).set(auth(driver)).send(review).expect(403);
  await api().post(path).set(auth(admin)).send({...review,identityVerified:false}).expect(400);
  const approved=await api().post(path).set(auth(admin)).send(review).expect(200);
  await api().post(path).set(auth(admin)).send(review).expect(409);
  await api().post("/api/auth/recovery/complete").send({phone:driver.phone,code:approved.body.code,pin:"846182"}).expect(400);
  await api().post("/api/auth/recovery/complete").send({phone:contact,code:approved.body.code,pin:"846182"}).expect(200);
  await api().get("/api/auth/me").set(auth(driver)).expect(401);
  const login=await api().post("/api/auth/login").send({phone:contact,pin:"846182"}).expect(200);
  expect(login.body.user.id).toBe(driver.id);
  expect(await balanceOf(driver.walletId)).toBe("100.00");
});
