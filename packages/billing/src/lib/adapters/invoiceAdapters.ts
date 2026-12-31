import { isValidInvoiceTimeSnapshot, snapshotRate, combineTimeRates } from '../billing/invoiceTimeSnapshot';
import type { InvoiceTicketPresentationRow } from '@alga-psa/types';
// Import the source and target types with aliases for clarity
import type {
  InvoiceViewModel as DbInvoiceViewModel, // Source type from DB/interfaces
  IInvoiceCharge,
  IInvoiceChargeTimeEntrySnapshot
} from '@alga-psa/types';
import type {
  WasmInvoiceViewModel,
  WasmInvoiceLineItem,
  WasmInvoiceLineItemLocation,
  WasmInvoiceLocationGroup,
  WasmInvoiceTicketGroup,
  WasmInvoiceTimeEntry,
  DateValue,
} from '@alga-psa/types';
import { Temporal } from '@js-temporal/polyfill';
import { blockNoteToPlainText } from '@alga-psa/formatting/blocknoteUtils';
import { displayAddressField, displayCountry, formatPostalAddress, toISODate, toPlainDate } from '@alga-psa/core';
import { paymentMethodDisplayLabel } from '@alga-psa/shared/billingClients/paymentPreferences';
import { buildBundleComponents } from '../invoiceBundleComponents/components';
import { roundInvoiceQuantity } from '../invoiceQuantity';
// toPlainDate is likely not needed here as we format to string for Wasm

// Helper function to convert DateValue (Date or ISO string or Temporal) to ISO string for Wasm
function formatDateValueToString(date: DateValue | undefined | null): string {
  if (!date) return '';
  if (date instanceof Date) {
    return date.toISOString(); // Standard JS Date to ISO string
  }
  // Check for Temporal types (PlainDate, ZonedDateTime, etc.) which have toString()
  if (typeof date === 'object' && date !== null && 'calendarId' in date) { // A reasonable check for Temporal objects
      // Temporal objects usually have a suitable toString() method
      return date.toString();
  }
  // Otherwise, assume it's already a string or can be converted
  return String(date);
}

const toFiniteNumber = (value: unknown): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const looksLikeLegacyMajorUnitPayload = (params: {
  subtotal: number;
  tax: number;
  total: number;
  itemTotalsSum: number;
}): boolean => {
  if (params.total <= 0 || params.itemTotalsSum <= 0) {
    return false;
  }
  const hasExplicitSubtotals = Math.abs(params.subtotal) > 0 || Math.abs(params.tax) > 0;
  if (hasExplicitSubtotals) {
    return false;
  }
  return Math.abs(params.itemTotalsSum - params.total) <= 1;
};

const asTrimmedString = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

type RendererRecurringDetailPeriod = {
  servicePeriodStart?: string | null;
  servicePeriodEnd?: string | null;
  billingTiming?: 'arrears' | 'advance' | null;
};

const normalizeDateLikeValue = (value: unknown): string | null => {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const year = value.getUTCFullYear();
    const month = String(value.getUTCMonth() + 1).padStart(2, '0');
    const day = String(value.getUTCDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  return null;
};

/**
 * Service periods are calendar dates, not instants. Keep the date as written
 * (`2026-03-01T00:00:00+05:00` is March 1st, not the UTC day before it) and emit
 * a date-only `YYYY-MM-DD` so the renderer's date-only path never shifts a day.
 * Date objects carry their UTC calendar day, matching how the DB layer builds them.
 */
const normalizeServicePeriodDate = (value: unknown): string | null => {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : toISODate(toPlainDate(value));
  }
  const trimmed = normalizeDateLikeValue(value);
  if (!trimmed) {
    return null;
  }
  const dateOnlyMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})(?:$|[T\s])/);
  if (dateOnlyMatch) {
    try {
      return toISODate(toPlainDate(dateOnlyMatch[1]));
    } catch {
      return trimmed;
    }
  }
  return trimmed;
};

const normalizeRecurringDetailPeriods = (item: Record<string, unknown>): RendererRecurringDetailPeriod[] | undefined => {
  const candidate = item.recurringDetailPeriods ?? item.recurring_detail_periods;
  if (!Array.isArray(candidate) || candidate.length === 0) {
    return undefined;
  }

  return candidate
    .filter((detail): detail is Record<string, unknown> => !!detail && typeof detail === 'object')
    .map((detail) => ({
      servicePeriodStart:
        normalizeServicePeriodDate(detail.servicePeriodStart) ??
        normalizeServicePeriodDate(detail.service_period_start) ??
        null,
      servicePeriodEnd:
        normalizeServicePeriodDate(detail.servicePeriodEnd) ??
        normalizeServicePeriodDate(detail.service_period_end) ??
        null,
      billingTiming:
        detail.billingTiming === 'advance' || detail.billingTiming === 'arrears'
          ? detail.billingTiming
          : detail.billing_timing === 'advance' || detail.billing_timing === 'arrears'
            ? detail.billing_timing
            : null,
    }) satisfies RendererRecurringDetailPeriod)
    .sort((left, right) => {
      if (left.servicePeriodStart !== right.servicePeriodStart) {
        return String(left.servicePeriodStart ?? '').localeCompare(String(right.servicePeriodStart ?? ''));
      }
      return String(left.servicePeriodEnd ?? '').localeCompare(String(right.servicePeriodEnd ?? ''));
    });
};

