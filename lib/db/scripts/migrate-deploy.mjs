// Brings an existing production database up to the current schema's constraints.
// Safe to run on every deploy (GitHub Actions runs it before and after drizzle push):
//   - on an empty database (no tables yet) it does nothing: drizzle push creates them
//   - everything runs in one transaction; on any problem nothing is changed
//   - money data is never modified: if a row would break a constraint, the
//     script stops and lists it, so a person can decide what to do
//   - old vehicle types are converted: candongueiro/candongue → taxi, kupapata/mototaxi → moto
//   - constraints are only added when missing
//   - optional: with ADMIN_PHONE (+244…) and ADMIN_PIN (6 digits) set, makes sure
//     that phone is an active admin with that PIN (creates it, with a wallet, if
//     needed). Remove both variables once the admin can log in.
//
//   DATABASE_URL=... pnpm --filter @workspace/db run migrate:deploy
import pg from "pg";
import bcrypt from "bcryptjs";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("migrate:deploy — DATABASE_URL is not set");
  process.exit(1);
}

const client = new pg.Client({ connectionString: url });

// Rows that would make a new constraint fail. Each must return 0 rows.
const PREFLIGHT = [
  ["wallets with a negative balance", "SELECT id, user_id, balance FROM wallets WHERE balance < 0"],
  ["transactions with amount <= 0", "SELECT id, type, amount FROM transactions WHERE amount <= 0"],
  ["ride_transactions with amount <= 0", "SELECT id, reference, amount FROM ride_transactions WHERE amount <= 0"],
  [
    "ride_transactions sharing the same reference",
    `SELECT reference, count(*) AS copies, array_agg(id ORDER BY id) AS ids
       FROM ride_transactions WHERE reference IS NOT NULL
       GROUP BY reference HAVING count(*) > 1`,
  ],
];

const CONSTRAINTS = [
  ["wallets", "wallets_balance_non_negative", "CHECK (balance >= 0)"],
  ["transactions", "transactions_amount_positive", "CHECK (amount > 0)"],
  ["ride_transactions", "ride_transactions_amount_positive", "CHECK (amount > 0)"],
  ["ride_transactions", "ride_transactions_reference_unique", "UNIQUE (reference)"],
  ["vehicles", "vehicles_type_valid", "CHECK (type IN ('taxi', 'moto'))"],
];

class Abort extends Error {}

async function main() {
  await client.connect();
  const { rows: missing } = await client.query(
    `SELECT t FROM unnest(ARRAY['users','wallets','transactions','ride_transactions','vehicles']) AS t
      WHERE to_regclass('public.' || t) IS NULL`,
  );
  if (missing.length) {
    console.log(`migrate:deploy — tables not created yet (${missing.map((r) => r.t).join(", ")}); nothing to do. Run drizzle push, then this script again.`);
    return;
  }
  await client.query("BEGIN");
  try {
    // Stop concurrent writers from inserting bad rows between the checks and the ALTERs.
    await client.query("LOCK TABLE wallets, transactions, ride_transactions, vehicles IN SHARE ROW EXCLUSIVE MODE");

    const problems = [];
    for (const [label, sql] of PREFLIGHT) {
      const { rows } = await client.query(sql);
      if (rows.length) problems.push(`- ${label} (${rows.length}):\n${JSON.stringify(rows.slice(0, 20), null, 2)}`);
    }

    const t1 = await client.query("UPDATE vehicles SET type = 'taxi' WHERE type IN ('candongueiro', 'candongue')");
    const t2 = await client.query("UPDATE vehicles SET type = 'moto' WHERE type IN ('kupapata', 'mototaxi')");
    const bad = await client.query("SELECT id, plate, type FROM vehicles WHERE type NOT IN ('taxi', 'moto')");
    if (bad.rows.length) problems.push(`- vehicles with an unknown type (${bad.rows.length}):\n${JSON.stringify(bad.rows, null, 2)}`);

    if (problems.length) {
      throw new Abort(
        "Existing data breaks the new constraints. Nothing was changed.\n" +
          "Fix these rows (see lib/db/sql/preflight-security-constraints.sql) and deploy again:\n" +
          problems.join("\n"),
      );
    }

    const added = [];
    for (const [table, name, def] of CONSTRAINTS) {
      const { rows } = await client.query(
        "SELECT 1 FROM pg_constraint WHERE conname = $1 AND conrelid = $2::regclass",
        [name, table],
      );
      if (!rows.length) {
        await client.query(`ALTER TABLE ${table} ADD CONSTRAINT ${name} ${def}`);
        added.push(name);
      }
    }

    const admin = await ensureAdmin();

    await client.query("COMMIT");
    if (admin) console.log(`migrate:deploy — admin ${admin}.`);
    console.log(
      `migrate:deploy — ok. Vehicles converted: ${t1.rowCount} taxi, ${t2.rowCount} moto. ` +
        (added.length ? `Constraints added: ${added.join(", ")}.` : "All constraints already present."),
    );
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

async function ensureAdmin() {
  const phone = process.env.ADMIN_PHONE?.replace(/[\s-]/g, "");
  const pin = process.env.ADMIN_PIN;
  if (!phone && !pin) return null;
  if (!/^\+\d{11,15}$/.test(phone ?? "")) throw new Abort("ADMIN_PHONE must look like +244923000000. Nothing was changed.");
  if (!/^\d{6}$/.test(pin ?? "")) throw new Abort("ADMIN_PIN must be exactly 6 digits. Nothing was changed.");
  if (/^(\d)\1{5}$/.test(pin) || pin === "123456" || pin === "654321")
    throw new Abort("ADMIN_PIN is too easy to guess. Choose another one. Nothing was changed.");

  const { rows } = await client.query("SELECT id, role, status, pin FROM users WHERE phone = $1", [phone]);
  const user = rows[0];
  if (user && user.role === "admin" && user.status === "active" && user.pin && (await bcrypt.compare(pin, user.pin))) {
    return `${phone} already set up`;
  }
  const hash = await bcrypt.hash(pin, 10);
  if (user) {
    await client.query("UPDATE users SET role = 'admin', status = 'active', pin = $2, updated_at = now() WHERE id = $1", [user.id, hash]);
    await client.query("INSERT INTO wallets (user_id, balance) VALUES ($1, 0) ON CONFLICT (user_id) DO NOTHING", [user.id]);
    return `${phone} updated (role admin, new PIN)`;
  }
  const ins = await client.query(
    "INSERT INTO users (phone, name, role, status, pin) VALUES ($1, 'Administrador', 'admin', 'active', $2) RETURNING id",
    [phone, hash],
  );
  await client.query("INSERT INTO wallets (user_id, balance) VALUES ($1, 0)", [ins.rows[0].id]);
  return `${phone} created`;
}

main()
  .catch((err) => {
    console.error(err instanceof Abort ? `migrate:deploy — ${err.message}` : err);
    process.exitCode = 1;
  })
  .finally(() => client.end());
