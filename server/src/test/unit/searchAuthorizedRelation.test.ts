import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  authorizeDocumentsWithRedactions: vi.fn(),
  runSearchPage: vi.fn(),
  runSearchTypeaheadQuery: vi.fn(),
  countSearchMatches: vi.fn(),
  resolveSearchAclPrincipal: vi.fn(),
  verifyResultVisibility: vi.fn(),
  registeredObjectTypes: vi.fn(),
}));

vi.mock('@alga-psa/shared/lib/documentAuthorization', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/shared/lib/documentAuthorization')>()),
  authorizeDocumentsWithRedactions: mocks.authorizeDocumentsWithRedactions,
}));

vi.mock('@alga-psa/search/query', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/search/query')>()),
  runSearchPage: mocks.runSearchPage,
  runSearchTypeaheadQuery: mocks.runSearchTypeaheadQuery,
  countSearchMatches: mocks.countSearchMatches,
}));

vi.mock('@alga-psa/search/acl', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/search/acl')>()),
  resolveSearchAclPrincipal: mocks.resolveSearchAclPrincipal,
  verifyResultVisibility: mocks.verifyResultVisibility,
}));

vi.mock('@alga-psa/authorization/subject', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/subject')>()),
  resolveReadableScope: async () => ({ clientIdsByResource: {}, boardIds: null }),
}));

vi.mock('@alga-psa/search/index', () => ({
  registeredObjectTypes: mocks.registeredObjectTypes,
}));

import { visibleCommentsForReader, type SearchAclPrincipal } from '@alga-psa/search/acl';
import { authorizeDocumentFamily } from '@alga-psa/search/authorizedRelation';
import { runAppTypeaheadSearch } from '@alga-psa/search/runAppSearch';

function makeBatchCommentKnex(rows: Array<Record<string, unknown>>) {
  let queryCount = 0;
  const builder: any = {
    select: () => builder,
    where: () => builder,
    andWhere: () => builder,
    whereIn: () => builder,
    whereNull: () => builder,
    whereRaw: () => builder,
    leftJoin: () => builder,
    join: () => builder,
    then: (resolve: (val: unknown) => unknown, reject?: (err: unknown) => unknown) => {
      queryCount += 1;
      return Promise.resolve(rows).then(resolve, reject);
    },
  };
  const knex: any = Object.assign((_table: string) => builder, {
    raw: (sql: string, bindings?: unknown[]) => ({ sql, bindings }),
  });
  return { knex, getQueryCount: () => queryCount };
}

function makeDocumentKnex(docs: Array<Record<string, unknown>>) {
  const builder: any = {
    select: () => builder,
    where: () => builder,
    andWhere: () => builder,
    whereIn: () => builder,
    leftJoin: () => builder,
    join: () => builder,
    then: (resolve: (val: unknown) => unknown, reject?: (err: unknown) => unknown) =>
      Promise.resolve(docs).then(resolve, reject),
  };
  return Object.assign((_table: string) => builder, {
    raw: (sql: string, bindings?: unknown[]) => ({ sql, bindings }),
  }) as any;
}

