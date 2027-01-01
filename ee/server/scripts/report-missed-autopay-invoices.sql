-- Read-only report: invoices the hourly auto-pay reconcile missed, and what its
-- first successful run will find. Needs no application code, so it can run
-- against production BEFORE the Citus fix is released. Citus and PostgreSQL.
--
--   psql "$DATABASE_URL" -f report-missed-autopay-invoices.sql                      # last 7 days
--   psql "$DATABASE_URL" -v since=2026-09-26 -f report-missed-autopay-invoices.sql  # from an earlier date
--
-- The last 7 days are charged automatically by the first successful run.
-- Anything older is never found by the hourly job.
--
-- Sections:
--   1. Missed invoices. `first_run_outcome` predicts what starting the workflow
--      does; the workflow checks everything again before any charge (it also
--      holds on a pending Checkout, AlgaPay payment or unreconciled refund).
--      `owner` follows resolveInvoiceCollectionOwner: an enabled mandate keeps
--      the invoice direct even when it is delegated.
--   2. Card e29d6210: finalized at midnight, enrolled later that day. Not found
--      by the job or a backfill.
--   3. Open attempts, which the first run may restart at any age.
--   4. Due ACH attempts per tenant (the first run handles up to 100 each).
--
-- Card eec230b0 (finalized again after a skipped run) leaves no trace in the
-- database. Temporal refuses a second start while it retains the completed
-- workflow. Intersect section 1's `workflow_id` with the completed workflows:
--   temporal workflow list --namespace <ns> --limit 100000 -o json \
--     --query "WorkflowType='invoiceAutopayWorkflow' AND ExecutionStatus='Completed'" \
--     | jq -r '.[].execution.workflowId' > completed.txt
--   grep -Ff completed.txt report.txt
-- Matches cannot be started by the hourly job or by a backfill.

\set ON_ERROR_STOP on
\if :{?since}
\else
  \set since ''
\endif

BEGIN TRANSACTION READ ONLY;

\echo '== 1. Missed invoices (sent, enrolled before finalization, no attempt) =='
-- payment_provider_configs is local on Citus, so it is materialized before joining.
WITH config AS MATERIALIZED (
  SELECT tenant,
         settings->>'autopayEnabled' = 'true' AS autopay_enabled,
         settings->>'autopayChargeTiming' AS charge_timing
  FROM payment_provider_configs
  WHERE provider_type = 'stripe' AND is_enabled
), delegations AS MATERIALIZED (
  SELECT tenant, invoice_id FROM algapay_invoice_delegations
)
SELECT i.tenant,
       i.invoice_id,
       i.invoice_number,
       i.finalized_at,
       now()::date - i.finalized_at::date AS age_days,
       i.due_date,
       i.currency_code,
       i.total_amount - COALESCE(i.credit_applied, 0) - COALESCE(paid.total, 0) AS balance_due_minor_units,
       pm.type AS method_type,
       CASE WHEN dl.invoice_id IS NULL THEN 'direct' ELSE 'direct (delegated, pinned by mandate)' END AS owner,
       CASE
         WHEN t.suspended_reason = 'amp_tenant_import' THEN 'skip: tenant held for import'
         WHEN c.autopay_enabled IS NOT TRUE THEN 'skip: tenant auto-pay is off'
         WHEN i.invoice_type = 'credit_note' THEN 'skip: credit note'
         WHEN pm.payment_method_id IS NULL OR pm.status <> 'active' OR pm.is_deleted OR pm.provider_type <> 'stripe'
           OR pm.billing_profile_id <> ba.billing_profile_id
           OR COALESCE(pm.external_payment_method_id, '') = '' OR COALESCE(pm.external_customer_id, '') = ''
           THEN 'skip: no chargeable method'
         WHEN pm.type = 'bank_account' AND upper(COALESCE(i.currency_code, '')) <> 'USD' THEN 'skip: bank debit needs USD'
         WHEN i.total_amount - COALESCE(i.credit_applied, 0) - COALESCE(paid.total, 0) <= 0 THEN 'skip: nothing due'
         WHEN c.charge_timing = 'on_due_date' AND i.due_date::timestamptz > now() THEN 'charge on due date'
         ELSE 'CHARGE'
       END AS first_run_outcome,
       'invoice-autopay:' || i.tenant || ':' || i.invoice_id AS workflow_id
