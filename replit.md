# YelaPay+

A REST API backend for YelaPay+, a digital payment platform for informal transport (taxis and motos) in Angola. Passengers and drivers transact in AOA (Angolan Kwanza) via digital wallets.

## Run & Operate

- `pnpm --filter @workspace/api-server run dev` — run the API server (port 5000)
- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from the OpenAPI spec
- `pnpm --filter @workspace/db run push` — push DB schema changes (dev only)
- `TEST_DATABASE_URL=postgres://… pnpm --filter @workspace/api-server test` — integration tests (needs a throwaway Postgres with the schema pushed; tables are truncated)
- Required env: `DATABASE_URL` — Postgres connection string; `SESSION_SECRET` — JWT signing secret
- Optional env: `COMMISSION_RATE` — platform commission on ride payments (default `0.015`)

## Stack

- pnpm workspaces, Node.js 24, TypeScript 5.9
- API: Express 5
- DB: PostgreSQL + Drizzle ORM
- Validation: Zod (`zod/v4`), `drizzle-zod`
- API codegen: Orval (from OpenAPI spec)
- Build: esbuild (CJS bundle)

## Where things live

- `lib/api-spec/openapi.yaml` — single source of truth for all API contracts
- `lib/db/src/schema/` — Drizzle table definitions (one file per domain)
- `artifacts/api-server/src/routes/` — Express route handlers by domain
- `lib/api-zod/src/generated/` — generated Zod validators (server-side)
- `lib/api-client-react/src/generated/` — generated React Query hooks (client-side)

## Architecture decisions

- Contract-first: OpenAPI spec drives both Zod validators and React Query hooks via Orval codegen
- Wallets are auto-created when a user is registered; balance is stored as `numeric(14,2)` in AOA
- Every balance movement runs in one DB transaction: wallets are locked `FOR UPDATE` in id order (no deadlocks), the debit is a conditional `UPDATE … WHERE balance >= amount`, and `wallets.balance >= 0` is a CHECK constraint as a backstop (`src/lib/ledger.ts`)
- Money is validated as ≤ 2 decimals and passed to Postgres as exact strings; no float arithmetic on balances (`src/lib/money.ts`)
- Auth: everything except `/healthz`, `/auth/login`, `/auth/register`, `/auth/setup-pin` requires a Bearer token. `requireAuth` re-reads the user on every request, so suspension and role changes apply immediately
- Authorization: admins manage users, routes, stats and top-ups; drivers manage their own vehicles and trips; users only see and move their own money
- Amounts are never trusted from the client: trip fare comes from the route; ride payments (`POST /transactions`) take driver from the plate, payer from the token, commission/status from the server
- `POST /transactions` is idempotent on `reference` (unique), so the offline queue can retry safely
- Platform commission is recorded on the ride transaction for settlement; the driver wallet is credited the gross amount
- Route fare is always the trip payment amount
- PINs are exactly 6 digits everywhere (register, login, set-pin, admin create/reset), stored as bcrypt hashes
- Vehicle types are `taxi` or `moto` (CHECK constraint); run `lib/db/sql/migrate-vehicle-types.sql` before pushing the schema to a database with old `candongueiro`/`kupapata` rows
- Numeric DB fields (`balance`, `amount`, `fare`) are serialized to `number` in JSON responses (not strings)

## Product

