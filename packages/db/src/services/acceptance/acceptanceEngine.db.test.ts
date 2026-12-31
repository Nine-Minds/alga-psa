import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { createHash } from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import { createWorkspaceTestDbConnection } from '../../../test-utils/workspaceConnection';
import {
  AcceptanceError,
  cancelAcceptanceRequest,
  createAcceptanceRequest,
  hashAcceptanceToken,
  issueLink,
  recordDecision,
  resetAcceptanceRateLimiters,
  resolveToken,
  revokeLink,
  revokeLinksForRequest,
} from './acceptanceEngine';

// T016: real-database coverage for the acceptance engine (F031 tables + F032 service).
// Runs in the workspace DB lane against a migrated database (TEST_DB_NAME, DB_PASSWORD_SERVER).
// Locally: vitest run --config vitest.db.config.ts

let db: Knex;
const tenantA = uuidv4();
const tenantB = uuidv4();
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const TEXT = 'I accept responsibility for this equipment.';
const HASH = sha256(TEXT);
const contactIds: Record<string, string> = {};

async function createTenant(tenant: string, label: string) {
  await db('tenants').insert({
    tenant,
    client_name: `Acceptance ${label}`,
    email: `acceptance-${label}-${tenant.slice(0, 8)}@example.invalid`,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  const [client] = await db('clients').insert({ tenant, client_name: `Client ${label}` }).returning('client_id');
  const [contact] = await db('contacts')
    .insert({ tenant, client_id: client.client_id, full_name: `Holder ${label}`, email: `holder-${label}@example.invalid` })
    .returning('contact_name_id');
  contactIds[tenant] = contact.contact_name_id;
}

const newRequest = (tenant: string, extra: Record<string, unknown> = {}) =>
  createAcceptanceRequest(db, tenant, {
    subjectKind: 'checkout',
    subjectId: uuidv4(),
    recipient: { contactId: contactIds[tenant], email: 'holder@example.invalid' },
    agreementText: TEXT,
    agreementVersion: 'v1',
    ...extra,
  } as any);

const decide = (token: string, extra: Record<string, unknown> = {}) =>
  recordDecision(db, {
    token,
    decision: 'accepted',
    method: 'email_link',
    signer: { name: 'Pat Holder', email: 'holder@example.invalid' },
    ip: '198.51.100.7',
    userAgent: 'vitest/1.0',
    agreementHash: HASH,
    ...extra,
  } as any);

async function expectCode(p: Promise<unknown>, code: string) {
  await expect(p).rejects.toMatchObject({ name: 'AcceptanceError', code });
}

beforeAll(async () => {
  db = createWorkspaceTestDbConnection();
  await createTenant(tenantA, 'a');
  await createTenant(tenantB, 'b');
}, 120_000);

beforeEach(() => resetAcceptanceRateLimiters());

afterAll(async () => {
  if (!db) return;
  for (const t of [tenantA, tenantB]) {
    // Decisions go with their requests (ON DELETE CASCADE); the trigger allows that path.
    await db('acceptance_requests').where({ tenant: t }).del();
    await db('contacts').where({ tenant: t }).del();
    await db('clients').where({ tenant: t }).del();
    await db('tenants').where({ tenant: t }).del();
  }
  await db.destroy();
});

describe('acceptance engine (real DB)', () => {
  it('creates a request with the agreement hash and a link that stores only the token hash', async () => {
    const request = await newRequest(tenantA);
    expect(request.state).toBe('pending');
    expect(request.agreement_hash).toBe(HASH);

    const { link, token } = await issueLink(db, tenantA, { requestId: request.request_id });
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(link.token_hash).toBe(sha256(token));

    const columns = await db('information_schema.columns').where({ table_name: 'acceptance_links' }).pluck('column_name');
    expect(columns).not.toContain('token');
    const stored = JSON.stringify(await db('acceptance_links').where({ tenant: tenantA, link_id: link.link_id }));
    expect(stored).not.toContain(token);
  });

  it('enforces exactly one recipient', async () => {
    await expect(
      createAcceptanceRequest(db, tenantA, {
        subjectKind: 'checkout', subjectId: uuidv4(), recipient: { email: 'x@example.invalid' },
        agreementText: TEXT, agreementVersion: 'v1',
      })
    ).rejects.toBeInstanceOf(AcceptanceError);
    await expect(
      db('acceptance_requests').insert({
        tenant: tenantA, subject_kind: 'checkout', subject_id: uuidv4(), recipient_email: 'x@example.invalid',
        agreement_text: TEXT, agreement_version: 'v1', agreement_hash: HASH, expires_at: new Date(Date.now() + 1e9),
      })
    ).rejects.toThrow(/recipient_check/);
  });

  it('resolves a live token and bumps usage; unknown and malformed tokens are invalid', async () => {
    const request = await newRequest(tenantA);
    const { link, token } = await issueLink(db, tenantA, { requestId: request.request_id });
    const res = await resolveToken(token, { ip: '198.51.100.1' }, db);
    expect(res.status).toBe('ok');
    if (res.status !== 'ok') return;
    expect(res.tenant).toBe(tenantA);
    expect(res.request.request_id).toBe(request.request_id);
    expect(res.link.use_count).toBe(1);
    expect(res.link.last_used_at).toBeTruthy();
    expect(JSON.stringify(res)).not.toContain(token);
    const row = await db('acceptance_links').where({ tenant: tenantA, link_id: link.link_id }).first();
    expect(row.use_count).toBe(1);

    expect((await resolveToken('short', {}, db)).status).toBe('invalid');
    expect((await resolveToken('A'.repeat(43), {}, db)).status).toBe('invalid');
  });

  it('rejects expired and revoked tokens without counting a use', async () => {
    const expiredReq = await newRequest(tenantA);
    const expired = await issueLink(db, tenantA, { requestId: expiredReq.request_id });
    await db('acceptance_links').where({ tenant: tenantA, link_id: expired.link.link_id })
      .update({ expires_at: db.raw("now() - interval '1 minute'") });
    expect((await resolveToken(expired.token, {}, db)).status).toBe('expired');
    await expectCode(decide(expired.token), 'expired');

    const req = await newRequest(tenantA);
    const a = await issueLink(db, tenantA, { requestId: req.request_id });
    const b = await issueLink(db, tenantA, { requestId: req.request_id });
    expect(await revokeLink(db, tenantA, a.link.link_id, 'manual')).toBe(1);
    expect(await revokeLink(db, tenantA, a.link.link_id, 'manual')).toBe(0);
    expect((await resolveToken(a.token, {}, db)).status).toBe('revoked');
    await expectCode(decide(a.token), 'revoked');
    expect((await resolveToken(b.token, {}, db)).status).toBe('ok');
    expect(await revokeLinksForRequest(db, tenantA, req.request_id, 'superseded')).toBe(1);
    expect((await resolveToken(b.token, {}, db)).status).toBe('revoked');
    const used = await db('acceptance_links').where({ tenant: tenantA, link_id: a.link.link_id }).first();
    expect(used.use_count).toBe(0);
  });

  it('records one decision with ip, user agent and agreement hash; reuse is rejected', async () => {
    const request = await newRequest(tenantA);
    const { link, token } = await issueLink(db, tenantA, { requestId: request.request_id });

    const first = await decide(token, { comment: 'looks fine' });
    expect(first.created).toBe(true);
    expect(first.decision).toMatchObject({
      tenant: tenantA, request_id: request.request_id, link_id: link.link_id, decision: 'accepted',
      method: 'email_link', ip: '198.51.100.7', user_agent: 'vitest/1.0', agreement_hash: HASH,
      agreement_version: 'v1', signer_name: 'Pat Holder', comment: 'looks fine',
      contact_id: contactIds[tenantA],
    });
    const after = await db('acceptance_requests').where({ tenant: tenantA, request_id: request.request_id }).first();
    expect(after.state).toBe('accepted');
    const consumed = await db('acceptance_links').where({ tenant: tenantA, link_id: link.link_id }).first();
    expect(consumed.consumed_at).toBeTruthy();

    // Reuse of the token is a distinct result and does not count a use.
    expect((await resolveToken(token, {}, db)).status).toBe('used');
    // A second link on the decided request reports 'decided'.
    await db('acceptance_links').insert({
      tenant: tenantA, request_id: request.request_id, token_hash: sha256('x'.repeat(43)),
      expires_at: new Date(Date.now() + 1e9),
    });
    expect((await resolveToken('x'.repeat(43), {}, db)).status).toBe('decided');
  });

  it('is idempotent: a repeated call returns the same decision and writes no second row', async () => {
    const request = await newRequest(tenantA);
    const { token } = await issueLink(db, tenantA, { requestId: request.request_id });
    const first = await decide(token);
    const again = await decide(token, { decision: 'declined', comment: 'changed my mind' });
    expect(again.created).toBe(false);
    expect(again.decision.decision_id).toBe(first.decision.decision_id);
    expect(again.decision.decision).toBe('accepted');
    const viaId = await recordDecision(db, {
      tenant: tenantA, requestId: request.request_id, decision: 'accepted', method: 'portal', agreementHash: HASH,
    });
    expect(viaId.created).toBe(false);
    const [{ count }] = await db('acceptance_decisions').where({ tenant: tenantA, request_id: request.request_id }).count();
    expect(Number(count)).toBe(1);
  });

  it('concurrent decisions leave exactly one row', async () => {
    const request = await newRequest(tenantA);
    const results = await Promise.all(
      [0, 1, 2, 3].map(() =>
        recordDecision(db, { tenant: tenantA, requestId: request.request_id, decision: 'accepted', method: 'portal', agreementHash: HASH })
      )
    );
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.decision.decision_id)).size).toBe(1);
    const [{ count }] = await db('acceptance_decisions').where({ tenant: tenantA, request_id: request.request_id }).count();
    expect(Number(count)).toBe(1);
  });

  it('refuses an agreement hash mismatch, expired, cancelled and non-pending requests', async () => {
    const request = await newRequest(tenantA);
    const { token } = await issueLink(db, tenantA, { requestId: request.request_id });
    await expectCode(decide(token, { agreementHash: sha256('different text') }), 'agreement_mismatch');
    const untouched = await db('acceptance_requests').where({ tenant: tenantA, request_id: request.request_id }).first();
    expect(untouched.state).toBe('pending');
    expect((await resolveToken(token, {}, db)).status).toBe('ok');

    const old = await newRequest(tenantA);
    await db('acceptance_requests').where({ tenant: tenantA, request_id: old.request_id })
      .update({ expires_at: db.raw("now() - interval '1 minute'") });
    await expectCode(
      recordDecision(db, { tenant: tenantA, requestId: old.request_id, decision: 'accepted', method: 'portal', agreementHash: HASH }),
      'expired'
    );
    await expectCode(issueLink(db, tenantA, { requestId: old.request_id }), 'expired');

    const cancelled = await newRequest(tenantA);
    const c = await issueLink(db, tenantA, { requestId: cancelled.request_id });
    expect(await cancelAcceptanceRequest(db, tenantA, cancelled.request_id)).toBe(true);
    expect((await resolveToken(c.token, {}, db)).status).toBe('revoked');
    await expectCode(
      recordDecision(db, { tenant: tenantA, requestId: cancelled.request_id, decision: 'accepted', method: 'portal', agreementHash: HASH }),
      'not_pending'
    );
    await expectCode(
      recordDecision(db, { tenant: tenantA, requestId: cancelled.request_id, decision: 'accepted', method: 'msp_marked', agreementHash: HASH }),
      'invalid_input'
    );
  });

  it('acceptance_decisions refuses UPDATE and direct DELETE on plain Postgres', async () => {
    const citus = await db.raw("SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'citus') AS enabled");
    const request = await newRequest(tenantA);
    const { decision } = await recordDecision(db, {
      tenant: tenantA, requestId: request.request_id, decision: 'declined', method: 'portal', agreementHash: HASH,
    });
    if (!citus.rows[0].enabled) {
      await expect(
        db('acceptance_decisions').where({ tenant: tenantA, decision_id: decision.decision_id }).update({ comment: 'tampered' })
      ).rejects.toThrow(/append-only/);
      await expect(
        db('acceptance_decisions').where({ tenant: tenantA, decision_id: decision.decision_id }).del()
      ).rejects.toThrow(/append-only/);
      // Deleting the contact must not rewrite history either (FKs are NO ACTION, not SET NULL).
    }
    const row = await db('acceptance_decisions').where({ tenant: tenantA, decision_id: decision.decision_id }).first();
    expect(row.comment).toBeNull();

    // The database itself allows one decision per request.
    await expect(
      db('acceptance_decisions').insert({
        tenant: tenantA, request_id: request.request_id, decision: 'accepted', method: 'portal',
        agreement_hash: HASH, agreement_version: 'v1',
      })
    ).rejects.toThrow(/uq_acceptance_decisions_request/);
  });

  it('cascade from the request still removes decisions despite the trigger', async () => {
    const request = await newRequest(tenantA);
    await recordDecision(db, { tenant: tenantA, requestId: request.request_id, decision: 'accepted', method: 'portal', agreementHash: HASH });
    await db('acceptance_requests').where({ tenant: tenantA, request_id: request.request_id }).del();
    expect(await db('acceptance_decisions').where({ tenant: tenantA, request_id: request.request_id })).toHaveLength(0);
  });

  it('keeps tenants isolated', async () => {
    const requestA = await newRequest(tenantA);
    const { token } = await issueLink(db, tenantA, { requestId: requestA.request_id });

    // Another tenant cannot see, issue for, revoke or decide tenant A's request by id.
    await expectCode(issueLink(db, tenantB, { requestId: requestA.request_id }), 'not_found');
    expect(await revokeLinksForRequest(db, tenantB, requestA.request_id, 'manual')).toBe(0);
    await expectCode(
      recordDecision(db, { tenant: tenantB, requestId: requestA.request_id, decision: 'accepted', method: 'portal', agreementHash: HASH }),
      'not_found'
    );
    expect(await cancelAcceptanceRequest(db, tenantB, requestA.request_id)).toBe(false);

    // The token resolves to its own tenant only.
    const res = await resolveToken(token, {}, db);
    expect(res.status === 'ok' && res.tenant).toBe(tenantA);
    // A tenant cannot reuse another tenant's hash.
    await expect(
      db('acceptance_links').insert({
        tenant: tenantB, request_id: requestA.request_id, token_hash: hashAcceptanceToken(token), expires_at: new Date(Date.now() + 1e9),
      })
    ).rejects.toThrow();
    const requestB = await newRequest(tenantB);
    expect(requestB.tenant).toBe(tenantB);
    expect(await db('acceptance_requests').where({ tenant: tenantB, request_id: requestA.request_id })).toHaveLength(0);
  });
});
