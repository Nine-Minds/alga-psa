/**
 * Plan 2026-11-09-asset-checkout-parity — S31 checkout acceptance (T018; F033, F035, F037, F042).
 *
 * Real Postgres. Events are captured at `publishWorkflowEvent`; in-app notifications are written by the real
 * notification helper through the internal-notification subscriber handlers.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { hashAgreementText, tenantDb } from '@alga-psa/db';
import {
  checkIn,
  checkOut,
  markCheckoutAccepted,
  recordCheckoutAcceptanceDecision,
  resendCheckoutAcceptance,
} from '@alga-psa/shared/models/assetCheckoutModel';
import { updateAssetCheckoutSettings } from '@alga-psa/shared/models/assetCheckoutSettingsModel';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

const HOOK_TIMEOUT = 180_000;

const state = vi.hoisted(() => ({
  db: null as unknown as Knex,
  published: [] as Array<{ eventType: string; payload: Record<string, any>; idempotencyKey?: string }>,
  assetCheckoutFlag: true,
}));

vi.mock('@alga-psa/core/features', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core/features')>()),
  evaluateFeatureFlag: vi.fn(async () => ({ status: 'evaluated' as const, enabled: state.assetCheckoutFlag })),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async (input: any) => {
    state.published.push({ eventType: input.eventType, payload: input.payload, idempotencyKey: input.idempotencyKey });
  }),
}));
vi.mock('@/lib/db/db', () => ({ getConnection: async () => state.db }));
vi.mock('@/lib/eventBus', () => ({ getEventBus: () => ({ subscribe: async () => undefined, unsubscribe: async () => undefined }) }));
vi.mock('@alga-psa/notifications/realtime/internalNotificationBroadcaster', () => ({
  broadcastNotification: vi.fn(async () => undefined),
  broadcastNotificationRead: vi.fn(async () => undefined),
  broadcastAllNotificationsRead: vi.fn(async () => undefined),
  broadcastUnreadCount: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/auth', () => {
  const wrap = (fn: any) => async (...args: any[]) =>
    fn({ user_id: 'test', tenant: 'test', user_type: 'internal', roles: [] }, { tenant: 'test' }, ...args);
  return { withAuth: wrap, withOptionalAuth: wrap, hasPermission: async () => true };
});
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

const AGREEMENT = 'I accept responsibility for this equipment.';
const cleanupTenants = new Set<string>();
let db: Knex;

const table = (tenant: string, name: string) => tenantDb(db, tenant).table(name);
const unscoped = (name: string) => tenantDb(db, '__s31_fixture__').unscoped(name, 'S31 acceptance integration fixture');

type Fixture = Awaited<ReturnType<typeof seedTenant>>;

async function seedTenant() {
  const tenant = randomUUID();
  cleanupTenants.add(tenant);
  const tenantCols = await unscoped('tenants').columnInfo();
  await unscoped('tenants').insert({
    tenant,
    ...('company_name' in tenantCols ? { company_name: 'Acceptance PSA' } : { client_name: 'Acceptance PSA' }),
    email: `acceptance-${tenant}@example.com`,
  });

  const userCols = await tenantDb(db, tenant).table('users').columnInfo();
  const actorUserId = randomUUID();
  const otherUserId = randomUUID();
  for (const [id, first, last, key] of [
    [actorUserId, 'Alex', 'Operator', 'actor'],
    [otherUserId, 'Sam', 'Supervisor', 'other'],
  ] as const) {
    await table(tenant, 'users').insert({
      tenant,
      user_id: id,
      username: `acc-${key}-${tenant.slice(0, 8)}`,
      hashed_password: 'not-used',
      first_name: first,
      last_name: last,
      email: `acc-${key}-${tenant.slice(0, 8)}@example.com`,
      ...('user_type' in userCols ? { user_type: 'internal' } : {}),
      ...('is_inactive' in userCols ? { is_inactive: false } : {}),
    });
  }

  const clientId = randomUUID();
  await table(tenant, 'clients').insert({ tenant, client_id: clientId, client_name: 'Acme Corp' });
  const contactId = randomUUID();
  await table(tenant, 'contacts').insert({
    tenant,
    contact_name_id: contactId,
    client_id: clientId,
    full_name: 'Jane Doe',
    email: `jane.${tenant.slice(0, 6)}@acme.example`,
  });
  const locationId = randomUUID();
  await table(tenant, 'client_locations').insert({
    tenant,
    location_id: locationId,
    client_id: clientId,
    location_name: 'Board Room',
    address_line1: '100 Main St',
    city: 'Austin',
    country_code: 'US',
    country_name: 'United States',
    is_active: true,
  });

  const assetIds: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    const assetId = randomUUID();
    assetIds.push(assetId);
    await table(tenant, 'assets').insert({
      tenant,
      asset_id: assetId,
      asset_type: 'unknown',
      client_id: clientId,
      asset_tag: `TAG-${assetId.slice(0, 8)}`,
      name: `Laptop ${i + 1}`,
      status: 'active',
    });
  }

  await updateAssetCheckoutSettings(db, tenant, { agreement_text: AGREEMENT, default_requires_acceptance: true }, actorUserId);
  return { tenant, actorUserId, otherUserId, clientId, contactId, locationId, assetIds };
}

async function checkoutWithAcceptance(fx: Fixture, assetIndex: number, holder?: { kind: 'contact' | 'user' | 'location'; id: string }) {
  const result = await checkOut(
    db,
    fx.tenant,
    { kind: 'asset', id: fx.assetIds[assetIndex] },
    holder ?? { kind: 'contact', id: fx.contactId },
    { actorUserId: fx.actorUserId, source: 'manual', requiresAcceptance: true },
  );
  return result.checkout;
}

const eventsOf = (type: string, checkoutId?: string) =>
  state.published.filter((e) => e.eventType === type && (!checkoutId || e.payload.checkoutId === checkoutId));

describe('asset checkout acceptance (T018)', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection({ runSeeds: false });
    state.db = db;
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    for (const tenant of cleanupTenants) {
      for (const name of [
        'internal_notifications', 'acceptance_decisions', 'acceptance_links', 'acceptance_requests',
        'checkouts', 'asset_history', 'assets', 'asset_checkout_settings', 'client_locations', 'contacts', 'clients', 'users',
      ]) {
        await table(tenant, name).del().catch(() => undefined);
      }
      await unscoped('tenants').where({ tenant }).del().catch(() => undefined);
    }
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  beforeEach(() => {
    state.published.length = 0;
    state.assetCheckoutFlag = true;
  });

  it('creates a pending request carrying the current agreement version and hash, linked on the checkout (F033)', async () => {
    const fx = await seedTenant();
    const checkout = await checkoutWithAcceptance(fx, 0);

    expect(checkout.acceptance_state).toBe('pending');
    expect(checkout.acceptance_request_id).toBeTruthy();
    expect(checkout.state).toBe('open');

    const request = await table(fx.tenant, 'acceptance_requests')
      .where({ request_id: checkout.acceptance_request_id })
      .first();
    expect(request).toMatchObject({
      subject_kind: 'checkout',
      subject_id: checkout.checkout_id,
      contact_id: fx.contactId,
      state: 'pending',
      agreement_text: AGREEMENT,
      agreement_version: '2',
      agreement_hash: hashAgreementText(AGREEMENT),
    });
    // The ASSET_CHECKED_OUT payload reports the pending state.
    expect(eventsOf('ASSET_CHECKED_OUT', checkout.checkout_id)[0].payload.acceptanceState).toBe('pending');

    // A user holder works too; a location holder ignores the option and stays not_required.
    const userCheckout = await checkoutWithAcceptance(fx, 1, { kind: 'user', id: fx.otherUserId });
    expect(userCheckout.acceptance_state).toBe('pending');
    const locationCheckout = await checkoutWithAcceptance(fx, 2, { kind: 'location', id: fx.locationId });
    expect(locationCheckout.acceptance_state).toBe('not_required');
    expect(locationCheckout.acceptance_request_id).toBeNull();

    // Without the flag nothing changes.
    const plain = await checkOut(db, fx.tenant, { kind: 'asset', id: fx.assetIds[3] }, { kind: 'contact', id: fx.contactId }, { actorUserId: fx.actorUserId });
    expect(plain.checkout.acceptance_state).toBe('not_required');
    expect(plain.checkout.acceptance_request_id).toBeNull();
  });

  it('rolls the checkout back when the acceptance request cannot be created (same transaction)', async () => {
    const fx = await seedTenant();
    await table(fx.tenant, 'contacts').where({ contact_name_id: fx.contactId }).update({ email: '' });
    await expect(checkoutWithAcceptance(fx, 0)).rejects.toMatchObject({ code: 'acceptance_recipient_email_missing' });
    const rows = await table(fx.tenant, 'checkouts').where({ item_id: fx.assetIds[0] });
    expect(rows).toHaveLength(0);
    expect(await table(fx.tenant, 'acceptance_requests')).toHaveLength(0);
  });

  it('decline keeps the checkout open, publishes CHECKOUT_DECLINED and notifies the checking-out user (F037, F042)', async () => {
    const fx = await seedTenant();
    const checkout = await checkoutWithAcceptance(fx, 0);
    const request = await table(fx.tenant, 'acceptance_requests').where({ request_id: checkout.acceptance_request_id }).first();

    const result = await recordCheckoutAcceptanceDecision(db, fx.tenant, {
      requestId: request.request_id,
      decision: 'declined',
      method: 'portal',
      signer: { name: 'Jane Doe' },
      comment: 'This is not mine',
      agreementHash: request.agreement_hash,
      contactId: fx.contactId,
    });
    expect(result.created).toBe(true);
    expect(result.checkout?.acceptance_state).toBe('declined');

    const row = await table(fx.tenant, 'checkouts').where({ checkout_id: checkout.checkout_id }).first();
    expect(row).toMatchObject({ state: 'open', acceptance_state: 'declined' });
    expect(row.checked_in_at).toBeNull();
    const declined = eventsOf('CHECKOUT_DECLINED', checkout.checkout_id);
    expect(declined).toHaveLength(1);
    expect(declined[0].payload).toMatchObject({ method: 'portal', acceptanceRequestId: request.request_id, comment: 'This is not mine' });

    // A repeat of the same decision is a no-op: nothing more is published.
    const again = await recordCheckoutAcceptanceDecision(db, fx.tenant, {
      requestId: request.request_id, decision: 'declined', method: 'portal', agreementHash: request.agreement_hash,
    });
    expect(again.created).toBe(false);
    expect(eventsOf('CHECKOUT_DECLINED', checkout.checkout_id)).toHaveLength(1);

    const { internalNotificationSubscriberTestHarness: harness } = await import(
      '../../lib/eventBus/subscribers/internalNotificationSubscriber'
    );
    await harness.handleCheckoutDeclined({ eventType: 'CHECKOUT_DECLINED', payload: { ...declined[0].payload, tenantId: fx.tenant } } as any);
    const notes = await table(fx.tenant, 'internal_notifications').where({ user_id: fx.actorUserId });
    expect(notes).toHaveLength(1);
    expect(notes[0].title).toContain('Jane Doe');
    expect(notes[0].title).toContain('Laptop 1');
    // The holder is not an MSP user here; only the user who did the checkout is notified.
    expect(await table(fx.tenant, 'internal_notifications').whereNot({ user_id: fx.actorUserId })).toHaveLength(0);
  });

  it('MSP mark-accepted records an msp_marked decision with the note and publishes CHECKOUT_ACCEPTED once (F035, F037)', async () => {
    const fx = await seedTenant();
    const checkout = await checkoutWithAcceptance(fx, 0);

    await expect(markCheckoutAccepted(db, fx.tenant, checkout.checkout_id, { actorUserId: fx.actorUserId, note: '  ' }))
      .rejects.toMatchObject({ code: 'acceptance_note_required' });

    const result = await markCheckoutAccepted(db, fx.tenant, checkout.checkout_id, {
      actorUserId: fx.actorUserId,
      note: 'Signed the paper form at the front desk',
    });
    expect(result.checkout?.acceptance_state).toBe('accepted');
    const decision = await table(fx.tenant, 'acceptance_decisions').where({ request_id: checkout.acceptance_request_id }).first();
    expect(decision).toMatchObject({
      decision: 'accepted',
      method: 'msp_marked',
      comment: 'Signed the paper form at the front desk',
      actor_user_id: fx.actorUserId,
      signer_name: 'Alex Operator',
    });
    expect((await table(fx.tenant, 'checkouts').where({ checkout_id: checkout.checkout_id }).first()).acceptance_state).toBe('accepted');
    const accepted = eventsOf('CHECKOUT_ACCEPTED', checkout.checkout_id);
    expect(accepted).toHaveLength(1);
    expect(accepted[0].payload).toMatchObject({ method: 'msp_marked', signerName: 'Alex Operator' });

    // Already decided: clear error, no second decision, no second event; resend is refused too.
    await expect(markCheckoutAccepted(db, fx.tenant, checkout.checkout_id, { actorUserId: fx.otherUserId, note: 'again' }))
      .rejects.toMatchObject({ code: 'acceptance_already_decided' });
    await expect(resendCheckoutAcceptance(db, fx.tenant, checkout.checkout_id, { actorUserId: fx.actorUserId }))
      .rejects.toMatchObject({ code: 'acceptance_already_decided' });
    expect(eventsOf('CHECKOUT_ACCEPTED', checkout.checkout_id)).toHaveLength(1);
    expect(await table(fx.tenant, 'acceptance_decisions').where({ request_id: checkout.acceptance_request_id })).toHaveLength(1);
  });

  it('refuses the holder marking their own checkout accepted (separation of duties)', async () => {
    const fx = await seedTenant();
    const checkout = await checkoutWithAcceptance(fx, 0, { kind: 'user', id: fx.otherUserId });
    await expect(markCheckoutAccepted(db, fx.tenant, checkout.checkout_id, { actorUserId: fx.otherUserId, note: 'me' }))
      .rejects.toMatchObject({ code: 'self_custody_forbidden' });
  });

  it('after a decline the MSP can mark accepted: a new request is opened and the declined one stays on record', async () => {
    const fx = await seedTenant();
    const checkout = await checkoutWithAcceptance(fx, 0);
    const first = await table(fx.tenant, 'acceptance_requests').where({ request_id: checkout.acceptance_request_id }).first();
    await recordCheckoutAcceptanceDecision(db, fx.tenant, {
      requestId: first.request_id, decision: 'declined', method: 'portal', agreementHash: first.agreement_hash,
    });
    const result = await markCheckoutAccepted(db, fx.tenant, checkout.checkout_id, { actorUserId: fx.actorUserId, note: 'Confirmed by phone' });
    expect(result.checkout?.acceptance_state).toBe('accepted');
    expect(result.checkout?.acceptance_request_id).not.toBe(first.request_id);
    expect((await table(fx.tenant, 'acceptance_requests').where({ request_id: first.request_id }).first()).state).toBe('declined');
  });

  it('resend revokes the old link as superseded and issues a new valid one (F035)', async () => {
    const fx = await seedTenant();
    const checkout = await checkoutWithAcceptance(fx, 0);

    const first = await resendCheckoutAcceptance(db, fx.tenant, checkout.checkout_id, { actorUserId: fx.actorUserId });
    const second = await resendCheckoutAcceptance(db, fx.tenant, checkout.checkout_id, { actorUserId: fx.actorUserId });
    expect(second.requestId).toBe(first.requestId);
    expect(second.linkId).not.toBe(first.linkId);
    expect(second.token).not.toBe(first.token);

    const links = await table(fx.tenant, 'acceptance_links').where({ request_id: first.requestId }).orderBy('created_at');
    expect(links).toHaveLength(2);
    const oldLink = links.find((l: any) => l.link_id === first.linkId);
    const newLink = links.find((l: any) => l.link_id === second.linkId);
    expect(oldLink.revoked_at).not.toBeNull();
    expect(oldLink.revoked_reason).toBe('superseded');
    expect(newLink.revoked_at).toBeNull();
    expect(new Date(newLink.expires_at).getTime()).toBeGreaterThan(Date.now());
    // No email machinery is touched, and no decision event is published.
    expect(eventsOf('CHECKOUT_ACCEPTED')).toHaveLength(0);
  });

  it('checking in with acceptance pending cancels the request and revokes its links', async () => {
    const fx = await seedTenant();
    const checkout = await checkoutWithAcceptance(fx, 0);
    const resent = await resendCheckoutAcceptance(db, fx.tenant, checkout.checkout_id, { actorUserId: fx.actorUserId });

    const out = await checkIn(db, fx.tenant, checkout.checkout_id, { actorUserId: fx.actorUserId });
    expect(out.checkout.state).toBe('closed');
    const request = await table(fx.tenant, 'acceptance_requests').where({ request_id: checkout.acceptance_request_id }).first();
    expect(request.state).toBe('cancelled');
    const link = await table(fx.tenant, 'acceptance_links').where({ link_id: resent.linkId }).first();
    expect(link.revoked_reason).toBe('cancelled');
    expect(await table(fx.tenant, 'acceptance_requests').where({ state: 'pending' })).toHaveLength(0);
  });

  it('notifies the checking-out user for the overdue phase only (F042)', async () => {
    const fx = await seedTenant();
    const checkout = await checkoutWithAcceptance(fx, 0);
    const { internalNotificationSubscriberTestHarness: harness } = await import(
      '../../lib/eventBus/subscribers/internalNotificationSubscriber'
    );
    const base = {
      tenantId: fx.tenant,
      checkoutId: checkout.checkout_id,
      itemKind: 'asset',
      itemId: fx.assetIds[0],
      assetId: fx.assetIds[0],
      clientId: fx.clientId,
      holderKind: 'contact',
      holderId: fx.contactId,
      holderName: 'Jane Doe',
      expectedCheckinAt: '2026-12-01T00:00:00.000Z',
      daysUntilDue: 0,
    };
    for (const phase of ['reminder', 'due'] as const) {
      await harness.handleCheckinDueOverdue({ eventType: 'ASSET_CHECKIN_DUE', payload: { ...base, phase } } as any);
    }
    expect(await table(fx.tenant, 'internal_notifications')).toHaveLength(0);

    await harness.handleCheckinDueOverdue({ eventType: 'ASSET_CHECKIN_DUE', payload: { ...base, phase: 'overdue' } } as any);
    const notes = await table(fx.tenant, 'internal_notifications');
    expect(notes).toHaveLength(1);
    expect(notes[0].user_id).toBe(fx.actorUserId);
    expect(notes[0].title).toContain('Laptop 1');

    // A checkout that has since been closed does not notify.
    await checkIn(db, fx.tenant, checkout.checkout_id, { actorUserId: fx.actorUserId });
    await harness.handleCheckinDueOverdue({ eventType: 'ASSET_CHECKIN_DUE', payload: { ...base, phase: 'overdue' } } as any);
    expect(await table(fx.tenant, 'internal_notifications')).toHaveLength(1);
  });

  it('creates no overdue notification when asset-checkout is off, even for an open checkout with checked_out_by', async () => {
    const fx = await seedTenant();
    const checkout = await checkoutWithAcceptance(fx, 0);
    const { internalNotificationSubscriberTestHarness: harness } = await import(
      '../../lib/eventBus/subscribers/internalNotificationSubscriber'
    );
    state.assetCheckoutFlag = false;
    await harness.handleCheckinDueOverdue({
      eventType: 'ASSET_CHECKIN_DUE',
      payload: {
        tenantId: fx.tenant,
        checkoutId: checkout.checkout_id,
        itemKind: 'asset',
        itemId: fx.assetIds[0],
        assetId: fx.assetIds[0],
        clientId: fx.clientId,
        holderKind: 'contact',
        holderId: fx.contactId,
        holderName: 'Jane Doe',
        expectedCheckinAt: '2026-12-01T00:00:00.000Z',
        daysUntilDue: 0,
        phase: 'overdue',
      },
    } as any);
    expect(await table(fx.tenant, 'internal_notifications')).toHaveLength(0);
  });
});
