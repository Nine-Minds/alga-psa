import type { Knex } from 'knex';
// Subpath import, not the package barrel: the barrel re-exports the Knex
// turbopack shim (`import.meta.url`-based CJS patch), which blows up with
// "exports is not defined in ES module scope" under loaders that don't
// transpile that file as CommonJS (e.g. Playwright's TS loader).
import { tenantDb } from '@alga-psa/db/tenantDb';
import type { IClientTaxSettings, ITaxRate } from '@alga-psa/types';
import { ensureClientDefaultBillingProfile } from './billingProfiles';

/**
 * Tenant-wide default tax rate assignment (card alga-2026-0002527).
 *
 * One nullable `tenant_settings.default_tax_rate_id` names an existing
 * regional rate. The region is derived from the selected rate — there is no
 * second, independently editable default region. Nothing here hard-codes a
 * jurisdiction or percentage; the administrator selects a rate they created
 * through the existing region/rate editor.
 *
 * Semantics (see docs/plans/2026-09-21-default-tax-rate/PRD.md):
 *  - configured: must belong to the tenant, have an active region and rate,
 *    and apply on the assignment day (`start_date <= day < end_date`, NULL end
 *    open). An invalid configured default throws an actionable error; it never
 *    falls back to an unrelated rate.
 *  - unset for clients: legacy fallback to the oldest eligible active rate
 *    (deterministic id tie-break). Client initialization leaves the association
 *    unset when no active rate exists; the resolver itself still reports that
 *    condition to callers that require a rate.
 *  - unset for catalog: NULL (billing reads NULL as non-taxable).
 *
 * ## Lock order (single documented policy)
 *
 * Writers that take more than one of these row locks always acquire them in
 * this order:
 *
 *   clients → tax_rates → tax_regions → tenant_settings
 *
 * - The per-client initializer locks `clients` first, then the resolved rate
 *   and its region. Nothing else ever takes a `clients` lock.
 * - Default save and rate lifecycle mutations lock `tax_rates` then
 *   `tax_regions`, then upsert `tenant_settings`.
 * - Region deactivation locks only `tax_regions` and re-reads the configured
 *   default without taking a rate lock, so it cannot deadlock against a
 *   settings save that holds the rate lock and is waiting for the region lock.
 *
 * Mutation paths call the `{ lock: true }` resolver so the rate/region they
 * validate cannot be changed by a concurrent lifecycle mutation before they
 * persist the assignment. Plain readers use the unlocked path.
 */

export const TENANT_DEFAULT_TAX_RATE_COLUMN = 'default_tax_rate_id';

export type DefaultTaxRateSource = 'configured' | 'legacy-oldest-active';

export interface ResolvedDefaultTaxRate {
  taxRateId: string;
  source: DefaultTaxRateSource;
  rate: ITaxRate;
}

export type UnusableRateProblem =
  | 'missing'
  | 'inactive'
  | 'ended'
  | 'not_started'
  | 'region_inactive'
  | 'currency'
  /** The rate is fine, but the client holds it for one location only. */
  | 'location_only';

/** A default rate that cannot be used, described so a refusal can name it. */
export interface UnusableDefaultRate {
  taxRateId: string;
  /** Description (else region name), percentage and region code. Empty when the rate is missing. */
  label: string;
  regionCode: string;
  problem: UnusableRateProblem;
  /** `YYYY-MM-DD`: the end date of an `ended` rate, the start date of a `not_started` one. */
  date?: string;
  /** `none_set`: no default is configured; this is the rate that ended last. */
  source: 'client' | 'tenant' | 'none_set';
}

/** The parameters a translated refusal is filled with; none for a missing rate. */
export function unusableRateParams(rate: UnusableDefaultRate | undefined): Record<string, string> {
  if (!rate?.label) return {};
  return { rate: rate.label, rateProblem: rate.problem, ...(rate.date ? { rateDate: rate.date } : {}) };
}

