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

  it('compiles the shared owner restriction along with tenant, client and index freshness checks', async () => {
    const run = vi.fn().mockResolvedValue([]);
    const runner = vi.spyOn(db.client, 'runner').mockImplementationOnce(() => ({ run }) as ReturnType<typeof db.client.runner>);
    const access = await prepareServiceRequestSearchAccess(db, {
      tenant, subject: { tenant, userId, userType: 'internal' }, contactVisibility: undefined,
      rules: [{ id: 'own', resource: type, action: 'read', templateKey: 'own' }],
      requestCache: new RequestLocalAuthorizationCache(),
    }, [clientId]);
    expect(run).toHaveBeenCalledOnce();
    runner.mockRestore();
    expect(access.documents).toEqual([]);
    expect(access.predicate.sql).toContain('"submission"."tenant" = ?');
    expect(access.predicate.sql).toContain('"submission"."client_id" in (?)');
    expect(access.predicate.sql).toContain('"submission"."submitted_by_user_id" in (?)');
    expect(access.predicate.sql).toContain('"submission"."submitted_by_user_id" is null and "submission"."requester_user_id" in (?)');
    expect(access.predicate.sql).toContain('s.tenant = submission.tenant');
    expect(access.predicate.sql).toContain('s.source_updated_at = date_trunc');
    expect(access.predicate.bindings).toEqual([tenant, clientId, userId, userId]);
  });

  it('requires a projected relation when policies mask content, even if SQL admission was prepared', async () => {
    const acl = {
      ...principal(),
      serviceRequestSearch: {
        predicate: { sql: 'allowed_source(s.object_id)', bindings: [] },
        documents: [{
          object_id: 'visible', title: null, body: 'permitted answer',
          url: '/msp/service-requests/visible', source_updated_at: new Date('2026-12-21T12:00:00Z'),
        }],
      },
    };
    expect(aclPredicateSql(acl).sql).not.toContain('allowed_source');
    const raw = vi.fn().mockResolvedValue({ rows: [{ hits: [], counts: [] }] });
    await runSearchPage({
      knex: { raw } as unknown as typeof db, tenant, acl, query: 'answer', limit: 2, allowedTypes: [type],
      searchIndex: { sql: '(select * from supplied_index where tenant = ?) s', bindings: [tenant] },
    });
    const [sql, bindings] = raw.mock.calls[0];
    expect(sql).toContain("WHERE s.object_type <> 'service_request_submission'");
    expect(sql).toContain('doc.title AS title');
    expect(sql).toContain('doc.body AS body');
    expect(sql).toContain("'{}'::jsonb AS metadata");
    expect(sql).toContain("setweight(public.process_large_lexemes(coalesce(doc.body, '')), 'C')");
    expect(sql).toContain('allowed_source(s.object_id)');
    expect(bindings.slice(6, 9)).toEqual([tenant, tenant, JSON.stringify(acl.serviceRequestSearch.documents)]);
    expect(projectServiceRequestSearchIndex({ sql: 'index_relation s', bindings: [] }, []).bindings).toEqual(['[]']);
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
