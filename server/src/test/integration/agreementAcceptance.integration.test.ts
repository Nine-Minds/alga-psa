import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { tenantDb } from '@alga-psa/db';
import {
  getCurrentAgreementAcceptanceForClient,
  getLatestAcceptanceForUser,
  recordAgreementAcceptance,
} from '@alga-psa/licensing/lib/agreement-acceptance';
import { CURRENT_MASTER_TERMS } from '@alga-psa/licensing/lib/agreement-terms';

import { purchaseApplianceLicense } from '../../../../ee/server/src/lib/actions/applianceLicenseActions';

const purchaseMocks = vi.hoisted(() => ({
  session: null as any,
  connection: null as any,
  checkout: vi.fn(),
}));
vi.mock('@alga-psa/auth', () => ({ getSession: async () => purchaseMocks.session }));
vi.mock('@alga-psa/core', () => ({ isFeatureFlagEnabled: async () => true }));
vi.mock('@alga-psa/licensing', () => ({ isLicenseDistributionTenant: () => true }));
vi.mock('@alga-psa/db', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async (tenant: string) => ({ knex: purchaseMocks.connection, tenant }),
}));
vi.mock('stripe', () => ({ default: class {
  checkout = { sessions: { create: purchaseMocks.checkout } };
} }));

let db: Knex;
let tenantColumns: Record<string, unknown>;
const tenantsToCleanup = new Set<string>();

async function seedTenant(): Promise<string> {
  const tenantId = uuidv4();
  tenantsToCleanup.add(tenantId);
  await db('tenants').insert({
    tenant: tenantId,
    ...(Object.prototype.hasOwnProperty.call(tenantColumns, 'company_name')
      ? { company_name: `Clickwrap ${tenantId.slice(0, 8)}` }
      : { client_name: `Clickwrap ${tenantId.slice(0, 8)}` }),
    email: `clickwrap-${tenantId.slice(0, 8)}@example.com`,
    ...(Object.prototype.hasOwnProperty.call(tenantColumns, 'created_at')
      ? { created_at: db.fn.now() }
      : {}),
    ...(Object.prototype.hasOwnProperty.call(tenantColumns, 'updated_at')
      ? { updated_at: db.fn.now() }
      : {}),
  });
  return tenantId;
}

function evidence(overrides: Record<string, unknown> = {}) {
  return {
    ...CURRENT_MASTER_TERMS,
    method: 'scrolled',
    reachedEnd: true,
    viewportHeight: 300,
    scrollHeight: 5000,
    scrollTop: 4700,
    recordedAt: '2026-09-04T12:00:00.000Z',
    ...overrides,
  };
}

function rowsForTenant(tenantId: string) {
  return db('agreement_acceptances').where({ tenant: tenantId });
}

