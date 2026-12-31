/**
 * Plan 2026-11-09-asset-checkout-parity — S34 (F041 / T020).
 *
 * Real-Postgres coverage of the check-in reminder / overdue holder emails: ASSET_CHECKIN_DUE events
 * (built from the real source's occurrences) are handed to the asset email subscriber and the real
 * `sendEventEmail` template lookup runs. Only the outbound transport and the feature flag are stubbed.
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
const failure = vi.hoisted(() => ({ next: false }));
const flag = vi.hoisted(() => ({ on: true, calls: [] as unknown[] }));

vi.mock('../../lib/feature-flags/featureFlags', () => ({
  featureFlags: { isEnabled: async (name: string, ctx: unknown) => { flag.calls.push([name, ctx]); return flag.on; } },
}));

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
          if (failure.next) { failure.next = false; throw new Error('transport down'); }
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

let db: Knex;
let checkOut: typeof import('@alga-psa/shared/models/assetCheckoutModel').checkOut;
let checkIn: typeof import('@alga-psa/shared/models/assetCheckoutModel').checkIn;
let updateCheckoutExpectedCheckin: typeof import('@alga-psa/shared/models/assetCheckoutModel').updateCheckoutExpectedCheckin;
let updateAssetCheckoutSettings: typeof import('@alga-psa/shared/models/assetCheckoutSettingsModel').updateAssetCheckoutSettings;
let handleAssetEmailEvent: typeof import('../../lib/eventBus/subscribers/assetEmailSubscriber').handleAssetEmailEvent;
let checkinDueOccurrencesFor: typeof import('../../../../packages/jobs/src/lib/dateTriggers/sources/assetCheckinDue').checkinDueOccurrencesFor;

const cleanupTenants = new Set<string>();
const table = (tenant: string, name: string) => tenantDb(db, tenant).table(name);
const unscoped = (name: string) => tenantDb(db, '__s34_due_fixture__').unscoped(name, 'S34 check-in due email integration fixture');

type Fixture = { tenant: string; userId: string; userEmail: string; clientId: string; contactId: string; contactEmail: string; locationId: string };

async function seedTenant(): Promise<Fixture> {
  const tenant = randomUUID();
  cleanupTenants.add(tenant);
  await unscoped('tenants').insert({ tenant, client_name: 'S34 Reminders PSA', email: `s34-${tenant}@example.com` });
  const userId = randomUUID();
  const userEmail = `tech-${tenant.slice(0, 8)}@msp.example`;
  await table(tenant, 'users').insert({
    tenant, user_id: userId, username: `s34-${tenant.slice(0, 8)}`, hashed_password: 'x',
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
    'tenant_email_templates', 'tenant_notification_subtype_settings', 'tenant_notification_category_settings', 'user_notification_preferences',
    'asset_checkout_settings', 'checkouts', 'asset_assignments', 'asset_history',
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
    tenant: fx.tenant, asset_id: assetId, client_id: fx.clientId, asset_type: 'unknown', asset_tag: `S34-${assetId.slice(0, 8)}`,
    name, status: 'active',
  });
  return assetId;
}

async function setSettings(fx: Fixture, patch: Record<string, unknown>) {
  await updateAssetCheckoutSettings(db, fx.tenant, patch as any, fx.userId);
}

const dayOffset = (days: number) => new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() + days)).toISOString();

type Phase = 'reminder' | 'due' | 'overdue';

/** Checks `assetId` out and returns a bus event for `phase`, built from the real source's occurrence payload. */
async function openCheckout(fx: Fixture, assetId: string, holder: { kind: any; id: string }, expectedCheckinAt: string) {
  const result = await checkOut(db, fx.tenant, { kind: 'asset', id: assetId }, holder, {
    actorUserId: fx.userId, source: 'manual', note: 'Handed over', expectedCheckinAt,
  });
  return (result as any).checkout.checkout_id as string;
}

function dueEvent(fx: Fixture, checkoutId: string, assetId: string, holder: { kind: string; id: string }, phase: Phase, expectedCheckinAt: string, overrides: Record<string, unknown> = {}) {
  const occurrences = checkinDueOccurrencesFor({
    checkout_id: checkoutId, item_kind: 'asset', item_id: assetId, asset_id: assetId, asset_name: 'x', client_id: fx.clientId, client_name: 'Acme Corp',
    holder_kind: holder.kind, holder_id: holder.id, expected_checkin_at: expectedCheckinAt, reminder_lead_days: 3, timezone: 'UTC',
  });
  const occurrence = occurrences.find((o) => (o.payload as any).phase === phase)!;
  return {
    id: randomUUID(),
    eventType: 'ASSET_CHECKIN_DUE',
    timestamp: new Date().toISOString(),
    payload: buildWorkflowPayload(
      { ...(occurrence.payload as Record<string, unknown>), ...overrides } as any,
      { tenantId: fx.tenant, actor: { actorType: 'SYSTEM' } } as any,
    ),
  } as any;
}

