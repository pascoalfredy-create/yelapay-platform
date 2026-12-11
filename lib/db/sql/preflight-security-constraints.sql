-- Run against PRODUCTION before `pnpm --filter @workspace/db run push` on the
-- claude/security-wallets-auth branch. The push adds constraints that will fail
-- if existing rows violate them. Every query below must return 0 rows.
--
--   psql "$DATABASE_URL" -f lib/db/sql/preflight-security-constraints.sql

-- 1. wallets_balance_non_negative: negative balances (possible with the old race condition)
SELECT id, user_id, balance FROM wallets WHERE balance < 0;

-- 2. transactions_amount_positive
SELECT id, type, amount FROM transactions WHERE amount <= 0;

-- 3. ride_transactions_amount_positive (old API accepted amount = 0)
SELECT id, reference, amount FROM ride_transactions WHERE amount <= 0;

-- 4. ride_transactions_reference_unique (old offline sync could insert the same reference twice)
SELECT reference, count(*) AS copies, array_agg(id ORDER BY id) AS ids
FROM ride_transactions
WHERE reference IS NOT NULL
GROUP BY reference
HAVING count(*) > 1;

-- Suggested fix for (4), keeping the oldest copy of each reference.
-- Review the output of (4) first; uncomment only once you agree.
-- DELETE FROM ride_transactions r
-- USING ride_transactions keep
-- WHERE r.reference = keep.reference AND r.id > keep.id;