FROM invoices i
JOIN tenants t ON t.tenant = i.tenant
LEFT JOIN client_billing_profiles default_profile
  ON default_profile.tenant = i.tenant AND default_profile.client_id = i.client_id AND default_profile.is_default
JOIN billing_profile_autopay ba
  ON ba.tenant = i.tenant AND ba.billing_profile_id = COALESCE(i.billing_profile_id, default_profile.billing_profile_id)
LEFT JOIN payment_methods pm ON pm.tenant = i.tenant AND pm.payment_method_id = ba.payment_method_id
LEFT JOIN (
  SELECT tenant, invoice_id, sum(amount) AS total FROM invoice_payments GROUP BY tenant, invoice_id
) paid ON paid.tenant = i.tenant AND paid.invoice_id = i.invoice_id
LEFT JOIN config c ON c.tenant = i.tenant
LEFT JOIN delegations dl ON dl.tenant = i.tenant AND dl.invoice_id = i.invoice_id
WHERE i.status = 'sent'
  AND i.finalized_at >= COALESCE(NULLIF(:'since', '')::timestamptz, now() - interval '7 days')
  AND ba.is_enabled
  AND ba.authorized_at <= i.finalized_at
  AND NOT EXISTS (SELECT 1 FROM invoice_autopay_attempts aa WHERE aa.tenant = i.tenant AND aa.invoice_id = i.invoice_id)
ORDER BY i.tenant, i.finalized_at, i.invoice_id;

\echo '== 2. Card e29d6210: finalized at midnight, enrolled later the same day =='
SELECT i.tenant, i.invoice_id, i.invoice_number, i.finalized_at, ba.authorized_at,
       i.currency_code, i.total_amount - COALESCE(i.credit_applied, 0) AS total_after_credit_minor_units
FROM invoices i
LEFT JOIN client_billing_profiles default_profile
  ON default_profile.tenant = i.tenant AND default_profile.client_id = i.client_id AND default_profile.is_default
JOIN billing_profile_autopay ba
  ON ba.tenant = i.tenant AND ba.billing_profile_id = COALESCE(i.billing_profile_id, default_profile.billing_profile_id)
WHERE i.status = 'sent'
  AND i.finalized_at >= COALESCE(NULLIF(:'since', '')::timestamptz, now() - interval '7 days')
  AND (i.finalized_at AT TIME ZONE 'UTC')::time = '00:00'
  AND ba.is_enabled
  AND ba.authorized_at > i.finalized_at
  AND ba.authorized_at < i.finalized_at + interval '1 day'
  AND NOT EXISTS (SELECT 1 FROM invoice_autopay_attempts aa WHERE aa.tenant = i.tenant AND aa.invoice_id = i.invoice_id)
ORDER BY i.tenant, i.finalized_at, i.invoice_id;

\echo '== 3. Open attempts per tenant =='
SELECT tenant, status, COALESCE(is_ach, false) AS is_ach, count(*) AS attempts, min(created_at) AS oldest
FROM invoice_autopay_attempts
WHERE status IN ('scheduled', 'processing')
GROUP BY tenant, status, COALESCE(is_ach, false)
ORDER BY tenant, status;

\echo '== 4. Due ACH attempts per tenant =='
SELECT tenant, count(*) AS due_ach_attempts
FROM invoice_autopay_attempts
WHERE is_ach
  AND ((status = 'processing' AND stripe_submission_started_at IS NOT NULL) OR ach_effects <> '{}'::jsonb)
  AND (ach_work_after IS NULL OR ach_work_after <= now())
GROUP BY tenant
ORDER BY due_ach_attempts DESC, tenant;

COMMIT;
