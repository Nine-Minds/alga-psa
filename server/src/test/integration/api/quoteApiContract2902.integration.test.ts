import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { NextRequest } from 'next/server';

import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';

// alga-2026-0002902: the quote REST API dropped quote-item location_id, published
// the wrong create-body field names (notes/terms instead of internal_notes/
// terms_and_conditions, both silently stripped), rejected a negative unit_price
// with a bare min-0 error, and offered no way to archive a quote while DELETE
// refused drafts over their own activity rows. These tests drive the real
// controller handlers against real rows and pin every one of those behaviours.

let testDb: Knex;
vi.mock('@/lib/db/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/db')>();
  return {
    ...actual,
    getConnection: vi.fn(async () => testDb),
  };
});

const quoteRules = vi.hoisted(() => ({
  forTenant: new Map<string, (action: string, apiKeyId?: string | null) => unknown[]>(),
}));
vi.mock('@alga-psa/authorization/bundles/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/authorization/bundles/service')>();
  return {
    ...actual,
    resolveBundleNarrowingRulesForEvaluation: async (...args: Parameters<typeof actual.resolveBundleNarrowingRulesForEvaluation>) => {
      const rule = quoteRules.forTenant.get(args[1].subject.tenant);
      return rule ? rule(args[1].resource.action, args[1].subject.apiKeyId) : actual.resolveBundleNarrowingRulesForEvaluation(...args);
    },
  };
});

const { ApiQuoteController } = await import('@/lib/api/controllers/ApiQuoteController');

let db: Knex;
const tenantsToCleanup = new Set<string>();

function tenantTable(tenantId: string, table: string) {
  return tenantDb(db, tenantId).table(table);
}

function tenantRows() {
  return tenantDb(db, '__test_tenant_fixture__')
    .unscoped('tenants', 'test fixture creates and removes tenant rows');
}

async function cleanupTenant(tenantId: string): Promise<void> {
  quoteRules.forTenant.delete(tenantId);
  await tenantTable(tenantId, 'tenant_settings').del();
  await tenantTable(tenantId, 'quote_access_links').del();
  await tenantTable(tenantId, 'quote_activities').del();
  await tenantTable(tenantId, 'quote_items').del();
  await tenantTable(tenantId, 'quotes').del();
  await tenantTable(tenantId, 'next_number').where({ entity_type: 'QUOTE' }).del();
  await tenantTable(tenantId, 'client_locations').del();
  await tenantTable(tenantId, 'clients').del();
  await tenantTable(tenantId, 'user_roles').del();
  await tenantTable(tenantId, 'role_permissions').del();
  await tenantTable(tenantId, 'roles').del();
  await tenantTable(tenantId, 'permissions').del();
  await tenantTable(tenantId, 'users').del();
  await tenantRows().where({ tenant: tenantId }).del();
}

interface Fixture {
  tenantId: string;
  userId: string;
  clientId: string;
  locationId: string;
  otherClientId: string;
  otherLocationId: string;
  user: { user_id: string; user_type: string; tenant: string };
}

async function insertClient(tenantId: string, name: string): Promise<string> {
  const clientId = uuidv4();
  await tenantTable(tenantId, 'clients').insert({
    tenant: tenantId,
    client_id: clientId,
    client_name: `${name} ${clientId.slice(0, 8)}`,
  });
  return clientId;
}

// ux_client_locations_default_per_client allows one default per client, so
// only the first location of a client may claim it.
async function insertLocation(
  tenantId: string,
  clientId: string,
  name: string,
  isDefault = true,
): Promise<string> {
  const locationId = uuidv4();
  await tenantTable(tenantId, 'client_locations').insert({
    tenant: tenantId,
    location_id: locationId,
    client_id: clientId,
    location_name: name,
    address_line1: `${name} Road 1`,
    city: 'Emerald City',
    country_code: 'US',
    country_name: 'United States',
    is_default: isDefault,
    is_active: true,
  });
  return locationId;
}

async function createFixture(): Promise<Fixture> {
  const tenantId = uuidv4();
  const userId = uuidv4();
  const roleId = uuidv4();
  tenantsToCleanup.add(tenantId);

  await tenantRows().insert({
    tenant: tenantId,
    client_name: `Quote 2902 Tenant ${tenantId.slice(0, 8)}`,
    email: `tenant-${tenantId.slice(0, 8)}@example.com`,
  });
  await tenantTable(tenantId, 'users').insert({
    tenant: tenantId,
    user_id: userId,
    username: `quote-2902-${tenantId.slice(0, 8)}`,
    hashed_password: 'not-used',
    user_type: 'internal',
    email: `user-${tenantId.slice(0, 8)}@example.com`,
  });
  await tenantTable(tenantId, 'roles').insert({
    tenant: tenantId,
    role_id: roleId,
    role_name: `Quote 2902 Role ${tenantId.slice(0, 8)}`,
    msp: true,
    client: false,
  });
  await tenantTable(tenantId, 'user_roles').insert({ tenant: tenantId, user_id: userId, role_id: roleId });
  for (const [resource, action] of [
    ['billing', 'create'],
    ['billing', 'read'],
    ['billing', 'update'],
    ['billing', 'delete'],
    ['quotes', 'approve'],
  ]) {
    const permissionId = uuidv4();
    await tenantTable(tenantId, 'permissions').insert({
      tenant: tenantId, permission_id: permissionId, resource, action, msp: true, client: false,
    });
    await tenantTable(tenantId, 'role_permissions').insert({ tenant: tenantId, role_id: roleId, permission_id: permissionId });
  }

  const clientId = await insertClient(tenantId, 'Leap Forward');
  const otherClientId = await insertClient(tenantId, 'Somebody Else');

  return {
    tenantId,
    userId,
    clientId,
    locationId: await insertLocation(tenantId, clientId, 'Head Office'),
    otherClientId,
    otherLocationId: await insertLocation(tenantId, otherClientId, 'Not Yours'),
    user: { user_id: userId, user_type: 'internal', tenant: tenantId },
  };
}