const resolveTenantClientSnapshot = (source: Record<string, unknown>): WasmInvoiceViewModel['tenantClient'] => {
  const candidate =
    source.tenantClient ??
    source.tenant_client ??
    source.tenantClientInfo ??
    source.tenant_client_info ??
    null;

  if (!candidate || typeof candidate !== 'object') {
    return null;
  }

  const candidateRecord = candidate as Record<string, unknown>;
  const name = asTrimmedString(candidateRecord.name) || asTrimmedString(candidateRecord.client_name);
  const address = asTrimmedString(candidateRecord.address) || asTrimmedString(candidateRecord.location_address);
  const logoUrl = asTrimmedString(candidateRecord.logoUrl) || asTrimmedString(candidateRecord.logo_url) || null;

  if (name.length === 0 && address.length === 0 && !logoUrl) {
    return null;
  }

  return {
    name: name.length > 0 ? name : null,
    address: address.length > 0 ? address : null,
    logoUrl,
  };
};

// A NAMED month, so the reading language names and orders it; the country rule
// governs numeric dates, which this label is not. UTC stays pinned so the
// written period never shifts with the server timezone.
const recurringServicePeriodDateFormatter = (locale?: string): Intl.DateTimeFormat =>
  new Intl.DateTimeFormat(locale || 'en', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });

const parseRecurringServicePeriodDate = (value: unknown): Date | null => {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }

  const trimmed = normalizeDateLikeValue(value);
  if (!trimmed) {
    return null;
  }

  const dateOnlyMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|T)/);
  if (dateOnlyMatch) {
    const [, year, month, day] = dateOnlyMatch;
    return new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  }

  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

const buildRecurringServicePeriodLabel = (start: unknown, end: unknown, locale?: string): string | null => {
  const parsedStart = parseRecurringServicePeriodDate(start);
  const parsedEnd = parseRecurringServicePeriodDate(end);
  if (!parsedStart || !parsedEnd) {
    return null;
  }

  const formatter = recurringServicePeriodDateFormatter(locale);
  return `${formatter.format(parsedStart)} - ${formatter.format(parsedEnd)}`;
};

const resolveRecurringServicePeriodSummary = (source: Record<string, unknown>, locale?: string) => {
  const recurringServicePeriodStart =
    normalizeDateLikeValue(source.recurringServicePeriodStart) ||
    normalizeDateLikeValue(source.recurring_service_period_start) ||
    null;
  const recurringServicePeriodEnd =
    normalizeDateLikeValue(source.recurringServicePeriodEnd) ||
    normalizeDateLikeValue(source.recurring_service_period_end) ||
    null;

  return {
    recurringServicePeriodStart,
    recurringServicePeriodEnd,
    recurringServicePeriodLabel:
      recurringServicePeriodStart && recurringServicePeriodEnd
        ? buildRecurringServicePeriodLabel(recurringServicePeriodStart, recurringServicePeriodEnd, locale)
        : null,
  };
};

const isRecurringItem = (item: WasmInvoiceLineItem): boolean =>
  (item.recurringDetailPeriods?.length ?? 0) > 0 || !!item.billingTiming;

/**
 * The per-line "Service Period" cell text. Reuses the invoice-level label
 * builder (named month, reading-language locale, UTC-pinned) so both read the
 * same. One-time lines carry no recurring marker and stay null (blank cell).
 */
const buildLineServicePeriodLabel = (
  start: string | null,
  end: string | null,
  billingTiming: unknown,
  detailPeriods: RendererRecurringDetailPeriod[] | undefined,
  locale?: string
): string | null => {
  const isRecurring = (detailPeriods?.length ?? 0) > 0 || !!billingTiming;
  if (!isRecurring || !start || !end) {
    return null;
  }
  return buildRecurringServicePeriodLabel(start, end, locale);
};

export const buildLocationAddressBlock = (location: WasmInvoiceLineItemLocation | null): string | null => {
  if (!location) return null;
  const cityLine = formatPostalAddress([
    displayAddressField(location.city),
    displayAddressField(location.state_province),
    displayAddressField(location.postal_code),
  ]);
  const block = formatPostalAddress(
    [
      displayAddressField(location.address_line1),
      displayAddressField(location.address_line2),
      displayAddressField(location.address_line3),
      cityLine,
      displayCountry(location.country_name, location.country_code),
    ],
    { separator: '\n' },
  );
  return block || null;
};

const UNASSIGNED_LOCATION_GROUP_KEY = '__unassigned__';

