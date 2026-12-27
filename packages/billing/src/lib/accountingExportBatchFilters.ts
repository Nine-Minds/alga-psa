import type { InvoiceSelectionFilters } from '../services/accountingExportInvoiceSelector';

export function normalizeCreateBatchFilters(
  filters: Record<string, unknown> | null | undefined
): InvoiceSelectionFilters {
  const result: InvoiceSelectionFilters = {};
  if (!filters) {
    return result;
  }

  const startDate = toFilterString(filters.start_date ?? filters.startDate);
  if (startDate) {
    result.startDate = startDate;
  }

  const endDate = toFilterString(filters.end_date ?? filters.endDate);
  if (endDate) {
    result.endDate = endDate;
  }

  const invoiceStatuses =
    toFilterStringArray(
      filters.invoice_statuses ??
        filters.invoiceStatuses ??
        filters.statuses ??
        filters.status
    );
  if (invoiceStatuses && invoiceStatuses.length > 0) {
    result.invoiceStatuses = invoiceStatuses;
  }

  const clientIds = toFilterStringArray(filters.client_ids ?? filters.clientIds);
  if (clientIds && clientIds.length > 0) {
    result.clientIds = clientIds;
  }

  const invoiceIds = toFilterStringArray(filters.invoice_ids ?? filters.invoiceIds);
  if (invoiceIds && invoiceIds.length > 0) {
    result.invoiceIds = invoiceIds;
  }

  const clientSearch = toFilterString(filters.client_search ?? filters.clientSearch);
  if (clientSearch) {
    result.clientSearch = clientSearch;
  }

  const excludeSyncedRaw =
    typeof filters.exclude_synced_invoices === 'boolean'
      ? (filters.exclude_synced_invoices as boolean)
      : typeof filters.excludeSyncedInvoices === 'boolean'
        ? (filters.excludeSyncedInvoices as boolean)
        : undefined;
  if (excludeSyncedRaw !== undefined) {
    result.excludeSyncedInvoices = excludeSyncedRaw;
  }

  return result;
}

function toFilterString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function toFilterStringArray(value: unknown): string[] | undefined {
  if (!value) {
    return undefined;
  }

  if (Array.isArray(value)) {
    const normalized = value
      .map((entry) => (typeof entry === 'string' ? entry.trim() : String(entry ?? '').trim()))
      .filter((entry) => entry.length > 0);
    return normalized.length > 0 ? Array.from(new Set(normalized)) : undefined;
  }

  if (typeof value === 'string') {
    const segments = value
      .split(',')
      .map((segment) => segment.trim())
      .filter((segment) => segment.length > 0);
    return segments.length > 0 ? Array.from(new Set(segments)) : undefined;
  }

  return undefined;
}