function controllerFor(fixture: Fixture, apiKeyId = uuidv4()) {
  const controller = new ApiQuoteController();
  // API-key validation is not under test; stub it to hand back the request with a context.
  vi.spyOn(controller as any, 'authenticate').mockImplementation(async (req: any) => {
    req.context = {
      tenant: fixture.tenantId,
      userId: fixture.userId,
      user: fixture.user,
      apiKeyId,
    };
    return req;
  });
  return controller;
}

function buildRequest(
  url: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  body?: unknown,
  params?: Record<string, string>,
): NextRequest {
  const req = new NextRequest(`https://example.test${url}`, {
    method,
    headers: { 'x-api-key': 'test', 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (params) {
    (req as any).params = Promise.resolve(params);
  }
  return req;
}

async function createQuote(fixture: Fixture, body: Record<string, unknown>) {
  const response = await controllerFor(fixture).create()(
    buildRequest('/api/v1/quotes', 'POST', body),
  );
  return { response, payload: await response.json().catch(() => null) };
}

async function quoteRow(fixture: Fixture, quoteId: string) {
  return tenantTable(fixture.tenantId, 'quotes').where({ quote_id: quoteId }).first();
}

async function setQuoteStatus(fixture: Fixture, quoteId: string, status: string) {
  await tenantTable(fixture.tenantId, 'quotes').where({ quote_id: quoteId }).update({ status });
}

describe('API quote contract gaps (alga-2026-0002902)', () => {
  beforeAll(async () => {
    db = await createTestDbConnection();
    testDb = db;
  }, 600_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const tenantId of tenantsToCleanup) {
      await cleanupTenant(tenantId);
    }
    tenantsToCleanup.clear();
  });

  afterAll(async () => {
    if (db) {
      await db.destroy();
    }
  });

  describe('quote item location_id', () => {
    it('persists and returns location_id for an inline item and a later PUT', async () => {
      const fixture = await createFixture();
      const { response, payload } = await createQuote(fixture, {
        client_id: fixture.clientId,
        title: 'Location carrying quote',
        items: [{ description: 'Onsite support', quantity: 1, unit_price: 25_000, location_id: fixture.locationId }],
      });

      expect(response.status).toBe(201);
      const quoteId = payload.data.quote_id;

      const created = await tenantTable(fixture.tenantId, 'quote_items').where({ quote_id: quoteId }).first();
      expect(created.location_id).toBe(fixture.locationId);

      const listed = await controllerFor(fixture).listItems()(
        buildRequest(`/api/v1/quotes/${quoteId}/items`, 'GET', undefined, { id: quoteId }),
      );
      expect(listed.status).toBe(200);
      expect((await listed.json()).data[0].location_id).toBe(fixture.locationId);

      const secondLocationId = await insertLocation(fixture.tenantId, fixture.clientId, 'Branch', false);
      const updated = await controllerFor(fixture).updateItem()(
        buildRequest(
          `/api/v1/quotes/${quoteId}/items/${created.quote_item_id}`,
          'PUT',
          { location_id: secondLocationId },
          { id: quoteId, itemId: created.quote_item_id },
        ),
      );

      expect(updated.status).toBe(200);
      expect((await updated.json()).data.location_id).toBe(secondLocationId);
    });

    it('persists location_id on an item added through POST /items', async () => {
      const fixture = await createFixture();
      const { payload } = await createQuote(fixture, { client_id: fixture.clientId, title: 'Added item quote' });
      const quoteId = payload.data.quote_id;

      const response = await controllerFor(fixture).addItem()(
        buildRequest(
          `/api/v1/quotes/${quoteId}/items`,
          'POST',
          { description: 'Rack install', quantity: 2, unit_price: 10_000, location_id: fixture.locationId },
          { id: quoteId },
        ),
      );

      expect(response.status).toBe(201);
      expect((await response.json()).data.location_id).toBe(fixture.locationId);
    });

    it('rejects a location belonging to another client with 400', async () => {
      const fixture = await createFixture();

      const inline = await createQuote(fixture, {
        client_id: fixture.clientId,
        title: 'Cross client location',
        items: [{ description: 'Onsite support', quantity: 1, unit_price: 1_000, location_id: fixture.otherLocationId }],
      });
      expect(inline.response.status).toBe(400);
      expect(inline.payload.error.message).toContain('location_id');
      expect(await tenantTable(fixture.tenantId, 'quotes').count('* as count').first()).toMatchObject({ count: '0' });

      const { payload } = await createQuote(fixture, { client_id: fixture.clientId, title: 'Good quote' });
      const quoteId = payload.data.quote_id;

      const added = await controllerFor(fixture).addItem()(
        buildRequest(
          `/api/v1/quotes/${quoteId}/items`,
          'POST',
          { description: 'Onsite support', quantity: 1, unit_price: 1_000, location_id: fixture.otherLocationId },
          { id: quoteId },
        ),
      );
      expect(added.status).toBe(400);

      const good = await controllerFor(fixture).addItem()(
        buildRequest(
          `/api/v1/quotes/${quoteId}/items`,
          'POST',
          { description: 'Onsite support', quantity: 1, unit_price: 1_000 },
          { id: quoteId },
        ),
      );
      const itemId = (await good.json()).data.quote_item_id;

      const updated = await controllerFor(fixture).updateItem()(
        buildRequest(
          `/api/v1/quotes/${quoteId}/items/${itemId}`,
          'PUT',
          { location_id: fixture.otherLocationId },
          { id: quoteId, itemId },
        ),
      );
      expect(updated.status).toBe(400);
      const untouched = await tenantTable(fixture.tenantId, 'quote_items').where({ quote_item_id: itemId }).first();
      expect(untouched.location_id).toBeNull();
    });
  });

  describe('create body field names', () => {
    it('persists terms_and_conditions and internal_notes sent under their real names', async () => {
      const fixture = await createFixture();
      const { response, payload } = await createQuote(fixture, {
        client_id: fixture.clientId,
        title: 'Notes quote',
        internal_notes: 'Margin is thin here',
        client_notes: 'Thanks for the opportunity',
        terms_and_conditions: 'Net 30, prices valid 30 days',
      });

      expect(response.status).toBe(201);
      expect(payload.data).toMatchObject({
        internal_notes: 'Margin is thin here',
        client_notes: 'Thanks for the opportunity',
        terms_and_conditions: 'Net 30, prices valid 30 days',
      });

      const row = await quoteRow(fixture, payload.data.quote_id);
      expect(row.internal_notes).toBe('Margin is thin here');
      expect(row.terms_and_conditions).toBe('Net 30, prices valid 30 days');
    });

    it('maps the deprecated notes/terms aliases and ignores quote_number', async () => {
      const fixture = await createFixture();
      const { response, payload } = await createQuote(fixture, {
        client_id: fixture.clientId,
        title: 'Legacy alias quote',
        notes: 'Came in under the old field name',
        terms: 'Old terms field',
        quote_number: 'CALLER-SUPPLIED-1',
      });

      expect(response.status).toBe(201);
      expect(payload.data.internal_notes).toBe('Came in under the old field name');
      expect(payload.data.terms_and_conditions).toBe('Old terms field');
      // Quote numbers are server-assigned; a caller-supplied one must not land.
      expect(payload.data.quote_number).not.toBe('CALLER-SUPPLIED-1');
      expect(payload.data.quote_number).toBeTruthy();
    });

    it('prefers the canonical field when both it and its alias are sent', async () => {
      const fixture = await createFixture();
      const { payload } = await createQuote(fixture, {
        client_id: fixture.clientId,
        title: 'Both names quote',
        internal_notes: 'canonical',
        notes: 'alias',
      });

      expect(payload.data.internal_notes).toBe('canonical');
    });

    it('rejects an unknown top-level key with 400 instead of dropping it', async () => {
      const fixture = await createFixture();
      const { response, payload } = await createQuote(fixture, {
        client_id: fixture.clientId,
        title: 'Typo quote',
        terms_and_condtions: 'misspelled on purpose',
      });

      expect(response.status).toBe(400);
      expect(JSON.stringify(payload.error)).toContain('terms_and_condtions');
      expect(await tenantTable(fixture.tenantId, 'quotes').count('* as count').first()).toMatchObject({ count: '0' });
    });
  });

  it('refuses opportunity_id on create and update; the opportunity link routes own that field', async () => {
    const fixture = await createFixture();
    const refused = await createQuote(fixture, {
      client_id: fixture.clientId, title: 'Linked on create', opportunity_id: uuidv4(),
    });
    expect(refused.response.status).toBe(400);
    expect(JSON.stringify(refused.payload.error)).toContain('opportunity_id');

    const { payload } = await createQuote(fixture, { client_id: fixture.clientId, title: 'Unlinked' });
    const id = payload.data.quote_id;
    const update = await controllerFor(fixture).update()(
      buildRequest(`/api/v1/quotes/${id}`, 'PUT', { title: 'Linked on update', opportunity_id: uuidv4() }, { id }),
    );
    expect(update.status).toBe(400);
    expect(await update.text()).toContain('opportunity_id');
    expect(await quoteRow(fixture, id)).toMatchObject({ title: 'Unlinked', opportunity_id: null });
  });

  it('refuses to resend a quote that was never sent, even when no approval is required', async () => {
    const fixture = await createFixture();
    const { payload } = await createQuote(fixture, { client_id: fixture.clientId, title: 'Never sent' });
    const id = payload.data.quote_id;
    const resend = () => controllerFor(fixture).resend()(
      buildRequest(`/api/v1/quotes/${id}/resend`, 'POST', {}, { id }),
    );
    for (const status of ['draft', 'approved']) {
      await setQuoteStatus(fixture, id, status);
      expect((await resend()).status).toBe(409);
      expect(await quoteRow(fixture, id)).toMatchObject({ status, sent_at: null });
    }
    await setQuoteStatus(fixture, id, 'sent');
    expect((await resend()).status).toBe(200);
  });

  describe('unit_price validation', () => {
    it('explains the is_discount convention when a negative unit_price is sent', async () => {
      const fixture = await createFixture();
      const { payload } = await createQuote(fixture, { client_id: fixture.clientId, title: 'Discount quote' });
      const quoteId = payload.data.quote_id;

      const response = await controllerFor(fixture).addItem()(
        buildRequest(
          `/api/v1/quotes/${quoteId}/items`,
          'POST',
          { description: 'Loyalty discount', quantity: 1, unit_price: -5_000 },
          { id: quoteId },
        ),
      );

      expect(response.status).toBe(400);
      const body = await response.json();
      const issues = JSON.stringify(body.error.details);
      expect(issues).toContain('is_discount');
      expect(issues).toContain('minor units');
    });

    it('accepts the documented fixed-discount shape', async () => {
      const fixture = await createFixture();
      const { payload } = await createQuote(fixture, { client_id: fixture.clientId, title: 'Discount quote' });
      const quoteId = payload.data.quote_id;

      const response = await controllerFor(fixture).addItem()(
        buildRequest(
          `/api/v1/quotes/${quoteId}/items`,
          'POST',
          {
            description: 'Loyalty discount',
            quantity: 1,
            unit_price: 5_000,
            is_discount: true,
            discount_type: 'fixed',
          },
          { id: quoteId },
        ),
      );

      expect(response.status).toBe(201);
      expect((await response.json()).data).toMatchObject({ is_discount: true, discount_type: 'fixed' });
    });
  });

  describe('archive and delete', () => {
    it('archives a draft, stamping archived_at and a status_changed activity', async () => {
      const fixture = await createFixture();
      const { payload } = await createQuote(fixture, { client_id: fixture.clientId, title: 'Archive me' });
      const quoteId = payload.data.quote_id;

      const response = await controllerFor(fixture).archive()(
        buildRequest(`/api/v1/quotes/${quoteId}/archive`, 'POST', undefined, { id: quoteId }),
      );

      expect(response.status).toBe(200);
      expect((await response.json()).data.status).toBe('archived');

      const row = await quoteRow(fixture, quoteId);
      expect(row.status).toBe('archived');
      expect(row.archived_at).toBeTruthy();

      const activity = await tenantTable(fixture.tenantId, 'quote_activities')
        .where({ quote_id: quoteId, activity_type: 'status_changed' })
        .first();
      expect(activity.metadata).toMatchObject({ previous_status: 'draft', next_status: 'archived' });
    });

    it.each(['cancelled', 'rejected', 'expired'])('archives a %s quote', async (status) => {
      const fixture = await createFixture();
      const { payload } = await createQuote(fixture, { client_id: fixture.clientId, title: `Archive from ${status}` });
      const quoteId = payload.data.quote_id;
      await setQuoteStatus(fixture, quoteId, status);

      const response = await controllerFor(fixture).archive()(
        buildRequest(`/api/v1/quotes/${quoteId}/archive`, 'POST', undefined, { id: quoteId }),
      );

      expect(response.status).toBe(200);
      expect((await quoteRow(fixture, quoteId)).status).toBe('archived');
    });

    it('refuses to archive a sent quote with 409', async () => {
      const fixture = await createFixture();
      const { payload } = await createQuote(fixture, { client_id: fixture.clientId, title: 'Already out' });
      const quoteId = payload.data.quote_id;
      await setQuoteStatus(fixture, quoteId, 'sent');

      const response = await controllerFor(fixture).archive()(
        buildRequest(`/api/v1/quotes/${quoteId}/archive`, 'POST', undefined, { id: quoteId }),
      );

      expect(response.status).toBe(409);
      expect((await quoteRow(fixture, quoteId)).status).toBe('sent');
    });

    it('deletes a draft that round-tripped through approval', async () => {
      const fixture = await createFixture();
      const { payload } = await createQuote(fixture, { client_id: fixture.clientId, title: 'Round trip draft' });
      const quoteId = payload.data.quote_id;

      const submitted = await controllerFor(fixture).submitForApproval()(
        buildRequest(`/api/v1/quotes/${quoteId}/submit-for-approval`, 'POST', undefined, { id: quoteId }),
      );
      expect(submitted.status).toBe(200);

      const sentBack = await controllerFor(fixture).requestChanges()(
        buildRequest(`/api/v1/quotes/${quoteId}/request-changes`, 'POST', { reason: 'Lower the rate' }, { id: quoteId }),
      );
      expect(sentBack.status).toBe(200);

      // Both halves of the round trip left activity rows behind; they must not
      // block the delete of a quote that is still a draft.
      const activityTypes = await tenantTable(fixture.tenantId, 'quote_activities')
        .where({ quote_id: quoteId })
        .pluck('activity_type');
      expect(activityTypes).toContain('status_changed');
      expect(activityTypes).toContain('approval_changes_requested');

      const response = await controllerFor(fixture).delete()(
        buildRequest(`/api/v1/quotes/${quoteId}`, 'DELETE', undefined, { id: quoteId }),
      );

      expect(response.status).toBe(204);
      expect(await quoteRow(fixture, quoteId)).toBeUndefined();
    });

    it('names the blocking rows and the archive alternative in the DELETE 409', async () => {
      const fixture = await createFixture();
      const { payload } = await createQuote(fixture, { client_id: fixture.clientId, title: 'Sent quote' });
      const quoteId = payload.data.quote_id;
      await setQuoteStatus(fixture, quoteId, 'sent');

      const response = await controllerFor(fixture).delete()(
        buildRequest(`/api/v1/quotes/${quoteId}`, 'DELETE', undefined, { id: quoteId }),
      );

      expect(response.status).toBe(409);
      const body = await response.json();
      expect(body.error.code).toBe('CONFLICT');
      expect(body.error.details.code).toBe('DEPENDENCIES_EXIST');
      expect(body.error.details.dependencies.map((dependency: any) => dependency.type)).toContain('quote_state');
      expect(body.error.details.alternatives.map((alternative: any) => alternative.action)).toContain('archive');
      expect(await quoteRow(fixture, quoteId)).toBeTruthy();
    });
  });

  describe('quote security admission and projection', () => {
    describe.each(['resend', 'remind'] as const)('REST %s validity', (operation) => {
      it.each(['yesterday', 'today', 'tomorrow', 'no expiry'] as const)('checks %s before effects', async (validity) => {
        const { mint } = await import('../../../../../packages/billing/src/services/quoteAccessLinks');
        const publishers = await import('@alga-psa/event-bus/publishers');
        const publish = vi.spyOn(publishers, 'publishWorkflowEvent').mockResolvedValue(undefined);
        const { TenantEmailService } = await import('@alga-psa/email');
        const emailService = vi.spyOn(TenantEmailService, 'getInstance');
        const fixture = await createFixture();
        const { payload } = await createQuote(fixture, { title: 'REST expiry check', client_id: fixture.clientId });
        const id = payload.data.quote_id;
        const quotes = tenantTable(fixture.tenantId, 'quotes');
        const validUntil = new Date();
        validUntil.setUTCDate(validUntil.getUTCDate() + (validity === 'yesterday' ? -1 : validity === 'tomorrow' ? 1 : 0));
        await quotes.where({ quote_id: id }).update({
          status: 'sent', valid_until: validity === 'no expiry' ? null : validUntil.toISOString().slice(0, 10),
        });
        const { link } = await mint(db, fixture.tenantId, {
          quote: { ...(await quoteRow(fixture, id)), valid_until: null },
          recipient: { contactId: null, email: 'rest-expiry@example.test' },
        });
        const controller = controllerFor(fixture);
        const invoke = () => controller[operation]()(
          buildRequest(`/api/v1/quotes/${id}/${operation}`, 'POST', {}, { id }),
        );
        const audit = () => tenantTable(fixture.tenantId, 'quote_activities').where({ quote_id: id });

        const result = await invoke();
        if (validity === 'yesterday') {
          expect(result.status).toBe(409);
          expect(await quoteRow(fixture, id)).toMatchObject({ status: 'expired', expired_at: expect.anything() });
          expect(await tenantTable(fixture.tenantId, 'quote_access_links').where({ quote_id: id })).toMatchObject([
            { link_id: link.link_id, revoked_at: expect.anything(), revoked_reason: 'cancelled' },
          ]);
          expect(await audit().whereIn('activity_type', ['resent', 'reminder_sent'])).toHaveLength(0);
          expect((await invoke()).status).toBe(409);
          expect(await audit().where({ activity_type: 'expired' })).toMatchObject([
            { performed_by: null, metadata: { previous_status: 'sent' } },
          ]);
          expect(publish.mock.calls.map(([event]) => event.eventType)).toEqual(['QUOTE_EXPIRED']);
          expect(emailService).not.toHaveBeenCalled();
        } else {
          expect(result.status).toBe(200);
          expect(await quoteRow(fixture, id)).toMatchObject({ status: 'sent', expired_at: null });
          expect(await audit().where({ activity_type: 'expired' })).toHaveLength(0);
          expect(await audit().where({ activity_type: 'reminder_sent' })).toHaveLength(operation === 'remind' ? 1 : 0);
        }
      });
    });

    it.each([
      { redactedFields: [], hideRecipient: false, hideStatus: false },
      { redactedFields: ['clients.billing_email'], hideRecipient: true, hideStatus: false },
      { redactedFields: ['quotes.status'], hideRecipient: false, hideStatus: true },
      { redactedFields: ['billing.contact_id', 'status'], hideRecipient: true, hideStatus: true },
      { redactedFields: ['recipients'], hideRecipient: true, hideStatus: false },
      { redactedFields: ['values.recipients'], hideRecipient: true, hideStatus: false },
      { redactedFields: ['quotes.recipients'], hideRecipient: true, hideStatus: false },
      { redactedFields: ['billing.recipients'], hideRecipient: true, hideStatus: false },
    ])('projects persisted audit copies on REST detail, version and activity reads under $redactedFields',
      async ({ redactedFields, hideRecipient, hideStatus }) => {
        const fixture = await createFixture();
        const { payload } = await createQuote(fixture, { title: 'REST audit check', client_id: fixture.clientId });
        const id = payload.data.quote_id;
        const recipient = 'rest-audit@example.test';
        await tenantTable(fixture.tenantId, 'quote_activities').insert([
          { tenant: fixture.tenantId, quote_id: id, activity_type: 'resent', description: `Quote resent to ${recipient}`,
            metadata: { recipients: [recipient], message_id: `message-for-${recipient}` } },
          { tenant: fixture.tenantId, quote_id: id, activity_type: 'reminder_sent', description: 'Quote reminder attempted',
            metadata: { failed_recipients: [recipient], deliveries: [{ email: recipient, error: `Refused ${recipient}` }] } },
          { tenant: fixture.tenantId, quote_id: id, activity_type: 'status_changed', description: 'Quote status changed from draft to approved',
            metadata: { previous_status: 'draft', next_status: 'approved' } },
        ]);
        const controller = controllerFor(fixture);
        quoteRules.forTenant.set(fixture.tenantId, action => [{
          id: 'audit-view', resource: 'billing', action, templateKey: 'selected_clients',
          selectedClientIds: [fixture.clientId], redactedFields,
        }]);
        const url = `/api/v1/quotes/${id}`;
        for (const [handler, path] of [
          [controller.getById(), url],
          [controller.listVersions(), `${url}/versions`],
          [controller.listActivities(), `${url}/activities`],
        ] as const) {
          const response = await handler(buildRequest(path, 'GET', undefined, { id }));
          expect(response.status).toBe(200);
          const serialized = await response.text();
          expect(serialized).toContain('activity_id');
          if (hideRecipient) {
            expect(serialized).not.toContain(recipient);
            expect(serialized).not.toContain('Refused');
            expect(serialized).not.toContain('failed_recipients');
          } else {
            expect(serialized).toContain(`Refused ${recipient}`);
            expect(serialized).toContain(`message-for-${recipient}`);
            if (!hideStatus) expect(serialized).toContain(`Quote resent to ${recipient}`);
          }
          if (hideStatus) {
            expect(serialized).not.toMatch(/draft|approved/);
          } else if (redactedFields.length === 0) {
            expect(serialized).toContain('Quote status changed from draft to approved');
          }
        }
      },
    );

    it.each(['hidden status', 'denied read'])('T006/T018 REST send keeps a safe conflict with %s', async (access) => {
      const fixture = await createFixture();
      const { payload } = await createQuote(fixture, { title: 'REST refusal fixture', client_id: fixture.clientId });
      const id = payload.data.quote_id;
      await setQuoteStatus(fixture, id, 'rejected');
      const { mint } = await import('../../../../../packages/billing/src/services/quoteAccessLinks');
      const publishers = await import('@alga-psa/event-bus/publishers');
      const publish = vi.spyOn(publishers, 'publishWorkflowEvent').mockResolvedValue(undefined);
      const { TenantEmailService } = await import('@alga-psa/email');
      const emailService = vi.spyOn(TenantEmailService, 'getInstance');
      quoteRules.forTenant.set(fixture.tenantId, (action) => action === 'read' ? [{
        id: 'read-policy', resource: 'billing', action, templateKey: 'selected_clients',
        selectedClientIds: [access === 'denied read' ? fixture.otherClientId : fixture.clientId],
        redactedFields: ['quotes.status'],
      }] : []);
      await mint(db, fixture.tenantId, {
        quote: await quoteRow(fixture, id),
        recipient: { contactId: null, email: 'rest-rejection@example.test' },
      });
      const links = tenantTable(fixture.tenantId, 'quote_access_links').where({ quote_id: id });
      const activities = tenantTable(fixture.tenantId, 'quote_activities').where({ quote_id: id });
      const before = await quoteRow(fixture, id);
      const linksBefore = await links.clone();
      const activitiesBefore = await activities.clone();

      const result = await controllerFor(fixture).send()(
        buildRequest(`/api/v1/quotes/${id}/send`, 'POST', {}, { id }),
      );
      const denied = access === 'denied read';
      expect(result.status).toBe(denied ? 403 : 409);
      const response = await result.text();
      expect(JSON.parse(response)).toMatchObject({
        error: denied
          ? { code: 'FORBIDDEN' }
          : { code: 'CONFLICT', message: 'Invalid quote status transition' },
      });
      expect(response).not.toContain('rejected');
      expect(await quoteRow(fixture, id)).toEqual(before);
      expect(await links).toEqual(linksBefore);
      expect(await activities).toEqual(activitiesBefore);
      expect(emailService).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    });

    it('T012 enforces required approval on send and resend and publishes only once', async () => {
      const fixture = await createFixture();
      await tenantTable(fixture.tenantId, 'tenant_settings').insert({
        tenant: fixture.tenantId, settings: { billing: { quotes: { approvalRequired: true } } },
      });
      const { payload } = await createQuote(fixture, { client_id: fixture.clientId, title: 'Approval required' });
      const id = payload.data.quote_id;
      const controller = controllerFor(fixture);
      const request = (action: string) => buildRequest(`/api/v1/quotes/${id}/${action}`, 'POST', {}, { id });
      expect((await controller.send()(request('send'))).status).toBe(409);
      expect((await controller.resend()(request('resend'))).status).toBe(409);
      expect((await quoteRow(fixture, id)).status).toBe('draft');
      await setQuoteStatus(fixture, id, 'approved');
      expect((await controller.send()(request('send'))).status).toBe(200);
      expect((await controller.send()(request('send'))).status).toBe(200);
      expect((await controller.resend()(request('resend'))).status).toBe(200);
      const activity = await tenantTable(fixture.tenantId, 'quote_activities').where({ quote_id: id, activity_type: 'status_changed' });
      expect(activity).toHaveLength(1);
      expect(activity[0].metadata).toMatchObject({ previous_status: 'approved', next_status: 'sent' });
    });

    it('T017 enforces record scope for update and delete even with a readable quote', async () => {
      const fixture = await createFixture();
      const item = { description: 'Labor', quantity: 1, unit_price: 500 };
      const { payload } = await createQuote(fixture, { client_id: fixture.clientId, title: 'Restricted', items: [item] });
      const id = payload.data.quote_id;
      const itemId = payload.data.quote_items[0].quote_item_id;
      const apiKeyId = uuidv4();
      const rules = vi.fn((action: string) => action === 'read' ? [] : [{
        id: 'rule', resource: 'billing', action, templateKey: 'selected_clients',
        selectedClientIds: [fixture.otherClientId],
      }]);
      quoteRules.forTenant.set(fixture.tenantId, rules);
      const controller = controllerFor(fixture, apiKeyId);
      const url = `/api/v1/quotes/${id}`;
      expect((await controller.getById()(buildRequest(url, 'GET', undefined, { id }))).status).toBe(200);
      expect((await controller.update()(buildRequest(url, 'PUT', { title: 'Changed' }, { id }))).status).toBe(403);
      expect((await controller.delete()(buildRequest(url, 'DELETE', undefined, { id }))).status).toBe(403);
      expect((await controller.addItem()(buildRequest(`${url}/items`, 'POST', item, { id }))).status).toBe(403);
      expect((await controller.updateItem()(buildRequest(`${url}/items/${itemId}`, 'PUT', { unit_price: 1000 }, { id, itemId }))).status).toBe(403);
      expect((await controller.deleteItem()(buildRequest(`${url}/items/${itemId}`, 'DELETE', undefined, { id, itemId }))).status).toBe(403);
      expect((await controller.reorderItems()(buildRequest(`${url}/items/reorder`, 'PUT', { item_ids: [itemId] }, { id }))).status).toBe(403);
      const post = (action: string, body = {}) => buildRequest(`${url}/${action}`, 'POST', body, { id });
      expect((await controller.send()(post('send'))).status).toBe(403);
      expect((await controller.cancel()(post('cancel'))).status).toBe(403);
      expect((await controller.archive()(post('archive'))).status).toBe(403);
      expect((await controller.submitForApproval()(post('submit'))).status).toBe(403);
      expect((await controller.createRevision()(post('revision'))).status).toBe(403);
      expect((await controller.convert()(post('convert', { conversion_type: 'contract' }))).status).toBe(403);
      expect(rules).toHaveBeenCalledWith('update', apiKeyId);
      expect(rules).toHaveBeenCalledWith('delete', apiKeyId);
      expect(await quoteRow(fixture, id)).toMatchObject({ title: 'Restricted', status: 'draft' });
    });

    it('T005/T006 projects nested cost and applies the read policy after a client change', async () => {
      const fixture = await createFixture();
      const { payload } = await createQuote(fixture, {
        client_id: fixture.clientId, title: 'Costed', internal_notes: 'private',
        items: [{ description: 'Item', quantity: 1, unit_price: 2500, cost: 900, cost_currency: 'USD' }],
      });
      const id = payload.data.quote_id;
      quoteRules.forTenant.set(fixture.tenantId, (action) => action !== 'read' ? [] : [{
        id: 'rule', resource: 'billing', action, templateKey: 'selected_clients',
        selectedClientIds: [fixture.clientId], redactedFields: ['internal_cost', 'margin', 'internal_notes'],
      }]);
      const controller = controllerFor(fixture);
      const url = `/api/v1/quotes/${id}`;
      const read = await controller.getById()(buildRequest(url, 'GET', undefined, { id }));
      expect(read.status).toBe(200);
      const data = (await read.json()).data;
      expect(data).not.toHaveProperty('internal_notes');
      expect(data.quote_items[0]).not.toHaveProperty('cost');
      expect(data.quote_items[0]).not.toHaveProperty('cost_currency');
      const update = await controller.update()(buildRequest(url, 'PUT', { client_id: fixture.otherClientId }, { id }));
      expect(update.status).toBe(200);
      expect((await update.json()).data).toBeNull();
      expect((await quoteRow(fixture, id)).client_id).toBe(fixture.otherClientId);
    });

    it('T011 rejects an empty generic update to an accepted quote', async () => {
      const fixture = await createFixture();
      const { payload } = await createQuote(fixture, { client_id: fixture.clientId, title: 'Accepted draft' });
      const id = payload.data.quote_id;
      await setQuoteStatus(fixture, id, 'accepted');
      const accepted = await quoteRow(fixture, id);
      const request = buildRequest(`/api/v1/quotes/${id}`, 'PUT', {}, { id });

      expect((await controllerFor(fixture).update()(request)).status).toBe(409);
      expect(await quoteRow(fixture, id)).toEqual(accepted);
    });

    it('T004 returns conversion preview labels only for locations belonging to the quote client', async () => {
      const fixture = await createFixture();
      const { payload } = await createQuote(fixture, {
        client_id: fixture.clientId, title: 'Located preview',
        items: [
          { description: 'Local line', quantity: 1, unit_price: 2500, location_id: fixture.locationId },
          { description: 'Historical line', quantity: 1, unit_price: 1000 },
        ],
      });
      const id = payload.data.quote_id;
      await tenantTable(fixture.tenantId, 'quote_items').where({ quote_id: id, description: 'Historical line' })
        .update({ location_id: fixture.otherLocationId });
      await tenantTable(fixture.tenantId, 'client_locations').where({ location_id: fixture.locationId })
        .update({ location_name: null });
      await setQuoteStatus(fixture, id, 'accepted');

      const handler = controllerFor(fixture).conversionPreview();
      const preview = async () => {
        const response = await handler(buildRequest(`/api/v1/quotes/${id}/conversion-preview`, 'GET', undefined, { id }));
        expect(response.status).toBe(200);
        return (await response.json()).data;
      };
      const expected = (localName: string | null) => ({
        invoice_items: expect.arrayContaining([
          expect.objectContaining({ description: 'Local line', location_name: localName }),
          expect.objectContaining({ description: 'Historical line', location_name: null }),
        ]),
      });
      await expect(preview()).resolves.toMatchObject(expected('Head Office Road 1'));

      await tenantTable(fixture.tenantId, 'quotes').where({ quote_id: id }).update({ client_id: null });
      await expect(preview()).resolves.toMatchObject(expected(null));
    });

    it('T013 requires create for conversion while leaving preview readable', async () => {
      const fixture = await createFixture();
      const { payload } = await createQuote(fixture, { client_id: fixture.clientId, title: 'Conversion' });
      const id = payload.data.quote_id;
      await setQuoteStatus(fixture, id, 'accepted');
      const create = await tenantTable(fixture.tenantId, 'permissions').where({ resource: 'billing', action: 'create' }).first();
      await tenantTable(fixture.tenantId, 'role_permissions').where({ permission_id: create.permission_id }).del();
      const controller = controllerFor(fixture);
      const url = `/api/v1/quotes/${id}`;
      expect((await controller.conversionPreview()(buildRequest(`${url}/conversion-preview`, 'GET', undefined, { id }))).status).toBe(200);
      expect((await controller.convert()(buildRequest(`${url}/convert`, 'POST', { conversion_type: 'contract' }, { id }))).status).toBe(403);
      expect((await quoteRow(fixture, id)).status).toBe('accepted');
    });

    describe('line writes after draft', () => {
      // The draft case runs the same requests with the same permissions, so a
      // refusal below can only come from the quote's status.
      it.each([
        ['draft', 200],
        ['sent', 409],
        ['accepted', 409],
      ] as const)('on a %s quote, PUT, POST, reorder and DELETE answer %i', async (status, expected) => {
        const fixture = await createFixture();
        const { payload } = await createQuote(fixture, {
          client_id: fixture.clientId, title: 'Frozen lines',
          items: [
            { description: 'First line', quantity: 2, unit_price: 2500 },
            { description: 'Second line', quantity: 1, unit_price: 1000 },
          ],
        });
        const id = payload.data.quote_id;
        await setQuoteStatus(fixture, id, status);

        const stored = async () => ({
          quote: await tenantTable(fixture.tenantId, 'quotes').where({ quote_id: id })
            .first('subtotal', 'discount_total', 'tax', 'total_amount'),
          items: await tenantTable(fixture.tenantId, 'quote_items').where({ quote_id: id }).orderBy('display_order')
            .select('quote_item_id', 'description', 'quantity', 'unit_price', 'total_price', 'tax_amount', 'display_order'),
        });
        const before = await stored();
        const [first, second] = before.items.map((item: { quote_item_id: string }) => item.quote_item_id);
        const controller = controllerFor(fixture);
        const url = `/api/v1/quotes/${id}/items`;
        const put = (body: Record<string, unknown>) => controller.updateItem()(
          buildRequest(`${url}/${first}`, 'PUT', body, { id, itemId: first }),
        );

        for (const body of [{ unit_price: 9900 }, { description: 'Rewritten' }]) {
          expect((await put(body)).status, Object.keys(body)[0]).toBe(expected);
          if (expected === 409) expect(await stored()).toEqual(before);
        }

        const added = await controller.addItem()(
          buildRequest(url, 'POST', { description: 'Extra', quantity: 1, unit_price: 500 }, { id }),
        );
        expect(added.status).toBe(expected === 200 ? 201 : expected);
        // A reorder must name every line, including the one just added on a draft.
        const itemIds = (await stored()).items.map((item: { quote_item_id: string }) => item.quote_item_id);
        const reordered = await controller.reorderItems()(
          buildRequest(`${url}/reorder`, 'PUT', { item_ids: itemIds.reverse() }, { id }),
        );
        expect(reordered.status).toBe(expected);
        const removed = await controller.deleteItem()(
          buildRequest(`${url}/${second}`, 'DELETE', undefined, { id, itemId: second }),
        );
        expect(removed.status).toBe(expected === 200 ? 204 : expected);

        const after = await stored();
        if (expected === 409) {
          expect(after).toEqual(before);
        } else {
          const edited = after.items.find((item: { quote_item_id: string }) => item.quote_item_id === first);
          expect(edited).toMatchObject({ description: 'Rewritten' });
          expect(Number(edited.unit_price)).toBe(9900);
          expect(Number(after.quote.subtotal)).not.toBe(Number(before.quote.subtotal));
        }
      });
    });

    it('T003 refuses to change a quote client while its items refer to the old client', async () => {
      const fixture = await createFixture();
      const { payload } = await createQuote(fixture, {
        client_id: fixture.clientId, title: 'Located',
        items: [{ description: 'Item', quantity: 1, unit_price: 2500, location_id: fixture.locationId }],
      });
      const id = payload.data.quote_id;
      const update = await controllerFor(fixture).update()(
        buildRequest(`/api/v1/quotes/${id}`, 'PUT', { client_id: fixture.otherClientId }, { id }),
      );
      expect(update.status).toBe(400);
      expect((await quoteRow(fixture, id)).client_id).toBe(fixture.clientId);
    });
  });

  describe('list query validation', () => {
    it('returns 400, not 500, for an unsupported sort field', async () => {
      const fixture = await createFixture();

      const response = await controllerFor(fixture).list()(
        buildRequest('/api/v1/quotes?sort=total_amount%3B%20drop%20table', 'GET'),
      );

      expect(response.status).toBe(400);
      expect(JSON.stringify(await response.json())).toContain('sort');
    });

    it('still serves a supported sort field', async () => {
      const fixture = await createFixture();
      await createQuote(fixture, { client_id: fixture.clientId, title: 'Sortable' });

      const response = await controllerFor(fixture).list()(
        buildRequest('/api/v1/quotes?sort=quote_number&order=asc', 'GET'),
      );

      expect(response.status).toBe(200);
      expect((await response.json()).data).toHaveLength(1);
    });
  });
});
