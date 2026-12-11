import { createHmac, randomBytes } from "node:crypto";
import { Router, type Request } from "express";
import { and, desc, eq, lt, sql } from "drizzle-orm";
import { db, recoveryCodesTable as codes, recoveryLimitsTable as limits, recoveryRequestsTable as cases, recoveryReviewsTable as reviews, usersTable as users } from "@workspace/db";
import { requireAuth, requireRole } from "../middleware/auth";
import { hashPin, verifyPin } from "../lib/auth";
import { pgCode, PG_UNIQUE_VIOLATION } from "../lib/http";

const router = Router();
const customer = requireRole("driver", "passenger");
const admin = requireRole("admin");
const pinPattern = /^\d{6}$/;
const codePattern = /^[a-f0-9]{32}$/i;
const invalid = { error: "Não foi possível confirmar o código de recuperação." };

function phone(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = value.trim();
  return /^\+?\d{9,15}$/.test(clean) ? clean : null;
}

function digest(scope: string, value: string): string {
  return createHmac("sha256", process.env.SESSION_SECRET!).update(scope + ":" + value).digest("hex");
}

function newCode() {
  const code = randomBytes(16).toString("hex");
  return { code, hash: digest("recovery-code", code) };
}

async function withinLimit(req: Request, action: string, max: number): Promise<boolean> {
  const client = req.user?.userId ?? req.get("CF-Connecting-IP") ?? req.ip ?? "unknown";
  const window = 15 * 60 * 1000;
  const bucket = Math.floor(Date.now() / window);
  const key = digest("recovery-limit", action + ":" + client + ":" + bucket);
  await db.delete(limits).where(lt(limits.expiresAt, new Date()));
  const [row] = await db.insert(limits).values({ key, count: 1, expiresAt: new Date((bucket + 1) * window) })
    .onConflictDoUpdate({ target: limits.key, set: { count: sql`${limits.count} + 1` } }).returning();
  return row.count <= max;
}

router.post("/auth/recovery/codes", requireAuth, customer, async (req, res) => {
  if (!(await withinLimit(req, "issue", 5))) { res.sendStatus(429); return; }
  const pin = req.body?.pin;
  if (typeof pin !== "string" || !pinPattern.test(pin)) { res.sendStatus(400); return; }
  const userId = req.user!.userId;
  const batch = Array.from({length: 5}, newCode);
  const issued = await db.transaction(async tx => {
    const [user] = await tx.select().from(users).where(eq(users.id, userId)).for("update");
    if (!user?.pin || user.status !== "active" || !(await verifyPin(pin, user.pin))) return false;
    await tx.delete(codes).where(eq(codes.userId, userId));
    await tx.insert(codes).values(batch.map(({hash}) => ({hash, userId})));
    return true;
  });
  res.set("Cache-Control", "no-store");
  if (!issued) { res.status(400).json({error:"PIN actual incorrecto."}); return; }
  res.status(201).json({codes:batch.map(item=>item.code)});
});

router.post("/auth/recovery/complete", async (req, res) => {
  if (!(await withinLimit(req, "redeem", 15))) { res.sendStatus(429); return; }
  const number = phone(req.body?.phone);
  const {code,pin} = req.body ?? {};
  if (!number || typeof code !== "string" || !codePattern.test(code) || typeof pin !== "string" ||
      !pinPattern.test(pin) || /^(\d)\1{5}$/.test(pin) || ["123456","654321"].includes(pin)) {
    res.status(400).json(invalid); return;
  }
  const hash = digest("recovery-code", code.toLowerCase());
  const [candidate] = await db.select().from(codes).where(eq(codes.hash, hash));
  if (!candidate) { res.status(400).json(invalid); return; }
  const newPin = await hashPin(pin);
  try {
    const completed = await db.transaction(async tx => {
      const [user] = await tx.select().from(users).where(eq(users.id, candidate.userId)).for("update");
      const [grant] = await tx.select().from(codes).where(eq(codes.hash, hash));
      if (!grant || !user || user.status !== "active" || !["driver","passenger"].includes(user.role) ||
          (grant.replacementPhone ?? user.phone) !== number ||
          (grant.expiresAt && grant.expiresAt.getTime() <= Date.now())) return false;
      await tx.update(users).set({ pin:newPin, phone:grant.replacementPhone ?? user.phone,
        sessionVersion:sql`${users.sessionVersion} + 1` }).where(eq(users.id,user.id));
      // An assisted recovery invalidates all previously issued credentials.
      await tx.delete(codes).where(grant.expiresAt ? eq(codes.userId,user.id) : eq(codes.hash,hash));
      return true;
    });
    if (!completed) { res.status(400).json(invalid); return; }
    res.json({ok:true});
  } catch (error) {
    if (pgCode(error) !== PG_UNIQUE_VIOLATION) throw error;
    res.status(400).json(invalid);
  }
});