describe('authorizedRelation, batched comment visibility, and single-statement typeahead', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.registeredObjectTypes.mockReturnValue(['ticket', 'document']);
  });

  it('batches live comment audience visibility checks into one O(1) query for many comments', async () => {
    const tenant = '00000000-0000-0000-0000-000000000001';
    const clientA = '00000000-0000-0000-0000-000000000010';
    const clientB = '00000000-0000-0000-0000-000000000020';

    // Simulate 8 candidate comments returned from the DB query mixing visible requester comments,
    // internal notes, private-thread comments, and other-client seat comments.
    const dbRows = [
      { comment_id: 'c-1', ticket_id: 't-1', is_internal: false, client_id: clientA, audience: 'requester' },
      { comment_id: 'c-2', ticket_id: 't-1', is_internal: false, client_id: clientA, audience: 'requester' },
      { comment_id: 'c-3', ticket_id: 't-1', is_internal: true, client_id: clientA, audience: 'organization_private' },
      { comment_id: 'c-4', ticket_id: 't-1', is_internal: false, client_id: clientA, audience: 'organization_private' },
      { comment_id: 'c-5', ticket_id: 't-1', is_internal: true, client_id: clientA, audience: 'shared_it' },
      { comment_id: 'c-6', ticket_id: 't-2', is_internal: true, client_id: clientB, audience: 'shared_it' },
    ];
    const { knex, getQueryCount } = makeBatchCommentKnex(dbRows);
    const commentIds = ['c-1', 'c-2', 'c-3', 'c-4', 'c-5', 'c-6', 'c-deleted', 'c-unpublished'];

    // Portal requester: admits only requester-audience non-internal comments in 1 SQL query.
    const portalPrincipal: SearchAclPrincipal = {
      userId: 'portal-1',
      tenant,
      permissions: ['ticket:read'],
      isInternal: false,
      clientAccess: { mode: 'scoped', clientIds: [clientA] },
    };
    const portalVisible = await visibleCommentsForReader(knex, portalPrincipal, commentIds, {
      kind: 'requester',
      tenant,
    });
    expect(getQueryCount()).toBe(1);
    expect([...portalVisible.keys()].sort()).toEqual(['c-1', 'c-2']);

    // Seat technician for clientA: admits requester + shared_it on clientA only, in 1 SQL query.
    const seatPrincipal: SearchAclPrincipal = {
      userId: 'seat-1',
      tenant,
      permissions: ['ticket:read'],
      isInternal: true,
      clientAccess: { mode: 'by_resource', clientIdsByResource: { ticket: [clientA] } },
      audienceReader: { kind: 'seat', tenant, clientId: clientA },
    };
    const seatVisible = await visibleCommentsForReader(knex, seatPrincipal, commentIds, {
      kind: 'seat',
      tenant,
      clientId: clientA,
    });
    expect(getQueryCount()).toBe(2); // exactly +1 query for all 8 candidates
    expect([...seatVisible.keys()].sort()).toEqual(['c-1', 'c-2', 'c-5']);

    // Bound seat user with no live assignment (`reader === null`): 0 queries, 0 visible comments.
    const lapsedVisible = await visibleCommentsForReader(knex, seatPrincipal, commentIds, null);
    expect(getQueryCount()).toBe(2);
    expect(lapsedVisible.size).toBe(0);
  });

  it('authorizeDocumentFamily applies per-document canonical redactions without unioning across subject rules', async () => {
    const tenant = '00000000-0000-0000-0000-000000000001';
    const docA = {
      document_id: 'doc-a',
      document_name: 'Client A Public Guide',
      content: 'clientABodyToken visible body',
      created_by: 'user-1',
      is_client_visible: true,
      block_data: null,
      side_content: null,
    };
    const docB = {
      document_id: 'doc-b',
      document_name: 'Client B Secret Guide',
      content: 'clientBBodySecret hidden body',
      created_by: 'user-1',
      is_client_visible: true,
      block_data: null,
      side_content: null,
    };

    // Canonical document authorizer returns unredacted for docA and prefixed `documents.content` for docB.
    mocks.authorizeDocumentsWithRedactions.mockResolvedValue([
      { document: { ...docA }, redactedFields: [] },
      { document: { ...docB }, redactedFields: ['documents.content'] },
    ]);

    const knex = makeDocumentKnex([docA, docB]);
    const projections = await authorizeDocumentFamily(
      knex,
      tenant,
      [
        {
          user: { user_id: 'user-1', tenant, user_type: 'internal' } as any,
          hasPolicyRules: true,
          // Deliberately attach conflicting subject-level rules with redactedFields to verify
          // authorizeDocumentFamily NEVER unions rule-level redactedFields across documents.
          rules: [
            { id: 'r1', resource: 'document', action: 'read', templateKey: 'selected_clients', selectedClientIds: ['client-a'], redactedFields: [] },
            { id: 'r2', resource: 'document', action: 'read', templateKey: 'selected_clients', selectedClientIds: ['client-b'], redactedFields: ['content', 'documents.content'] },
          ],
        },
      ],
      [
        { object_type: 'document', object_id: 'doc-a', parent_id: null, title: docA.document_name, subtitle: null, body: docA.content, metadata: {} },
        { object_type: 'document', object_id: 'doc-b', parent_id: null, title: docB.document_name, subtitle: null, body: docB.content, metadata: {} },
      ],
    );

    const projA = projections.find((p) => p.object_id === 'doc-a')!;
    const projB = projections.find((p) => p.object_id === 'doc-b')!;

    // Client A stays unmasked (rebuild_vector: false) — body is NOT stripped.
    expect(projA).toMatchObject({ object_id: 'doc-a', rebuild_vector: false });
    // Client B has content stripped via prefixed `documents.content` from its own canonical decision.
    expect(projB).toMatchObject({
      object_id: 'doc-b',
      title: 'Client B Secret Guide',
      body: null,
      rebuild_vector: true,
    });
  });

  it('runAppTypeaheadSearch executes a single runSearchPage statement instead of two concurrent queries', async () => {
    const acl = {
      userId: 'user-1',
      tenant: 'tenant-1',
      permissions: ['ticket:read'],
      isInternal: true,
      clientAccess: { mode: 'all' as const },
    };
    const hit = {
      type: 'ticket' as const,
      id: 't-1',
      title: 'Typeahead ticket',
      url: '/msp/tickets/t-1',
      score: 1,
      updatedAt: new Date('2026-12-01T00:00:00.000Z'),
      metadata: {},
      snippet: 'should be stripped',
    };

    mocks.resolveSearchAclPrincipal.mockResolvedValue(acl);
    mocks.runSearchPage.mockResolvedValue({ hits: [hit], countsByType: { ticket: 7, document: 2 } });
    mocks.verifyResultVisibility.mockResolvedValue([hit]);

    const res = await runAppTypeaheadSearch(
      { fake: 'knex' } as any,
      'tenant-1',
      { user_id: 'user-1', tenant: 'tenant-1', user_type: 'internal' } as any,
      { query: 'typeahead' },
    );

    expect(mocks.runSearchPage).toHaveBeenCalledTimes(1);
    expect(mocks.runSearchPage).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 5, includeSnippets: false }),
    );
    expect(mocks.runSearchTypeaheadQuery).not.toHaveBeenCalled();
    expect(mocks.countSearchMatches).not.toHaveBeenCalled();
    expect(res.totalCount).toBe(9);
    expect(res.results).toHaveLength(1);
    expect(res.results[0]!.snippet).toBeUndefined();
  });
});
