# PRD — Xero export validation error persistence and surfacing

- Slug: `2026-12-28-xero-validation-error-surfacing`
- Date: 2026-12-28
- Ticket: `#alga-2026-0003535`
- Companion plan: `ee/docs/plans/2026-12-28-xero-delegated-tax-guards-and-refresh`
- Status: Ready for implementation

## Summary

Ensure Xero HTTP 400 validation rejections always preserve and surface the sanitized provider error reason across `accounting_export_errors`, `accounting_export_batches.notes`, `accounting_sync_operations.last_error`, `accounting_sync_export_error` inbox tasks, and server logs—even when Xero returns an empty `Elements` array or flat element fields (such as when Xero rejects an update to a read-only US Auto Sales Tax invoice).

## Problem and evidence

During production troubleshooting on `#alga-2026-0003535`, five consecutive scheduled Xero invoice export batches failed with HTTP 400 `XERO_VALIDATION_ERROR`, leaving the sync operation `skipped` and opening an `accounting_sync_export_error` inbox task. Across all five failures:

- **Zero rows** were written to `accounting_export_errors`.
- `accounting_export_batches.notes`, `accounting_sync_operations.last_error`, workflow task metadata, and structured server logs recorded only the generic wrapper message `"Xero rejected one or more invoices"` with no provider validation detail and no `xero-correlation-id`.

Code inspection on `origin/main` identified three compounding defects:

1. **Incomplete Xero 400 parsing (`packages/integrations/src/lib/xero/xeroClientService.ts`, `normalizeError`):**
   - When Xero returns HTTP 400 with `data.Elements` present, `normalizeError` ignores top-level `data.Message`, `data.ErrorNumber`, and `data.Type`. If `data.Elements` is empty (`[]`), `AppError.details.errors` is `[]` and the top-level provider message is discarded.
   - When `data.Elements` is non-empty, `normalizeError` checks `element?.Invoice?.InvoiceNumber` and `element?.Invoice?.InvoiceID`, missing Xero's standard flat `ValidationException` element shape (`element.InvoiceNumber`, `element.InvoiceID`).
   - `normalizeError` always sets `AppError.message` to the static string `'Xero rejected one or more invoices'` and does not log the sanitized provider validation messages or `xero-correlation-id`.
2. **Silent early return in `persistAdapterFailure` (`packages/billing/src/services/accountingExportService.ts`):**
   - `persistAdapterFailure` bails immediately when `error.details.errors` is empty (`if (details.length === 0) return;`). Any `XERO_VALIDATION_ERROR` with `Elements: []`, as well as `XERO_API_ERROR` or `XERO_UNAUTHORIZED`, writes **zero rows** to `accounting_export_errors`.
   - `updateBatchStatus` writes only `error?.message` (`'Xero rejected one or more invoices'`) into `accounting_export_batches.notes` instead of including the sanitized provider reason, and `accounting_sync_operations.last_error` / `accounting_sync_export_error` inherit that generic string.
3. **Opaque operator experience for read-only / rejected Xero invoices:**
   - When Xero rejects an outbound update (for example, an invoice locked in Xero by US Auto Sales Tax `TAXCALC/AUTO` or a validation rule), operators and support cannot see the reason in the Alga UI, export history, database error table, or centralized logs.

## Goals

1. Extract both per-element `ValidationErrors` (handling both flat and nested element identifiers) and top-level Xero 400 error fields (`Message`, `ErrorNumber`, `Type`, `xero-correlation-id`) in `XeroClientService.normalizeError`, strictly sanitized so no PII, invoice line details, or tokens leak.
2. Always persist at least one sanitized `accounting_export_errors` row in `AccountingExportService.persistAdapterFailure` for every `AppError` adapter failure, including `XERO_VALIDATION_ERROR` with empty `Elements: []`, `XERO_API_ERROR`, and `XERO_UNAUTHORIZED`.
3. Surface a concise, sanitized summary of the Xero rejection reason in `accounting_export_batches.notes`, `accounting_sync_operations.last_error`, `accounting_sync_export_error` inbox tasks, and structured server logs.
4. Keep strict PII/payload hygiene: use `sanitizeProviderMessage` and `sanitizeExportErrorMetadata` everywhere; never persist or log raw provider response bodies, contact details, or tokens.

## Non-goals

- Changing Xero's US Auto Sales Tax API behavior, Tax Codes mapping UI, quote conversion, or `pending_external` tax refresh (covered by `2026-12-28-xero-delegated-tax-guards-and-refresh`).
- Changing retry counts or scheduling intervals for general transient errors (5xx / 429).
- Storing unsanitized provider payloads in the database or logs.

## Users and primary flows

### Flow 1 — Xero rejects an invoice export with per-element `ValidationErrors`
A scheduled or manual export calls Xero `POST /Invoices`. Xero returns HTTP 400 with `Elements: [{ InvoiceNumber, ValidationErrors: [{ Message }] }]`. `XeroClientService.normalizeError` extracts the invoice identifier (flat or nested) and sanitized messages, logs a warning with `correlationId` and sanitized reason, and returns `XERO_VALIDATION_ERROR` with a concise summary. `AccountingExportService` persists line-scoped `accounting_export_errors` rows, marks affected lines `failed`, writes the concise sanitized reason into `accounting_export_batches.notes`, and propagates it into `accounting_sync_operations.last_error` and any opened `accounting_sync_export_error` inbox task.

