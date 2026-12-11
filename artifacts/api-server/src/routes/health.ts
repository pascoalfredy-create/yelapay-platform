import { db, usersTable } from "@workspace/db";
import { Router, type IRouter } from "express";
import { HealthCheckResponse } from "@workspace/api-zod";

const router: IRouter = Router();

router.get("/healthz", async (_req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    if ((process.env.SESSION_SECRET?.length ?? 0) < 32 && process.env.NODE_ENV === "production") {
      throw new Error("Missing session configuration");
    }
    await db.select({ id: usersTable.id }).from(usersTable).limit(1);
  } catch {
    res.status(503).json({ status: "unavailable" });
    return;
  }
  const data = HealthCheckResponse.parse({ status: "ok" });
  res.json(data);
});

export default router;