/** The English refusal naming the rate, or undefined when there is no rate to name. */
export function unusableDefaultRateMessage(rate: UnusableDefaultRate | undefined): string | undefined {
  if (!rate?.label) return undefined;
  const subject = `The default tax rate ${rate.label}`;
  const consequence = 'so tax cannot be calculated for this client.';
  switch (rate.problem) {
    case 'ended':
      return `${subject} ended on ${rate.date}, ${consequence} Extend that rate or choose another default, then try again.`;
    case 'not_started':
      return `${subject} does not start until ${rate.date}, ${consequence} Change its start date or choose another default, then try again.`;
    case 'inactive':
      return `${subject} is inactive, ${consequence} Reactivate that rate or choose another default, then try again.`;
    case 'region_inactive':
      return `${subject} is in an inactive tax region, ${consequence} Reactivate the region or choose another default, then try again.`;
    case 'location_only':
      return `${subject} is assigned to this client for one location only, ${consequence} Under the client's "Billing" tab, in "Tax rates", assign a default tax rate, then try again.`;
    case 'currency':
      return `${subject} does not apply to this invoice's currency, ${consequence} Choose another default, then try again.`;
    default:
      return undefined;
  }
}

export class InvalidDefaultTaxRateError extends Error {
  constructor(
    message: string,
    public readonly detail?: UnusableDefaultRate,
  ) {
    super(message);
    this.name = 'InvalidDefaultTaxRateError';
  }
}

export class NoActiveTaxRateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NoActiveTaxRateError';
  }
}

export class InvalidTaxRateSelectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidTaxRateSelectionError';
  }
}

