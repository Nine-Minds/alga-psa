# Scratchpad — Xero validation error surfacing

## Reference pointers
- Ticket: `#alga-2026-0003535`
- Companion plan (independent card, zero file overlap): `ee/docs/plans/2026-12-28-xero-delegated-tax-guards-and-refresh`

## Key files verified on `origin/main`
- `packages/integrations/src/lib/xero/xeroClientService.ts` (`normalizeError`, lines ~1035–1105):
  - Checks `status === 400 && data && Array.isArray(data.Elements)`.
  - Currently reads `element?.Invoice?.InvoiceNumber ?? payloads?.[index]?.invoiceId ?? element?.Invoice?.InvoiceID ?? null` (misses flat `element.InvoiceNumber` / `element.InvoiceID`).
  - Ignores top-level `data.Message`, `data.ErrorNumber`, `data.Type`.
  - Returns `new AppError('XERO_VALIDATION_ERROR', 'Xero rejected one or more invoices', { status, correlationId, errors: elements })` with no structured log.
- `packages/billing/src/services/accountingExportService.ts` (`runExport` catch block lines ~629–658 and `persistAdapterFailure` lines ~755–855):
  - `persistAdapterFailure` returns early at `if (details.length === 0) return;` — dropping all `accounting_export_errors` writes whenever `Elements` is `[]` or the error is `XERO_API_ERROR` / `XERO_UNAUTHORIZED`.
  - `updateBatchStatus` writes `notes: error?.message ?? 'Accounting export failed'`.
- `packages/billing/src/services/accountingSync/` (`syncExecutor` / `syncExceptions`):
  - Propagates `error.message` into `accounting_sync_operations.last_error` and opens `accounting_sync_export_error` inbox tasks once retries exhaust.

## Production signal that exposed this gap
- Five consecutive scheduled Xero invoice export batches failed with HTTP 400 `XERO_VALIDATION_ERROR` against an invoice locked by Xero US Auto Sales Tax; `accounting_export_errors` received 0 rows across all five batches, and batch notes, sync operation `last_error`, workflow tasks, and Loki logs contained only `"Xero rejected one or more invoices"`.

## Implementation gotchas to watch
- Preserve existing `AppError.code` (`XERO_VALIDATION_ERROR`, `XERO_UNAUTHORIZED`, `XERO_API_ERROR`) so retry/alert classification in callers continues to match cleanly.
- Never attach raw `element` or raw `axiosError.response?.data` to `AppError.details`, DB metadata, or logs; always pass provider strings through `sanitizeProviderMessage` and metadata through `sanitizeExportErrorMetadata`.
