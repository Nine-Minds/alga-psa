import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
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
    db = await createTestDbConnection({ runSeeds: false });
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
