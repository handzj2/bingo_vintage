-- READ-ONLY. Run on the target database BEFORE deploying migration 1700000000046.
-- Each query must return ZERO rows. If any returns rows, do not deploy: the migration's unique
-- indexes would fail, and because Railway runs migrations at start-up the backend would not boot.
-- Send me the rows and I will plan a correction that keeps history (no deletes).

-- 1. More than one live recovery case on the same loan
SELECT tenant_id, loan_id, COUNT(*) AS live_cases, array_agg(id ORDER BY id) AS case_ids
FROM recovery_cases
WHERE status NOT IN ('CLOSED','CANCELLED')
GROUP BY tenant_id, loan_id
HAVING COUNT(*) > 1;

-- 2. More than one live (non-reversal) journal for the same source document
SELECT tenant_id, source_module, source_id, type, COUNT(*) AS live_journals, array_agg(id ORDER BY id) AS journal_ids
FROM fin_journals
WHERE source_module IS NOT NULL AND source_id IS NOT NULL
  AND reversal_of_id IS NULL
  AND status NOT IN ('REJECTED','CANCELLED','REVERSED')
GROUP BY tenant_id, source_module, source_id, type
HAVING COUNT(*) > 1;

-- 3. Informational: migrations already applied (expect 1700000000045 as the latest)
SELECT name FROM migrations ORDER BY id DESC LIMIT 5;