/**
 * Pre-compute per-location groupings for the provided items. Preserves first-
 * seen order across items. Intended to be used after item-level `location_id`
 * / `location` have been resolved by `enrichInvoiceViewModelWithLocations`.
 */
export function buildInvoiceLocationGroups(items: WasmInvoiceLineItem[]): WasmInvoiceLocationGroup[] {
  const order: string[] = [];
  const grouped = new Map<string, WasmInvoiceLocationGroup>();

  for (const item of items) {
    const key = item.location_id ?? UNASSIGNED_LOCATION_GROUP_KEY;
    let entry = grouped.get(key);
    if (!entry) {
      entry = {
        location_id: key === UNASSIGNED_LOCATION_GROUP_KEY ? null : key,
        location: item.location ?? null,
        name: item.location?.location_name ?? null,
        address: buildLocationAddressBlock(item.location ?? null),
        items: [],
        subtotal: 0,
        tax: 0,
        total: 0,
      };
      grouped.set(key, entry);
      order.push(key);
    }
    entry.items.push(item);
  }

  for (const entry of grouped.values()) {
    entry.subtotal = entry.items.reduce((sum, item) => sum + toFiniteNumber(item.total), 0);
    entry.tax = entry.items.reduce((sum, item) => sum + toFiniteNumber(item.taxAmount), 0);
    entry.total = entry.subtotal + entry.tax;
  }

  return order.map((key) => grouped.get(key)!);
}

/**
 * Attach each item's resolved `location` and derive `groupsByLocation` /
 * `hasMultipleLocations`. The one definition of those fields, shared by issued
 * invoices and the contract simulator. Mutates and returns the view model.
 */
export function applyInvoiceLocations(
  viewModel: WasmInvoiceViewModel,
  locationsById: ReadonlyMap<string, WasmInvoiceLineItemLocation>,
): WasmInvoiceViewModel {
  const items = viewModel.items ?? [];
  const resolvedIds = new Set<string>();

  for (const item of items) {
    if (item.location_id && locationsById.has(item.location_id)) {
      item.location = locationsById.get(item.location_id) ?? null;
      resolvedIds.add(item.location_id);
    } else if (!item.location) {
      item.location = null;
    }
  }

  viewModel.groupsByLocation = buildInvoiceLocationGroups(items);
  viewModel.hasMultipleLocations = resolvedIds.size >= 2;

  return viewModel;
}

/** Round minutes to display hours (6dp, like invoice_charges.quantity; minutes stay authoritative). */
const minutesToHours = (minutes: number): number => Math.round((minutes / 60) * 1e6) / 1e6;

/**
 * Read-time description for a by-ticket row: plain text of the ticket description
 * (snapshots written before the write-time fix still hold BlockNote JSON), else
 * the ticket title, else an empty cell. Never JSON.
 */
const ticketRowDescription = (description: unknown, title: unknown): string =>
  blockNoteToPlainText(description) || blockNoteToPlainText(title);

/** Snapshot input for the billed-time collections: entry + owning charge id. */
export type InvoiceTimeCollectionSource = IInvoiceChargeTimeEntrySnapshot & {
  itemId?: string | null;
};

const AD_HOC_GROUP_LABEL = '';

/**
 * Build the renderer collections for ticket-level billed-time detail from
 * immutable generation-time snapshots. Pure and deterministic:
 * - integer minute / minor-unit sums only (no float money math);
 * - stable ordering (tickets by number, then title, then key; entries by
 *   date, then entry id);
 * - a group whose entries bill at more than one rate reports
 *   `hasMixedRates: true` with `rate: null` — never a fabricated blended rate;
 * - project-task time groups under the task name; time with no work item
 *   falls back to a single "Other billed time" group.
 *
 * Shared by the persisted-invoice read path and the recurring preview builder
 * so designer preview and generated PDF agree by construction.
 */