/** `YYYY-MM-DD` in UTC, the assignment day used for rate date-range checks. */
export function currentAssignmentDate(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Normalize a `date`/timestamp value to a `YYYY-MM-DD` string.
 *
 * node-postgres parses `date` columns into JS `Date` objects at local midnight,
 * so `String(value)` is not an ISO date. Use the local components (matching the
 * driver's parse) rather than `toISOString()` so a negative/positive offset
 * cannot shift the assignment day by one.
 */
function toIsoDate(value: unknown): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return '';
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  return String(value ?? '').slice(0, 10);
}

function isEligibleOnDate(rate: Pick<ITaxRate, 'start_date' | 'end_date'>, date: string): boolean {
  const start = toIsoDate(rate.start_date);
  if (start > date) return false;
  if (rate.end_date) {
    const end = toIsoDate(rate.end_date);
    if (end <= date) return false;
  }
  return true;
}

function rateLabel(
  rate: Pick<ITaxRate, 'description' | 'tax_percentage' | 'region_code'>,
  regionName?: string
): string {
  const name = rate.description?.trim() || regionName || rate.region_code;
  return `${name} ${Number(rate.tax_percentage)}% (${rate.region_code})`;
}

/**
 * Why `taxRateId` cannot be used as a default on `date`, or null when it can.
 * Read-only, and only run once a calculation or resolution has already failed.
 *
 * `source: 'tenant'` also requires an active region; a client's own default does
 * not. `currency` is checked only when given (`null`: a calculation with no
 * currency, which only currency-neutral rates serve).
 */
export async function describeUnusableRate(
  conn: Knex | Knex.Transaction,
  tenant: string,
  taxRateId: string,
  date: string,
  currency: string | null | undefined,
  source: UnusableDefaultRate['source']
): Promise<UnusableDefaultRate | null> {
  const db = tenantDb(conn, tenant);
  const rate = await db.table<ITaxRate>('tax_rates').where({ tax_rate_id: taxRateId }).first();
  if (!rate) return { taxRateId, label: '', regionCode: '', problem: 'missing', source };

  const region = await db
    .table('tax_regions')
    .where({ region_code: rate.region_code })
    .first();
  const day = date.slice(0, 10);
  const start = toIsoDate(rate.start_date);
  const end = rate.end_date ? toIsoDate(rate.end_date) : null;
  const describe = (problem: UnusableRateProblem, problemDate?: string): UnusableDefaultRate => ({
    taxRateId,
    label: rateLabel(rate, region?.region_name as string | undefined),
    regionCode: rate.region_code as string,
    problem,
    ...(problemDate ? { date: problemDate } : {}),
    source,
  });

  if (rate.is_active !== true) return describe('inactive');
  if (source === 'tenant' && region?.is_active !== true) return describe('region_inactive');
  if (end && end <= day) return describe('ended', end);
  if (start > day) return describe('not_started', start);
  if (currency !== undefined && rate.currency_code && rate.currency_code !== currency) {
    return describe('currency');
  }
  return null;
}

/** The switched-on rate whose end date passed most recently, or undefined. */
async function describeLastEndedRate(
  conn: Knex | Knex.Transaction,
  tenant: string,
  date: string
): Promise<UnusableDefaultRate | undefined> {
  const ended = await tenantDb(conn, tenant)
    .table<ITaxRate>('tax_rates')
    .where({ is_active: true })
    .where('end_date', '<=', date)
    .orderBy([
      { column: 'end_date', order: 'desc' },
      { column: 'tax_rate_id', order: 'asc' },
    ])
    .first();
  if (!ended) return undefined;
  return (await describeUnusableRate(conn, tenant, ended.tax_rate_id, date, undefined, 'none_set')) ?? undefined;
}

export interface DefaultTaxRateResolveOptions {
  /**
   * Take `tax_rates`/`tax_regions` row locks in the documented order before
   * validating, and re-read under lock. Use on every path that is about to
   * persist an assignment or a setting.
   */
  lock?: boolean;
}

export async function readConfiguredDefaultTaxRateId(
  conn: Knex | Knex.Transaction,
  tenant: string
): Promise<string | null> {
  const row = await tenantDb(conn, tenant)
    .table('tenant_settings')
    .where({ tenant })
    .select(TENANT_DEFAULT_TAX_RATE_COLUMN)
    .first();
  const value = (row as Record<string, unknown> | undefined)?.[TENANT_DEFAULT_TAX_RATE_COLUMN];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Lock `clients` (lock order step 1). Returns false when the row is missing. */
export async function lockClientRow(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string
): Promise<boolean> {
  const row = await tenantDb(conn, tenant)
    .table('clients')
    .where({ client_id: clientId })
    .forUpdate()
    .first('client_id');
  return Boolean(row);
}

/** Lock a `tax_rates` row (lock order step 2). Returns the row or null. */
export async function lockTaxRateRow(
  conn: Knex | Knex.Transaction,
  tenant: string,
  taxRateId: string
): Promise<ITaxRate | null> {
  const row = await tenantDb(conn, tenant)
    .table<ITaxRate>('tax_rates')
    .where({ tax_rate_id: taxRateId })
    .forUpdate()
    .first();
  return row ?? null;
}

/** Lock a `tax_regions` row (lock order step 3). Returns false when missing. */
export async function lockTaxRegionRow(
  conn: Knex | Knex.Transaction,
  tenant: string,
  regionCode: string
): Promise<boolean> {
  const row = await tenantDb(conn, tenant)
    .table('tax_regions')
    .where({ region_code: regionCode })
    .forUpdate()
    .first('region_code');
  return Boolean(row);
}

/**
 * Lock the tenant settings row (lock order step 4). Returns false when the row
 * does not exist yet (an upsert will create it). Callers that must not race a
 * concurrent settings change lock this and re-read the default id.
 */
export async function lockTenantSettingsRow(
  conn: Knex | Knex.Transaction,
  tenant: string
): Promise<boolean> {
  const row = await tenantDb(conn, tenant)
    .table('tenant_settings')
    .where({ tenant })
    .forUpdate()
    .first('tenant');
  return Boolean(row);
}

async function isRateActiveAndRegionActive(
  conn: Knex | Knex.Transaction,
  tenant: string,
  rate: Pick<ITaxRate, 'is_active' | 'region_code'>
): Promise<boolean> {
  if (rate.is_active === false) return false;
  const region = await tenantDb(conn, tenant)
    .table('tax_regions')
    .where({ region_code: rate.region_code, is_active: true })
    .first('region_code');
  return Boolean(region);
}

/**
 * Evaluate whether a rate (as it currently exists, or with proposed mutations)
 * would still be a usable tenant default: active rate, active region, and
 * applicable on the assignment day. Used by lifecycle guards so a configured
 * default cannot be silently invalidated.
 */
export async function isTaxRateUsableAsDefault(
  conn: Knex | Knex.Transaction,
  tenant: string,
  rate: Pick<ITaxRate, 'is_active' | 'region_code' | 'start_date' | 'end_date'>,
  date: string = currentAssignmentDate()
): Promise<boolean> {
  if (!(await isRateActiveAndRegionActive(conn, tenant, rate))) return false;
  return isEligibleOnDate(rate, date);
}

async function loadEligibleRateById(
  conn: Knex | Knex.Transaction,
  tenant: string,
  taxRateId: string,
  date: string
): Promise<ITaxRate | null> {
  const db = tenantDb(conn, tenant);
  const rate = await db
    .table<ITaxRate>('tax_rates')
    .where({ tax_rate_id: taxRateId, is_active: true })
    .first();
  if (!rate) return null;
  if (!isEligibleOnDate(rate, date)) return null;
  if (!(await isRateActiveAndRegionActive(conn, tenant, rate))) return null;
  return rate;
}

async function invalidConfiguredDefaultError(
  conn: Knex | Knex.Transaction,
  tenant: string,
  taxRateId: string,
  date: string
): Promise<InvalidDefaultTaxRateError> {
  return new InvalidDefaultTaxRateError(
    'The configured default tax rate is no longer valid: it is missing, inactive, its region is inactive, or it does not apply on the assignment date. Select a different default tax rate in Billing settings.',
    (await describeUnusableRate(conn, tenant, taxRateId, date, undefined, 'tenant')) ?? undefined
  );
}

/**
 * Locked resolver: lock `tax_rates`, then `tax_regions`, then re-read the
 * configured id and validate under the locks. Throws when the configured
 * default is missing/invalid so a mutation never persists a stale assignment.
 */
async function resolveConfiguredDefaultTaxRateLocked(
  conn: Knex | Knex.Transaction,
  tenant: string,
  date: string
): Promise<ITaxRate | null> {
  const configuredId = await readConfiguredDefaultTaxRateId(conn, tenant);
  if (!configuredId) return null;

  const rate = await lockTaxRateRow(conn, tenant, configuredId);
  if (!rate) {
    throw await invalidConfiguredDefaultError(conn, tenant, configuredId, date);
  }
  await lockTaxRegionRow(conn, tenant, rate.region_code);
  if (!(await isTaxRateUsableAsDefault(conn, tenant, rate, date))) {
    throw await invalidConfiguredDefaultError(conn, tenant, configuredId, date);
  }
  return rate;
}

/**
 * The configured default, or null when none is set. Throws when a default is
 * configured but no longer usable — callers must surface that, not silently
 * substitute another rate.
 */
export async function resolveConfiguredDefaultTaxRate(
  conn: Knex | Knex.Transaction,
  tenant: string,
  date: string = currentAssignmentDate(),
  options: DefaultTaxRateResolveOptions = {}
): Promise<ITaxRate | null> {
  if (options.lock) {
    return resolveConfiguredDefaultTaxRateLocked(conn, tenant, date);
  }

  const configuredId = await readConfiguredDefaultTaxRateId(conn, tenant);
  if (!configuredId) return null;

  const rate = await loadEligibleRateById(conn, tenant, configuredId, date);
  if (!rate) {
    throw await invalidConfiguredDefaultError(conn, tenant, configuredId, date);
  }
  return rate;
}

async function loadLegacyOldestActiveRate(
  conn: Knex | Knex.Transaction,
  tenant: string,
  date: string
): Promise<ITaxRate | null> {
  const db = tenantDb(conn, tenant);
  const rows = await db
    .table<ITaxRate>('tax_rates')
    .where({ is_active: true })
    .where('start_date', '<=', date)
    .andWhere(function () {
      this.whereNull('end_date').orWhere('end_date', '>', date);
    })
    .orderBy([
      { column: 'created_at', order: 'asc' },
      { column: 'tax_rate_id', order: 'asc' },
    ]);

  for (const row of rows) {
    if (await isRateActiveAndRegionActive(conn, tenant, row)) return row;
  }
  return null;
}

async function loadLegacyOldestActiveRateLocked(
  conn: Knex | Knex.Transaction,
  tenant: string,
  date: string
): Promise<ITaxRate | null> {
  const candidate = await loadLegacyOldestActiveRate(conn, tenant, date);
  if (!candidate) return null;
  const rate = await lockTaxRateRow(conn, tenant, candidate.tax_rate_id);
  if (!rate) return null;
  await lockTaxRegionRow(conn, tenant, rate.region_code);
  return (await isTaxRateUsableAsDefault(conn, tenant, rate, date)) ? rate : null;
}

/**
 * Client-side resolution: configured default wins; otherwise the legacy
 * oldest-eligible active rate; otherwise a setup error.
 */
export async function resolveClientDefaultTaxRate(
  conn: Knex | Knex.Transaction,
  tenant: string,
  date: string = currentAssignmentDate(),
  options: DefaultTaxRateResolveOptions = {}
): Promise<ResolvedDefaultTaxRate> {
  const configured = await resolveConfiguredDefaultTaxRate(conn, tenant, date, options);
  if (configured) {
    return { taxRateId: configured.tax_rate_id, source: 'configured', rate: configured };
  }

  const legacy = options.lock
    ? await loadLegacyOldestActiveRateLocked(conn, tenant, date)
    : await loadLegacyOldestActiveRate(conn, tenant, date);
  if (!legacy) {
    throw new NoActiveTaxRateError(
      'No active tax rates found in the system to assign as default.'
    );
  }
  return { taxRateId: legacy.tax_rate_id, source: 'legacy-oldest-active', rate: legacy };
}

/**
 * Catalog-side resolution: the configured default id, or null when unset.
 * Explicit invalid configuration throws via resolveConfiguredDefaultTaxRate.
 */
export async function resolveCatalogDefaultTaxRateId(
  conn: Knex | Knex.Transaction,
  tenant: string,
  date: string = currentAssignmentDate(),
  options: DefaultTaxRateResolveOptions = {}
): Promise<string | null> {
  const configured = await resolveConfiguredDefaultTaxRate(conn, tenant, date, options);
  return configured ? configured.tax_rate_id : null;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Catalog create contract:
 *  - `undefined` (omitted) inherits the tenant default (or NULL when unset);
 *  - `null` means intentionally non-taxable and passes through untouched;
 *  - a UUID is an explicit override validated to exist in the authenticated
 *    tenant. Empty-string/whitespace/invalid ids are rejected rather than
 *    silently treated as NULL.
 *
 * Pass `{ lock: true }` when the result is about to be persisted in the same
 * transaction so a concurrent lifecycle mutation cannot invalidate it first.
 */
export async function resolveCatalogTaxRateIdForCreate(
  conn: Knex | Knex.Transaction,
  tenant: string,
  taxRateId: string | null | undefined,
  date: string = currentAssignmentDate(),
  options: DefaultTaxRateResolveOptions = {}
): Promise<string | null> {
  if (taxRateId === undefined) {
    return resolveCatalogDefaultTaxRateId(conn, tenant, date, options);
  }
  if (taxRateId === null) {
    return null;
  }
  if (typeof taxRateId !== 'string') {
    throw new InvalidTaxRateSelectionError('Invalid tax rate selection.');
  }
  const trimmed = taxRateId.trim();
  if (!trimmed) {
    throw new InvalidTaxRateSelectionError(
      'Invalid tax rate selection: an empty tax rate id is not allowed. Omit the field to inherit the default or send null for non-taxable.'
    );
  }
  if (!UUID_PATTERN.test(trimmed)) {
    throw new InvalidTaxRateSelectionError(`Invalid tax rate id '${trimmed}'.`);
  }
  const exists = await tenantDb(conn, tenant)
    .table('tax_rates')
    .where({ tax_rate_id: trimmed })
    .first('tax_rate_id');
  if (!exists) {
    throw new InvalidTaxRateSelectionError(
      'The selected tax rate does not exist in this tenant.'
    );
  }
  return trimmed;
}

/**
 * Validate a candidate default for the settings writer. Returns the rate and
 * throws an actionable InvalidDefaultTaxRateError when the candidate cannot be
 * a default (foreign tenant, missing, inactive, inactive region, or not
 * applicable on the assignment day).
 *
 * With `forUpdate` the rate and its region are locked in the documented order
 * and re-read under lock, so a concurrent region/rate mutation blocks until the
 * save commits and a save can never persist a region that was just deactivated.
 */
export async function assertValidDefaultTaxRateCandidate(
  conn: Knex | Knex.Transaction,
  tenant: string,
  taxRateId: string,
  options: { date?: string; forUpdate?: boolean } = {}
): Promise<ITaxRate> {
  const date = options.date ?? currentAssignmentDate();

  if (options.forUpdate) {
    const rate = await lockTaxRateRow(conn, tenant, taxRateId);
    if (rate) {
      await lockTaxRegionRow(conn, tenant, rate.region_code);
    }
    if (!rate || !(await isTaxRateUsableAsDefault(conn, tenant, rate, date))) {
      throw new InvalidDefaultTaxRateError(
        'The selected tax rate cannot be used as the tenant default: it must belong to this tenant and have an active region and rate that applies today.'
      );
    }
    return rate;
  }

  const rate = await loadEligibleRateById(conn, tenant, taxRateId, date);
  if (!rate) {
    throw new InvalidDefaultTaxRateError(
      'The selected tax rate cannot be used as the tenant default: it must belong to this tenant and have an active region and rate that applies today.'
    );
  }
  return rate;
}

/**
 * What provisioning would do about the client-wide default association.
 *
 *  - `none`: no tenant default exists; nothing is created. `lastEndedRate` is
 *    set when that is because a rate ended and nothing replaced it.
 *  - `keep`: the client already has a client-wide default (authoritative).
 *  - `promote`: a non-default, client-wide association for the resolved rate
 *    exists and would be flagged default.
 *  - `insert`: a client-wide default association for the resolved rate would be
 *    inserted.
 */
export type ClientDefaultTaxPlan =
  | { action: 'none'; lastEndedRate?: UnusableDefaultRate }
  | { action: 'keep'; taxRateId: string }
  | { action: 'promote'; taxRateId: string; clientTaxRatesId: string }
  | { action: 'insert'; taxRateId: string };

/** The client-wide default rate id a plan leaves in effect, or null. */
export function effectiveDefaultTaxRateId(plan: ClientDefaultTaxPlan): string | null {
  return plan.action === 'none' ? null : plan.taxRateId;
}

/**
 * The single statement of the default-association rules, shared by the writer
 * (`lock: true`, under the writer's locks) and the read-only planner.
 * Lock order with `lock: true`: existing default association, then the resolved
 * rate and its region, then the matching association.
 */
async function planClientDefaultTax(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  options: { date?: string; lock: boolean }
): Promise<ClientDefaultTaxPlan> {
  const db = tenantDb(conn, tenant);
  const lockRows = <T extends Knex.QueryBuilder>(query: T): T =>
    (options.lock ? query.forUpdate() : query) as T;

  // An explicit client-wide default is authoritative: do not resolve (and
  // therefore do not fail on) the tenant default when one already exists.
  const existingDefault = await lockRows(
    db
      .table('client_tax_rates')
      .where({ client_id: clientId, is_default: true })
      .whereNull('location_id')
  ).first();
  if (existingDefault) {
    return { action: 'keep', taxRateId: existingDefault.tax_rate_id };
  }

  const date = options.date ?? currentAssignmentDate();
  let resolved: ResolvedDefaultTaxRate;
  try {
    resolved = await resolveClientDefaultTaxRate(conn, tenant, date, { lock: options.lock });
  } catch (error) {
    // A tenant-wide default is optional. Fresh installations and tenants that
    // have not configured tax yet must still be able to create clients. Do not
    // fabricate a zero-rate or a client/rate association. A configured-but-
    // invalid default remains a hard failure via InvalidDefaultTaxRateError.
    if (error instanceof NoActiveTaxRateError) {
      const lastEndedRate = await describeLastEndedRate(conn, tenant, date);
      return lastEndedRate ? { action: 'none', lastEndedRate } : { action: 'none' };
    }
    throw error;
  }

  // Look the association up by the resolved rate, not the oldest row: an older
  // association for a different rate must not be promoted, and an existing
  // non-default association for the resolved rate must be promoted in place
  // rather than inserted again.
  const matchingAssociation = await lockRows(
    db
      .table('client_tax_rates')
      .where({ client_id: clientId, tax_rate_id: resolved.taxRateId })
      .whereNull('location_id')
  ).first();

  if (matchingAssociation) {
    return matchingAssociation.is_default
      ? { action: 'keep', taxRateId: resolved.taxRateId }
      : {
          action: 'promote',
          taxRateId: resolved.taxRateId,
          clientTaxRatesId: matchingAssociation.client_tax_rates_id,
        };
  }

  const conflictingLocationAssociation = await db
    .table('client_tax_rates')
    .where({ client_id: clientId, tax_rate_id: resolved.taxRateId })
    .whereNotNull('location_id')
    .first();
  if (conflictingLocationAssociation) {
    const region = await db
      .table('tax_regions')
      .where({ region_code: resolved.rate.region_code })
      .first();
    const detail: UnusableDefaultRate = {
      taxRateId: resolved.taxRateId,
      label: rateLabel(resolved.rate, region?.region_name as string | undefined),
      regionCode: resolved.rate.region_code as string,
      problem: 'location_only',
      source: 'tenant',
    };
    throw new InvalidDefaultTaxRateError(unusableDefaultRateMessage(detail)!, detail);
  }
  return { action: 'insert', taxRateId: resolved.taxRateId };
}

/**
 * Read-only planner: the client-wide default that provisioning
 * (`initializeClientDefaultTax`) would leave in effect for this client, without
 * writing anything or taking any lock. Throws the same
 * `InvalidDefaultTaxRateError`s the initializer would. The tax engine uses it
 * for callers that do not provision, so quotes compute what invoices would.
 */
export async function planClientDefaultTaxRate(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  options: { date?: string } = {}
): Promise<ClientDefaultTaxPlan> {
  return planClientDefaultTax(conn, tenant, clientId, { date: options.date, lock: false });
}

export interface InitializeClientDefaultTaxOptions {
  billingProfileId?: string;
  date?: string;
}

/**
 * Idempotent, transactional client tax initialization.
 *
 * - Locks the client row first (lock order step 1) so repeat/concurrent calls
 *   cannot create duplicate settings/defaults.
 * - Preserves a client that already has a client-wide default: it returns
 *   before resolving the tenant default, so an expired tenant default cannot
 *   break a client whose explicit default is still valid.
 * - Provisions the profile-keyed `client_tax_settings` row without overwriting
 *   reverse-charge or tax-source overrides on existing rows.
 * - Ensures exactly one client-wide default association (`is_default: true`,
 *   `location_id: null`) by looking the association up by the resolved rate id
 *   (not by picking the oldest association). An existing explicit default is
 *   preserved; a location-specific association for the same rate is an error.
 * - Never creates, rounds, or duplicates rate-global tax components.
 */
export async function initializeClientDefaultTax(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  options: InitializeClientDefaultTaxOptions = {}
): Promise<IClientTaxSettings> {
  const db = tenantDb(conn, tenant);

  const clientLocked = await lockClientRow(conn, tenant, clientId);
  if (!clientLocked) {
    throw new Error(`Client ${clientId} not found in tenant ${tenant}.`);
  }

  const billingProfileId =
    options.billingProfileId ??
    (await ensureClientDefaultBillingProfile(conn, tenant, clientId));

  const existingSettings = await db
    .table<IClientTaxSettings>('client_tax_settings')
    .where({ client_id: clientId, billing_profile_id: billingProfileId })
    .first();
  if (!existingSettings) {
    await db
      .table<IClientTaxSettings>('client_tax_settings')
      .insert({
        client_id: clientId,
        billing_profile_id: billingProfileId,
        is_reverse_charge_applicable: false,
        tenant,
      })
      .onConflict(['tenant', 'client_id', 'billing_profile_id'])
      .ignore();
  }

  const readSettings = () =>
    db
      .table<IClientTaxSettings>('client_tax_settings')
      .where({ client_id: clientId, billing_profile_id: billingProfileId })
      .first();

  // The plan is computed under the writer's locks (client row already locked;
  // association rows and the resolved rate/region locked in the planner's
  // documented order), then applied here.
  const plan = await planClientDefaultTax(conn, tenant, clientId, {
    date: options.date,
    lock: true,
  });

  if (plan.action === 'promote') {
    await db
      .table('client_tax_rates')
      .where({
        client_tax_rates_id: plan.clientTaxRatesId,
        tenant,
      })
      .update({ is_default: true, updated_at: conn.fn.now() });
  } else if (plan.action === 'insert') {
    await db.table('client_tax_rates').insert({
      client_id: clientId,
      tax_rate_id: plan.taxRateId,
      is_default: true,
      location_id: null,
      tenant,
    });
  }

  return (await readSettings()) as IClientTaxSettings;
}

/**
 * Repair-oriented alias: ensure the client has a usable client-wide default.
 * Shares the same idempotent, transactional implementation as creation.
 */
export async function ensureClientDefaultTaxSettings(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  billingProfileId?: string
): Promise<IClientTaxSettings> {
  return initializeClientDefaultTax(conn, tenant, clientId, { billingProfileId });
}
