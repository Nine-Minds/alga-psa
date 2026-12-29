/**
 * Plan 2026-11-09-asset-checkout-parity, S33 (F034, F036, F040).
 *
 * Real Postgres. The acceptance-request email goes through the real subscriber, template lookup and
 * link engine; only the mail transport, the headless-browser PDF render and the blob store are stubbed.
 * The public page logic is driven through `submitPublicAcceptanceDecision` / `loadPublicAcceptance`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';

import { hashAgreementText, resetAcceptanceRateLimiters, tenantDb } from '@alga-psa/db';
import { buildWorkflowPayload } from '@alga-psa/event-schemas';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

const published = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const sent = vi.hoisted(() => [] as Array<Record<string, any>>);
const dbRef = vi.hoisted(() => ({ db: null as unknown }));
const uploads = vi.hoisted(() => [] as string[]);
const uploadOrigins = vi.hoisted(() => [] as (string | undefined)[]);
const receipt = vi.hoisted(() => ({ htmls: [] as string[], fail: false }));

// The job handler calls the billing service; run the real service against the test DB with a stub renderer.
vi.mock('@alga-psa/billing/services', async () => {
  const real = await import('../../../../packages/billing/src/services/checkoutAcceptanceReceiptService');
  return {
    storeCheckoutAcceptanceReceipt: (tenant: string, decisionId: string) =>
      real.storeCheckoutAcceptanceReceipt(tenant, decisionId, {
        knex: dbRef.db as any,
        renderPdf: async (html: string) => {
          if (receipt.fail) throw new Error('browser pool unavailable');
          receipt.htmls.push(html);
          return Buffer.from(`%PDF-fake ${html.length}`);
        },
      }),
  };
});

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn().mockResolvedValue(undefined),
  publishWorkflowEvent: published,
  publishNonCatalogWorkflowEvent: vi.fn().mockResolvedValue(undefined),
  publishStoredWorkflowEvent: vi.fn().mockResolvedValue(undefined),
  publishBuiltWorkflowPayload: vi.fn().mockResolvedValue(undefined),
  publishNonCatalogEventByName: vi.fn().mockResolvedValue(undefined),
  publishUnregisteredEventType: vi.fn().mockResolvedValue(undefined),
}));
const scheduled = vi.hoisted(() => [] as Array<{ name: string; data: any }>);
vi.mock('../../lib/jobs/JobRunnerFactory', () => ({
  getJobRunner: async () => ({ scheduleJob: async (name: string, data: any) => { scheduled.push({ name, data }); return { jobId: 'stub' }; } }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return { ...actual, getConnection: async () => dbRef.db };
});
vi.mock('@alga-psa/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/storage')>();
  return {
    ...actual,
    StorageProviderFactory: {
      createProvider: async () => ({
        upload: async (_buffer: Buffer, storagePath: string, options?: { origin?: string }) => {
          uploads.push(storagePath);
          uploadOrigins.push(options?.origin);
          return { path: storagePath };
        },
      }),
    },
  };
});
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
const AGREEMENT = 'I accept <b>responsibility</b> & will return this equipment.';
const TOKEN_RE = /\/accept\/([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/;

let db: Knex;
let checkOut: typeof import('@alga-psa/shared/models/assetCheckoutModel').checkOut;
let checkIn: typeof import('@alga-psa/shared/models/assetCheckoutModel').checkIn;
let updateAssetCheckoutSettings: typeof import('@alga-psa/shared/models/assetCheckoutSettingsModel').updateAssetCheckoutSettings;
let handleAssetEmailEvent: typeof import('../../lib/eventBus/subscribers/assetEmailSubscriber').handleAssetEmailEvent;
let sendCheckoutAcceptanceRequestEmail: typeof import('../../lib/eventBus/subscribers/assetAcceptanceEmail').sendCheckoutAcceptanceRequestEmail;
let submitPublicAcceptanceDecision: typeof import('../../lib/acceptance/publicAcceptance').submitPublicAcceptanceDecision;
let loadPublicAcceptance: typeof import('../../lib/acceptance/publicAcceptance').loadPublicAcceptance;
let storeCheckoutAcceptanceReceiptHandler: typeof import('../../lib/jobs/handlers/storeCheckoutAcceptanceReceiptHandler').storeCheckoutAcceptanceReceiptHandler;
let markCheckoutAccepted: typeof import('@alga-psa/shared/models/assetCheckoutModel').markCheckoutAccepted;
let storeCheckoutAcceptanceReceipt: typeof import('../../../../packages/billing/src/services/checkoutAcceptanceReceiptService').storeCheckoutAcceptanceReceipt;

const cleanupTenants = new Set<string>();
const table = (tenant: string, name: string) => tenantDb(db, tenant).table(name);
const unscoped = (name: string) => tenantDb(db, '__s33_fixture__').unscoped(name, 'S33 acceptance link integration fixture');

async function seedTenant(): Promise<Fixture> {
  const tenant = randomUUID();
  cleanupTenants.add(tenant);
  await unscoped('tenants').insert({ tenant, client_name: 'S33 Acceptance PSA', email: `s33-${tenant}@example.com` });

  const userId = randomUUID();
  const userEmail = `tech-${tenant.slice(0, 8)}@msp.example`;
  await table(tenant, 'users').insert({
    tenant, user_id: userId, username: `s33-${tenant.slice(0, 8)}`, hashed_password: 'x',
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
    'tenant_email_templates', 'asset_checkout_settings', 'documents', 'document_associations', 'external_files', 'acceptance_decisions', 'acceptance_links', 'checkouts', 'acceptance_requests', 'asset_assignments', 'asset_history',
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
    tenant: fx.tenant, asset_id: assetId, client_id: fx.clientId, asset_type: 'unknown', asset_tag: `S33-${assetId.slice(0, 8)}`,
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


async function pendingCheckout(fx: Fixture, name = 'Field Laptop', options: Record<string, unknown> = {}) {
  const assetId = await newAsset(fx, name);
  published.mockClear();
  const { checkout } = await checkOut(db, fx.tenant, { kind: 'asset', id: assetId }, { kind: 'contact', id: fx.contactId }, {
    actorUserId: fx.userId, source: 'manual', requiresAcceptance: true, ...options,
  });
  return { assetId, checkout, event: lastEvent('ASSET_CHECKED_OUT' as any) };
}

const tokenFrom = (message: Record<string, any>): string => {
  const match = TOKEN_RE.exec(message.rendered.html);
  expect(match, 'email carries /accept/<43 chars>').toBeTruthy();
  return match![1];
};
const liveLinks = async (fx: Fixture, checkoutId: string) => {
  const co = await table(fx.tenant, 'checkouts').where({ checkout_id: checkoutId }).first();
  return table(fx.tenant, 'acceptance_links').where({ request_id: co.acceptance_request_id }).whereNull('revoked_at').whereNull('consumed_at');
};
const meta = { ip: '203.0.113.9', userAgent: 'vitest-agent' };
const receiptDeps = () => ({ knex: db, renderPdf: async (html: string) => Buffer.from(`%PDF-fake ${html.length}`) });
const jobData = (tenant: string, decisionId: string) => ({ tenantId: tenant, decisionId });

describe('S33 — acceptance email, public /accept page and stamped receipt', () => {
  let fx: Fixture;

  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    process.env.NEXT_PUBLIC_BASE_URL = 'https://psa.example.test';
    db = await createTestDbConnection({ runSeeds: false });
    dbRef.db = db;
    ({ checkOut, checkIn, markCheckoutAccepted } = await import('@alga-psa/shared/models/assetCheckoutModel'));
    ({ storeCheckoutAcceptanceReceiptHandler } = await import('../../lib/jobs/handlers/storeCheckoutAcceptanceReceiptHandler'));
    ({ updateAssetCheckoutSettings } = await import('@alga-psa/shared/models/assetCheckoutSettingsModel'));
    ({ handleAssetEmailEvent } = await import('../../lib/eventBus/subscribers/assetEmailSubscriber'));
    ({ sendCheckoutAcceptanceRequestEmail } = await import('../../lib/eventBus/subscribers/assetAcceptanceEmail'));
    ({ submitPublicAcceptanceDecision, loadPublicAcceptance } = await import('../../lib/acceptance/publicAcceptance'));
    ({ storeCheckoutAcceptanceReceipt } = await import('../../../../packages/billing/src/services/checkoutAcceptanceReceiptService'));
    fx = await seedTenant();
  }, HOOK_TIMEOUT);

  beforeEach(async () => {
    sent.length = 0;
    uploads.length = 0;
    receipt.htmls.length = 0;
    receipt.fail = false;
    published.mockClear();
    resetAcceptanceRateLimiters();
    await table(fx.tenant, 'tenant_email_templates').del();
    await setSettings(fx, {
      email_holders_on_checkout: false, email_holders_on_checkin: false, notify_effective_holder: false,
      agreement_text: AGREEMENT,
    });
  });

  afterAll(async () => {
    for (const tenant of cleanupTenants) await cleanupTenant(tenant);
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  it('F040: a pending checkout emails one acceptance link, even with the receipt toggles off; the token is only a hash at rest', async () => {
    const { checkout, event } = await pendingCheckout(fx);
    expect(event.payload.acceptanceState).toBe('pending');
    await handleAssetEmailEvent(event);

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: fx.contactEmail, entityType: 'asset', contactId: fx.contactId });
    const token = tokenFrom(sent[0]);
    expect(sent[0].rendered.html).toContain(`https://psa.example.test/accept/${token}`);
    expect(sent[0].rendered.html).toContain('Field Laptop');
    expect(sent[0].rendered.html).not.toContain('{{');

    // No raw token in any published event, nor in any link column.
    expect(JSON.stringify(published.mock.calls)).not.toContain(token);
    const links = await table(fx.tenant, 'acceptance_links').where({ request_id: (await table(fx.tenant, 'checkouts').where({ checkout_id: checkout.checkout_id }).first()).acceptance_request_id });
    expect(links).toHaveLength(1);
    expect(JSON.stringify(links)).not.toContain(token);
    expect(links[0].token_hash).toHaveLength(64);
  });

  it('F040: a redelivered event leaves exactly one live link (the old one is superseded)', async () => {
    const { checkout, event } = await pendingCheckout(fx);
    await handleAssetEmailEvent(event);
    await handleAssetEmailEvent(event);
    expect(sent).toHaveLength(2);
    const [first, second] = sent.map(tokenFrom);
    expect(first).not.toBe(second);
    expect(await liveLinks(fx, checkout.checkout_id)).toHaveLength(1);
    expect((await loadPublicAcceptance(first, '198.51.100.1')).status).toBe('revoked');
    expect((await loadPublicAcceptance(second, '198.51.100.1')).status).toBe('ok');
  });

  it('F040: the Acceptance Request subtype gate still applies; a checkout without acceptance sends nothing', async () => {
    const subtype = await db('notification_subtypes').where({ name: 'Acceptance Request' }).first();
    await table(fx.tenant, 'tenant_notification_subtype_settings').insert({ tenant: fx.tenant, subtype_id: subtype.id, is_enabled: false });
    try {
      const { event } = await pendingCheckout(fx, 'Gated');
      await handleAssetEmailEvent(event);
      expect(sent).toHaveLength(0);
    } finally {
      await table(fx.tenant, 'tenant_notification_subtype_settings').where({ subtype_id: subtype.id }).del();
    }
    const { event } = await pendingCheckout(fx, 'Plain', { requiresAcceptance: false });
    expect(event.payload.acceptanceState).toBe('not_required');
    await handleAssetEmailEvent(event);
    expect(sent).toHaveLength(0);
  });

  it('F040: a late redelivery after a decline does not reopen the checkout or mail again', async () => {
    const { checkout, event } = await pendingCheckout(fx);
    await handleAssetEmailEvent(event);
    const token = tokenFrom(sent[0]);
    expect((await submitPublicAcceptanceDecision(token, { action: 'decline', comment: 'Wrong item', agreementHash: hashAgreementText(AGREEMENT) }, meta)).status).toBe('declined');
    sent.length = 0;
    await handleAssetEmailEvent(event);
    expect(sent).toHaveLength(0);
    expect((await table(fx.tenant, 'checkouts').where({ checkout_id: checkout.checkout_id }).first()).acceptance_state).toBe('declined');
  });

  it('F040: Resend emails a fresh link and revokes the old one; failures never throw', async () => {
    const { checkout, event } = await pendingCheckout(fx);
    await handleAssetEmailEvent(event);
    const oldToken = tokenFrom(sent[0]);
    sent.length = 0;

    const outcome = await sendCheckoutAcceptanceRequestEmail(fx.tenant, checkout.checkout_id, fx.userId);
    expect(outcome.sent).toBe(true);
    expect(sent).toHaveLength(1);
    const newToken = tokenFrom(sent[0]);
    expect(newToken).not.toBe(oldToken);
    expect(await liveLinks(fx, checkout.checkout_id)).toHaveLength(1);
    expect((await loadPublicAcceptance(oldToken, '198.51.100.2')).status).toBe('revoked');

    await expect(sendCheckoutAcceptanceRequestEmail(fx.tenant, randomUUID(), fx.userId)).resolves.toMatchObject({ sent: false });
  });

  it('F034: the public view shows only items, the snapshot agreement and the holder name', async () => {
    const { event } = await pendingCheckout(fx);
    await handleAssetEmailEvent(event);
    const token = tokenFrom(sent[0]);
    // Changing the tenant's agreement afterwards must not change what this request shows.
    await setSettings(fx, { agreement_text: 'A DIFFERENT, LATER AGREEMENT' });

    const loaded = await loadPublicAcceptance(token, '198.51.100.3');
    expect(loaded.status).toBe('ok');
    if (loaded.status !== 'ok') return;
    expect(loaded.view).toEqual({
      holderName: 'Jane Doe',
      items: [{ name: 'Field Laptop', tag: expect.stringMatching(/^S33-/) }],
      agreementText: AGREEMENT,
      agreementVersion: expect.any(String),
      agreementHash: hashAgreementText(AGREEMENT),
    });
    // The page shows the holder, the items and the agreement, nothing else (no tenant/MSP name).
    expect(Object.keys(loaded.view).sort()).toEqual(['agreementHash', 'agreementText', 'agreementVersion', 'holderName', 'items']);
    expect(JSON.stringify(loaded.view)).not.toContain('S33 Acceptance PSA');
    const serialized = JSON.stringify(loaded.view);
    for (const id of [fx.tenant, fx.clientId, fx.contactId, fx.userId]) expect(serialized).not.toContain(id);
    expect(serialized).not.toContain('Acme Corp');
  });

  it('F034/F036: accepting by token sets accepted, publishes CHECKOUT_ACCEPTED and files one receipt on the asset and the contact', async () => {
    const { assetId, checkout, event } = await pendingCheckout(fx);
    await handleAssetEmailEvent(event);
    const token = tokenFrom(sent[0]);
    published.mockClear();

    expect((await submitPublicAcceptanceDecision(token, { action: 'accept', signerName: '', agreementHash: hashAgreementText(AGREEMENT) }, meta)))
      .toEqual({ status: 'invalid_input', field: 'signerName' });

    const afterCommit = vi.fn(async (_committed: { tenant: string; decisionId: string }) => undefined);
    const outcome = await submitPublicAcceptanceDecision(
      token, { action: 'accept', signerName: 'Jane Q. Doe', agreementHash: hashAgreementText(AGREEMENT) }, meta, { afterCommit },
    );
    expect(outcome).toEqual({ status: 'accepted', created: true });
    // The receipt is queued (durably) after commit; nothing is rendered inside the request.
    expect(afterCommit).toHaveBeenCalledTimes(1);
    expect(receipt.htmls).toHaveLength(0);
    const queued = afterCommit.mock.calls[0][0];
    expect(queued.tenant).toBe(fx.tenant);
    await storeCheckoutAcceptanceReceiptHandler(jobData(queued.tenant, queued.decisionId));

    const row = await table(fx.tenant, 'checkouts').where({ checkout_id: checkout.checkout_id }).first();
    expect(row).toMatchObject({ acceptance_state: 'accepted', state: 'open' });
    const accepted = published.mock.calls.map(([a]) => a).filter((a: any) => a.eventType === 'CHECKOUT_ACCEPTED');
    expect(accepted).toHaveLength(1);
    expect(JSON.stringify(published.mock.calls)).not.toContain(token);

    const decision = await table(fx.tenant, 'acceptance_decisions').where({ request_id: row.acceptance_request_id }).first();
    expect(decision).toMatchObject({
      decision: 'accepted', method: 'email_link', signer_name: 'Jane Q. Doe', signer_email: fx.contactEmail, ip: '203.0.113.9', user_agent: 'vitest-agent',
    });

    const docs = await table(fx.tenant, 'documents').where({ source_template_id: `checkout-acceptance-receipt:${decision.decision_id}` });
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ mime_type: 'application/pdf', is_client_visible: false });
    const associations = await table(fx.tenant, 'document_associations').where({ document_id: docs[0].document_id });
    expect(associations.map((a: any) => `${a.entity_type}:${a.entity_id}`).sort()).toEqual([`asset:${assetId}`, `contact:${fx.contactId}`].sort());

    // Retrying the job, the receipt and the decision never duplicates anything.
    await storeCheckoutAcceptanceReceiptHandler(jobData(fx.tenant, decision.decision_id));
    expect(await storeCheckoutAcceptanceReceipt(fx.tenant, decision.decision_id, receiptDeps())).toEqual({ status: 'exists', documentId: docs[0].document_id });
    expect(await table(fx.tenant, 'documents').where({ source_template_id: `checkout-acceptance-receipt:${decision.decision_id}` })).toHaveLength(1);
    expect((await submitPublicAcceptanceDecision(token, { action: 'accept', signerName: 'Jane', agreementHash: hashAgreementText(AGREEMENT) }, meta)).status).toBe('used');
    expect(published.mock.calls.map(([a]) => a).filter((a: any) => a.eventType === 'CHECKOUT_ACCEPTED')).toHaveLength(1);
  });

  it('F036: concurrent receipt runs for one decision file one document', async () => {
    const { event } = await pendingCheckout(fx);
    await handleAssetEmailEvent(event);
    const token = tokenFrom(sent[0]);
    await submitPublicAcceptanceDecision(token, { action: 'accept', signerName: 'Jane', agreementHash: hashAgreementText(AGREEMENT) }, meta);
    const decision = await table(fx.tenant, 'acceptance_decisions').orderBy('decided_at', 'desc').first();
    const results = await Promise.all([1, 2, 3].map(() => storeCheckoutAcceptanceReceipt(fx.tenant, decision.decision_id, receiptDeps())));
    expect(results.filter((r) => r.status === 'stored')).toHaveLength(1);
    expect(results.every((r) => r.status === 'stored' || r.status === 'exists')).toBe(true);
    expect(await table(fx.tenant, 'documents').where({ source_template_id: `checkout-acceptance-receipt:${decision.decision_id}` })).toHaveLength(1);
  });

  it('F036: the receipt HTML carries the agreement, signer, UTC time, IP and method, with user text escaped', async () => {
    const { buildCheckoutAcceptanceReceiptHtml } = await import('../../../../packages/billing/src/services/checkoutAcceptanceReceiptService');
    const html = buildCheckoutAcceptanceReceiptHtml({
      tenantName: 'Acme <MSP>', items: [{ name: '<script>x</script>', tag: 'T-1' }], agreementText: AGREEMENT, agreementVersion: '3',
      agreementHash: 'abc123', signerName: '"><img src=x>', signerEmail: 'a@b.test', holderName: 'Jane', decidedAt: new Date('2027-01-02T03:04:05Z'),
      ip: '203.0.113.9', method: 'email_link',
    });
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('I accept &lt;b&gt;responsibility&lt;/b&gt; &amp; will return');
    for (const text of ['abc123', '2027-01-02 03:04:05 UTC', '203.0.113.9', 'Email link', 'version 3', 'a@b.test', 'Acme &lt;MSP&gt;']) expect(html).toContain(text);
  });

  it('F036: a user holder gets the receipt on the asset and on the user (entity type "user")', async () => {
    const assetId = await newAsset(fx, 'User Laptop');
    published.mockClear();
    await checkOut(db, fx.tenant, { kind: 'asset', id: assetId }, { kind: 'user', id: fx.userId }, {
      actorUserId: fx.userId, source: 'manual', requiresAcceptance: true,
    });
    await handleAssetEmailEvent(lastEvent('ASSET_CHECKED_OUT'));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: fx.userEmail });
    const token = tokenFrom(sent[0]);
    const loaded = await loadPublicAcceptance(token, '198.51.100.8');
    expect(loaded.status === 'ok' && loaded.view.holderName).toBe('Morgan Tech');

    expect(await submitPublicAcceptanceDecision(token, { action: 'accept', signerName: 'Morgan Tech', agreementHash: hashAgreementText(AGREEMENT) }, meta))
      .toEqual({ status: 'accepted', created: true });
    const decision = await table(fx.tenant, 'acceptance_decisions').orderBy('decided_at', 'desc').first();
    expect(await storeCheckoutAcceptanceReceipt(fx.tenant, decision.decision_id, receiptDeps())).toMatchObject({ status: 'stored' });
    expect(uploadOrigins.at(-1)).toBe('system-artifact');
    const doc = await table(fx.tenant, 'documents').where({ source_template_id: `checkout-acceptance-receipt:${decision.decision_id}` }).first();
    const associations = await table(fx.tenant, 'document_associations').where({ document_id: doc.document_id });
    expect(associations.map((a: any) => `${a.entity_type}:${a.entity_id}`).sort()).toEqual([`asset:${assetId}`, `user:${fx.userId}`].sort());
  });

  it('F034/F036: the decision route records the first X-Forwarded-For hop, and the receipt shows it', async () => {
    const { POST } = await import('../../app/api/accept/[token]/decision/route');
    const { event } = await pendingCheckout(fx);
    await handleAssetEmailEvent(event);
    const token = tokenFrom(sent[0]);
    scheduled.length = 0;
    const request = new Request(`https://psa.example.test/api/accept/${token}/decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.7, 127.0.0.1', 'user-agent': 'curl-test' },
      body: JSON.stringify({ action: 'accept', signerName: 'Jane Doe', agreementHash: hashAgreementText(AGREEMENT) }),
    });
    const response = await POST(request as any, { params: Promise.resolve({ token }) });
    expect(response.status).toBe(200);
    const decision = await table(fx.tenant, 'acceptance_decisions').orderBy('decided_at', 'desc').first();
    expect(decision.ip).toBe('203.0.113.7');
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].data).toEqual({ tenantId: fx.tenant, decisionId: decision.decision_id });
    await storeCheckoutAcceptanceReceiptHandler(scheduled[0].data);
    expect(receipt.htmls.at(-1)).toContain('203.0.113.7');
    expect(receipt.htmls.at(-1)).not.toContain('127.0.0.1');
  });

  it('F034: declining with a comment leaves the checkout open as declined', async () => {
    const { checkout, event } = await pendingCheckout(fx);
    await handleAssetEmailEvent(event);
    const token = tokenFrom(sent[0]);
    published.mockClear();
    expect(await submitPublicAcceptanceDecision(token, { action: 'decline', comment: '  ', agreementHash: hashAgreementText(AGREEMENT) }, meta))
      .toEqual({ status: 'invalid_input', field: 'comment' });
    expect(await submitPublicAcceptanceDecision(token, { action: 'decline', comment: 'This is not mine', agreementHash: hashAgreementText(AGREEMENT) }, meta))
      .toEqual({ status: 'declined', created: true });
    const row = await table(fx.tenant, 'checkouts').where({ checkout_id: checkout.checkout_id }).first();
    expect(row).toMatchObject({ acceptance_state: 'declined', state: 'open' });
    const declined = published.mock.calls.map(([a]) => a).filter((a: any) => a.eventType === 'CHECKOUT_DECLINED');
    expect(declined).toHaveLength(1);
    expect(declined[0].payload.comment).toBe('This is not mine');
    const decision = await table(fx.tenant, 'acceptance_decisions').where({ request_id: row.acceptance_request_id }).first();
    expect(await table(fx.tenant, 'documents').where({ source_template_id: `checkout-acceptance-receipt:${decision.decision_id}` })).toHaveLength(0);
  });

  it('F034: bad, expired, used and tampered tokens are refused', async () => {
    expect((await loadPublicAcceptance('not-a-token', '198.51.100.4')).status).toBe('invalid');
    expect((await loadPublicAcceptance('A'.repeat(43), '198.51.100.4')).status).toBe('invalid');
    expect((await submitPublicAcceptanceDecision('A'.repeat(43), { action: 'accept', signerName: 'X', agreementHash: 'h' }, meta)).status).toBe('invalid');

    const { checkout, event } = await pendingCheckout(fx);
    await handleAssetEmailEvent(event);
    const token = tokenFrom(sent[0]);
    // Wrong hash => the agreement changed under the signer.
    expect((await submitPublicAcceptanceDecision(token, { action: 'accept', signerName: 'Jane', agreementHash: 'deadbeef' }, meta)).status).toBe('changed');

    const co = await table(fx.tenant, 'checkouts').where({ checkout_id: checkout.checkout_id }).first();
    await table(fx.tenant, 'acceptance_links').where({ request_id: co.acceptance_request_id }).update({ expires_at: new Date(Date.now() - 60_000) });
    expect((await loadPublicAcceptance(token, '198.51.100.5')).status).toBe('expired');
    expect((await submitPublicAcceptanceDecision(token, { action: 'accept', signerName: 'Jane', agreementHash: hashAgreementText(AGREEMENT) }, meta)).status).toBe('expired');
    expect((await table(fx.tenant, 'checkouts').where({ checkout_id: checkout.checkout_id }).first()).acceptance_state).toBe('pending');
  });

  it('F036: an enqueue failure never changes the response; a render failure makes the job throw and a retry files the receipt', async () => {
    const { event } = await pendingCheckout(fx);
    await handleAssetEmailEvent(event);
    const token = tokenFrom(sent[0]);
    const outcome = await submitPublicAcceptanceDecision(
      token, { action: 'accept', signerName: 'Jane', agreementHash: hashAgreementText(AGREEMENT) }, meta,
      { afterCommit: async () => { throw new Error('queue down'); } },
    );
    expect(outcome).toEqual({ status: 'accepted', created: true });

    const decision = await table(fx.tenant, 'acceptance_decisions').orderBy('decided_at', 'desc').first();
    receipt.fail = true;
    await expect(storeCheckoutAcceptanceReceiptHandler(jobData(fx.tenant, decision.decision_id))).rejects.toThrow(/not filed/);
    expect(await table(fx.tenant, 'documents').where({ source_template_id: `checkout-acceptance-receipt:${decision.decision_id}` })).toHaveLength(0);
    receipt.fail = false;
    await storeCheckoutAcceptanceReceiptHandler(jobData(fx.tenant, decision.decision_id));
    expect(await table(fx.tenant, 'documents').where({ source_template_id: `checkout-acceptance-receipt:${decision.decision_id}` })).toHaveLength(1);
  });

  it('D6: an MSP-marked acceptance also gets a receipt (signer is the MSP user, method shown)', async () => {
    const { assetId, checkout } = await pendingCheckout(fx, 'Marked Laptop');
    const result = await markCheckoutAccepted(db, fx.tenant, checkout.checkout_id, { actorUserId: fx.userId, note: 'Signed on paper' });
    expect(result.created).toBe(true);
    await storeCheckoutAcceptanceReceiptHandler(jobData(fx.tenant, result.decision.decision_id));

    const docs = await table(fx.tenant, 'documents').where({ source_template_id: `checkout-acceptance-receipt:${result.decision.decision_id}` });
    expect(docs).toHaveLength(1);
    const associations = await table(fx.tenant, 'document_associations').where({ document_id: docs[0].document_id });
    expect(associations.map((a: any) => `${a.entity_type}:${a.entity_id}`).sort()).toEqual([`asset:${assetId}`, `contact:${fx.contactId}`].sort());
    const html = receipt.htmls[receipt.htmls.length - 1];
    expect(html).toContain('Marked by MSP');
    expect(html).toContain('Morgan Tech');
  });
});
