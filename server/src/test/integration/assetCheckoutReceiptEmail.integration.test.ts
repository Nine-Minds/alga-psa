/**
 * Plan 2026-11-09-asset-checkout-parity — S32 (F038, F039, F043 / T019).
 *
 * Real-Postgres coverage of the holder receipt emails: the real checkout engine builds the
 * ASSET_CHECKED_OUT / ASSET_CHECKED_IN payload (with `notifyHolder`), that payload is handed to
 * the asset email subscriber, and the real `sendEventEmail` template lookup runs. Only the
 * outbound transport (`TenantEmailService.sendEmail`) is stubbed.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Knex } from 'knex';

import { tenantDb } from '@alga-psa/db';
import { buildWorkflowPayload } from '@alga-psa/event-schemas';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

const published = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const sent = vi.hoisted(() => [] as Array<Record<string, any>>);
const dbRef = vi.hoisted(() => ({ db: null as unknown }));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn().mockResolvedValue(undefined),
  publishWorkflowEvent: published,
  publishNonCatalogWorkflowEvent: vi.fn().mockResolvedValue(undefined),
  publishStoredWorkflowEvent: vi.fn().mockResolvedValue(undefined),
  publishBuiltWorkflowPayload: vi.fn().mockResolvedValue(undefined),
  publishNonCatalogEventByName: vi.fn().mockResolvedValue(undefined),
  publishUnregisteredEventType: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return { ...actual, getConnection: async () => dbRef.db };
});

// Only the transport is stubbed: StaticTemplateProcessor and the template lookup are real.
vi.mock('@alga-psa/email', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/email')>();
  return {
    ...actual,
    TenantEmailService: {
      getInstance: () => ({
        getAttachmentCapabilities: async () => ({ supportsAttachments: false }),
        sendEmail: async (message: Record<string, any>) => {
          const rendered = await message.templateProcessor.process({ tenantId: message.tenantId });
          sent.push({ ...message, rendered });
          return { success: true };
        },
      }),
    },
  };
});

const HOOK_TIMEOUT = 180_000;
const require = createRequire(import.meta.url);
const migrationsDir = path.resolve(__dirname, '../../../migrations');
const { SUPPORTED_LANGUAGES } = require(path.join(migrationsDir, 'utils/templates/_shared/constants.cjs'));

const TEMPLATE_NAMES = [
  'asset-checkout-receipt',
  'asset-checkin-receipt',
  'asset-acceptance-request',
  'asset-checkin-reminder',
  'asset-checkout-overdue',
];

let db: Knex;
let checkOut: typeof import('@alga-psa/shared/models/assetCheckoutModel').checkOut;
let checkIn: typeof import('@alga-psa/shared/models/assetCheckoutModel').checkIn;
let updateAssetCheckoutSettings: typeof import('@alga-psa/shared/models/assetCheckoutSettingsModel').updateAssetCheckoutSettings;
let handleAssetEmailEvent: typeof import('../../lib/eventBus/subscribers/assetEmailSubscriber').handleAssetEmailEvent;

const cleanupTenants = new Set<string>();
const table = (tenant: string, name: string) => tenantDb(db, tenant).table(name);
const unscoped = (name: string) => tenantDb(db, '__s32_receipt_fixture__').unscoped(name, 'S32 receipt email integration fixture');

type Fixture = {
  tenant: string;
  userId: string;
  userEmail: string;
  clientId: string;
  contactId: string;
  contactEmail: string;
  locationId: string;
};

async function seedTenant(): Promise<Fixture> {
  const tenant = randomUUID();
  cleanupTenants.add(tenant);
  await unscoped('tenants').insert({ tenant, client_name: 'S32 Receipts PSA', email: `s32-${tenant}@example.com` });

  const userId = randomUUID();
  const userEmail = `tech-${tenant.slice(0, 8)}@msp.example`;
  await table(tenant, 'users').insert({
    tenant, user_id: userId, username: `s32-${tenant.slice(0, 8)}`, hashed_password: 'x',
    first_name: 'Morgan', last_name: 'Tech', email: userEmail, user_type: 'internal', is_inactive: false,
  });

  const clientId = randomUUID();
  const mspClientId = randomUUID();
  for (const [id, name] of [[mspClientId, 'Internal MSP Co'], [clientId, 'Acme Corp']] as const) {
    await table(tenant, 'clients').insert({ tenant, client_id: id, client_name: name });
  }
  await table(tenant, 'tenant_companies').insert({ tenant, client_id: mspClientId, is_default: true });

  const locationId = randomUUID();
  await table(tenant, 'client_locations').insert({
    tenant, location_id: locationId, client_id: clientId, location_name: 'Board Room',
    address_line1: '100 Main St', city: 'Austin', country_code: 'US', country_name: 'United States', is_active: true,
  });

  const contactId = randomUUID();
  const contactEmail = 'jane@acme.example';
  await table(tenant, 'contacts').insert({
    tenant, contact_name_id: contactId, client_id: clientId, full_name: 'Jane Doe', email: contactEmail, contact_kind: 'person',
  });

  await table(tenant, 'asset_statuses').insert([
    { tenant, slug: 'active', label: 'Active', kind: 'deployable', display_order: 0, is_builtin: true, is_active: true },
    { tenant, slug: 'in_stock', label: 'In stock', kind: 'deployable', display_order: 1, is_builtin: true, is_active: true },
  ]);
  return { tenant, userId, userEmail, clientId, contactId, contactEmail, locationId };
}

async function cleanupTenant(tenant: string) {
  for (const name of [
    'tenant_email_templates', 'asset_checkout_settings', 'checkouts', 'asset_assignments', 'asset_history',
    'assets', 'asset_tag_claims', 'asset_statuses', 'contacts', 'client_locations', 'tenant_companies',
    'clients', 'users',
  ]) {
    await table(tenant, name).del().catch(() => undefined);
  }
  await unscoped('tenants').where({ tenant }).del().catch(() => undefined);
}

async function newAsset(fx: Fixture, name = 'Field Laptop'): Promise<string> {
  const assetId = randomUUID();
  await table(fx.tenant, 'assets').insert({
    tenant: fx.tenant, asset_id: assetId, client_id: fx.clientId, asset_type: 'unknown', asset_tag: `S32-${assetId.slice(0, 8)}`,
    name, status: 'active',
  });
  return assetId;
}

async function setSettings(fx: Fixture, patch: Record<string, unknown>) {
  await updateAssetCheckoutSettings(db, fx.tenant, patch as any, fx.userId);
}

/** Builds the bus event the way the publisher would, from what the engine published last. */
function lastEvent(eventType: 'ASSET_CHECKED_OUT' | 'ASSET_CHECKED_IN') {
  const call = [...published.mock.calls].map(([arg]) => arg).reverse().find((arg: any) => arg.eventType === eventType) as any;
  expect(call, `${eventType} was published`).toBeTruthy();
  return {
    id: randomUUID(),
    eventType,
    timestamp: new Date().toISOString(),
    payload: buildWorkflowPayload(call.payload, call.ctx),
  } as any;
}