export function buildInvoiceTimeCollections(
  sources: InvoiceTimeCollectionSource[],
): { timeEntries: WasmInvoiceTimeEntry[]; ticketGroups: WasmInvoiceTicketGroup[] } {
  // Segment links of one overtime entry share id and date; order them
  // regular-then-overtime (then by item) so output never depends on input order.
  const segmentRank = (source: InvoiceTimeCollectionSource): number =>
    source.segment === 'regular' ? 0 : source.segment === 'overtime' ? 1 : 2;
  const timeEntries: WasmInvoiceTimeEntry[] = [...sources]
    .sort((left, right) =>
      segmentRank(left) - segmentRank(right) || String(left.itemId ?? '').localeCompare(String(right.itemId ?? ''))
    )
    .filter(isValidInvoiceTimeSnapshot)
    .map((source): WasmInvoiceTimeEntry => ({
      timePresentation: true,
      id: source.entryId,
      itemId: source.itemId ?? null,
      workItemType: source.workItemType ?? null,
      workItemId: source.workItemId ?? null,
      ticketNumber: source.ticketNumber ?? null,
      title: source.title ?? null,
      description: source.description == null ? null : (blockNoteToPlainText(source.description) || null),
      date: source.entryDate ?? null,
      billedMinutes: Math.round(toFiniteNumber(source.billedMinutes)),
      hours: minutesToHours(Math.round(toFiniteNumber(source.billedMinutes))),
      ...snapshotRate(source),
      rateDisplay: snapshotRate(source).rate,
      label: [source.ticketNumber, source.title].filter(Boolean).join(' — '),
      labelKey: !source.ticketNumber && !source.title ? `time.${source.workItemType === 'ticket' ? 'ticket' : source.workItemType === 'project_task' ? 'task' : 'other'}` : undefined,
      amount: Math.round(toFiniteNumber(source.netAmount)),
      serviceId: source.serviceId ?? null,
      serviceName: source.serviceName ?? null,
    }))
    .sort((left, right) => {
      if (left.date !== right.date) {
        return String(left.date ?? '').localeCompare(String(right.date ?? ''));
      }
      return left.id.localeCompare(right.id);
    });

  const groupKeyFor = (entry: WasmInvoiceTimeEntry): string => {
    if (entry.workItemType === 'ticket' && entry.workItemId) {
      return `ticket:${entry.workItemId}`;
    }
    if (entry.workItemType === 'project_task' && entry.workItemId) {
      return `task:${entry.workItemId}`;
    }
    return 'ad_hoc';
  };

  const grouped = new Map<string, WasmInvoiceTimeEntry[]>();
  for (const entry of timeEntries) {
    const key = groupKeyFor(entry);
    const existing = grouped.get(key) ?? [];
    existing.push(entry);
    grouped.set(key, existing);
  }

  const ticketGroups: WasmInvoiceTicketGroup[] = Array.from(grouped.entries())
    .map(([key, entries]): WasmInvoiceTicketGroup => {
      const first = entries[0];
      const isTicket = key.startsWith('ticket:');
      const isTask = key.startsWith('task:');
      const totalMinutes = entries.reduce((sum, entry) => sum + entry.billedMinutes, 0);
      const totalAmount = entries.reduce((sum, entry) => sum + entry.amount, 0);
      const { rateKind, rate } = combineTimeRates(entries);
      const hasMixedRates = rateKind === 'mixed';
      const dates = entries
        .map((entry) => entry.date)
        .filter((value): value is string => typeof value === 'string' && value.length > 0)
        .sort();

      const label = isTicket
        ? [first.ticketNumber, first.title].filter(Boolean).join(' — ') || AD_HOC_GROUP_LABEL
        : isTask
          ? first.title ?? AD_HOC_GROUP_LABEL
          : AD_HOC_GROUP_LABEL;

      return {
        timePresentation: true,
        key,
        workItemType: isTicket ? 'ticket' : isTask ? 'project_task' : 'ad_hoc',
        workItemId: isTicket || isTask ? first.workItemId : null,
        ticketNumber: isTicket ? first.ticketNumber : null,
        title: isTicket || isTask ? first.title : null,
        description: isTicket ? first.description : null, // already plain text (see timeEntries mapping)
        label,
        labelKey: !label ? `time.${isTicket ? 'ticket' : isTask ? 'task' : 'other'}` : undefined,
        rateKind,
        dateStart: dates[0] ?? null,
        dateEnd: dates[dates.length - 1] ?? null,
        totalMinutes,
        totalHours: minutesToHours(totalMinutes),
        totalAmount,
        hasMixedRates,
        rate,
        rateDisplay: rate,
        entryCount: entries.length,
        entries,
      };
    })
    .sort((left, right) => {
      // Tickets first (by ticket number), then project tasks (by title),
      // then the ad-hoc fallback group.
      const rank = (group: WasmInvoiceTicketGroup): number =>
        group.workItemType === 'ticket' ? 0 : group.workItemType === 'project_task' ? 1 : 2;
      if (rank(left) !== rank(right)) {
        return rank(left) - rank(right);
      }
      const leftSort = left.ticketNumber ?? left.title ?? '';
      const rightSort = right.ticketNumber ?? right.title ?? '';
      if (leftSort !== rightSort) {
        return leftSort.localeCompare(rightSort);
      }
      return left.key.localeCompare(right.key);
    });

  return { timeEntries, ticketGroups };
}

/**
 * Collect snapshot sources from invoice charges and, when any exist, set the
 * `timeEntries` / `ticketGroups` collections on the view model. Legacy
 * invoices (no snapshots) leave both fields untouched so existing layouts
 * render byte-identically.
 */
export function attachInvoiceTimeCollections(
  viewModel: WasmInvoiceViewModel,
  charges: Array<Pick<IInvoiceCharge, 'item_id' | 'time_entry_snapshots'> & Partial<IInvoiceCharge>>,
): WasmInvoiceViewModel {
  const sources: InvoiceTimeCollectionSource[] = charges.flatMap((charge) =>
    (charge.time_entry_snapshots ?? []).map((snapshot) => ({
      ...snapshot,
      itemId: charge.item_id ?? null,
    })),
  );

  const { timeEntries, ticketGroups } = buildInvoiceTimeCollections(sources);
  if (sources.length) {
    viewModel.timeEntries = timeEntries;
    viewModel.ticketGroups = ticketGroups;
  }
  attachTicketPresentation(viewModel, charges);
  return viewModel;
}

