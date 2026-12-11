import type { Request, Response, NextFunction } from "express";
import { eq } from "drizzle-orm";
import { db, usersTable } from "@workspace/db";
import { verifyToken } from "../lib/auth";

declare global {
  namespace Express {
    interface Request {
      user?: {
        userId: number;
        role: string;
      };
    }
  }
}

/**
 * Verifies the Bearer token and re-reads the user from the database, so a
 * suspended or deleted account is locked out immediately and a role change
 * takes effect without waiting for the token to expire.
 */
export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    res.status(401).json({ error: "Missing or invalid Authorization header" });
    return;
  }

  let claims: ReturnType<typeof verifyToken>;
  try {
    claims = verifyToken(header.slice(7));
  } catch {
    res.status(401).json({ error: "Invalid or expired token" });
    return;
  }

  const [user] = await db
    .select({ id: usersTable.id, role: usersTable.role, status: usersTable.status, sessionVersion: usersTable.sessionVersion })
    .from(usersTable)
    .where(eq(usersTable.id, claims.userId));

  if (!user || user.status !== "active" || user.sessionVersion !== (claims.sessionVersion ?? 0)) {
    res.status(401).json({ error: "Account not found or suspended" });
    return;
  }

  req.user = { userId: user.id, role: user.role };
  next();
}

export function requireRole(...roles: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    if (!roles.includes(req.user.role)) {
      res.status(403).json({ error: "Insufficient permissions" });
      return;
    }
    next();
  };
}
