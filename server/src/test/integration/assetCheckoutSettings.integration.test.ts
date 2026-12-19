/**
 * Plan 2026-11-09-asset-checkout-parity — Slice S27 / T014.
 *
 * Real-DB integration coverage for tenant asset checkout settings (`asset_checkout_settings`),
 * `assetCheckoutSettingsModel`, `assetCheckoutSettingsActions`, and checkout engine default
 * period application:
 * - Existing-tenant (backfilled) vs new-tenant defaults (read-only safe without writing)
 * - Updating all settings fields via server actions
 * - `agreement_version` incrementing and `agreement_updated_at` stamping ONLY on `agreement_text` change
 * - `computeAgreementTextHash` matching stored text (`sha256:<hex>`)
 * - Permission checks (`asset:read` allowed to read; `system_settings:update` required to write)
 * - `checkOut` applying `default_checkout_period_days` when `expectedCheckinAt` is omitted,
 *   preserving `null` when explicitly passed `null`, and honoring explicit dates
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { tenantDb } from '@alga-psa/db';
import { checkOut } from '@alga-psa/shared/models/assetCheckoutModel';
import {
  computeAgreementTextHash,
  getAssetCheckoutSettings as getSettingsModel,
} from '@alga-psa/shared/models/assetCheckoutSettingsModel';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn().mockResolvedValue(undefined),
  publishWorkflowEvent: vi.fn().mockResolvedValue(undefined),
}));

const HOOK_TIMEOUT = 180_000;
const columns: Record<string, Record<string, unknown>> = {};
const cleanupTenants = new Set<string>();

const actionAuth = vi.hoisted(() => ({
  tenant: '',
  userId: '',
  permissions: new Set<string>(),
}));

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) =>
      actionAuth.permissions.has(`${resource}:${action}`),
    ),
    withAuth: (action: any) => async (...args: unknown[]) =>
      action({ user_id: actionAuth.userId }, { tenant: actionAuth.tenant }, ...args),
  };
});

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: db, tenant: actionAuth.tenant }),
    withTransaction: async (knex: Knex, callback: (trx: Knex.Transaction) => Promise<unknown>) =>
      knex.transaction(callback),
  };
});

let db: Knex;
let getAssetCheckoutSettings: typeof import('@alga-psa/assets/actions/assetCheckoutSettingsActions').getAssetCheckoutSettings;
let canManageAssetCheckoutSettings: typeof import('@alga-psa/assets/actions/assetCheckoutSettingsActions').canManageAssetCheckoutSettings;
let updateAssetCheckoutSettings: typeof import('@alga-psa/assets/actions/assetCheckoutSettingsActions').updateAssetCheckoutSettings;
let isAssetActionError: typeof import('@alga-psa/assets/actions/assetActionErrors').isAssetActionError;

function hasColumn(name: string, column: string): boolean {
  return Object.prototype.hasOwnProperty.call(columns[name] ?? {}, column);
}

function table(tenant: string, name: string) {
  return tenantDb(db, tenant).table(name);
}

function unscoped(name: string) {
  return tenantDb(db, '__asset_checkout_settings_fixture__').unscoped(
    name,
    'asset checkout settings integration fixture',
  );
}

async function seedTenant(options?: { simulateBackfilledExisting?: boolean }) {
  const tenantId = randomUUID();
  cleanupTenants.add(tenantId);

  await unscoped('tenants').insert({
    tenant: tenantId,
    ...(hasColumn('tenants', 'company_name')
      ? { company_name: 'Checkout Settings PSA' }
      : { client_name: 'Checkout Settings PSA' }),
    email: `acs-${tenantId}@example.com`,
    ...(hasColumn('tenants', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('tenants', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  if (options?.simulateBackfilledExisting) {
    await table(tenantId, 'asset_checkout_settings').insert({
      tenant: tenantId,
      default_requires_acceptance: false,
      email_holders_on_checkout: false,
      email_holders_on_checkin: false,
      notify_effective_holder: false,
    });
  }

  const userId = randomUUID();
  await table(tenantId, 'users').insert({
    tenant: tenantId,
    user_id: userId,
    username: `acs-admin-${tenantId.slice(0, 8)}`,
    hashed_password: 'not-used',
    first_name: 'Casey',
    last_name: 'Admin',
    ...(hasColumn('users', 'email') ? { email: `acs-admin-${tenantId.slice(0, 8)}@example.com` } : {}),
    ...(hasColumn('users', 'user_type') ? { user_type: 'internal' } : {}),
    ...(hasColumn('users', 'is_inactive') ? { is_inactive: false } : {}),
    ...(hasColumn('users', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('users', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  const clientId = randomUUID();
  await table(tenantId, 'clients').insert({
    tenant: tenantId,
    client_id: clientId,
    client_name: 'Northwind Client',
    ...(hasColumn('clients', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('clients', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  const contactId = randomUUID();
  await table(tenantId, 'contacts').insert({
    tenant: tenantId,
    contact_name_id: contactId,
    client_id: clientId,
    full_name: 'Jordan Holder',
    ...(hasColumn('contacts', 'email') ? { email: `jordan-${tenantId.slice(0, 8)}@northwind.example` } : {}),
    ...(hasColumn('contacts', 'contact_kind') ? { contact_kind: 'person' } : {}),
    ...(hasColumn('contacts', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('contacts', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  const assetId = randomUUID();
  await table(tenantId, 'assets').insert({
    tenant: tenantId,
    asset_id: assetId,
    client_id: clientId,
    asset_type: 'workstation',
    asset_tag: `ACS-${tenantId.slice(0, 6)}`,
    name: 'Laptop 01',
    status: 'active',
    ...(hasColumn('assets', 'ownership') ? { ownership: 'client' } : {}),
    ...(hasColumn('assets', 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn('assets', 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  return { tenantId, userId, clientId, contactId, assetId };
}

describe('asset checkout settings integration (S27 / T014)', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection({
      databaseName: 'asset_checkout_settings_integration_test',
      runSeeds: false,
    });

    for (const tableName of ['tenants', 'users', 'clients', 'contacts', 'assets']) {
      columns[tableName] = await db(tableName).columnInfo();
    }

    const actionsMod = await import('@alga-psa/assets/actions/assetCheckoutSettingsActions');
    getAssetCheckoutSettings = actionsMod.getAssetCheckoutSettings;
    canManageAssetCheckoutSettings = actionsMod.canManageAssetCheckoutSettings;
    updateAssetCheckoutSettings = actionsMod.updateAssetCheckoutSettings;

    const errorsMod = await import('@alga-psa/assets/actions/assetActionErrors');
    isAssetActionError = errorsMod.isAssetActionError;
  }, HOOK_TIMEOUT);

  beforeEach(() => {
    actionAuth.permissions = new Set(['asset:read', 'system_settings:read', 'system_settings:update']);
  });

  afterAll(async () => {
    for (const tenantId of cleanupTenants) {
      await table(tenantId, 'checkouts').delete().catch(() => undefined);
      await table(tenantId, 'asset_history').delete().catch(() => undefined);
      await table(tenantId, 'assets').delete().catch(() => undefined);
      await table(tenantId, 'contacts').delete().catch(() => undefined);
      await table(tenantId, 'clients').delete().catch(() => undefined);
      await table(tenantId, 'users').delete().catch(() => undefined);
      await table(tenantId, 'asset_checkout_settings').delete().catch(() => undefined);
      await unscoped('tenants').where({ tenant: tenantId }).delete().catch(() => undefined);
    }
    await db?.destroy();
  });

  it('returns new-tenant defaults without inserting on read, while existing backfilled tenants default emails off', async () => {
    const newTenant = await seedTenant({ simulateBackfilledExisting: false });
    const existingTenant = await seedTenant({ simulateBackfilledExisting: true });

    const newSettings = await getSettingsModel(db, newTenant.tenantId);
    expect(newSettings).toMatchObject({
      tenant: newTenant.tenantId,
      default_checkout_period_days: null,
      reminder_lead_days: 3,
      default_requires_acceptance: false,
      email_holders_on_checkout: true,
      email_holders_on_checkin: true,
      notify_effective_holder: false,
      agreement_text: '',
      agreement_version: 1,
      agreement_text_hash: computeAgreementTextHash(''),
      agreement_updated_at: null,
    });
    // Read-only safe: no row created on read
    expect(
      await table(newTenant.tenantId, 'asset_checkout_settings').first(),
    ).toBeUndefined();

    const existingSettings = await getSettingsModel(db, existingTenant.tenantId);
    expect(existingSettings).toMatchObject({
      tenant: existingTenant.tenantId,
      default_checkout_period_days: null,
      reminder_lead_days: 3,
      default_requires_acceptance: false,
      email_holders_on_checkout: false,
      email_holders_on_checkin: false,
      notify_effective_holder: false,
      agreement_text: '',
      agreement_version: 1,
      agreement_text_hash: computeAgreementTextHash(''),
    });
  });

  it('updates all settings fields, increments agreement_version only on agreement_text changes, and enforces permissions', async () => {
    const fx = await seedTenant({ simulateBackfilledExisting: true });
    actionAuth.tenant = fx.tenantId;
    actionAuth.userId = fx.userId;

    // 1. User with no permissions is denied read and write
    actionAuth.permissions = new Set();
    const deniedRead = await getAssetCheckoutSettings();
    expect(isAssetActionError(deniedRead)).toBe(true);
    expect(await canManageAssetCheckoutSettings()).toBe(false);
    const deniedWrite = await updateAssetCheckoutSettings({ default_checkout_period_days: 14 });
    expect(isAssetActionError(deniedWrite)).toBe(true);

    // 2. Technician with asset:read only can read settings (for CheckOutDialog) but cannot write
    actionAuth.permissions = new Set(['asset:read']);
    const techRead = await getAssetCheckoutSettings();
    expect(isAssetActionError(techRead)).toBe(false);
    expect(await canManageAssetCheckoutSettings()).toBe(false);
    const techWrite = await updateAssetCheckoutSettings({ default_checkout_period_days: 14 });
    expect(isAssetActionError(techWrite)).toBe(true);

    // 3. Admin with system_settings:update can save all fields
    actionAuth.permissions = new Set(['system_settings:read', 'system_settings:update']);
    expect(await canManageAssetCheckoutSettings()).toBe(true);

    const firstSave = await updateAssetCheckoutSettings({
      default_checkout_period_days: 21,
      reminder_lead_days: 5,
      default_requires_acceptance: true,
      email_holders_on_checkout: true,
      email_holders_on_checkin: true,
      notify_effective_holder: true,
      agreement_text: 'Handle this hardware responsibly.',
    });
    expect(isAssetActionError(firstSave)).toBe(false);
    if (isAssetActionError(firstSave)) return;

    expect(firstSave).toMatchObject({
      default_checkout_period_days: 21,
      reminder_lead_days: 5,
      default_requires_acceptance: true,
      email_holders_on_checkout: true,
      email_holders_on_checkin: true,
      notify_effective_holder: true,
      agreement_text: 'Handle this hardware responsibly.',
      agreement_version: 2,
      agreement_text_hash: computeAgreementTextHash('Handle this hardware responsibly.'),
      updated_by: fx.userId,
    });
    expect(firstSave.agreement_updated_at).not.toBeNull();

    // 4. Updating non-agreement fields with identical agreement_text keeps version & timestamp
    const secondSave = await updateAssetCheckoutSettings({
      default_checkout_period_days: 14,
      reminder_lead_days: null,
      agreement_text: 'Handle this hardware responsibly.',
    });
    expect(isAssetActionError(secondSave)).toBe(false);
    if (isAssetActionError(secondSave)) return;

    expect(secondSave.default_checkout_period_days).toBe(14);
    expect(secondSave.reminder_lead_days).toBeNull();
    expect(secondSave.agreement_version).toBe(2);
    expect(secondSave.agreement_updated_at).toBe(firstSave.agreement_updated_at);

    // 5. Updating agreement_text increments version to 3 and updates hash
    const thirdSave = await updateAssetCheckoutSettings({
      agreement_text: 'Updated hardware custody agreement v3.',
    });
    expect(isAssetActionError(thirdSave)).toBe(false);
    if (isAssetActionError(thirdSave)) return;

    expect(thirdSave.agreement_version).toBe(3);
    expect(thirdSave.agreement_text_hash).toBe(
      computeAgreementTextHash('Updated hardware custody agreement v3.'),
    );
    expect(thirdSave.agreement_updated_at).not.toBeNull();

    // 6. Invalid input is rejected cleanly as an AssetActionError
    const invalidSave = await updateAssetCheckoutSettings({ default_checkout_period_days: 0 });
    expect(isAssetActionError(invalidSave)).toBe(true);
  });

  it('applies default_checkout_period_days in checkOut when expectedCheckinAt is omitted while respecting explicit null and explicit dates', async () => {
    const fx = await seedTenant({ simulateBackfilledExisting: true });
    actionAuth.tenant = fx.tenantId;
    actionAuth.userId = fx.userId;

    const saved = await updateAssetCheckoutSettings({ default_checkout_period_days: 10 });
    expect(isAssetActionError(saved)).toBe(false);

    const checkedOutAt = '2026-12-01T12:00:00.000Z';

    // 1. Omitted expectedCheckinAt -> applies 10-day tenant default
    const defaultOut = await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: fx.assetId },
      { kind: 'contact', id: fx.contactId },
      { checkedOutAt, actorUserId: fx.userId },
    );
    expect(defaultOut.checkout.expected_checkin_at).toBe('2026-12-11T12:00:00.000Z');

    // 2. Explicit null -> preserves open-ended null despite tenant default
    const openEndedOut = await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: fx.assetId },
      { kind: 'contact', id: fx.contactId },
      { checkedOutAt, expectedCheckinAt: null, transfer: true, actorUserId: fx.userId },
    );
    expect(openEndedOut.checkout.expected_checkin_at).toBeNull();

    // 3. Explicit date -> uses explicit date
    const explicitOut = await checkOut(
      db,
      fx.tenantId,
      { kind: 'asset', id: fx.assetId },
      { kind: 'contact', id: fx.contactId },
      {
        checkedOutAt,
        expectedCheckinAt: '2026-12-20T09:00:00.000Z',
        transfer: true,
        actorUserId: fx.userId,
      },
    );
    expect(explicitOut.checkout.expected_checkin_at).toBe('2026-12-20T09:00:00.000Z');
  });
});
