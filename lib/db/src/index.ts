import { AsyncLocalStorage } from "node:async_hooks";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

const { Pool } = pg;

export type Database = NodePgDatabase<typeof schema>;

/** Builds a Drizzle instance over a pool (used per request on Cloudflare Workers). */
export function createDatabase(pool: pg.Pool): Database {
  return drizzle(pool, { schema });
}

// On Cloudflare Workers a connection cannot be shared between requests, so the
// worker runs each request inside `withDatabase` with its own Hyperdrive pool.
// On Node (dev server, tests) there is one process-wide pool from DATABASE_URL.
const scope = new AsyncLocalStorage<Database>();

let defaultPool: pg.Pool | undefined;
let defaultDb: Database | undefined;

function processPool(): pg.Pool {
  if (!defaultPool) {
    if (!process.env.DATABASE_URL) {
      throw new Error("DATABASE_URL must be set. Did you forget to provision a database?");
    }
    defaultPool = new Pool({ connectionString: process.env.DATABASE_URL });
  }
  return defaultPool;
}

function current(): Database {
  const scoped = scope.getStore();
  if (scoped) return scoped;
  defaultDb ??= createDatabase(processPool());
  return defaultDb;
}

/** Runs `fn` with `db` bound to the given database (one request on Workers). */
export function withDatabase<T>(database: Database, fn: () => T): T {
  return scope.run(database, fn);
}

function lazy<T extends object>(resolve: () => T): T {
  return new Proxy({} as T, {
    get(_target, prop) {
      const target = resolve();
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** The database for the current request (Workers) or the process (Node). */
export const db: Database = lazy(current);
/** The process-wide pool (Node only: dev server, tests, scripts). */
export const pool: pg.Pool = lazy(processPool);

export * from "./schema";