/**
 * Atomic replacement: frozen time-only origin + every unique owned link valid +
 * exact integer net coverage. A failed charge contributes no primary detail.
 * Conflicting entry ownership invalidates every involved charge. Canonical
 * rows (including signed and zero rows) retain their original relative order.
 */
function attachTicketPresentation(
  vm: WasmInvoiceViewModel,
  charges: Array<Pick<IInvoiceCharge, 'item_id' | 'time_entry_snapshots'> & Partial<IInvoiceCharge>>,
): void {
  const byId = new Map(charges.map((charge) => [charge.item_id, charge]));
  const conflicts = new Set<string>();
  const owners = new Map<string, Array<{ itemId: string; segment: string | null }>>();
  for (const charge of charges) {
    for (const link of charge.time_entry_links ?? []) {
      const prior = owners.get(link.entryId) ?? [];
      const segment = (link.snapshot as { segment?: unknown } | null)?.segment;
      prior.push({ itemId: charge.item_id, segment: typeof segment === 'string' ? segment : null });
      owners.set(link.entryId, prior);
    }
  }
  // An overtime entry is billed as two charges, each linking the entry with
  // its own segment snapshot (regular + overtime). Anything else claiming one
  // entry from several charges is a conflict.
  const isSegmentPair = (links: Array<{ segment: string | null }>): boolean =>
    links.length === 2 && new Set(links.map((link) => link.segment)).size === 2 && links.every((link) => link.segment !== null);
  for (const links of owners.values()) {
    if (links.length > 1 && !isSegmentPair(links)) links.forEach((link) => conflicts.add(link.itemId));
  }
  const isTime = (id: string): boolean => {
    const charge = byId.get(id);
    return charge?.billing_charge_type != null
      ? charge.billing_charge_type === 'time'
      : Boolean(charge?.time_entry_links?.length);
  };
  const eligible = new Set<string>();
  const sources: InvoiceTimeCollectionSource[] = [];
  const canonicalRow = (item: WasmInvoiceViewModel['items'][number]): InvoiceTicketPresentationRow => ({
    ...item, quantity: roundInvoiceQuantity(toFiniteNumber(item.quantity)),
    timePresentation: true, label: '', rate: isTime(item.id) ? null : item.unitPrice,
    ...(isTime(item.id) ? { rateKind: 'unknown' as const } : {}),
    rateDisplay: isTime(item.id) ? null : item.unitPrice, amount: item.total,
    contributions: [{ itemId: item.id, entryId: null, amount: item.total }],
  });
  for (const item of vm.items) {
    const charge = byId.get(item.id);
    const links = charge?.time_entry_links ?? [];
    if (!charge || charge.billing_charge_type !== 'time' || charge.is_discount || conflicts.has(item.id) || links.length === 0) continue;
    if (!links.every((link) => link.itemId === item.id && link.invoiceId === charge.invoice_id && link.tenant === charge.tenant && Boolean(link.entryId) && isValidInvoiceTimeSnapshot(link.snapshot))) continue;
    const snapshots = links.map((link) => ({ ...link.snapshot as import('@alga-psa/types').InvoiceTimeEntrySnapshot, entryId: link.entryId, itemId: item.id }));
    const amount = snapshots.reduce((sum, snapshot) => sum + snapshot.netAmount, 0);
    if (!Number.isSafeInteger(amount) || !Number.isSafeInteger(item.total) || amount !== item.total || amount !== Number(charge.net_amount)) continue;
    eligible.add(item.id);
    sources.push(...snapshots);
  }
  const groups = buildInvoiceTimeCollections(sources).ticketGroups;
  let rows: InvoiceTicketPresentationRow[] = [
    ...groups.map((group) => ({
      timePresentation: true as const, id: group.key, label: group.label, labelKey: group.labelKey,
      description: ticketRowDescription(group.description, group.title), quantity: roundInvoiceQuantity(group.totalHours),
      rate: group.rate, rateKind: group.rateKind, rateDisplay: group.rate,
      amount: group.totalAmount,
      contributions: group.entries.map((entry) => ({ itemId: entry.itemId!, entryId: entry.id, amount: entry.amount })),
    })),
    ...vm.items.filter((item) => !eligible.has(item.id)).map(canonicalRow),
  ];
  // A projection-wide ambiguity fails closed, without deduplicating money.
  if (new Set(vm.items.map((item) => item.id)).size !== vm.items.length ||
      rows.reduce((sum, row) => sum + row.amount, 0) !== vm.items.reduce((sum, item) => sum + item.total, 0)) {
    eligible.clear();
    rows = vm.items.map(canonicalRow);
  }
  const hasTime = vm.items.some((item) => isTime(item.id));
  const hasFallback = vm.items.some((item) => isTime(item.id) && !eligible.has(item.id));
  vm.ticketPresentationRows = rows;
  vm.ticketCoverageStatus = !hasTime ? 'none' : !hasFallback ? 'complete' : eligible.size ? 'partial' : 'unavailable';
  vm.ticketDetailNote = '';
}

