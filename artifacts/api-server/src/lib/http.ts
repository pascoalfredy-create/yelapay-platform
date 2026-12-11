import type { Request } from "express";

export const isAdmin = (req: Request): boolean => req.user?.role === "admin";

/** True when the authenticated user is `userId` or an admin. */
export const isSelfOrAdmin = (req: Request, userId: number): boolean =>
  isAdmin(req) || req.user?.userId === userId;

/** Postgres error code of a (possibly wrapped) driver error, e.g. "23505" for unique_violation. */
export function pgCode(err: unknown): string | undefined {
  let e: unknown = err;
  for (let i = 0; i < 3 && e && typeof e === "object"; i++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string") return code;
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}

export const PG_UNIQUE_VIOLATION = "23505";
export const PG_FOREIGN_KEY_VIOLATION = "23503";

/** Normalises a licence plate for comparison: upper-case, no spaces or dashes. */
export const normalizePlate = (plate: string): string => plate.toUpperCase().replace(/[\s-]/g, "");
