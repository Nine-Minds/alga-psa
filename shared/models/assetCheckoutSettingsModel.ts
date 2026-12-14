import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import type { AssetCheckoutSettings, UpdateAssetCheckoutSettingsInput } from '@alga-psa/types';

/**
 * Tenant-level asset checkout settings model (plan 2026-11-09-asset-checkout-parity, F016).
 *
 * - Read path (`getAssetCheckoutSettings`) is strictly read-only safe: when no row exists
 *   (e.g. a tenant created after the migration), it returns normalized new-tenant defaults
 *   without performing a write.
 * - Write path (`updateAssetCheckoutSettings`) validates inputs fail-fast, serializes
 *   updates with an `ON CONFLICT (tenant) DO NOTHING` seed + `FOR UPDATE` row lock, and
 *   increments `agreement_version` (and sets `agreement_updated_at`) if and only if
 *   `agreement_text` changed under exact string comparison.
 */

const TABLE = 'asset_checkout_settings';
const MS_PER_DAY = 86_400_000;

export const MAX_DEFAULT_CHECKOUT_PERIOD_DAYS = 3650;
export const MAX_REMINDER_LEAD_DAYS = 365;
export const MAX_AGREEMENT_TEXT_LENGTH = 50_000;

export const NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS = {
  default_checkout_period_days: null as number | null,
  reminder_lead_days: 3 as number | null,
  default_requires_acceptance: false,
  email_holders_on_checkout: true,
  email_holders_on_checkin: true,
  notify_effective_holder: false,
  strict_custody: false,
  agreement_text: '',
  agreement_version: 1,
} as const;

export class AssetCheckoutSettingsValidationError extends Error {
  readonly field?: string;

  constructor(message: string, field?: string) {
    super(message);
    this.name = 'AssetCheckoutSettingsValidationError';
    this.field = field;
  }
}

export function isAssetCheckoutSettingsValidationError(
  error: unknown,
): error is AssetCheckoutSettingsValidationError {
  return (
    error instanceof AssetCheckoutSettingsValidationError ||
    (error instanceof Error && error.name === 'AssetCheckoutSettingsValidationError')
  );
}

/**
 * Computes the `sha256:<hex>` digest of the exact agreement text stored for a tenant
 * (matching `quote_decisions.agreement_text_hash`).
 */
export function computeAgreementTextHash(agreementText: string): string {
  if (typeof agreementText !== 'string') {
    throw new AssetCheckoutSettingsValidationError('Agreement text must be a string', 'agreement_text');
  }
  const digest = createHash('sha256').update(agreementText, 'utf8').digest('hex');
  return `sha256:${digest}`;
}

/**
 * Computes the default expected check-in ISO-8601 timestamp from `checkedOutAt` and
 * `defaultPeriodDays`. Returns `null` when `defaultPeriodDays` is `null`.
 */
export function computeDefaultExpectedCheckinAt(
  checkedOutAt: string | Date,
  defaultPeriodDays: number | null,
): string | null {
  if (defaultPeriodDays == null) {
    return null;
  }
  if (
    typeof defaultPeriodDays !== 'number' ||
    !Number.isInteger(defaultPeriodDays) ||
    defaultPeriodDays < 1
  ) {
    throw new AssetCheckoutSettingsValidationError(
      'Default checkout period must be a positive integer number of days',
      'default_checkout_period_days',
    );
  }
  const baseDate = checkedOutAt instanceof Date ? checkedOutAt : new Date(String(checkedOutAt).trim());
  if (!Number.isFinite(baseDate.getTime())) {
    throw new AssetCheckoutSettingsValidationError('Invalid checkout timestamp');
  }
  return new Date(baseDate.getTime() + defaultPeriodDays * MS_PER_DAY).toISOString();
}

function toIsoOrNull(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = new Date(trimmed);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : trimmed;
  }
  return null;
}

function toNullableInt(value: unknown): number | null {
  if (value == null) return null;
  const num = Number(value);
  return Number.isInteger(num) ? num : null;
}