describe('agreement_acceptances (29.8.73 clickwrap)', () => {
  beforeAll(async () => {
    db = await createTestDbConnection({ databaseName: 'clickwrap_agreement_test', runSeeds: false });
    tenantColumns = await db('tenants').columnInfo();
  }, 300_000);

  afterEach(async () => {
    for (const tenantId of tenantsToCleanup) {
      await db('agreement_acceptances').where({ tenant: tenantId }).delete().catch(() => undefined);
      await db('tenants').where({ tenant: tenantId }).delete().catch(() => undefined);
      tenantsToCleanup.delete(tenantId);
    }
  });

  afterAll(async () => {
    if (db) {
      await db.destroy();
    }
  });

  it('migration creates the append-only table with the intended guards', async () => {
    expect(await db.schema.hasTable('agreement_acceptances')).toBe(true);

    const columns = await db.raw(`
      SELECT column_name, is_nullable
      FROM information_schema.columns
      WHERE table_name = 'agreement_acceptances'
    `);
    const byName = Object.fromEntries(
      (columns.rows as Array<{ column_name: string; is_nullable: string }>).map((row) => [
        row.column_name,
        row,
      ])
    );
    for (const required of ['tenant', 'acceptance_id', 'user_id', 'agreement_id', 'version', 'content_hash', 'typed_confirmation', 'read_to_end']) {
      expect(byName[required]?.is_nullable).toBe('NO');
    }
    expect(byName.client_id?.is_nullable).toBe('YES');
    expect(byName.scroll_evidence?.is_nullable).toBe('NO');

    const constraints = await db.raw(`
      SELECT conname, pg_get_constraintdef(oid) AS def
      FROM pg_constraint
      WHERE conrelid = 'agreement_acceptances'::regclass
    `);
    const defs = (constraints.rows as Array<{ conname: string; def: string }>).map((row) => row.def);
    expect(defs).toContain('PRIMARY KEY (tenant, acceptance_id)');
    expect(defs).toContain('UNIQUE (tenant, user_id, agreement_id, version)');
    expect(defs).toContain("CHECK ((lower(btrim(typed_confirmation)) = 'yes'::text))");
    expect(defs).toContain('CHECK ((content_hash ~ \'^[a-f0-9]{64}$\'::text))');
    expect(defs).toContain('CHECK ((read_to_end IS TRUE))');
  });

  it('writes exactly one row per acceptance and is idempotent on repeat submit', async () => {
    const tenantId = await seedTenant();
    const userId = uuidv4();
    const clientId = uuidv4();
    const scoped = tenantDb(db, tenantId);

    // Nothing accepted yet for the client (install gate would refuse).
    expect(await getCurrentAgreementAcceptanceForClient(scoped, { clientId })).toBeNull();
    expect(await getLatestAcceptanceForUser(scoped, { userId })).toBeNull();

    const first = await recordAgreementAcceptance(scoped, {
      tenant: tenantId,
      userId,
      clientId,
      typedConfirmation: 'Yes',
      scrollEvidence: evidence(),
      ipAddress: '203.0.113.7',
      userAgent: 'vitest',
    });
    expect(first.created).toBe(true);
    expect(first.record.isCurrent).toBe(true);
    expect(first.record.version).toBe(CURRENT_MASTER_TERMS.version);
    expect(first.record.contentHash).toBe(CURRENT_MASTER_TERMS.contentHash);
    // Raw typed value is stored as entered (case preserved).
    expect(first.record.typedConfirmation).toBe('Yes');
    // The create path returns structured scroll evidence (same as every read).
    expect(first.record.scrollEvidence).toMatchObject({
      method: 'scrolled',
      reachedEnd: true,
      viewportHeight: 300,
      scrollHeight: 5000,
      scrollTop: 4700,
    });

    const repeat = await recordAgreementAcceptance(scoped, {
      tenant: tenantId,
      userId,
      clientId,
      typedConfirmation: 'yes',
      scrollEvidence: evidence(),
    });
    expect(repeat.created).toBe(false);
    expect(repeat.record.acceptanceId).toBe(first.record.acceptanceId);

    // Exactly one row in the DB.
    const rows = await rowsForTenant(tenantId).where({ user_id: userId });
    expect(rows).toHaveLength(1);

    // The per-client gate now permits the install path.
    const gateRow = await getCurrentAgreementAcceptanceForClient(scoped, { clientId });
    expect(gateRow).not.toBeNull();
    expect(gateRow?.acceptanceId).toBe(first.record.acceptanceId);
  });

  it.each([
    { viewportHeight: 0, scrollHeight: 0, scrollTop: 0 },
    { scrollTop: 0 },
    { scrollTop: 4695 },
    { method: 'fits-without-scroll' },
    { reachedEnd: false },
    { scrollTop: Number.NaN },
    { scrollHeight: Number.POSITIVE_INFINITY },
    { viewportHeight: -1 },
    { recordedAt: 'not-a-date' },
    { version: 'old' },
    { contentHash: 'a'.repeat(64) },
    { agreementId: 'other-terms' },
  ])('rejects invalid or forged evidence without writing an acceptance: %j', async (overrides) => {
    const tenant = await seedTenant();
    await expect(recordAgreementAcceptance(tenantDb(db, tenant), {
      tenant, userId: uuidv4(), clientId: uuidv4(), typedConfirmation: 'yes',
      scrollEvidence: evidence(overrides),
    })).rejects.toMatchObject({ code: 'scroll-evidence-invalid' });
    expect(await rowsForTenant(tenant)).toHaveLength(0);
  });

  it('authorizes purchase scope with real tenant queries before checking acceptance or creating checkout', async () => {
    const tenant = await seedTenant();
    const trx = await db.transaction();
    purchaseMocks.connection = trx;
    const clientA = uuidv4();
    const clientB = uuidv4();
    const contactId = uuidv4();
    const userId = uuidv4();
    const definitionId = uuidv4();
    const versionId = uuidv4();
    const orderA = uuidv4();
    const orderB = uuidv4();
    const otherTenant = await seedTenant();
    purchaseMocks.session = { user: { id: userId, tenant } };
    purchaseMocks.checkout.mockReset().mockResolvedValue({ id: 'cs_test', url: 'https://checkout.example/test' });
    vi.stubEnv('STRIPE_SECRET_KEY', 'test-secret');
    vi.stubEnv('STRIPE_APPLIANCE_PRO_CONNECTED_MONTHLY_PRICE_ID', 'price-test');
    try {
      await trx('clients').insert([
        { tenant, client_id: clientA, client_name: 'Purchasing client' },
        { tenant, client_id: clientB, client_name: 'Another client' },
      ]);
      await trx('contacts').insert({ tenant, contact_name_id: contactId, client_id: clientA });
      await trx('users').insert({ tenant, user_id: userId, contact_id: contactId,
        username: userId, email: `${userId}@example.com`, hashed_password: 'unused', user_type: 'client' });
      await trx('service_request_definitions').insert({ tenant, definition_id: definitionId, name: 'License order' });
      await trx('service_request_definition_versions').insert({ tenant, version_id: versionId,
        definition_id: definitionId, version_number: 1, name: 'License order', form_schema_snapshot: '{}',
        execution_provider: 'license-order-stripe', form_behavior_provider: 'basic',
        visibility_provider: 'all-authenticated-client-users' });
      await trx('service_request_submissions').insert([clientA, clientB].map((client, index) => ({
        tenant, submission_id: index ? orderB : orderA, definition_id: definitionId,
        definition_version_id: versionId, requester_user_id: userId, client_id: client,
        request_name: 'License order', submitted_payload: '{}',
      })));
      await recordAgreementAcceptance(tenantDb(trx, tenant), { tenant,
        userId: uuidv4(), clientId: clientB, typedConfirmation: 'yes', scrollEvidence: evidence() });
      const input = { submissionId: orderA, tier: 'pro' as const,
        seats: 2, transport: 'connected-monthly' as const };
      // A caller-supplied client id carries no authority: scope is derived from the
      // session, so claiming client-b resolves to the acting user's client-a and is
      // refused by client-a's missing acceptance — before any Stripe session exists.
      await expect(purchaseApplianceLicense({ ...input, clientId: clientB }))
        .rejects.toThrow('must accept the current Master Terms');
      // The submission is the only real scope knob: another client's submission by
      // the same requester is rejected outright before Stripe or mutation.
      for (const overrides of [
        { clientId: clientB, submissionId: orderB }, { submissionId: orderB },
      ]) {
        await expect(purchaseApplianceLicense({ ...input, ...overrides })).rejects.toThrow('Unauthorized purchase');
      }
      // Even matching IDs cannot read another tenant's user/contact/submission.
      purchaseMocks.session.user.tenant = otherTenant;
      await expect(purchaseApplianceLicense(input)).rejects.toThrow('client portal user');
      purchaseMocks.session.user.tenant = tenant;
      await expect(purchaseApplianceLicense(input)).rejects.toThrow('must accept the current Master Terms');
      expect(purchaseMocks.checkout).not.toHaveBeenCalled();
      expect((await trx('service_request_submissions').where({ tenant, submission_id: orderA }).first()).workflow_execution_id).toBeNull();

      await recordAgreementAcceptance(tenantDb(trx, tenant), { tenant,
        userId, clientId: clientA, typedConfirmation: 'yes', scrollEvidence: evidence() });
      await expect(purchaseApplianceLicense(input)).resolves.toHaveProperty('checkoutUrl');
      expect(purchaseMocks.checkout).toHaveBeenCalledWith(expect.objectContaining({
        metadata: expect.objectContaining({ client_id: clientA, service_request_submission_id: orderA }),
      }));
      expect((await trx('service_request_submissions').where({ tenant, submission_id: orderA }).first()).workflow_execution_id).toBe('stripe_session_cs_test');
      expect((await trx('service_request_submissions').where({ tenant, submission_id: orderB }).first()).workflow_execution_id).toBeNull();
    } finally {
      await trx.rollback();
      vi.unstubAllEnvs();
    }
  });

  it('accepting a NEW version appends a second row; re-accepting the same version is blocked structurally', async () => {
    const tenantId = await seedTenant();
    const userId = uuidv4();
    const clientId = uuidv4();

    // Record the current version through the store.
    await recordAgreementAcceptance(tenantDb(db, tenantId), {
      tenant: tenantId,
      userId,
      clientId,
      typedConfirmation: 'yes',
      scrollEvidence: evidence(),
    });

    // A later agreement version appends a NEW row (never an update).
    await db('agreement_acceptances').insert({
      tenant: tenantId,
      acceptance_id: uuidv4(),
      user_id: userId,
      client_id: clientId,
      agreement_id: CURRENT_MASTER_TERMS.agreementId,
      version: '2099-01-01',
      content_hash: 'b'.repeat(64),
      typed_confirmation: 'yes',
      read_to_end: true,
      scroll_evidence: JSON.stringify(evidence()),
      accepted_at: db.fn.now(),
      created_at: db.fn.now(),
    });

    const rows = await rowsForTenant(tenantId).where({ user_id: userId });
    expect(rows).toHaveLength(2);
    expect(rows.map((row: any) => row.version).sort()).toEqual([
      '2026-04-22',
      '2099-01-01',
    ]);

    // Same (user, agreement, version) again violates the identity unique.
    await expect(
      db('agreement_acceptances').insert({
        tenant: tenantId,
        acceptance_id: uuidv4(),
        user_id: userId,
        client_id: clientId,
        agreement_id: CURRENT_MASTER_TERMS.agreementId,
        version: '2099-01-01',
        content_hash: 'b'.repeat(64),
        typed_confirmation: 'yes',
        read_to_end: true,
        scroll_evidence: JSON.stringify(evidence()),
        accepted_at: db.fn.now(),
        created_at: db.fn.now(),
      })
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('refuses non-canonical typed confirmations and false read-to-end at the DB layer', async () => {
    const tenantId = await seedTenant();
    const base = {
      tenant: tenantId,
      acceptance_id: uuidv4(),
      user_id: uuidv4(),
      client_id: null,
      agreement_id: CURRENT_MASTER_TERMS.agreementId,
      version: CURRENT_MASTER_TERMS.version,
      content_hash: CURRENT_MASTER_TERMS.contentHash,
      scroll_evidence: JSON.stringify(evidence()),
      accepted_at: db.fn.now(),
      created_at: db.fn.now(),
    };

    await expect(
      db('agreement_acceptances').insert({ ...base, typed_confirmation: 'no' })
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      db('agreement_acceptances').insert({ ...base, typed_confirmation: 'yes', read_to_end: false })
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      db('agreement_acceptances').insert({
        ...base,
        typed_confirmation: 'yes',
        content_hash: 'not-a-hash',
      })
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('install gate refuses before acceptance and permits after', async () => {
    const tenantId = await seedTenant();
    const userId = uuidv4();
    const clientId = uuidv4();
    const scoped = tenantDb(db, tenantId);

    // Gate state: refused (no current acceptance for the client).
    expect(await getCurrentAgreementAcceptanceForClient(scoped, { clientId })).toBeNull();

    // A different user of the same client accepts on the company's behalf.
    await recordAgreementAcceptance(scoped, {
      tenant: tenantId,
      userId,
      clientId,
      typedConfirmation: 'YES',
      scrollEvidence: evidence({ method: 'fits-without-scroll', scrollTop: 0, scrollHeight: 200, viewportHeight: 600 }),
    });

    // Gate state: permitted (acceptance is company-scoped, not actor-scoped).
    const acceptance = await getCurrentAgreementAcceptanceForClient(scoped, { clientId });
    expect(acceptance).not.toBeNull();
    expect(acceptance?.userId).toBe(userId);
    expect(acceptance?.isCurrent).toBe(true);
  });
});