### Flow 2 — Xero rejects an invoice export with empty `Elements: []` or top-level 400 message
Xero returns HTTP 400 with `Elements: []` and top-level `Message` / `ErrorNumber` (or `XERO_API_ERROR` / `XERO_UNAUTHORIZED`). `normalizeError` preserves the sanitized top-level `providerMessage`, `providerErrorCode`, and `correlationId`. `persistAdapterFailure` writes a batch-level row (`line_id: null` or per-affected-line fallback) to `accounting_export_errors` instead of returning early, and records the sanitized summary on batch notes, sync operation `last_error`, and structured logs.

## UX / UI notes

- Keep user-facing error summaries concise and readable (for example: `"Xero rejected invoice: <sanitized provider reason>"`), capped to a safe display length so batch notes and inbox tasks stay scannable.
- Do not expose raw stack traces, raw JSON bodies, or internal UUIDs in operator-facing task summaries.

## Functional requirements

### 1. Xero 400 normalization and structured logging (`packages/integrations/src/lib/xero/xeroClientService.ts`)
- Parse HTTP 400 responses whether `data.Elements` is non-empty, empty (`[]`), or omitted:
  - Extract top-level `data.Message` (sanitized via `sanitizeProviderMessage`), `data.ErrorNumber`, and `data.Type`.
  - For each entry in `data.Elements`, resolve `documentId` from `element?.Invoice?.InvoiceNumber ?? element?.InvoiceNumber ?? payloads?.[index]?.invoiceId ?? element?.Invoice?.InvoiceID ?? element?.InvoiceID ?? null`.
  - Build a deduplicated, concise, sanitized summary string combining element `ValidationErrors[].Message` (if present) or top-level `data.Message` (fallback).
  - Attach `{ status, correlationId, providerErrorCode, providerMessage, errors }` to the returned `AppError('XERO_VALIDATION_ERROR', ...)`, and include the concise sanitized summary in the error's message or dedicated summary field so callers that read `error.message` (batch notes, sync operation `last_error`, inbox task description) display the real reason instead of only `"Xero rejected one or more invoices"`.
- Emit a structured `logger.warn('[XeroClientService] Xero rejected request', { status, correlationId, providerErrorCode, providerMessage, errorCount })` containing allowlisted, sanitized fields only.

### 2. Guaranteed failure persistence (`packages/billing/src/services/accountingExportService.ts`)
- Update `persistAdapterFailure` so when `error instanceof AppError`:
  - If `details.errors` is non-empty, keep existing per-document/per-line persistence (using `sanitizeProviderMessage` and `sanitizeExportErrorMetadata`).
  - If `details.errors` is empty (e.g., `XERO_VALIDATION_ERROR` with `Elements: []`, `XERO_API_ERROR`, `XERO_UNAUTHORIZED`, or other adapter `AppError`), write a sanitized error row via `this.repository.addError(...)` with `code: error.code`, `message` built from sanitized `providerMessage` / `error.message`, and allowlisted metadata (`adapterType`, `adapterCode`, `correlationId`, `providerErrorCode`, `status`). Mark lines in the batch failed when appropriate so the batch state is consistent.
- Ensure `updateBatchStatus` and `ACCOUNTING_EXPORT_FAILED` event payloads receive the concise sanitized error summary (not an opaque wrapper when a sanitized provider reason exists), and log a structured warning in `AccountingExportService` with `batchId`, `adapterType`, `code`, `correlationId`, and sanitized summary.

### 3. Propagation to sync operations and inbox tasks
- Verify that `accounting_sync_operations.last_error` and `accounting_sync_export_error` workflow task payloads (`packages/billing/src/services/accountingSync/`) carry the concise sanitized provider reason when `AccountingExportService` throws `XERO_VALIDATION_ERROR`, without breaking existing error classification or retry semantics.

## Risks and rollout notes

- **PII / secret hygiene:** Provider error messages can occasionally echo customer names, emails, or account strings; every extracted provider string must pass through `sanitizeProviderMessage` and `sanitizeExportErrorMetadata` before persistence or logging.
- **Message length:** Cap combined summaries (e.g., 500 characters) before writing to `notes` / `last_error` so multi-line validation failures do not bloat columns or UI cards.
- **Database migrations:** None required.

## Acceptance criteria

1. A Xero HTTP 400 `ValidationException` with `Elements: []` and top-level `Message` writes a sanitized row to `accounting_export_errors` (with `correlationId` and sanitized message), populates `accounting_export_batches.notes` and `accounting_sync_operations.last_error` with the sanitized reason, and logs a structured warning.
2. A Xero HTTP 400 `ValidationException` with flat `Elements[i].InvoiceNumber` and `ValidationErrors[j].Message` resolves the affected document/lines accurately and persists line-scoped `accounting_export_errors` rows plus a concise batch/operation summary.
3. Non-element adapter `AppError` failures (`XERO_API_ERROR`, `XERO_UNAUTHORIZED`) also write a sanitized row to `accounting_export_errors` instead of being silently dropped by `persistAdapterFailure`.
4. No raw Xero response payloads, contact data, or OAuth tokens are logged or persisted in `accounting_export_errors.metadata`, `notes`, or server logs.