function mapSettingsRow(tenant: string, row: Record<string, unknown> | undefined): AssetCheckoutSettings {
  if (!row) {
    return {
      tenant,
      default_checkout_period_days: NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS.default_checkout_period_days,
      reminder_lead_days: NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS.reminder_lead_days,
      default_requires_acceptance: NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS.default_requires_acceptance,
      email_holders_on_checkout: NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS.email_holders_on_checkout,
      email_holders_on_checkin: NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS.email_holders_on_checkin,
      notify_effective_holder: NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS.notify_effective_holder,
      strict_custody: NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS.strict_custody,
      agreement_text: NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS.agreement_text,
      agreement_version: NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS.agreement_version,
      agreement_text_hash: computeAgreementTextHash(
        NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS.agreement_text,
      ),
      agreement_updated_at: null,
      updated_by: null,
      created_at: null,
      updated_at: null,
    };
  }

  const agreementText = typeof row.agreement_text === 'string' ? row.agreement_text : '';
  const agreementVersion = Number(row.agreement_version ?? 1);

  return {
    tenant: typeof row.tenant === 'string' ? row.tenant : tenant,
    default_checkout_period_days: toNullableInt(row.default_checkout_period_days),
    reminder_lead_days: toNullableInt(row.reminder_lead_days),
    default_requires_acceptance: Boolean(row.default_requires_acceptance),
    email_holders_on_checkout: Boolean(row.email_holders_on_checkout),
    email_holders_on_checkin: Boolean(row.email_holders_on_checkin),
    notify_effective_holder: Boolean(row.notify_effective_holder),
    strict_custody: row.strict_custody === true,
    agreement_text: agreementText,
    agreement_version: Number.isInteger(agreementVersion) && agreementVersion >= 1 ? agreementVersion : 1,
    agreement_text_hash: computeAgreementTextHash(agreementText),
    agreement_updated_at: toIsoOrNull(row.agreement_updated_at),
    updated_by: typeof row.updated_by === 'string' ? row.updated_by : null,
    created_at: toIsoOrNull(row.created_at),
    updated_at: toIsoOrNull(row.updated_at),
  };
}

function validatePositiveNullableInt(
  value: unknown,
  field: 'default_checkout_period_days' | 'reminder_lead_days',
  max: number,
  label: string,
): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new AssetCheckoutSettingsValidationError(`${label} must be a whole number or null`, field);
  }
  if (value < 1 || value > max) {
    throw new AssetCheckoutSettingsValidationError(
      `${label} must be between 1 and ${max} days`,
      field,
    );
  }
  return value;
}

function validateBooleanField(value: unknown, field: string, label: string): boolean {
  if (typeof value !== 'boolean') {
    throw new AssetCheckoutSettingsValidationError(`${label} must be a boolean`, field);
  }
  return value;
}

function validatePatch(patch: UpdateAssetCheckoutSettingsInput): UpdateAssetCheckoutSettingsInput {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new AssetCheckoutSettingsValidationError('Settings update payload must be an object');
  }

  const normalized: UpdateAssetCheckoutSettingsInput = {};

  if (patch.default_checkout_period_days !== undefined) {
    normalized.default_checkout_period_days = validatePositiveNullableInt(
      patch.default_checkout_period_days,
      'default_checkout_period_days',
      MAX_DEFAULT_CHECKOUT_PERIOD_DAYS,
      'Default checkout period',
    );
  }

  if (patch.reminder_lead_days !== undefined) {
    normalized.reminder_lead_days = validatePositiveNullableInt(
      patch.reminder_lead_days,
      'reminder_lead_days',
      MAX_REMINDER_LEAD_DAYS,
      'Reminder lead time',
    );
  }

  if (patch.default_requires_acceptance !== undefined) {
    normalized.default_requires_acceptance = validateBooleanField(
      patch.default_requires_acceptance,
      'default_requires_acceptance',
      'Default requires acceptance',
    );
  }

  if (patch.email_holders_on_checkout !== undefined) {
    normalized.email_holders_on_checkout = validateBooleanField(
      patch.email_holders_on_checkout,
      'email_holders_on_checkout',
      'Email holders on checkout',
    );
  }

  if (patch.email_holders_on_checkin !== undefined) {
    normalized.email_holders_on_checkin = validateBooleanField(
      patch.email_holders_on_checkin,
      'email_holders_on_checkin',
      'Email holders on check-in',
    );
  }

  if (patch.notify_effective_holder !== undefined) {
    normalized.notify_effective_holder = validateBooleanField(
      patch.notify_effective_holder,
      'notify_effective_holder',
      'Notify effective holder',
    );
  }

  if (patch.agreement_text !== undefined) {
    if (typeof patch.agreement_text !== 'string') {
      throw new AssetCheckoutSettingsValidationError(
        'Agreement text must be a string',
        'agreement_text',
      );
    }
    if (patch.agreement_text.length > MAX_AGREEMENT_TEXT_LENGTH) {
      throw new AssetCheckoutSettingsValidationError(
        `Agreement text cannot exceed ${MAX_AGREEMENT_TEXT_LENGTH.toLocaleString('en-US')} characters`,
        'agreement_text',
      );
    }
    normalized.agreement_text = patch.agreement_text;
  }

  return normalized;
}

/**
 * Loads tenant asset checkout settings. Read-only safe: never writes on read, and
 * falls back to normalized new-tenant defaults when no row exists yet.
 */
export async function getAssetCheckoutSettings(
  conn: Knex | Knex.Transaction,
  tenant: string,
): Promise<AssetCheckoutSettings> {
  const row = await tenantDb(conn, tenant)
    .table(TABLE)
    .first<Record<string, unknown> | undefined>();
  return mapSettingsRow(tenant, row);
}