async function notifyDue(fx: Fixture, holder: { kind: any; id: string }, phase: Phase, due: string, opts: { assetName?: string; overrides?: Record<string, unknown>; mutate?: (checkoutId: string) => Promise<void> } = {}) {
  const assetId = await newAsset(fx, opts.assetName);
  const checkoutId = await openCheckout(fx, assetId, holder, due);
  if (opts.mutate) await opts.mutate(checkoutId);
  await handleAssetEmailEvent(dueEvent(fx, checkoutId, assetId, holder, phase, due, opts.overrides));
  return { assetId, checkoutId };
}

describe('T020 / F041 — asset check-in reminder and overdue emails', () => {
  let fx: Fixture;
  const contact = () => ({ kind: 'contact', id: fx.contactId });

  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection({ runSeeds: false });
    dbRef.db = db;
    ({ checkOut, checkIn, updateCheckoutExpectedCheckin } = await import('@alga-psa/shared/models/assetCheckoutModel'));
    ({ updateAssetCheckoutSettings } = await import('@alga-psa/shared/models/assetCheckoutSettingsModel'));
    ({ handleAssetEmailEvent } = await import('../../lib/eventBus/subscribers/assetEmailSubscriber'));
    ({ checkinDueOccurrencesFor } = await import('../../../../packages/jobs/src/lib/dateTriggers/sources/assetCheckinDue'));
    fx = await seedTenant();
  }, HOOK_TIMEOUT);

  beforeEach(async () => {
    sent.length = 0;
    flag.on = true;
    flag.calls.length = 0;
    await table(fx.tenant, 'tenant_email_templates').del();
    await setSettings(fx, { email_holders_on_checkout: true, email_holders_on_checkin: false, notify_effective_holder: false, reminder_lead_days: 3 });
  });

  afterAll(async () => {
    for (const tenant of cleanupTenants) await cleanupTenant(tenant);
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  it('1. reminder reaches a contact holder with the reminder template and checkout context', async () => {
    const due = dayOffset(3);
    const { assetId } = await notifyDue(fx, contact(), 'reminder', due);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: fx.contactEmail, mailClass: 'general', entityType: 'asset', entityId: assetId, contactId: fx.contactId, tenantId: fx.tenant });
    expect(flag.calls[0]).toEqual(['asset-checkout', expect.objectContaining({ tenantId: fx.tenant })]);
    expect(sent[0].rendered.subject).toContain('Field Laptop');
    expect(sent[0].rendered.html).toContain('Acme Corp');
    expect(sent[0].rendered.html).toContain('S34 Reminders PSA');
    expect(sent[0].rendered.html).toContain('Morgan Tech');
    expect(sent[0].rendered.html).toContain('Handed over');
    expect(sent[0].rendered.html).not.toContain('{{');
  });

  it('2. reminder reaches a user holder; an inactive user gets nothing', async () => {
    await notifyDue(fx, { kind: 'user', id: fx.userId }, 'reminder', dayOffset(3));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: fx.userEmail, userId: fx.userId });
    expect(sent[0].contactId).toBeUndefined();

    sent.length = 0;
    try {
      await notifyDue(fx, { kind: 'user', id: fx.userId }, 'reminder', dayOffset(4), {
        mutate: async () => { await table(fx.tenant, 'users').where({ user_id: fx.userId }).update({ is_inactive: true }); },
      });
      expect(sent).toHaveLength(0);
    } finally {
      await table(fx.tenant, 'users').where({ user_id: fx.userId }).update({ is_inactive: false });
    }
  });

  it('3. overdue sends the overdue template with overdue.days in whole tenant-local days (at least 1)', async () => {
    await notifyDue(fx, contact(), 'overdue', dayOffset(-3));
    expect(sent).toHaveLength(1);
    expect(sent[0].rendered.subject).toMatch(/Overdue/);
    expect(sent[0].rendered.subject).toContain('3 day(s)');
    expect(sent[0].rendered.html).toContain('<strong>3</strong>');
    expect(sent[0].rendered.html).not.toContain('{{');

    sent.length = 0;
    await notifyDue(fx, contact(), 'overdue', dayOffset(-1));
    expect(sent[0].rendered.subject).toContain('1 day(s)');

    // A timed deadline that passed minutes ago is still at least 1 day.
    sent.length = 0;
    await notifyDue(fx, contact(), 'overdue', new Date(Date.now() - 5 * 60_000).toISOString());
    expect(sent).toHaveLength(1);
    expect(sent[0].rendered.subject).toContain('1 day(s)');
  });

  it('4. the due phase sends nothing', async () => {
    await notifyDue(fx, contact(), 'due', dayOffset(0));
    expect(sent).toHaveLength(0);
  });

  it('5. sends nothing when the asset-checkout flag is off', async () => {
    flag.on = false;
    await notifyDue(fx, contact(), 'reminder', dayOffset(3));
    await notifyDue(fx, contact(), 'overdue', dayOffset(-2));
    expect(flag.calls.length).toBeGreaterThan(0);
    expect(sent).toHaveLength(0);
  });

  it('6. sends nothing when email_holders_on_checkout is off, or reminders are off', async () => {
    await setSettings(fx, { email_holders_on_checkout: false, email_holders_on_checkin: true });
    await notifyDue(fx, contact(), 'reminder', dayOffset(3));
    await notifyDue(fx, contact(), 'overdue', dayOffset(-2));
    expect(sent).toHaveLength(0);

    // Lead time off: a reminder is dropped, an overdue notice still goes out.
    await setSettings(fx, { email_holders_on_checkout: true, reminder_lead_days: null });
    await notifyDue(fx, contact(), 'reminder', dayOffset(3));
    expect(sent).toHaveLength(0);
    await notifyDue(fx, contact(), 'overdue', dayOffset(-2));
    expect(sent).toHaveLength(1);
  });

  it('7. sends nothing when the subtype or the Assets category is disabled, or the user opted out', async () => {
    const reminder = await db('notification_subtypes').where({ name: 'Check-in Reminder' }).first();
    const overdue = await db('notification_subtypes').where({ name: 'Checkout Overdue' }).first();

    await table(fx.tenant, 'tenant_notification_subtype_settings').insert({ tenant: fx.tenant, subtype_id: reminder.id, is_enabled: false });
    try {
      await notifyDue(fx, contact(), 'reminder', dayOffset(3));
      expect(sent).toHaveLength(0);
      // The overdue subtype is separate and still on.
      await notifyDue(fx, contact(), 'overdue', dayOffset(-2));
      expect(sent).toHaveLength(1);
    } finally {
      await table(fx.tenant, 'tenant_notification_subtype_settings').where({ subtype_id: reminder.id }).del();
    }

    sent.length = 0;
    await table(fx.tenant, 'tenant_notification_category_settings').insert({ tenant: fx.tenant, category_id: overdue.category_id, is_enabled: false });
    try {
      await notifyDue(fx, contact(), 'overdue', dayOffset(-2));
      await notifyDue(fx, contact(), 'reminder', dayOffset(3));
      expect(sent).toHaveLength(0);
    } finally {
      await table(fx.tenant, 'tenant_notification_category_settings').where({ category_id: overdue.category_id }).del();
    }

    await table(fx.tenant, 'user_notification_preferences').insert({ tenant: fx.tenant, user_id: fx.userId, subtype_id: reminder.id, is_enabled: false });
    try {
      await notifyDue(fx, { kind: 'user', id: fx.userId }, 'reminder', dayOffset(3));
      expect(sent).toHaveLength(0);
    } finally {
      await table(fx.tenant, 'user_notification_preferences').where({ user_id: fx.userId }).del();
    }
  });

  it('8. location and asset holders get nothing; with notify_effective_holder the effective contact does; client holders never', async () => {
    const dock = await newAsset(fx, 'Dock');
    await checkOut(db, fx.tenant, { kind: 'asset', id: dock }, contact(), { actorUserId: fx.userId });

    await notifyDue(fx, { kind: 'asset', id: dock }, 'reminder', dayOffset(3));
    await notifyDue(fx, { kind: 'location', id: fx.locationId }, 'reminder', dayOffset(3));
    expect(sent).toHaveLength(0);

    await setSettings(fx, { notify_effective_holder: true });
    await notifyDue(fx, { kind: 'asset', id: dock }, 'overdue', dayOffset(-2));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: fx.contactEmail, contactId: fx.contactId });
    expect(sent[0].rendered.html).toContain('Jane Doe');

    sent.length = 0;
    await notifyDue(fx, { kind: 'location', id: fx.locationId }, 'overdue', dayOffset(-2));
    expect(sent).toHaveLength(0);

    // A holder row with a client kind (never valid for assets via the engine) is ignored by the recipient rules.
    const assetId = await newAsset(fx);
    const checkoutId = await openCheckout(fx, assetId, contact(), dayOffset(3));
    await table(fx.tenant, 'checkouts').where({ checkout_id: checkoutId }).update({ holder_kind: 'client', holder_id: fx.clientId });
    await handleAssetEmailEvent(dueEvent(fx, checkoutId, assetId, contact(), 'reminder', dayOffset(3)));
    expect(sent).toHaveLength(0);
  });

  it('8b. a contact holder without an email address is skipped quietly', async () => {
    const noMail = randomUUID();
    await table(fx.tenant, 'contacts').insert({ tenant: fx.tenant, contact_name_id: noMail, client_id: fx.clientId, full_name: 'No Mail', email: 'placeholder@acme.example', contact_kind: 'person' });
    await table(fx.tenant, 'contacts').where({ contact_name_id: noMail }).update({ email: '' });
    await notifyDue(fx, { kind: 'contact', id: noMail }, 'reminder', dayOffset(3));
    expect(sent).toHaveLength(0);
  });

  it('9. non-asset item kinds send nothing', async () => {
    for (const itemKind of ['license', 'product']) {
      await notifyDue(fx, contact(), 'reminder', dayOffset(3), { overrides: { itemKind } });
    }
    expect(sent).toHaveLength(0);
  });

  it('10. a checkout that was checked in sends nothing', async () => {
    await notifyDue(fx, contact(), 'overdue', dayOffset(-2), {
      mutate: async (checkoutId) => { await checkIn(db, fx.tenant, checkoutId, { actorUserId: fx.userId }); },
    });
    expect(sent).toHaveLength(0);
  });

  it('11. a stale emission (the due date moved since) sends nothing; the re-armed one does', async () => {
    const assetId = await newAsset(fx);
    const oldDue = dayOffset(3);
    const newDue = dayOffset(7);
    const checkoutId = await openCheckout(fx, assetId, contact(), oldDue);
    await updateCheckoutExpectedCheckin(db, fx.tenant, checkoutId, newDue, { actorUserId: fx.userId } as any);

    await handleAssetEmailEvent(dueEvent(fx, checkoutId, assetId, contact(), 'reminder', oldDue));
    expect(sent).toHaveLength(0);

    await handleAssetEmailEvent(dueEvent(fx, checkoutId, assetId, contact(), 'reminder', newDue));
    expect(sent).toHaveLength(1);
  });

  it('12. a tenant_email_templates row for asset-checkin-reminder / asset-checkout-overdue wins over the system template', async () => {
    for (const name of ['asset-checkin-reminder', 'asset-checkout-overdue']) {
      await table(fx.tenant, 'tenant_email_templates').insert({
        tenant: fx.tenant, name, language_code: 'en',
        subject: `OVERRIDE ${name}`, html_content: `<p>BODY ${name}</p>`, text_content: `TEXT ${name}`,
      });
    }
    await notifyDue(fx, contact(), 'reminder', dayOffset(3));
    await notifyDue(fx, contact(), 'overdue', dayOffset(-2));
    expect(sent.map((m) => m.rendered.subject)).toEqual(['OVERRIDE asset-checkin-reminder', 'OVERRIDE asset-checkout-overdue']);
  });

  it('13. a send failure is logged and never thrown back', async () => {
    await expect(
      handleAssetEmailEvent({ id: randomUUID(), eventType: 'ASSET_CHECKIN_DUE', timestamp: new Date().toISOString(), payload: { tenantId: fx.tenant, itemKind: 'asset', phase: 'overdue', bogus: true } } as any)
    ).resolves.toBeUndefined();
    expect(sent).toHaveLength(0);

    // A transport failure after all gates pass is swallowed too.
    const assetId = await newAsset(fx);
    const due = dayOffset(3);
    const checkoutId = await openCheckout(fx, assetId, contact(), due);
    const event = dueEvent(fx, checkoutId, assetId, contact(), 'reminder', due);
    failure.next = true;
    await expect(handleAssetEmailEvent(event)).resolves.toBeUndefined();
    expect(failure.next).toBe(false); // the transport was reached and threw
    expect(sent).toHaveLength(0);
  });

  it('14. reminder and overdue templates exist in system_email_templates for every supported locale (also receipt test 7)', async () => {
    const names = ['asset-checkin-reminder', 'asset-checkout-overdue'];
    const rows = await db('system_email_templates').whereIn('name', names).select('name', 'language_code');
    const have = new Set(rows.map((r: any) => `${r.name}:${r.language_code}`));
    const missing: string[] = [];
    for (const name of names) for (const lang of SUPPORTED_LANGUAGES) if (!have.has(`${name}:${lang}`)) missing.push(`${name}:${lang}`);
    expect(missing).toEqual([]);
  });
});
