import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { tryNormalizeDateOnly } from '@alga-psa/types';
import type { IClientContract } from '@alga-psa/types';
import { v4 as uuidv4 } from 'uuid';
import type { ClientContractAssignmentCreateInput } from './types';
import { assertBoardScopedTicketStatusSelection } from '../lib/boardScopedTicketStatusValidation';
import { deriveClientContractStatus } from './clientContractStatus';
import { getTenantLocalToday } from './tenantLocalDate';
import { lockTenantBilling } from './billingMutationLock';

export type ClientContractErrorCode = 'NOT_FOUND' | 'CONFLICT' | 'INVALID';

/**
 * Domain failure raised by the client-contract assignment engine. Callers (UI actions, REST API)
 * map `code` to their own error surface instead of matching on message text.
 */
export class ClientContractError extends Error {
  readonly code: ClientContractErrorCode;

  constructor(code: ClientContractErrorCode, message: string) {
    super(message);
    this.name = 'ClientContractError';
    this.code = code;
  }
}

/** Generic field updates cannot perform the transactional renewal handoff. */
export class RenewalAssignmentActivationRequiredError extends ClientContractError {
  constructor() {
    super('CONFLICT', 'Use Set to Active on the renewal draft assignment.');
    this.name = 'RenewalAssignmentActivationRequiredError';
  }
}

type RenewalMode = NonNullable<IClientContract['renewal_mode']>;

const DEFAULT_RENEWAL_MODE: RenewalMode = 'manual';
const DEFAULT_NOTICE_PERIOD_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MAX_ABSOLUTE_DAYS_UNTIL_DUE = 36500;

const normalizeRenewalMode = (value: unknown): RenewalMode | undefined => {
  return value === 'none' || value === 'manual' || value === 'auto' ? value : undefined;
};

const normalizeNonNegativeInteger = (value: unknown): number | undefined => {
  if (value === null || value === undefined) return undefined;
  const numeric = typeof value === 'string' ? Number(value) : value;
  if (typeof numeric !== 'number' || !Number.isFinite(numeric)) return undefined;
  return Math.max(0, Math.trunc(numeric));
};

const normalizePositiveInteger = (value: unknown): number | undefined => {
  const normalized = normalizeNonNegativeInteger(value);
  return normalized !== undefined && normalized > 0 ? normalized : undefined;
};

const normalizeDateOnly = (value: unknown): string | undefined => {
  if (value === null || value === undefined) return undefined;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return undefined;
    // client_contracts.start_date / end_date are pg DATE columns and pg has no DATE (1082)
    // parser, so the driver yields a Date at *server-local* midnight. Local getters reverse
    // that; toISOString() would read the UTC day and be a day early east of UTC.
    // LEVERAGE: friction pg-date-parsing — DATE columns arrive as local-midnight Dates, so every reader
    // re-derives the calendar date by hand (same site: formatDbDate in TimeSheetService). A global 1082
    // parser returning strings would remove this; the string branch below already handles that shape.
    const year = String(value.getFullYear()).padStart(4, '0');
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  if (typeof value !== 'string') return undefined;

  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  if (trimmed.includes('T')) {
    return trimmed.slice(0, 10);
  }
  return undefined;
};

const findMixedCurrencyActiveAssignment = async (
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  params: {
    clientId: string;
    targetCurrencyCode?: string | null;
  }
): Promise<{ currency_code: string; contract_name: string | null } | null> => {
  const targetCurrencyCode =
    typeof params.targetCurrencyCode === 'string' && params.targetCurrencyCode.trim().length > 0
      ? params.targetCurrencyCode.trim()
      : null;
  if (!targetCurrencyCode) return null;

  const db = tenantDb(knexOrTrx, tenant);
  const query = db.table('client_contracts as cc');
  db.tenantJoin(query, 'contracts as c', 'cc.contract_id', 'c.contract_id');
  const rows = await query
    .where({
      'cc.client_id': params.clientId,
      'cc.is_active': true,
      'c.is_active': true,
    })
    .whereNot('c.currency_code', targetCurrencyCode)
    .select({
      start_date: 'cc.start_date',
      end_date: 'cc.end_date',
      currency_code: 'c.currency_code',
      contract_name: 'c.contract_name',
      contract_status: 'c.status',
    });

  const today = await getTenantLocalToday(knexOrTrx, tenant);

  const activeRow = rows.find((row: {
    start_date: string | null;
    end_date: string | null;
    currency_code?: string | null;
    contract_status?: string | null;
  }) => {
    const status = deriveClientContractStatus({
      isActive: true,
      startDate: row.start_date,
      endDate: row.end_date,
      now: today,
    });
    // 'scheduled' is live here: a confirmed future-start contract will bill, so it conflicts.
    // Draft headers keep the previous behaviour (a future-start draft never conflicted).
    return status === 'active' || (status === 'scheduled' && row.contract_status !== 'draft');
  });
  if (!activeRow || typeof activeRow.currency_code !== 'string' || activeRow.currency_code.trim().length === 0) {
    return null;
  }

  return {
    currency_code: activeRow.currency_code,
    contract_name: typeof activeRow.contract_name === 'string' ? activeRow.contract_name : null,
  };
};