- **Users** — passengers, drivers, and admins with phone-based registration
- **Wallets** — each user has one digital wallet in AOA; supports top-up and peer transfer
- **Transactions** — immutable ledger of all wallet movements (topup, payment, transfer)
- **Routes** — named transport routes with origin, destination, fare, and distance
- **Vehicles** — taxis and motos registered to drivers
- **Trips** — a driver starts a trip on a route; passengers pay to board; trip is ended when complete
- **Stats** — platform-level dashboard aggregates (users, trips, volume, balances)

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/healthz` | Health check (public) |
| POST | `/api/auth/register` | Self-register as passenger/driver (public) |
| POST | `/api/auth/login` | Phone + PIN → JWT (public) |
| GET | `/api/users` | List users (admin) |
| POST | `/api/users` | Create user, any role (admin) |
| GET | `/api/users/:id` | Get user |
| PATCH | `/api/users/:id` | Update user |
| DELETE | `/api/users/:id` | Delete user |
| GET | `/api/users/:userId/wallet` | Get user's wallet |
| POST | `/api/wallets/:id/topup` | Top up wallet balance (admin, until a real funding source exists) |
| POST | `/api/wallets/transfer` | Transfer from your own wallet |
| GET | `/api/transactions` | List ride payments (own only, unless admin) |
| POST | `/api/transactions` | Pay a driver by plate (idempotent on `reference`) |
| GET | `/api/transactions/:id` | Get ride payment (own only, unless admin) |
| GET | `/api/routes` | List routes |
| POST | `/api/routes` | Create route |
| GET | `/api/routes/:id` | Get route |
| PATCH | `/api/routes/:id` | Update route |
| DELETE | `/api/routes/:id` | Delete route |
| GET | `/api/routes/:id/stats` | Route usage statistics |
| GET | `/api/vehicles` | List vehicles (filter: driverId, routeId, status, type) |
| POST | `/api/vehicles` | Register vehicle |
| GET | `/api/vehicles/:id` | Get vehicle |
| PATCH | `/api/vehicles/:id` | Update vehicle |
| DELETE | `/api/vehicles/:id` | Delete vehicle |
| GET | `/api/trips` | List trips (filter: routeId, driverId, vehicleId, status) |
| POST | `/api/trips` | Start a trip |
| GET | `/api/trips/:id` | Get trip |
| PATCH | `/api/trips/:id` | Update trip (e.g. end or cancel) |
| POST | `/api/trips/:id/pay` | Passenger pays for trip |
| GET | `/api/trips/:id/payments` | List trip payments |
| GET | `/api/stats` | Platform-wide statistics (admin) |

## User preferences

_Populate as you build — explicit user instructions worth remembering across sessions._

## Gotchas

- Before pushing schema changes to production, run `lib/db/sql/preflight-security-constraints.sql`: the CHECK/UNIQUE constraints fail if old rows violate them

- After any OpenAPI spec change, always run `pnpm --filter @workspace/api-spec run codegen` before typechecking the server
- Query param Zod schemas are named `*QueryParams` (e.g. `ListUsersQueryParams`), not `*Params`
- Numeric Drizzle columns (`numeric`) return strings from the DB — always `parseFloat()` before sending JSON

## Pointers

- See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details

## Deploy (Cloudflare Workers + Neon)

Full guide in Portuguese: `docs/DEPLOY.md`. Replit and Render are no longer used.

- One Worker (`yelapay`, `artifacts/api-server/wrangler.jsonc`) serves the web app (`index.html`, `dashboard.html`, `sw.js`, fonts — copied to `artifacts/api-server/public` by `build:public`) and the Express API on `/api/*` via `handleAsNodeRequest` (`src/worker.ts`). Same origin, so the app calls the API on its own domain.
- Database: Neon through Hyperdrive (caching disabled). Each request gets its own pg pool; `@workspace/db` exposes `db` scoped per request with `withDatabase` (falls back to `DATABASE_URL` in Node).
- pino / pino-http are aliased to console shims in the Worker (`src/runtime/`).
- `.github/workflows/deploy.yml`: typecheck + tests on every PR; on push to `main` with `YELAPAY_DEPLOY=true`: `db:migrate:deploy` → `drizzle push` → `db:migrate:deploy` (admin) → Hyperdrive `yelapay-db` → `wrangler deploy` → `SESSION_SECRET` → health check.
- `db:migrate:deploy` (`lib/db/scripts/migrate-deploy.mjs`) runs in one transaction and is safe on every deploy: it does nothing on an empty database, converts old vehicle types, adds missing constraints, and stops without changing anything if existing rows would break them.
- First admin: `YELAPAY_ADMIN_PHONE` (variable) + `YELAPAY_ADMIN_PIN` (secret, 6 digits, not trivial).