/**
 * Updates tenant asset checkout settings atomically inside a transaction.
 * Locks the tenant row (`ON CONFLICT (tenant) DO NOTHING` followed by `FOR UPDATE`)
 * so concurrent writes never lose an `agreement_version` increment.
 */
export async function updateAssetCheckoutSettings(
  conn: Knex | Knex.Transaction,
  tenant: string,
  patch: UpdateAssetCheckoutSettingsInput,
  actorUserId?: string | null,
): Promise<AssetCheckoutSettings> {
  const validated = validatePatch(patch);
  const actorId = typeof actorUserId === 'string' && actorUserId.trim() ? actorUserId.trim() : null;

  return withTransaction(conn, async (trx) => {
    const db = tenantDb(trx, tenant);
    const now = new Date().toISOString();

    await db
      .table(TABLE)
      .insert({
        tenant,
        default_checkout_period_days:
          NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS.default_checkout_period_days,
        reminder_lead_days: NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS.reminder_lead_days,
        default_requires_acceptance:
          NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS.default_requires_acceptance,
        email_holders_on_checkout:
          NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS.email_holders_on_checkout,
        email_holders_on_checkin:
          NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS.email_holders_on_checkin,
        notify_effective_holder:
          NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS.notify_effective_holder,
        strict_custody: NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS.strict_custody,
        agreement_text: NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS.agreement_text,
        agreement_version: NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS.agreement_version,
        agreement_updated_at: null,
        updated_by: null,
        created_at: now,
        updated_at: now,
      })
      .onConflict('tenant')
      .ignore();

    const current = await db
      .table(TABLE)
      .forUpdate()
      .first<Record<string, unknown> | undefined>();

    if (!current) {
      throw new Error(`Failed to initialize asset checkout settings for tenant "${tenant}"`);
    }

    const currentAgreementText =
      typeof current.agreement_text === 'string' ? current.agreement_text : '';
    const currentAgreementVersion = Number(current.agreement_version ?? 1);
    const agreementChanged =
      validated.agreement_text !== undefined && validated.agreement_text !== currentAgreementText;

    const updateFields: Record<string, unknown> = {
      updated_by: actorId,
      updated_at: now,
    };

    if (validated.default_checkout_period_days !== undefined) {
      updateFields.default_checkout_period_days = validated.default_checkout_period_days;
    }
    if (validated.reminder_lead_days !== undefined) {
      updateFields.reminder_lead_days = validated.reminder_lead_days;
    }
    if (validated.default_requires_acceptance !== undefined) {
      updateFields.default_requires_acceptance = validated.default_requires_acceptance;
    }
    if (validated.email_holders_on_checkout !== undefined) {
      updateFields.email_holders_on_checkout = validated.email_holders_on_checkout;
    }
    if (validated.email_holders_on_checkin !== undefined) {
      updateFields.email_holders_on_checkin = validated.email_holders_on_checkin;
    }
    if (validated.notify_effective_holder !== undefined) {
      updateFields.notify_effective_holder = validated.notify_effective_holder;
    }
    if (agreementChanged) {
      updateFields.agreement_text = validated.agreement_text;
      updateFields.agreement_version = currentAgreementVersion + 1;
      updateFields.agreement_updated_at = now;
    }

    const [updated] = await db
      .table(TABLE)
      .update(updateFields)
      .returning<Record<string, unknown>[]>('*');

    return mapSettingsRow(tenant, updated ?? { ...current, ...updateFields });
  });
}

/**
 * Whether strict (two-person) custody is on for the tenant. Read-only; a tenant with no
 * settings row reads `false`.
 */
export async function isStrictCustodyEnabled(
  conn: Knex | Knex.Transaction,
  tenant: string,
): Promise<boolean> {
  const row = await tenantDb(conn, tenant)
    .table(TABLE)
    .first<{ strict_custody?: unknown } | undefined>('strict_custody');
  return row?.strict_custody === true;
}

/**
 * Sets strict custody for a tenant (tests and later slices; the S27 settings form never calls it).
 * Seeds the row with defaults when absent and touches only `strict_custody`.
 */
export async function setStrictCustody(
  conn: Knex | Knex.Transaction,
  tenant: string,
  strictCustody: boolean,
): Promise<boolean> {
  if (typeof strictCustody !== 'boolean') {
    throw new AssetCheckoutSettingsValidationError('Strict custody must be a boolean', 'strict_custody');
  }
  const now = new Date().toISOString();
  await tenantDb(conn, tenant)
    .table(TABLE)
    .insert({ tenant, strict_custody: strictCustody, created_at: now, updated_at: now })
    .onConflict('tenant')
    .merge({ strict_custody: strictCustody, updated_at: now });
  return strictCustody;
}
