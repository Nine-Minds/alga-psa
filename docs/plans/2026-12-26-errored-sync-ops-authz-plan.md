# Require `exports_execute` to read errored accounting sync operations

- Ticket: alga-2026-0003792
- Source: security review of PR #4333, finding f1 (authz, high)
- Checked against: main at `0e32eb5133`
- Status: implementation plan

## Is the finding real?

Yes. `getErroredSyncOperations` (`packages/billing/src/actions/accountingSyncActions.ts:698`) checks only `accounting_integrations:catalog_read` (line 704). It then returns, for up to 500 operations:

| Field | Source | Lines |
| --- | --- | --- |
| Invoice and vendor bill numbers, including the invoice behind a payment or credit | `invoices`, `vendor_bills`, `invoice_payments`, `credit_allocations` | 727-758, 770-789 |
| Raw provider error text (`lastError`) | `accounting_sync_operations.last_error` | 800 |
| Operation ID, export batch ID, export type, queue time | sync operations, export batches | 793, 802-804 |

A throwaway unit probe (not committed) granted only `catalog_read` and called the action with mocked data. It returned `INV-1`, `provider boom` and `batch-1`.

The user interface reaches it too. `QboSyncHealthPanel.tsx:127` always gives the "Errored ops" count a click handler, and line 259 always mounts the dialog. `canExecuteExports` (line 45) currently guards only "Sync now".

The rest of the code treats this data as export data. `accountingExportActions.ts:162-169` puts export batches behind `exports_execute` and says catalog viewers do not hold it. The permission catalog describes `catalog_read` as "remote accounting catalogs and integration status" (`server/migrations/utils/permissions/catalog.cjs:85`).

By default Admin and Finance hold both permissions. The exposure is to custom roles with `catalog_read` but not `exports_execute`.

## The fix

### 1. Server: `packages/billing/src/actions/accountingSyncActions.ts`

In `getErroredSyncOperations`, replace `checkCatalogReadAccess(user)` with the existing `checkExportsExecuteAccess(user)`. Keep it before `createTenantKnex()`, so a denied user causes no database read. This is the security boundary; the interface change below is for clarity.

It keeps this file's convention of throwing `Forbidden`. Do not require `catalog_read` as well: the exports page already serves batches to holders of `exports_execute` alone.

### 2. Interface: `packages/billing/src/components/accounting/QboSyncHealthPanel.tsx`

- Set the errored-ops `onClick` and `buttonId` only when `canExecuteExports` is true. The existing render branch then falls through to plain text.
- Mount `ErroredSyncOpsDialog` only when `canExecuteExports` is true.

**Catalog-only viewers keep the count, as plain text.** A total is integration status, which `catalog_read` covers, and it identifies no document. Hiding it would make a failing integration look healthy. The label stays the same and no new translation is needed.

Capabilities start as false while loading (`useAccountingCapabilities.ts`), so the count is briefly plain text for everyone and then becomes a button. It never starts clickable and then locks.

The panel is shared, so this covers both QuickBooks and Xero. `ErroredSyncOpsDialog.tsx` needs no change: if permission is revoked while the page is open, its existing load-error message appears.

## Compatibility

- Admin and Finance: no change.
- Custom roles with `catalog_read` only: they lose the list and keep the health card and counts. Administrators can grant `exports_execute`, but that also allows running exports. Mention this in the release note.
- Roles with `exports_execute` only: the action now allows them, but the panel stays hidden because its health read still needs `catalog_read`.
- No migration, permission, API or response-shape change. Found one interface caller and no REST route for the action.

## Tests, written first

**Server action**, in `packages/billing/src/actions/accountingSyncActions.erroredOps.test.ts`. Replace the always-true `hasPermission` mock with a set of grants that is reset to full access in `beforeEach`.

1. `catalog_read` only: rejects with `Forbidden`, and `resolveSyncTarget`, `listErrored` and `tenantDb` are never called. *Fails today because the action returns rows.*
2. `exports_execute` only: returns the invoice number, error text and batch ID. *Fails today with `Forbidden`.*
3. No grants: rejects with `Forbidden`. Passes today; guards against removing the check.

**Panel**, in `packages/billing/src/components/accounting/QboSyncHealthPanel.contract.test.tsx`. Add `getErroredSyncOperations` to the action mock.

4. Catalog-only: the count is visible, `#qbo-sync-errored-ops-button` is absent, and the list action is never called. *Fails today because the button renders.*
5. With `exports_execute`: clicking the count opens the dialog and calls the action.

`server/src/test/unit/AccountingIntegrationsSetup.xeroHealth.test.tsx` already covers opening the Xero list with full access and must stay green.

Commands (the package's own config does not include the panel test, so it runs from `server`):

```sh
(cd packages/billing && npx vitest run src/actions/accountingSyncActions.erroredOps.test.ts)
(cd server && npx vitest run --coverage.enabled=false \
  ../packages/billing/src/components/accounting/QboSyncHealthPanel.contract.test.tsx \
  src/test/unit/AccountingIntegrationsSetup.xeroHealth.test.tsx)
```

Baseline at `0e32eb5133`: all three files pass (8, 27 and 4 tests).

For the human review, run tests 1, 2 and 4 before and after the fix. Then show the panel for a catalog-only role and for Finance, with at least one errored operation seeded.
