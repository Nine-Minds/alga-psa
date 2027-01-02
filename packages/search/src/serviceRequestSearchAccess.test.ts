import knexFactory from 'knex';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { aclPredicateSql, prepareSearchVisibility, verifyResultVisibility, type SearchAclPrincipal } from './acl';
import { runSearchPage } from './query';
import { prepareServiceRequestSearchAccess, projectServiceRequestSearchIndex, SERVICE_REQUEST_SEARCH_TYPE } from './serviceRequestSearchAccess';

const db = knexFactory({ client: 'pg' });
afterAll(() => db.destroy());
const tenant = 'ee6f59fe-af47-4f77-b316-615b1af88dde';
const userId = '60cc0f7e-6d70-4fd3-818f-7ca9b80cc566';
const clientId = 'c5d2c022-d152-4aad-abbd-b1025a1730a7';
const type = SERVICE_REQUEST_SEARCH_TYPE;
const principal = (): SearchAclPrincipal => ({
  tenant, userId, permissions: ['service_request:read'], isInternal: true, clientAccess: { mode: 'all' },
});

describe('submission search relation', () => {
  it('denies the protected type by default, including for an internal reader', () => {
    const acl = principal();
    expect(aclPredicateSql(acl).sql).toContain("(s.object_type <> 'service_request_submission' OR (FALSE))");
    expect(aclPredicateSql(acl, true).sql).toContain("(s.object_type <> 'service_request_submission' OR (FALSE))");
  });

  it('compiles owner, tenant and client checks without executing a payload query', async () => {
    const runner = vi.spyOn(db.client, 'runner');
    const access = prepareServiceRequestSearchAccess(db, {
      tenant, subject: { tenant, userId, userType: 'internal' }, contactVisibility: undefined,
      rules: [{ id: 'own', resource: type, action: 'read', templateKey: 'own' }],
      requestCache: new RequestLocalAuthorizationCache(),
    }, [clientId]);
    expect(runner).not.toHaveBeenCalled();
    runner.mockRestore();
    expect(access).toBeDefined();
    if (!access) throw new Error('Missing compiled access');
    expect(access.scanScope).toBeUndefined();

    const raw = vi.fn().mockResolvedValue({ rows: [{ hits: [], counts: [] }] });
    await runSearchPage({
      knex: { raw } as unknown as typeof db, tenant, acl: { ...principal(), serviceRequestSearch: access },
      query: 'answer', limit: 2, allowedTypes: [type],
      searchIndex: { sql: '(select * from supplied_index where tenant = ?) s', bindings: [tenant] },
    });

    expect(raw).toHaveBeenCalledOnce();
    const [sql, bindings] = raw.mock.calls[0];
    expect(sql).toContain('"submission"."tenant" = ?');
    expect(sql).toContain('"submission"."client_id" in (?)');
    expect(sql).toContain('"submission"."submitted_by_user_id" in (?)');
    expect(sql).toContain('"submission"."submitted_by_user_id" is null and "submission"."requester_user_id" in (?)');
    expect(sql).toContain('s.tenant = submission.tenant');
    // The index row may lag behind its source, so its own timestamp is neither compared nor returned.
    expect(sql).not.toContain('s.source_updated_at = ');
    expect(sql).toContain('submission.source_updated_at AS source_updated_at');
    expect(sql).toContain('"submission"."definition_id"');
    expect(sql).toContain("'/msp/service-requests/' || submission.definition_id::text || chr(63) || 'submissionId=' || submission.submission_id::text AS url");
    // Guard against unescaped '?' placeholders in nested knex.raw() SQL fragments.
    expect(() => db.raw(sql, bindings).toSQL().toNative()).not.toThrow();
    expect(sql).toContain('public.search_service_request_answers(submission.submitted_payload) AS body');
    expect(sql).toContain("'{}'::jsonb AS metadata");
    expect(bindings.slice(6, 12)).toEqual([tenant, tenant, tenant, clientId, userId, userId]);
  });

  it('requires a projected relation for a field policy', () => {
    const access = prepareServiceRequestSearchAccess(db, {
      tenant, subject: { tenant, userId, userType: 'internal' }, contactVisibility: undefined,
      rules: [{ id: 'hide', resource: type, action: 'read', redactedFields: ['submitted_payload.answer'] }],
      requestCache: new RequestLocalAuthorizationCache(),
    }, null);
    if (!access) throw new Error('Missing projection plan');
    expect(access.scanScope).toBeDefined();
    expect(aclPredicateSql({ ...principal(), serviceRequestSearch: access }).sql)
      .toContain("(s.object_type <> 'service_request_submission' OR (FALSE))");

    const index = { sql: 'index_relation s', bindings: [] };
    expect(() => projectServiceRequestSearchIndex(index, access)).toThrow('requires a projected relation');
    const projected = projectServiceRequestSearchIndex(index, access, 'projected_submissions');
    expect(projected.sql).toContain('JOIN pg_temp.?? AS doc');
    expect(projected.sql).toContain('doc.source_updated_at = submission.source_updated_at');
    expect(projected.sql).toContain('doc.title AS title');
    expect(projected.sql).toContain('doc.body AS body');
    expect(projected.sql).not.toContain('search_service_request_answers');
    expect(projected.bindings).toEqual([tenant, 'projected_submissions']);
  });

  it('closes compilation and verification when the request cannot resolve a subject scope', async () => {
    const acl = principal();
    const unresolvedDb = knexFactory({ client: 'pg' }); // No connection, so the tenant authorization probe fails.
    try {
      await prepareSearchVisibility(unresolvedDb, acl, { user_id: userId, tenant, user_type: 'internal' } as Parameters<typeof prepareSearchVisibility>[2], [type]);
      expect(acl.serviceRequestSearch).toBeUndefined();
      expect(await verifyResultVisibility(unresolvedDb, acl, [{ id: 'unavailable', type }])).toEqual([]);
    } finally {
      await unresolvedDb.destroy();
    }
  });
});