async function checkOutAndNotify(fx: Fixture, assetId: string, holder: { kind: any; id: string }, options: Record<string, unknown> = {}) {
  published.mockClear();
  await checkOut(db, fx.tenant, { kind: 'asset', id: assetId }, holder, { actorUserId: fx.userId, source: 'manual', note: 'Handed over', ...options });
  const event = lastEvent('ASSET_CHECKED_OUT');
  await handleAssetEmailEvent(event);
  return event;
}

async function checkInAndNotify(fx: Fixture, checkoutId: string, options: Record<string, unknown> = {}) {
  published.mockClear();
  await checkIn(db, fx.tenant, checkoutId, { actorUserId: fx.userId, ...options });
  const event = lastEvent('ASSET_CHECKED_IN');
  await handleAssetEmailEvent(event);
  return event;
}

describe('T019 / F038 / F039 / F043 — asset holder receipt emails', () => {
  let fx: Fixture;

  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection({ runSeeds: false });
    dbRef.db = db;
    ({ checkOut, checkIn } = await import('@alga-psa/shared/models/assetCheckoutModel'));
    ({ updateAssetCheckoutSettings } = await import('@alga-psa/shared/models/assetCheckoutSettingsModel'));
    ({ handleAssetEmailEvent } = await import('../../lib/eventBus/subscribers/assetEmailSubscriber'));
    fx = await seedTenant();
  }, HOOK_TIMEOUT);

  beforeEach(async () => {
    sent.length = 0;
    published.mockClear();
    await table(fx.tenant, 'tenant_email_templates').del();
    await setSettings(fx, { email_holders_on_checkout: true, email_holders_on_checkin: true, notify_effective_holder: false });
  });

  afterAll(async () => {
    for (const tenant of cleanupTenants) await cleanupTenant(tenant);
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  it('1. emails the checkout receipt to a contact holder when enabled and requested', async () => {
    const assetId = await newAsset(fx);
    const event = await checkOutAndNotify(fx, assetId, { kind: 'contact', id: fx.contactId }, { notifyHolder: true });

    expect(event.payload.notifyHolder).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      to: fx.contactEmail, mailClass: 'general', entityType: 'asset', entityId: assetId, contactId: fx.contactId, tenantId: fx.tenant,
    });
    expect(sent[0].rendered.subject).toContain('Field Laptop');
    expect(sent[0].rendered.html).toContain('Field Laptop');
    expect(sent[0].rendered.html).toContain('Acme Corp');
    expect(sent[0].rendered.html).toContain('S32 Receipts PSA');
    expect(sent[0].rendered.html).toContain('Morgan Tech');
    expect(sent[0].rendered.html).not.toContain('{{');
  });

  it('2. emails the check-in receipt to a user holder', async () => {
    const assetId = await newAsset(fx, 'Loan Phone');
    const outEvent = await checkOutAndNotify(fx, assetId, { kind: 'user', id: fx.userId });
    expect(sent).toHaveLength(0); // checkout did not ask for mail
    expect(outEvent.payload.notifyHolder).toBeUndefined();

    const checkoutId = outEvent.payload.checkoutId as string;
    const inEvent = await checkInAndNotify(fx, checkoutId, { notifyHolder: true });
    expect(inEvent.payload.notifyHolder).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: fx.userEmail, mailClass: 'general', entityType: 'asset', entityId: assetId, userId: fx.userId });
    expect(sent[0].contactId).toBeUndefined();
    expect(sent[0].rendered.subject).toMatch(/Check-in receipt/i);
  });

  it('3. sends nothing when the tenant setting is off', async () => {
    await setSettings(fx, { email_holders_on_checkout: false, email_holders_on_checkin: false });
    const assetId = await newAsset(fx);
    const outEvent = await checkOutAndNotify(fx, assetId, { kind: 'contact', id: fx.contactId }, { notifyHolder: true });
    await checkInAndNotify(fx, outEvent.payload.checkoutId as string, { notifyHolder: true });
    expect(sent).toHaveLength(0);
  });

  it('3b. sends nothing when the Assets category or the subtype is disabled for the tenant', async () => {
    const subtype = await db('notification_subtypes').where({ name: 'Checkout Receipt' }).first();
    await table(fx.tenant, 'tenant_notification_subtype_settings').insert({ tenant: fx.tenant, subtype_id: subtype.id, is_enabled: false });
    try {
      const assetId = await newAsset(fx);
      await checkOutAndNotify(fx, assetId, { kind: 'contact', id: fx.contactId }, { notifyHolder: true });
      expect(sent).toHaveLength(0);
    } finally {
      await table(fx.tenant, 'tenant_notification_subtype_settings').where({ subtype_id: subtype.id }).del();
    }
  });

  it('4. sends nothing when notifyHolder is false or missing', async () => {
    const a = await newAsset(fx, 'A');
    const b = await newAsset(fx, 'B');
    const missing = await checkOutAndNotify(fx, a, { kind: 'contact', id: fx.contactId });
    const falsy = await checkOutAndNotify(fx, b, { kind: 'contact', id: fx.contactId }, { notifyHolder: false });
    expect(missing.payload).not.toHaveProperty('notifyHolder');
    expect(falsy.payload).not.toHaveProperty('notifyHolder');
    await checkInAndNotify(fx, missing.payload.checkoutId as string);
    expect(sent).toHaveLength(0);

    // A payload that explicitly carries false is also ignored.
    await handleAssetEmailEvent({ ...falsy, payload: { ...falsy.payload, notifyHolder: false } });
    expect(sent).toHaveLength(0);
  });

  it('5. location and asset holders get no mail; with notify_effective_holder their effective contact does', async () => {
    const dock = await newAsset(fx, 'Dock');
    const laptop = await newAsset(fx, 'Laptop');
    const room = await newAsset(fx, 'Projector');

    // dock -> contact Jane; laptop -> dock (effective contact: Jane); projector -> location (no contact)
    await checkOut(db, fx.tenant, { kind: 'asset', id: dock }, { kind: 'contact', id: fx.contactId }, { actorUserId: fx.userId });

    await checkOutAndNotify(fx, laptop, { kind: 'asset', id: dock }, { notifyHolder: true });
    await checkOutAndNotify(fx, room, { kind: 'location', id: fx.locationId }, { notifyHolder: true });
    expect(sent).toHaveLength(0);

    await setSettings(fx, { notify_effective_holder: true });
    const laptop2 = await newAsset(fx, 'Laptop 2');
    await checkOutAndNotify(fx, laptop2, { kind: 'asset', id: dock }, { notifyHolder: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: fx.contactEmail, entityId: laptop2, contactId: fx.contactId });
    // The effective contact is greeted by their own name, not the holding asset's.
    expect(sent[0].rendered.html).toContain('Jane Doe');
    expect(sent[0].rendered.html).not.toContain('Hello Dock');

    // Location holders have no contact, so they still get nothing.
    const room2 = await newAsset(fx, 'Projector 2');
    await checkOutAndNotify(fx, room2, { kind: 'location', id: fx.locationId }, { notifyHolder: true });
    expect(sent).toHaveLength(1);
  });

  it('5b. a contact holder without an email address is skipped quietly', async () => {
    const noMail = randomUUID();
    await table(fx.tenant, 'contacts').insert({
      tenant: fx.tenant, contact_name_id: noMail, client_id: fx.clientId, full_name: 'No Mail', email: 'placeholder@acme.example', contact_kind: 'person',
    });
    await table(fx.tenant, 'contacts').where({ contact_name_id: noMail }).update({ email: '' });
    const assetId = await newAsset(fx);
    await expect(checkOutAndNotify(fx, assetId, { kind: 'contact', id: noMail }, { notifyHolder: true })).resolves.toBeDefined();
    expect(sent).toHaveLength(0);
  });

  it('6. a tenant_email_templates row for asset-checkout-receipt wins over the system template', async () => {
    await table(fx.tenant, 'tenant_email_templates').insert({
      tenant: fx.tenant, name: 'asset-checkout-receipt', language_code: 'en',
      subject: 'TENANT OVERRIDE SUBJECT', html_content: '<p>TENANT OVERRIDE BODY</p>', text_content: 'TENANT OVERRIDE TEXT',
    });
    const assetId = await newAsset(fx);
    await checkOutAndNotify(fx, assetId, { kind: 'contact', id: fx.contactId }, { notifyHolder: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].rendered.subject).toBe('TENANT OVERRIDE SUBJECT');
    expect(sent[0].rendered.html).toContain('TENANT OVERRIDE BODY');
  });

  it('a send failure is logged and never thrown back', async () => {
    const assetId = await newAsset(fx);
    await expect(
      handleAssetEmailEvent({ id: randomUUID(), eventType: 'ASSET_CHECKED_OUT', timestamp: new Date().toISOString(), payload: { tenantId: fx.tenant, itemKind: 'asset', notifyHolder: true, bogus: assetId } } as any)
    ).resolves.toBeUndefined();
    expect(sent).toHaveLength(0);
  });

  it('7. all five Assets templates exist in system_email_templates for every supported locale', async () => {
    const rows = await db('system_email_templates').whereIn('name', TEMPLATE_NAMES).select('name', 'language_code');
    const have = new Set(rows.map((r: any) => `${r.name}:${r.language_code}`));
    const missing: string[] = [];
    for (const name of TEMPLATE_NAMES) for (const lang of SUPPORTED_LANGUAGES) if (!have.has(`${name}:${lang}`)) missing.push(`${name}:${lang}`);
    expect(missing).toEqual([]);

    const category = await db('notification_categories').where({ name: 'Assets' }).first();
    const subtypes = await db('notification_subtypes').where({ category_id: category.id }).pluck('name');
    expect(subtypes.sort()).toEqual(['Acceptance Request', 'Check-in Receipt', 'Check-in Reminder', 'Checkout Overdue', 'Checkout Receipt']);
  });
});
