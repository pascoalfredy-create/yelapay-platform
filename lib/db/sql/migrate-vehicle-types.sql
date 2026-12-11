-- Vehicle types are now only 'taxi' and 'moto' (candongueiro/candongue = taxi, kupapata/mototaxi = moto).
-- Run against PRODUCTION before `pnpm --filter @workspace/db run push`, which adds the
-- vehicles_type_valid CHECK constraint and would fail on the old values.
--
--   psql "$DATABASE_URL" -f lib/db/sql/migrate-vehicle-types.sql
--
-- Safe to run more than once.

BEGIN;
UPDATE vehicles SET type = 'taxi' WHERE type IN ('candongueiro', 'candongue');
UPDATE vehicles SET type = 'moto' WHERE type IN ('kupapata', 'mototaxi');
COMMIT;

-- Must return 0 rows before the push.
SELECT id, plate, type FROM vehicles WHERE type NOT IN ('taxi', 'moto');

-- PINs are now exactly 6 digits. Hashes cannot be inspected, so users created with a
-- 4- or 5-digit PIN (if any) can no longer log in: an admin resets their PIN from the
-- dashboard. List accounts to check with their owners:
SELECT id, phone, role, created_at FROM users WHERE pin IS NOT NULL ORDER BY id;