/**
 * Derives `discountTotal` (positive magnitude of all `isDiscount` lines, minor units)
 * and `grossSubtotal` (`subtotal + discountTotal`) on the view model. `subtotal` is
 * left untouched (net, before tax), so `grossSubtotal - discountTotal === subtotal`
 * always holds. Idempotent, and safe on legacy payloads: with no `isDiscount` item the
 * result is `discountTotal = 0` and `grossSubtotal = subtotal`.
 */
export function applyInvoiceDiscountSummary(vm: WasmInvoiceViewModel): WasmInvoiceViewModel {
  const discountSum = (vm.items ?? []).reduce(
    (sum, item) => (item.isDiscount === true ? sum + toFiniteNumber(item.total) : sum),
    0
  );
  // `0 - 0` normalises -0 to 0.
  const discountTotal = 0 - discountSum;
  vm.discountTotal = discountTotal;
  vm.grossSubtotal = toFiniteNumber(vm.subtotal) + discountTotal;
  return vm;
}

/**
 * Enriches a WasmInvoiceViewModel with recurring/one-time grouped item
 * collections and their separate subtotals, tax, and totals.
 * Derives grouping from existing timing fields — no database migration needed.
 */
export function enrichWithGroupedItems(vm: WasmInvoiceViewModel): WasmInvoiceViewModel {
  applyInvoiceDiscountSummary(vm);
  if (!vm.ticketPresentationRows) attachTicketPresentation(vm, []);
  const recurringItems = vm.items.filter(isRecurringItem);
  const onetimeItems = vm.items.filter((item) => !isRecurringItem(item));

  const sumField = (items: WasmInvoiceLineItem[], field: 'total' | 'taxAmount') =>
    items.reduce((sum, item) => sum + toFiniteNumber(item[field]), 0);

  const recurringSubtotal = sumField(recurringItems, 'total');
  const onetimeSubtotal = sumField(onetimeItems, 'total');

  // Use per-item tax when available, otherwise split proportionally
  const hasPerItemTax = vm.items.some((item) => (item.taxAmount ?? 0) !== 0);
  let recurringTax: number;
  let onetimeTax: number;

  if (hasPerItemTax) {
    recurringTax = sumField(recurringItems, 'taxAmount');
    onetimeTax = sumField(onetimeItems, 'taxAmount');
  } else {
    const totalSubtotal = recurringSubtotal + onetimeSubtotal;
    recurringTax = totalSubtotal > 0 ? Math.round(vm.tax * (recurringSubtotal / totalSubtotal)) : 0;
    onetimeTax = vm.tax - recurringTax;
  }

  vm.recurringItems = recurringItems;
  vm.onetimeItems = onetimeItems;
  vm.recurringSubtotal = recurringSubtotal;
  vm.recurringTax = recurringTax;
  vm.recurringTotal = recurringSubtotal + recurringTax;
  vm.onetimeSubtotal = onetimeSubtotal;
  vm.onetimeTax = onetimeTax;
  vm.onetimeTotal = onetimeSubtotal + onetimeTax;

  return vm;
}

/**
 * Maps the detailed invoice data structure fetched from the database
 * (DbInvoiceViewModel from invoice.interfaces.ts) to the InvoiceViewModel
 * required by the invoice template renderer (WasmInvoiceViewModel).
 * @param dbData - The detailed invoice data from the database query.
 * @returns An InvoiceViewModel suitable for template rendering, or null if input is null.
 */