router.post("/auth/recovery/requests", async (req, res) => {
  if (!(await withinLimit(req, "request", 5))) { res.sendStatus(429); return; }
  const number = req.body?.phone ? phone(req.body.phone) : null;
  const contact = phone(req.body?.contact);
  const reason = req.body?.reason;
  if (!contact || (req.body?.phone && !number) || !["lost_code","lost_phone"].includes(reason)) {
    res.sendStatus(400); return;
  }
  // Accept regardless of whether the old number exists.
  const [request] = await db.insert(cases).values({phone:number,contact,reason}).returning({id:cases.id});
  res.status(201).json({reference:"YP-REC-"+request.id});
});

router.get("/admin/recovery/requests", requireAuth, admin, async (_req, res) => {
  res.set("Cache-Control","no-store");
  res.json(await db.select().from(cases).orderBy(desc(cases.id)).limit(100));
});

router.post("/admin/recovery/requests/:id/review", requireAuth, admin, async (req, res) => {
  const id = Number(req.params.id);
  const {decision,note,userId,accountVerified,identityVerified,deliveryVerified} = req.body ?? {};
  if (!Number.isSafeInteger(id) || !["approved","needs_info","rejected"].includes(decision) ||
      typeof note !== "string" || !note.trim() || note.length > 1000 ||
      (decision === "approved" && (!Number.isSafeInteger(userId) || accountVerified !== true ||
        identityVerified !== true || deliveryVerified !== true))) {
    res.sendStatus(400); return;
  }
  const reviewerId = req.user!.userId;
  const result = await db.transaction(async tx => {
    const [request] = await tx.select().from(cases).where(eq(cases.id,id)).for("update");
    if (!request || !["pending","needs_info"].includes(request.status)) return null;
    let issued: string | undefined;
    let target: number | undefined;
    if (decision === "approved") {
      const [user] = await tx.select().from(users).where(eq(users.id,userId)).for("update");
      if (!user || user.status !== "active" || !["driver","passenger"].includes(user.role) ||
          (request.phone && request.phone !== user.phone)) return null;
      const replacementPhone = request.reason === "lost_phone" ? request.contact : null;
      if (replacementPhone && replacementPhone !== user.phone) {
        const [occupied] = await tx.select({id:users.id}).from(users).where(eq(users.phone,replacementPhone));
        if (occupied) return null;
      }
      const grant = newCode();
      await tx.insert(codes).values({hash:grant.hash,userId,expiresAt:new Date(Date.now()+30*60*1000),replacementPhone});
      issued = grant.code;
      target = userId;
    }
    await tx.update(cases).set({status:decision,note:note.trim(),reviewerId,userId:target,reviewedAt:new Date()}).where(eq(cases.id,id));
    await tx.insert(reviews).values({requestId:id,reviewerId,decision,note:note.trim()});
    return {status:decision,code:issued};
  });
  res.set("Cache-Control","no-store");
  if (!result) { res.status(409).json({error:"Pedido indisponível ou conta incompatível."}); return; }
  res.json(result);
});

export default router;
