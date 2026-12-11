import { createHmac } from "node:crypto";
import { lt, sql } from "drizzle-orm";
import { db, recoveryLimitsTable } from "@workspace/db";

export async function allowAttempts(scope: string, subject: string, max: number): Promise<boolean> {
  const windowMs = 15 * 60 * 1000;
  const bucket = Math.floor(Date.now() / windowMs);
  const key = createHmac("sha256", process.env.SESSION_SECRET!)
    .update(JSON.stringify([scope, subject, bucket])).digest("hex");
  await db.delete(recoveryLimitsTable).where(lt(recoveryLimitsTable.expiresAt, new Date()));
  const [row] = await db.insert(recoveryLimitsTable)
    .values({key, count:1, expiresAt:new Date((bucket+1)*windowMs)})
    .onConflictDoUpdate({target:recoveryLimitsTable.key,set:{count:sql`${recoveryLimitsTable.count}+1`}})
    .returning({count:recoveryLimitsTable.count});
  return row.count <= max;
}