const subtractDaysFromDateOnly = (dateOnly: string, days: number): string | undefined => {
  if (!Number.isInteger(days) || days < 0) return undefined;
  const parsed = new Date(`${dateOnly}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return new Date(parsed.getTime() - days * MS_PER_DAY).toISOString().slice(0, 10);
};

const createClampedUtcDate = (year: number, monthIndex: number, dayOfMonth: number): Date => {
  const lastDayOfMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  const clampedDay = Math.min(dayOfMonth, lastDayOfMonth);
  return new Date(Date.UTC(year, monthIndex, clampedDay));
};

const addDaysToDateOnly = (dateOnly: string, days: number): string | undefined => {
  const parsed = new Date(`${dateOnly}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return new Date(parsed.getTime() + days * MS_PER_DAY).toISOString().slice(0, 10);
};

/** The calendar day after `dateOnly` (the day a renewal term opens). */
export const nextDayDateOnly = (dateOnly: string): string | undefined => {
  const normalized = normalizeDateOnly(dateOnly);
  return normalized ? addDaysToDateOnly(normalized, 1) : undefined;
};

const addMonthsToDateOnly = (dateOnly: string, months: number): string | undefined => {
  const parsed = new Date(`${dateOnly}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return createClampedUtcDate(
    parsed.getUTCFullYear(),
    parsed.getUTCMonth() + months,
    parsed.getUTCDate()
  ).toISOString().slice(0, 10);
};

/**
 * How long a term ran, as whole months when its dates are an exact month multiple
 * (1 Jan–31 Dec = 12 months) and otherwise only as a day count: 31 Jan–28 Feb is NOT a
 * month here, because 31 Jan + 1 month clamps to 28 Feb rather than to 1 Mar, so it
 * repeats as its 29-day length. The fallback term length when a contract carries no
 * `renewal_term_months`.
 *
 * A term authored as "the same day next year" (2 Jan 2026 – 2 Jan 2027) is 367 days and
 * no whole number of months, so it repeats as 367 days and its end date walks forward a
 * day each renewal. A contract that must renew on calendar months sets
 * `renewal_term_months`, which always wins over this fallback.
 */
export const computeTermLength = (params: {
  startDate: string;
  endDate: string;
}): { months: number | null; days: number } | undefined => {
  const startDate = normalizeDateOnly(params.startDate);
  const endDate = normalizeDateOnly(params.endDate);
  if (!startDate || !endDate) return undefined;

  const start = new Date(`${startDate}T00:00:00.000Z`);
  const end = new Date(`${endDate}T00:00:00.000Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end.getTime() < start.getTime()) {
    return undefined;
  }

  const days = Math.round((end.getTime() - start.getTime()) / MS_PER_DAY) + 1;
  // A term [start, end] is N months long when start + N months is the day after end.
  const exclusiveEnd = addDaysToDateOnly(endDate, 1);
  if (!exclusiveEnd) return { months: null, days };
  const exclusive = new Date(`${exclusiveEnd}T00:00:00.000Z`);
  const months =
    (exclusive.getUTCFullYear() - start.getUTCFullYear()) * 12 +
    (exclusive.getUTCMonth() - start.getUTCMonth());
  if (months > 0 && addMonthsToDateOnly(startDate, months) === exclusiveEnd) {
    return { months, days };
  }
  return { months: null, days };
};

/**
 * The successor term of a fixed-term assignment, used identically by the renewal draft
 * and by the auto-renew extension pass so a draft and an extension can never disagree:
 * the new term starts the day after the old one ends and runs `renewal_term_months`,
 * falling back to the length of the expiring term. The end date is
 * (start + N months) − 1 day with clamped month addition, so a term ending 28 Feb
 * renews to 31 Mar, not 28 Mar.
 */
export const computeRenewalTermEndDate = (params: {
  /** The expiring term's dates. Start is the CURRENT term's start (see
   * {@link resolveCurrentTermStartDate}), not the assignment's. */
  currentStartDate: string;
  currentEndDate: string;
  /** `client_contracts.renewal_term_months`; null/undefined falls back to the term length. */
  renewalTermMonths?: number | null;
  /**
   * Earliest day the successor may open. A term that already lapsed would otherwise
   * produce a successor starting the day after an end date months in the past, and
   * activating that would back-bill the whole gap; with this set the term of the same
   * length opens on this day instead.
   */
  openOnOrAfter?: string | null;
}): { startDate: string; endDate: string; termMonths: number | null } | undefined => {
  const currentEndDate = normalizeDateOnly(params.currentEndDate);
  const currentStartDate = normalizeDateOnly(params.currentStartDate);
  if (!currentEndDate || !currentStartDate) return undefined;

  const dayAfterCurrentTerm = addDaysToDateOnly(currentEndDate, 1);
  if (!dayAfterCurrentTerm) return undefined;
  const openOnOrAfter = normalizeDateOnly(params.openOnOrAfter);
  const startDate =
    openOnOrAfter && openOnOrAfter > dayAfterCurrentTerm ? openOnOrAfter : dayAfterCurrentTerm;

  const termLength = computeTermLength({ startDate: currentStartDate, endDate: currentEndDate });
  const requestedMonths = normalizePositiveInteger(params.renewalTermMonths);
  const termMonths = requestedMonths ?? termLength?.months ?? null;

  if (termMonths !== null) {
    const afterTerm = addMonthsToDateOnly(startDate, termMonths);
    const endDate = afterTerm ? addDaysToDateOnly(afterTerm, -1) : undefined;
    if (!endDate) return undefined;
    return { startDate, endDate, termMonths };
  }

  // No month figure anywhere: repeat the expiring term's day length.
  const days = termLength?.days;
  if (!days) return undefined;
  const endDate = addDaysToDateOnly(startDate, days - 1);
  if (!endDate) return undefined;
  return { startDate, endDate, termMonths: null };
};

/**
 * Walking forward from `startDate` in whole terms of the length `candidate -> endDate` runs,
 * does the walk land exactly on `candidate`?
 *
 * This is what makes a stored `renewal_cycle_start` trustworthy without a new column: an
 * extension always rolls the term by exactly one term length (new start = old end + 1 day,
 * new end = new start + the same length − 1 day), so every boundary it writes lies on the
 * lattice of term boundaries measured from the assignment's own start — including the
 * end-of-month cases, because the walk applies the same clamped month addition in the same
 * steps. A value that is NOT on that lattice was written by something else (an evergreen
 * anniversary left behind when an end date was added, a start date later moved) and is not
 * the current term's first day.
 */
const TERM_BOUNDARY_WALK_LIMIT = 600;
const isRolledTermBoundary = (params: {
  startDate: string;
  endDate: string;
  candidate: string;
}): boolean => {
  const term = computeTermLength({ startDate: params.candidate, endDate: params.endDate });
  if (!term) return false;
  let cursor = params.startDate;
  for (let step = 0; step < TERM_BOUNDARY_WALK_LIMIT; step += 1) {
    const next = term.months !== null
      ? addMonthsToDateOnly(cursor, term.months)
      : addDaysToDateOnly(cursor, term.days);
    if (!next || next <= cursor) return false;
    if (next === params.candidate) return true;
    if (next > params.candidate) return false;
    cursor = next;
  }
  return false;
};

/**
 * First day of the term that is ending — the figure every renewal term length is measured
 * from, so one renewal never doubles the next.
 *
 * `start_date` is the first day of the assignment, not of its current term: the auto-renew
 * extension pass moves `end_date` and leaves `start_date` alone, so after one renewal
 * `start_date -> end_date` spans two terms and a 12-month contract would renew for 24
 * months, then 48. The pass therefore records the rolled term's first day in
 * `renewal_cycle_start` and every reader measures from here instead.
 *
 * `renewal_cycle_start` has three writers, and only one of them means "this term began
 * here": the extension pass (above), the renewal queue's maintenance loop, which re-derives
 * it (`start_date` for a fixed-term row before this pass existed, the evergreen cycle start
 * for a row with no end date), and the 2026-02-21 backfill, which set it to `start_date`.
 * So a value can predate this feature — an evergreen anniversary that stayed behind when an
 * end date was added, or a start date later moved — and trusting it blindly would renew such
 * a row for a shorter term than its contract. A stored value is therefore used only when it
 * is a term boundary of this assignment ({@link isRolledTermBoundary}): strictly after the
 * start date, inside a fixed term, and exactly one or more whole terms along from the start.
 * Everything else measures from `start_date`, which is where an un-extended term begins, so
 * nothing has to be backfilled or rewritten.
 */
export const resolveCurrentTermStartDate = (row: {
  start_date?: unknown;
  end_date?: unknown;
  renewal_cycle_start?: unknown;
}): string | undefined => {
  const startDate = normalizeDateOnly(row.start_date);
  const endDate = normalizeDateOnly(row.end_date);
  const rolledCycleStart = normalizeDateOnly(row.renewal_cycle_start);
  if (!startDate) return rolledCycleStart;
  if (
    rolledCycleStart &&
    endDate &&
    rolledCycleStart > startDate &&
    rolledCycleStart <= endDate &&
    isRolledTermBoundary({ startDate, endDate, candidate: rolledCycleStart })
  ) {
    return rolledCycleStart;
  }
  return startDate;
};

export const computeNextEvergreenReviewAnchorDate = (params: {
  startDate: string;
  now?: string | Date;
}): string | undefined => {
  const normalizedStartDate = normalizeDateOnly(params.startDate);
  if (!normalizedStartDate) return undefined;

  const start = new Date(`${normalizedStartDate}T00:00:00.000Z`);
  if (Number.isNaN(start.getTime())) return undefined;

  const normalizedNow = normalizeDateOnly(params.now instanceof Date ? params.now.toISOString() : params.now);
  const nowBase = normalizedNow
    ? new Date(`${normalizedNow}T00:00:00.000Z`)
    : new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z');
  if (Number.isNaN(nowBase.getTime())) return undefined;

  const month = start.getUTCMonth();
  const day = start.getUTCDate();
  const thisYearCandidate = createClampedUtcDate(nowBase.getUTCFullYear(), month, day);
  const nextAnchor =
    thisYearCandidate.getTime() >= nowBase.getTime()
      ? thisYearCandidate
      : createClampedUtcDate(nowBase.getUTCFullYear() + 1, month, day);

  return nextAnchor.toISOString().slice(0, 10);
};

export const computeEvergreenDecisionDueDate = (params: {
  startDate: string;
  noticePeriodDays: number;
  now?: string | Date;
}): string | undefined => {
  const anchorDate = computeNextEvergreenReviewAnchorDate({
    startDate: params.startDate,
    now: params.now,
  });
  if (!anchorDate) return undefined;

  const normalizedNoticePeriodDays = normalizeNonNegativeInteger(params.noticePeriodDays);
  if (normalizedNoticePeriodDays === undefined) return undefined;

  return subtractDaysFromDateOnly(anchorDate, normalizedNoticePeriodDays);
};

export const computeEvergreenCycleBounds = (params: {
  startDate: string;
  now?: string | Date;
}): { cycleStart: string; cycleEnd: string } | undefined => {
  const normalizedStartDate = normalizeDateOnly(params.startDate);
  if (!normalizedStartDate) return undefined;

  const start = new Date(`${normalizedStartDate}T00:00:00.000Z`);
  if (Number.isNaN(start.getTime())) return undefined;

  const anchorDate = computeNextEvergreenReviewAnchorDate({
    startDate: normalizedStartDate,
    now: params.now,
  });
  if (!anchorDate) return undefined;

  const anchor = new Date(`${anchorDate}T00:00:00.000Z`);
  if (Number.isNaN(anchor.getTime())) return undefined;

  const previousAnchor = createClampedUtcDate(
    anchor.getUTCFullYear() - 1,
    start.getUTCMonth(),
    start.getUTCDate()
  );
  const cycleStartDate = previousAnchor.getTime() < start.getTime() ? start : previousAnchor;

  return {
    cycleStart: cycleStartDate.toISOString().slice(0, 10),
    cycleEnd: anchorDate,
  };
};

export const computeDaysUntilDate = (params: {
  targetDate: string;
  now?: string | Date;
}): number | undefined => {
  const normalizedTargetDate = normalizeDateOnly(params.targetDate);
  if (!normalizedTargetDate) return undefined;

  const target = new Date(`${normalizedTargetDate}T00:00:00.000Z`);
  if (Number.isNaN(target.getTime())) return undefined;

  const normalizedNow = normalizeDateOnly(params.now instanceof Date ? params.now.toISOString() : params.now);
  const nowBase = normalizedNow
    ? new Date(`${normalizedNow}T00:00:00.000Z`)
    : new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z');
  if (Number.isNaN(nowBase.getTime())) return undefined;

  const rawDaysUntilDue = Math.round((target.getTime() - nowBase.getTime()) / MS_PER_DAY);
  if (!Number.isFinite(rawDaysUntilDue)) return undefined;

  return Math.max(
    -MAX_ABSOLUTE_DAYS_UNTIL_DUE,
    Math.min(MAX_ABSOLUTE_DAYS_UNTIL_DUE, rawDaysUntilDue)
  );
};

const RENEWAL_DEFAULT_SELECTIONS = [
  'dbs.default_renewal_mode as tenant_default_renewal_mode',
  'dbs.default_notice_period_days as tenant_default_notice_period_days',
];

const withRenewalDefaultsJoin = (
  db: ReturnType<typeof tenantDb>,
  query: Knex.QueryBuilder
): Knex.QueryBuilder => {
  db.tenantJoin(query, 'default_billing_settings as dbs', 'cc.tenant', 'dbs.tenant', { type: 'left' });
  return query;
};

export const normalizeClientContract = (
  row: any,
  options: { today?: string } = {}
): IClientContract => {
  if (!row) return row;

  const normalized = { ...row } as Record<string, unknown>;

  if (normalized.contract_billing_frequency !== undefined && normalized.billing_frequency === undefined) {
    normalized.billing_frequency = normalized.contract_billing_frequency;
  }

  const renewalMode = normalizeRenewalMode(normalized.renewal_mode);
  const noticePeriodDays = normalizeNonNegativeInteger(normalized.notice_period_days);
  const renewalTermMonths = normalizePositiveInteger(normalized.renewal_term_months);
  const useTenantDefaults =
    typeof normalized.use_tenant_renewal_defaults === 'boolean'
      ? normalized.use_tenant_renewal_defaults
      : true;

  const tenantDefaultRenewalMode =
    normalizeRenewalMode(normalized.tenant_default_renewal_mode) ?? DEFAULT_RENEWAL_MODE;
  const tenantDefaultNoticePeriodDays =
    normalizeNonNegativeInteger(normalized.tenant_default_notice_period_days) ?? DEFAULT_NOTICE_PERIOD_DAYS;

  normalized.renewal_mode = renewalMode;
  normalized.notice_period_days = noticePeriodDays;
  normalized.renewal_term_months = renewalTermMonths;
  normalized.use_tenant_renewal_defaults = useTenantDefaults;
  normalized.effective_renewal_mode = useTenantDefaults
    ? tenantDefaultRenewalMode
    : renewalMode ?? tenantDefaultRenewalMode;
  normalized.effective_notice_period_days = useTenantDefaults
    ? tenantDefaultNoticePeriodDays
    : noticePeriodDays ?? tenantDefaultNoticePeriodDays;

  const normalizedEndDate = normalizeDateOnly(normalized.end_date);
  const normalizedStartDate = normalizeDateOnly(normalized.start_date);
  // Read from the raw row: `renewal_cycle_start` is re-derived below, and the renewal term
  // length has to be measured from the current term, not from the whole assignment.
  normalized.current_term_start_date = resolveCurrentTermStartDate(row);
  // start_date / end_date are DATE columns: pg returns them as a Date at server-local midnight,
  // and normalizeDateOnly reads that Date with local getters to emit YYYY-MM-DD, so every
  // consumer sees one representation whatever the server time zone.
  if (normalizedStartDate !== undefined) normalized.start_date = normalizedStartDate;
  if (normalizedEndDate !== undefined || normalized.end_date === null) {
    normalized.end_date = normalizedEndDate ?? null;
  }
  const effectiveNoticePeriodDays = normalizeNonNegativeInteger(normalized.effective_notice_period_days);
  const effectiveRenewalMode = normalizeRenewalMode(normalized.effective_renewal_mode);
  const isInactiveAssignment = normalized.is_active !== true;
  const shouldSkipForLifecycleState = isInactiveAssignment;
  normalized.evergreen_review_anchor_date =
    !shouldSkipForLifecycleState && !normalizedEndDate && normalizedStartDate
      ? computeNextEvergreenReviewAnchorDate({ startDate: normalizedStartDate, now: options.today })
      : undefined;
  const shouldSkipDecisionDueDate =
    shouldSkipForLifecycleState || (effectiveRenewalMode === 'none' && !normalized.evergreen_review_anchor_date);
  normalized.decision_due_date =
    shouldSkipDecisionDueDate
      ? undefined
      : normalizedEndDate && effectiveNoticePeriodDays !== undefined
      ? subtractDaysFromDateOnly(normalizedEndDate, effectiveNoticePeriodDays)
      : !normalizedEndDate && normalizedStartDate && effectiveNoticePeriodDays !== undefined
        ? computeEvergreenDecisionDueDate({
            startDate: normalizedStartDate,
            noticePeriodDays: effectiveNoticePeriodDays,
            now: options.today,
          })
      : undefined;
  if (normalizedEndDate && normalizedStartDate) {
    normalized.renewal_cycle_start = normalizedStartDate;
    normalized.renewal_cycle_end = normalizedEndDate;
  } else if (!normalizedEndDate && normalizedStartDate && normalized.evergreen_review_anchor_date) {
    const evergreenCycleBounds = computeEvergreenCycleBounds({ startDate: normalizedStartDate, now: options.today });
    normalized.renewal_cycle_start = evergreenCycleBounds?.cycleStart;
    normalized.renewal_cycle_end = evergreenCycleBounds?.cycleEnd;
  } else {
    normalized.renewal_cycle_start = undefined;
    normalized.renewal_cycle_end = undefined;
  }
  normalized.renewal_cycle_key = normalized.decision_due_date
    ? normalizedEndDate
      ? normalized.renewal_cycle_end
        ? `fixed-term:${normalized.renewal_cycle_end as string}`
        : undefined
      : normalized.renewal_cycle_end
        ? `evergreen:${normalized.renewal_cycle_end as string}`
        : undefined
    : undefined;
  normalized.days_until_due = normalized.decision_due_date
    ? computeDaysUntilDate({ targetDate: normalized.decision_due_date as string, now: options.today })
    : undefined;
  normalized.assignment_status = deriveClientContractStatus({
    isActive: normalized.is_active === true,
    startDate: normalizedStartDate ?? null,
    endDate: normalizedEndDate ?? null,
    contractStatus: typeof normalized.contract_status === 'string'
      ? normalized.contract_status
      : undefined,
    now: options.today,
  });

  delete normalized.tenant_default_renewal_mode;
  delete normalized.tenant_default_notice_period_days;

  return normalized as unknown as IClientContract;
};

export const dedupeClientContractsByRenewalCycle = (
  rows: IClientContract[]
): IClientContract[] => {
  const deduped = new Map<string, IClientContract>();

  for (const row of rows) {
    const cycleKey = row.renewal_cycle_key;
    if (!cycleKey) {
      deduped.set(`${row.tenant}:${row.client_contract_id}`, row);
      continue;
    }

    const dedupeKey = `${row.tenant}:${row.client_contract_id}:${cycleKey}`;
    if (!deduped.has(dedupeKey)) {
      deduped.set(dedupeKey, row);
    }
  }

  return [...deduped.values()];
};

export async function getClientContracts(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  clientId: string
): Promise<IClientContract[]> {
  const db = tenantDb(knexOrTrx, tenant);
  const baseQuery = db.table('client_contracts as cc')
    .where({ 'cc.client_id': clientId, 'cc.is_active': true })
    .orderBy('cc.start_date', 'desc');
  db.tenantJoin(baseQuery, 'contracts as c', 'cc.contract_id', 'c.contract_id', { type: 'left' });

  const rows = await withRenewalDefaultsJoin(db, baseQuery).select([
    'cc.*',
    'c.billing_frequency as contract_billing_frequency',
    'c.status as contract_status',
    ...RENEWAL_DEFAULT_SELECTIONS,
  ]);

  const today = await getTenantLocalToday(knexOrTrx, tenant);
  return dedupeClientContractsByRenewalCycle(rows.map((row: any) => normalizeClientContract(row, { today })));
}

/**
 * Currency a new contract for `clientId` is billed in: the client's configured
 * default, then the tenant default (default_billing_settings), then 'USD' as the
 * last-resort default the contract record has always used. Shared by the contract
 * wizard and the REST contract create so both resolve the same currency.
 */
export async function resolveClientContractCurrency(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  clientId: string
): Promise<string> {
  const db = tenantDb(knexOrTrx, tenant);
  const clientRow = await db.table('clients')
    .where({ client_id: clientId })
    .select('default_currency_code')
    .first();
  if (clientRow?.default_currency_code) {
    return clientRow.default_currency_code;
  }
  const billingSettings = await db.table('default_billing_settings')
    .select('default_currency_code')
    .first();
  return billingSettings?.default_currency_code || 'USD';
}

/**
 * Every client assignment of one contract (active or not), oldest first.
 */
export async function getClientContractsByContractId(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  contractId: string
): Promise<IClientContract[]> {
  const db = tenantDb(knexOrTrx, tenant);
  const baseQuery = db.table('client_contracts as cc')
    .where({ 'cc.contract_id': contractId })
    .orderBy('cc.start_date', 'asc');
  db.tenantJoin(baseQuery, 'contracts as c', 'cc.contract_id', 'c.contract_id', { type: 'left' });

  const rows = await withRenewalDefaultsJoin(db, baseQuery).select([
    'cc.*',
    'c.billing_frequency as contract_billing_frequency',
    'c.status as contract_status',
    ...RENEWAL_DEFAULT_SELECTIONS,
  ]);

  return rows.map(normalizeClientContract);
}

export async function getActiveClientContractsByClientIds(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  clientIds: string[]
): Promise<IClientContract[]> {
  if (clientIds.length === 0) return [];

  const db = tenantDb(knexOrTrx, tenant);
  const baseQuery = db.table('client_contracts as cc')
    .whereIn('cc.client_id', clientIds)
    .andWhere({ 'cc.is_active': true })
    .orderBy([
      { column: 'cc.client_id', order: 'asc' },
      { column: 'cc.start_date', order: 'desc' },
    ]);
  db.tenantJoin(baseQuery, 'contracts as c', 'cc.contract_id', 'c.contract_id', { type: 'left' });

  const rows = await withRenewalDefaultsJoin(db, baseQuery).select([
    'cc.*',
    'c.billing_frequency as contract_billing_frequency',
    'c.status as contract_status',
    ...RENEWAL_DEFAULT_SELECTIONS,
  ]);

  const today = await getTenantLocalToday(knexOrTrx, tenant);
  return dedupeClientContractsByRenewalCycle(rows.map((row: any) => normalizeClientContract(row, { today })));
}

export async function getClientContractById(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  clientContractId: string
): Promise<IClientContract | null> {
  const db = tenantDb(knexOrTrx, tenant);
  const baseQuery = db.table('client_contracts as cc')
    .where({ 'cc.client_contract_id': clientContractId });
  db.tenantJoin(baseQuery, 'contracts as c', 'cc.contract_id', 'c.contract_id', { type: 'left' });

  const row = await withRenewalDefaultsJoin(db, baseQuery)
    .select([
      'cc.*',
      'c.billing_frequency as contract_billing_frequency',
      'c.status as contract_status',
      ...RENEWAL_DEFAULT_SELECTIONS,
    ])
    .first();

  return row ? normalizeClientContract(row, { today: await getTenantLocalToday(knexOrTrx, tenant) }) : null;
}

export async function getDetailedClientContract(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  clientContractId: string
): Promise<any | null> {
  const db = tenantDb(knexOrTrx, tenant);
  const baseQuery = db.table('client_contracts as cc')
    .where({ 'cc.client_contract_id': clientContractId });
  db.tenantJoin(baseQuery, 'contracts as c', 'cc.contract_id', 'c.contract_id');

  const clientContract = await withRenewalDefaultsJoin(db, baseQuery).select(
    [
      'cc.*',
      'c.contract_name',
      'c.contract_description',
      'c.billing_frequency as contract_billing_frequency',
      'c.status as contract_status',
      ...RENEWAL_DEFAULT_SELECTIONS,
    ]
  )
    .first();

  if (!clientContract) return null;

  const normalized = normalizeClientContract(clientContract, {
    today: await getTenantLocalToday(knexOrTrx, tenant),
  });

  const contractLinesQuery = db.table('client_contracts as cc');
  db.tenantJoin(contractLinesQuery, 'contract_lines as cl', 'cc.contract_id', 'cl.contract_id');
  const contractLines = await contractLinesQuery
    .where({
      'cc.client_contract_id': clientContractId,
    })
    .distinct({ contract_line_id: 'cl.contract_line_id', contract_line_name: 'cl.contract_line_name' });

  return {
    ...normalized,
    contract_line_names: contractLines.map((line) => line.contract_line_name),
    contract_line_count: contractLines.length,
  };
}

export async function createClientContractAssignment(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  input: ClientContractAssignmentCreateInput
): Promise<IClientContract> {
  const db = tenantDb(knexOrTrx, tenant);
  const clientExists = await db.table('clients').where({ client_id: input.client_id }).first();
  if (!clientExists) {
    throw new ClientContractError('NOT_FOUND', `Client ${input.client_id} not found`);
  }

  const contractQuery = db.table('contracts')
    .where({ contract_id: input.contract_id });
  if (input.is_active) {
    contractQuery.andWhere({ is_active: true });
  }
  const contractExists = await contractQuery.first();
  if (!contractExists) {
    throw new ClientContractError('NOT_FOUND', `Contract ${input.contract_id} not found or inactive`);
  }

  if (input.is_active && contractExists.renewal_of_contract_id) {
    throw new RenewalAssignmentActivationRequiredError();
  }

  if (input.is_active) {
    const targetCurrencyCode =
      typeof (contractExists as { currency_code?: string | null }).currency_code === 'string'
        ? (contractExists as { currency_code: string }).currency_code
        : null;
    const mixedCurrencyConflict = await findMixedCurrencyActiveAssignment(knexOrTrx, tenant, {
      clientId: input.client_id,
      targetCurrencyCode,
    });
    if (mixedCurrencyConflict) {
      const contractLabel = mixedCurrencyConflict.contract_name
        ? ` ("${mixedCurrencyConflict.contract_name}")`
        : '';
      throw new ClientContractError('CONFLICT', 
        `Client already has an active contract in ${mixedCurrencyConflict.currency_code}${contractLabel}. ` +
        `Cannot create a contract in ${targetCurrencyCode}. Mixed-currency contracts for the same client are not supported.`
      );
    }
  }

  // Step 3 of the charge-attribution chain, chosen at creation time rather than
  // left for a later edit. A profile of another client would silently
  // misattribute every charge the contract produces, so it is rejected here.
  const billingProfileId = input.billing_profile_id ?? null;
  if (billingProfileId) {
    const profile = await db.table('client_billing_profiles')
      .where({ billing_profile_id: billingProfileId })
      .first('client_id');
    if (!profile || profile.client_id !== input.client_id) {
      throw new ClientContractError('INVALID', 'That billing profile belongs to a different client.');
    }
  }

  const timestamp = new Date().toISOString();
  const insertPayload: Record<string, unknown> = {
    client_contract_id: uuidv4(),
    client_id: input.client_id,
    contract_id: input.contract_id,
    // Provenance only: the template this contract was cloned from (null for
    // contracts authored from scratch).
    template_contract_id: input.template_contract_id ?? null,
    start_date: input.start_date,
    end_date: input.end_date,
    is_active: input.is_active,
    billing_profile_id: billingProfileId,
    tenant,
    created_at: timestamp,
    updated_at: timestamp,
  };

  await assertBoardScopedTicketStatusSelection({
    trx: knexOrTrx,
    tenant,
    boardId: input.renewal_ticket_board_id ?? null,
    statusId: input.renewal_ticket_status_id ?? null,
    statusLabel: 'Renewal ticket status',
  });

  if (input.renewal_mode === 'none' || input.renewal_mode === 'manual' || input.renewal_mode === 'auto') {
    insertPayload.renewal_mode = input.renewal_mode;
  }
  if (Number.isInteger(input.notice_period_days) && (input.notice_period_days as number) >= 0) {
    insertPayload.notice_period_days = input.notice_period_days;
  }
  if (Number.isInteger(input.renewal_term_months) && (input.renewal_term_months as number) > 0) {
    insertPayload.renewal_term_months = input.renewal_term_months;
  }
  if (typeof input.use_tenant_renewal_defaults === 'boolean') {
    insertPayload.use_tenant_renewal_defaults = input.use_tenant_renewal_defaults;
  }

  const [
    hasRenewalDueDateActionPolicy,
    hasRenewalTicketBoard,
    hasRenewalTicketStatus,
    hasRenewalTicketPriority,
    hasRenewalTicketAssignee,
    hasPoRequired,
    hasPoNumber,
    hasPoAmount,
  ] = await Promise.all([
    (knexOrTrx as any).schema?.hasColumn?.('client_contracts', 'renewal_due_date_action_policy'),
    (knexOrTrx as any).schema?.hasColumn?.('client_contracts', 'renewal_ticket_board_id'),
    (knexOrTrx as any).schema?.hasColumn?.('client_contracts', 'renewal_ticket_status_id'),
    (knexOrTrx as any).schema?.hasColumn?.('client_contracts', 'renewal_ticket_priority'),
    (knexOrTrx as any).schema?.hasColumn?.('client_contracts', 'renewal_ticket_assignee_id'),
    (knexOrTrx as any).schema?.hasColumn?.('client_contracts', 'po_required'),
    (knexOrTrx as any).schema?.hasColumn?.('client_contracts', 'po_number'),
    (knexOrTrx as any).schema?.hasColumn?.('client_contracts', 'po_amount'),
  ]);

  if (hasRenewalDueDateActionPolicy) {
    insertPayload.renewal_due_date_action_policy = input.renewal_due_date_action_policy ?? null;
  }
  if (hasRenewalTicketBoard) {
    insertPayload.renewal_ticket_board_id = input.renewal_ticket_board_id ?? null;
  }
  if (hasRenewalTicketStatus) {
    insertPayload.renewal_ticket_status_id = input.renewal_ticket_status_id ?? null;
  }
  if (hasRenewalTicketPriority) {
    insertPayload.renewal_ticket_priority = input.renewal_ticket_priority ?? null;
  }
  if (hasRenewalTicketAssignee) {
    insertPayload.renewal_ticket_assignee_id = input.renewal_ticket_assignee_id ?? null;
  }

  if (hasPoRequired) insertPayload.po_required = Boolean(input.po_required);
  if (hasPoNumber) insertPayload.po_number = input.po_number ?? null;
  if (hasPoAmount) insertPayload.po_amount = input.po_amount ?? null;

  const [created] = await db.table<IClientContract>('client_contracts').insert(insertPayload).returning('*');
  return normalizeClientContract(created, { today: await getTenantLocalToday(knexOrTrx, tenant) });
}

export async function updateClientContractAssignment(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  clientContractId: string,
  updateData: Partial<IClientContract>,
  options: { renewalActivationHandled?: boolean } = {}
): Promise<IClientContract> {
  const existing = await getClientContractById(knexOrTrx, tenant, clientContractId);
  if (!existing) {
    throw new ClientContractError('NOT_FOUND', `Client contract ${clientContractId} not found`);
  }

  // Generic field writers must not make a renewal bill without completing its source.
  // Only the dedicated activation paths own that transaction and may opt in.
  if (updateData.is_active === true && !existing.is_active && !options.renewalActivationHandled) {
    const header = await tenantDb(knexOrTrx, tenant).table('contracts')
      .where({ contract_id: existing.contract_id }).first('renewal_of_contract_id');
    if (header?.renewal_of_contract_id) {
      throw new RenewalAssignmentActivationRequiredError();
    }
  }

  // Re-pointing a contract at another profile moves every charge it produces,
  // so the same cross-client guard that applies at creation applies here.
  if (updateData.billing_profile_id) {
    const profile = await tenantDb(knexOrTrx, tenant).table('client_billing_profiles')
      .where({ billing_profile_id: updateData.billing_profile_id })
      .first('client_id');
    if (!profile || profile.client_id !== existing.client_id) {
      throw new ClientContractError('INVALID', 'That billing profile belongs to a different client.');
    }
  }

  const sanitized: Partial<IClientContract> = {
    ...updateData,
    tenant: undefined as any,
    client_contract_id: undefined as any,
    client_id: undefined as any,
    contract_id: undefined as any,
    created_at: undefined as any,
    updated_at: new Date().toISOString() as any,
  };

  const effectiveRenewalTicketBoardId =
    updateData.renewal_ticket_board_id !== undefined
      ? updateData.renewal_ticket_board_id ?? null
      : existing.renewal_ticket_board_id ?? null;
  const effectiveRenewalTicketStatusId =
    updateData.renewal_ticket_status_id !== undefined
      ? updateData.renewal_ticket_status_id ?? null
      : existing.renewal_ticket_status_id ?? null;

  await assertBoardScopedTicketStatusSelection({
    trx: knexOrTrx,
    tenant,
    boardId: effectiveRenewalTicketBoardId,
    statusId: effectiveRenewalTicketStatusId,
    statusLabel: 'Renewal ticket status',
  });

  if (updateData.start_date !== undefined && updateData.start_date !== existing.start_date) {
    const contract = await tenantDb(knexOrTrx, tenant).table('contracts')
      .where({ contract_id: existing.contract_id })
      .first();

    if (contract && contract.is_active) {
      throw new ClientContractError('CONFLICT', 'Start date cannot be changed for active contracts. Set the contract to draft first.');
    }
  }

  const [updated] = await tenantDb(knexOrTrx, tenant).table<IClientContract>('client_contracts')
    .where({ client_contract_id: clientContractId })
    .update(sanitized as any)
    .returning('*');

  if (!updated) {
    throw new ClientContractError('NOT_FOUND', `Client contract ${clientContractId} not found`);
  }

  return normalizeClientContract(updated, { today: await getTenantLocalToday(knexOrTrx, tenant) });
}

/**
 * Activation was requested for an assignment that is already confirmed and active but has not
 * started yet. Typed so the server-action boundary can map it to a localized expected error
 * without matching on the message text.
 */
export class ContractAlreadyActiveScheduledError extends Error {
  readonly startDate: string;

  constructor(startDate: string) {
    super(`Contract is already active and starts on ${startDate}; there is nothing to activate.`);
    this.name = 'ContractAlreadyActiveScheduledError';
    this.startDate = startDate;
  }
}

/**
 * Promote a draft assignment to active. "Set to Active" used to flip only
 * client_contracts.is_active, which left contracts.status = 'draft' behind, so the derived
 * status stayed Draft and the action looked like a no-op. Activation belongs to the contract
 * header and the assignment together, so both move here.
 */
export async function activateClientContractAssignment(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  clientContractId: string
): Promise<IClientContract> {
  await lockTenantBilling(knexOrTrx as Knex.Transaction, tenant);
  const existing = await getClientContractById(knexOrTrx, tenant, clientContractId);
  if (!existing) {
    throw new ClientContractError('NOT_FOUND', `Client contract ${clientContractId} not found`);
  }

  const db = tenantDb(knexOrTrx, tenant);
  const contract = await db.table('contracts')
    .where({ contract_id: existing.contract_id })
    .first('contract_id', 'status', 'is_active', 'currency_code', 'contract_name');
  if (!contract) {
    throw new ClientContractError('NOT_FOUND', `Contract ${existing.contract_id} not found`);
  }

  const needsHeaderActivation = contract.status === 'draft' || contract.is_active === false;

  // Already confirmed and active but not started yet: activating would change nothing. Say so
  // instead of reporting a success the user cannot see any effect of (activation never moves
  // start_date; that is deliberately unchanged).
  if (!needsHeaderActivation && existing.is_active && existing.assignment_status === 'scheduled') {
    throw new ContractAlreadyActiveScheduledError(
      tryNormalizeDateOnly(existing.start_date) ?? String(existing.start_date)
    );
  }

  if (needsHeaderActivation) {
    // Same rule createClientContractAssignment enforces: a client cannot hold active
    // contracts in two currencies.
    const targetCurrencyCode =
      typeof contract.currency_code === 'string' ? contract.currency_code : null;
    const mixedCurrencyConflict = await findMixedCurrencyActiveAssignment(knexOrTrx, tenant, {
      clientId: existing.client_id,
      targetCurrencyCode,
    });
    if (mixedCurrencyConflict) {
      const contractLabel = mixedCurrencyConflict.contract_name
        ? ` ("${mixedCurrencyConflict.contract_name}")`
        : '';
      throw new ClientContractError('CONFLICT', 
        `Client already has an active contract in ${mixedCurrencyConflict.currency_code}${contractLabel}. ` +
        `Cannot create a contract in ${targetCurrencyCode}. Mixed-currency contracts for the same client are not supported.`
      );
    }

    await db.table('contracts')
      .where({ contract_id: existing.contract_id })
      .update({
        status: 'active',
        is_active: true,
        updated_at: new Date().toISOString(),
      });
  }

  return updateClientContractAssignment(knexOrTrx, tenant, clientContractId, { is_active: true }, { renewalActivationHandled: true });
}
