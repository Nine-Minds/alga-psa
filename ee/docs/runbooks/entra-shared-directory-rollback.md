# Runbook: Roll back shared Microsoft Entra directory writes

Use this procedure if an incident affects multi-client Microsoft Entra directory mappings and you need to halt shared-directory changes without losing persisted mapping, contact, portal, or co-managed state.

## What rollback does and does not do

- **Closes multi-client writes.** Setting `ENTRA_SHARED_DIRECTORY_WRITES_ENABLED = false` blocks multi-client saves, multi-sibling unmap and remap calls, and multi-mapping proposed preflights (`SHARED_DIRECTORY_WRITES_DISABLED`). It also hides the multi-row editor controls in the Entra UI because `GET /api/integrations/entra` reports `capabilities.sharedDirectoryWrites = false`.
- **Preserves single-client directories.** Directories with one active client mapping continue to read, confirm, sync, unmap, and remap normally.
- **Retains all persisted data.** Existing sibling rows, contact links, reconciliation queue entries, transition ledger rows, portal provenance, and co-managed seat records stay intact.
- **Never rolls back the schema over active siblings.** The S1 migration (`ee/server/migrations/20261220120000_entra_shared_tenant_client_mappings.cjs`) refuses to run `down()` whenever any `(tenant, managed_tenant_id)` has more than one active mapping row. Never delete or merge sibling rows by hand to force a downgrade, and never pick a surviving client silently.

---

## 1. Stop affected Entra sync schedules and drain incompatible workers

1. Pause recurring Entra sync for affected tenants in **Settings > Integrations > Microsoft Entra > Schedule** (or disable `sync_enabled` in `entra_sync_settings` for the affected tenant).
2. Confirm no older worker images remain connected to the `tenant-workflows` Temporal task queue. Older workers that predate sibling-aware planning treat the first sibling row as the entire directory and must be drained before any sync runs again.
3. Let in-flight Entra sync workflows finish or terminate them in Temporal UI so no writer races while you close the capability gate.

---

## 2. Close shared-directory writes and deploy a sibling-compatible image

1. In `ee/server/src/lib/integrations/entra/mapping/sharedDirectoryCapability.ts`, set:

   ```ts
   export const ENTRA_SHARED_DIRECTORY_WRITES_ENABLED = false;
   ```

2. Build and deploy the updated Enterprise Edition server and `temporal-worker` images. The target image **must** remain sibling-aware (containing slices S1–S16 or newer) so all readers, diagnostics, license projections, Microsoft portal sign-in checks, and reconciliation views continue reading multi-client rows safely.
3. Verify the gate is closed against the live server:

   ```sh
   curl -fsS -H "Cookie: <admin-session>" "https://<host>/api/integrations/entra" | jq '.data.capabilities'
   # Expected: { "sharedDirectoryWrites": false }
   ```

4. Confirm multi-client writes reject with `SHARED_DIRECTORY_WRITES_DISABLED` across:
   - `POST /api/integrations/entra/mappings/confirm`
   - `POST /api/integrations/entra/mappings/unmap` (multi-sibling directories)
   - `POST /api/integrations/entra/mappings/remap` (multi-sibling directories)
   - `POST /api/integrations/entra/sync/preflight` (multi-mapping `proposedMappings`)

---

## 3. Retain persisted data and inspect pending transition effects

Do not truncate, drop, or down-migrate any Entra table while rolling back. Keep all rows in:

- `entra_client_tenant_mappings`
- `entra_contact_links`
- `entra_contact_reconciliation_queue`
- `entra_transition_pending_effects`
- `entra_sync_runs` and `entra_sync_run_tenants`

Before re-enabling sync, inspect any incomplete cross-boundary transition effects (portal revocations/enables and co-managed seat revocations) and pending reconciliation links:

```sql
SELECT tenant, managed_tenant_id, effect_type, phase, status, attempt_count, max_attempts, last_error
FROM entra_transition_pending_effects
WHERE status IN ('pending', 'in_progress', 'failed')
ORDER BY created_at ASC;

SELECT tenant, managed_tenant_id, client_id, entra_object_id, link_status, is_active
FROM entra_contact_links
WHERE link_status = 'pending_reconciliation'
ORDER BY updated_at ASC;
```

- Run `drainAllPendingEntraTransitionEffectsWithDb` (or let a sibling-compatible worker drain the ledger) so every `'block'` phase completes before any `'enable'` phase or link promotion runs.
- Review any rows where `attempt_count >= max_attempts` (surfaced by `listIncompleteEntraTransitionReconciliationsWithDb` with `manualReviewRequired: true`) and resolve underlying provider, portal, or co-managed blockers before retrying.
- Review open items in `entra_contact_reconciliation_queue` (`ownership_conflict`, `portal_identity_conflict`, and `excluded_contact_retained`) without reassigning links directly in SQL.

---

## 4. Re-enable sync and re-open shared writes

1. Verify every active worker polling `tenant-workflows` is running a sibling-compatible image.
2. Verify `entra_transition_pending_effects` has no stuck `'block'` rows for affected directories.
3. Re-enable Entra sync schedules for affected tenants and run a dry-run preflight first to confirm expected transitions.
4. Once the root cause is resolved and verified, restore `ENTRA_SHARED_DIRECTORY_WRITES_ENABLED = true` and redeploy.
