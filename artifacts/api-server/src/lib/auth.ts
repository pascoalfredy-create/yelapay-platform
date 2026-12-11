import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";

// Read on first use: on Cloudflare Workers the secret is in process.env only once
// the worker has started, not necessarily when this module is first evaluated.
function secret(): string {
  const value = process.env.SESSION_SECRET;
  if (!value) throw new Error("SESSION_SECRET env var must be set");
  return value;
}

const SALT_ROUNDS = 10;
const TOKEN_TTL = "7d";

export interface JwtPayload {
  userId: number;
  role: string;
  sessionVersion?: number;
}

export function signToken(payload: JwtPayload): string {
  return jwt.sign(payload, secret(), { expiresIn: TOKEN_TTL, algorithm: "HS256" });
}

export function verifyToken(token: string): JwtPayload {
  return jwt.verify(token, secret(), { algorithms: ["HS256"] }) as JwtPayload;
}

export async function hashPin(pin: string): Promise<string> {
  return bcrypt.hash(pin, SALT_ROUNDS);
}

export async function verifyPin(pin: string, hash: string): Promise<boolean> {
  return bcrypt.compare(pin, hash);
}