// Change input type to 'any' as the actual input structure seems to be WasmInvoiceViewModel based on logs
export function mapDbInvoiceToWasmViewModel(inputData: DbInvoiceViewModel | WasmInvoiceViewModel | any, locale?: string): WasmInvoiceViewModel | null {
  console.log('[mapDbInvoiceToWasmViewModel] Received Data:', JSON.stringify(inputData, null, 2));

  if (!inputData) {
    console.log('[mapDbInvoiceToWasmViewModel] Input data is null, returning null.');
    return null;
  }

  let viewModel: WasmInvoiceViewModel;

  try {
    // Check if the input data is in DbInvoiceViewModel format (from database)
    if (typeof inputData.invoice_number !== 'undefined' && typeof inputData.client !== 'undefined' && typeof inputData.invoice_charges !== 'undefined') {
      console.log('[mapDbInvoiceToWasmViewModel] Input data appears to be in DbInvoiceViewModel format. Mapping...');
      const dbData = inputData as DbInvoiceViewModel;
      const dbRecord = dbData as unknown as Record<string, unknown>;
      const rawSubtotal = toFiniteNumber((dbData as any).subtotal);
      const rawTax = toFiniteNumber((dbData as any).tax);
      const rawTotal = toFiniteNumber((dbData as any).total ?? (dbData as any).total_amount);
      const rawItemTotalsSum = (dbData.invoice_charges ?? []).reduce(
        (sum: number, item: IInvoiceCharge) => sum + toFiniteNumber(item.net_amount ?? item.total_price),
        0
      );
      const useLegacyMajorUnits = looksLikeLegacyMajorUnitPayload({
        subtotal: rawSubtotal,
        tax: rawTax,
        total: rawTotal,
        itemTotalsSum: rawItemTotalsSum,
      });
      const toMinorUnits = (value: unknown): number => {
        const numeric = toFiniteNumber(value);
        if (!useLegacyMajorUnits) {
          return Math.trunc(numeric);
        }
        // LEVERAGE: pattern currency-minor-units — local *100 parser assumes a 2-digit currency; should use core toMinorUnits keyed on the invoice currency (alga0002091 follow-up)
        return Math.round(numeric * 100);
      };

      // Rendering keeps the canonical recurring detail list when it exists, but it still
      // provides one compatibility summary range for templates that can only show one row.
      // Mixed timing stays explicit on the detail rows and is flattened to `null` at the
      // summary level rather than inventing one winning timing value.
      const normalizedItems = (dbData.invoice_charges ?? []).map((item: IInvoiceCharge) => {
        const normalizedDetailPeriods = normalizeRecurringDetailPeriods(item as unknown as Record<string, unknown>);
        const summaryStart =
          normalizeServicePeriodDate((item as any).servicePeriodStart) ??
          normalizeServicePeriodDate((item as any).service_period_start) ??
          normalizedDetailPeriods?.[0]?.servicePeriodStart ??
          null;
        const summaryEnd =
          normalizeServicePeriodDate((item as any).servicePeriodEnd) ??
          normalizeServicePeriodDate((item as any).service_period_end) ??
          normalizedDetailPeriods?.[normalizedDetailPeriods.length - 1]?.servicePeriodEnd ??
          null;
        const summaryBillingTiming =
          (item as any).billingTiming ??
          (item as any).billing_timing ??
          (() => {
            if (!normalizedDetailPeriods || normalizedDetailPeriods.length === 0) {
              return null;
            }
            const timings = [...new Set(normalizedDetailPeriods.map((detail) => detail.billingTiming).filter(Boolean))];
            return timings.length === 1 ? timings[0] ?? null : null;
          })();

        // Bundle rows keep qty 1 / rate = total; component rows ride alongside.
        // Prices are present only when the loader was asked for amounts, which
        // callers do only for templates that bind a component price.
        const rawAmounts = item.bundle_component_amounts ?? null;
        const bundle = buildBundleComponents(item.bundle_presentation ?? null, {
          includePricing: rawAmounts !== null,
          amounts: rawAmounts
            ? Object.fromEntries(
                Object.entries(rawAmounts).map(([detailId, amount]) => [
                  detailId,
                  {
                    allocated_amount: toMinorUnits(amount.allocated_amount),
                    rate: toMinorUnits(amount.rate),
                  },
                ]),
              )
            : null,
        });

        return {
          id: String(item.item_id ?? ''),
          unit_code: item.unit_code ?? null,
          unit_label: item.unit_label ?? null,
          description: String(item.description ?? ''),
          quantity: roundInvoiceQuantity(toFiniteNumber(item.quantity)),
          unitPrice: toMinorUnits(item.unit_price),
          total: toMinorUnits(item.net_amount ?? item.total_price),
          taxAmount: toMinorUnits(item.tax_amount),
          servicePeriodStart: summaryStart,
          servicePeriodEnd: summaryEnd,
          servicePeriodLabel: buildLineServicePeriodLabel(summaryStart, summaryEnd, summaryBillingTiming, normalizedDetailPeriods, locale),
          billingTiming: summaryBillingTiming,
          recurringDetailPeriods: normalizedDetailPeriods,
          ...((item as any).item_type === 'project'
            ? {
                category: (item as any).category ?? undefined,
                itemType: 'project' as const,
                projectPhaseName: (item as any).project_phase_name ?? null,
              }
            : {}),
          location_id: item.location_id ?? null,
          location: null,
          isDiscount: Boolean(item.is_discount),
          discountType: item.is_discount ? (item.discount_type ?? 'fixed') : null,
          adjustmentSourceKind: item.adjustment_source_kind ?? null,
          adjustmentScope: item.adjustment_scope ?? null,
          adjustmentReason: item.adjustment_reason ?? null,
          manualLineMetadata: item.manual_line_metadata ?? null,
          ...(bundle
            ? { subtitle: bundle.subtitle, hasComponents: bundle.hasComponents, components: bundle.components }
            : {}),
        };
      });
      const computedSubtotal = normalizedItems.reduce((sum, item) => sum + item.total, 0);
      const subtotal = toMinorUnits(rawSubtotal);
      const tax = toMinorUnits(rawTax);
      const total = toMinorUnits(rawTotal);
      const recurringServicePeriodSummary = resolveRecurringServicePeriodSummary(dbRecord, locale);

      viewModel = {
        invoiceNumber: String(dbData.invoice_number ?? 'N/A'),
        issueDate: formatDateValueToString(dbData.invoice_date),
        dueDate: formatDateValueToString(dbData.due_date),
        customer: {
          name: String(dbData.client?.name ?? 'N/A'),
          address: String(dbData.client?.address ?? 'N/A'),
        },
        poNumber: (dbData as any).po_number ?? null,
        paymentMethod: paymentMethodDisplayLabel((dbData as any).payment_method),
        ...((dbData as any).project_name
          ? {
              projectName: String((dbData as any).project_name),
              projectNumber: (dbData as any).project_number
                ? String((dbData as any).project_number)
                : null,
            }
          : {}),
        recurringServicePeriodStart: recurringServicePeriodSummary.recurringServicePeriodStart,
        recurringServicePeriodEnd: recurringServicePeriodSummary.recurringServicePeriodEnd,
        recurringServicePeriodLabel: recurringServicePeriodSummary.recurringServicePeriodLabel,
        tenantClient: resolveTenantClientSnapshot(dbRecord),
        items: normalizedItems,
        subtotal: subtotal !== 0 ? subtotal : computedSubtotal,
        tax,
        total: total !== 0 ? total : (subtotal !== 0 ? subtotal : computedSubtotal) + tax,
        taxSource: dbData.tax_source || 'internal',
        currencyCode: (dbData as any).currency_code || (dbData as any).currencyCode || 'USD',
      };

      // Ticket-level billed-time collections from the immutable generation
      // snapshot. Invoices without snapshot data leave both fields absent.
      attachInvoiceTimeCollections(viewModel, dbData.invoice_charges ?? []);
    }
    // Check if the input data is already in WasmInvoiceViewModel format
    else if (typeof inputData.invoiceNumber !== 'undefined' && typeof inputData.customer !== 'undefined' && typeof inputData.items !== 'undefined') {
        console.log('[mapDbInvoiceToWasmViewModel] Input data appears to be in WasmInvoiceViewModel format. Using directly...');
        viewModel = inputData as WasmInvoiceViewModel;
        const wasmRecord = viewModel as unknown as Record<string, unknown>;
        // Ensure numeric types are correct in case they were strings
        viewModel.items = (viewModel.items ?? []).map(item => ({
            ...item,
            quantity: roundInvoiceQuantity(toFiniteNumber(item.quantity)),
            unitPrice: Number(item.unitPrice ?? 0),
            total: Number(item.total ?? 0),
            ...(item.servicePeriodLabel === undefined
              ? (() => {
                  const record = item as unknown as Record<string, unknown>;
                  const detailPeriods = normalizeRecurringDetailPeriods(record);
                  const start = normalizeServicePeriodDate(item.servicePeriodStart) ?? detailPeriods?.[0]?.servicePeriodStart ?? null;
                  const end = normalizeServicePeriodDate(item.servicePeriodEnd) ?? detailPeriods?.[detailPeriods.length - 1]?.servicePeriodEnd ?? null;
                  return {
                    servicePeriodStart: start,
                    servicePeriodEnd: end,
                    servicePeriodLabel: buildLineServicePeriodLabel(start, end, item.billingTiming, detailPeriods, locale),
                  };
                })()
              : {}),
        }));
        viewModel.subtotal = Number(viewModel.subtotal ?? 0);
        viewModel.tax = Number(viewModel.tax ?? 0);
        viewModel.total = Number(viewModel.total ?? 0);
        const recurringServicePeriodSummary = resolveRecurringServicePeriodSummary(wasmRecord, locale);
        viewModel.recurringServicePeriodStart = recurringServicePeriodSummary.recurringServicePeriodStart;
        viewModel.recurringServicePeriodEnd = recurringServicePeriodSummary.recurringServicePeriodEnd;
        viewModel.recurringServicePeriodLabel = recurringServicePeriodSummary.recurringServicePeriodLabel;
        viewModel.tenantClient = resolveTenantClientSnapshot(wasmRecord);

    } else {
        console.error('[mapDbInvoiceToWasmViewModel] Input data format is unknown. Missing essential properties for both DbInvoiceViewModel and WasmInvoiceViewModel.');
        console.error('[mapDbInvoiceToWasmViewModel] Original Data causing error:', JSON.stringify(inputData, null, 2));
        return null; // Return null if format is unknown
    }


    enrichWithGroupedItems(viewModel);
    console.log('[mapDbInvoiceToWasmViewModel] Mapped ViewModel:', JSON.stringify(viewModel, null, 2));
    return viewModel;

  } catch (error) {
      console.error('[mapDbInvoiceToWasmViewModel] Error during mapping:', error);
      console.error('[mapDbInvoiceToWasmViewModel] Original Data causing error:', JSON.stringify(inputData, null, 2));
      return null; // Return null on error
  }
}

// --- The deprecated mapDbInvoiceToViewModel function below this line is now removed ---
