import { describe, expect, it, vi } from 'vitest';

import {
  aclPredicateSql,
  clientIdsForObjectType,
  STRICT_CLIENT_SCOPE_OBJECT_TYPES,
  verifyResultVisibility,
} from '@alga-psa/search/acl';
import { filterSearchableTypes } from '@alga-psa/search/runAppSearch';

import { ownershipQuery, withClientPaths } from '../helpers/clientOwnershipKnex';

// The client-scope tests exercise real ownership resolution. Give their reader
// an existing account, no pending uploads, and an independent document policy.
const documentPolicy = vi.hoisted(() => vi.fn(
  async (_trx: unknown, _tenant: string, _principal: unknown, documents: unknown[]) => documents,
));
vi.mock('@alga-psa/shared/lib/documentAuthorization', () => ({
  authorizeAndRedactDocuments: documentPolicy,
}));

function documentReaderDb(lookup: (table: string) => unknown) {
  const knex = vi.fn((table: string) => {
    if (table === 'project_task_description_upload_sessions') return ownershipQuery([]);
    if (table === 'users') {
      const query = {
        where: () => query,
        first: async () => ({ user_id: '00000000-0000-0000-0000-000000000001', user_type: 'internal', tenant: 'tenant-1' }),
      };
      return query;
    }
    return lookup(table);
  });
  return Object.assign(knex, { transaction: (work: (trx: unknown) => unknown) => work(knex) });
}

describe('search ACL SQL predicate', () => {
  it('T105 filters required_permission through the user permission set', () => {
    const fragment = aclPredicateSql({
      userId: '00000000-0000-0000-0000-000000000001',
      permissions: ['client:read'],
    });

    expect(fragment.sql).toContain(
      '(required_permission IS NULL OR required_permission = ANY(?::text[]))',
    );
    expect(fragment.bindings[0]).toEqual(['client:read']);
    expect(fragment.bindings[0]).not.toContain('ticket:read');
  });

  it('T107 requires visible_to_user_ids overlap when the row has a user restriction', () => {
    const userId = '00000000-0000-0000-0000-000000000001';
    const fragment = aclPredicateSql({
      userId,
      permissions: ['client:read'],
    });

    expect(fragment.sql).toContain(
      '(cardinality(visible_to_user_ids) = 0 OR visible_to_user_ids && ARRAY[?]::uuid[])',
    );
    expect(fragment.bindings[1]).toBe(userId);
  });

  it('T108 allows rows with empty visible_to_user_ids for users with required permission', () => {
    const fragment = aclPredicateSql({
      userId: '00000000-0000-0000-0000-000000000001',
      permissions: ['client:read'],
    });

    expect(fragment.sql).toContain('required_permission = ANY(?::text[])');
    expect(fragment.sql).toContain('cardinality(visible_to_user_ids) = 0 OR');
    expect(fragment.bindings[0]).toEqual(['client:read']);
  });

  it('T109 hides internal-only rows from client-type users', () => {
    const fragment = aclPredicateSql({
      userId: '00000000-0000-0000-0000-000000000001',
      permissions: ['ticket:read'],
      isInternal: false,
    });

    expect(fragment.sql).toContain('(is_internal_only = false OR ?::boolean = true)');
    expect(fragment.bindings[3]).toBe(false);
  });

  it('T110 hides private rows unless the user is in visible_to_user_ids', () => {
    const userId = '00000000-0000-0000-0000-000000000001';
    const fragment = aclPredicateSql({
      userId,
      permissions: ['document:read'],
    });

    expect(fragment.sql).toContain(
      '(is_private = false OR visible_to_user_ids && ARRAY[?]::uuid[])',
    );
    expect(fragment.bindings[4]).toBe(userId);
  });

  it('T111 filters client_scope_id through scoped client access', () => {
    const clientIds = ['10000000-0000-0000-0000-000000000001'];
    const fragment = aclPredicateSql({
      userId: '00000000-0000-0000-0000-000000000001',
      permissions: ['document:read'],
      clientAccess: { mode: 'scoped', clientIds },
    });

    expect(fragment.sql).toContain('client_scope_id = ANY(?::uuid[])');
    expect(fragment.bindings[6]).toEqual(clientIds);
  });

  it('T111c scoped principals do not get NULL-scope admission for strict-scope (client-owned) types', () => {
    const clientIds = ['10000000-0000-0000-0000-000000000001'];
    const fragment = aclPredicateSql({
      userId: '00000000-0000-0000-0000-000000000001',
      permissions: ['ticket:read'],
      clientAccess: { mode: 'scoped', clientIds },
    });

    expect(fragment.sql).toContain(
      '((client_scope_id IS NULL AND NOT (object_type = ANY(?::text[]))) OR client_scope_id = ANY(?::uuid[]))',
    );
    expect(fragment.bindings[5]).toEqual([...STRICT_CLIENT_SCOPE_OBJECT_TYPES]);
    // Every type marked `ownership: 'client-owned'` in SEARCH_TYPE_POLICY:
    // a NULL scope on any of them is an unknown owner, not tenant-wide.
    expect([...fragment.bindings[5] as string[]].sort()).toEqual(
      [...STRICT_CLIENT_SCOPE_OBJECT_TYPES].sort(),
    );
    expect(fragment.bindings[5]).toEqual(expect.arrayContaining(
      ['client', 'contact', 'document', 'interaction', 'service_request_submission', 'ticket', 'ticket_comment', 'time_entry'],
    ));
    expect(fragment.bindings[5]).toContain('asset');
    expect(fragment.bindings[5]).toContain('invoice');
    expect(fragment.bindings[5]).toContain('invoice_item');
    expect(fragment.bindings[5]).toContain('invoice_annotation');
    expect(fragment.bindings[5]).toContain('schedule_entry');
    expect(fragment.bindings[6]).toEqual(clientIds);
  });

  it('T111b bypasses the client_scope_id predicate for unrestricted (mode: all) principals', () => {
    const fragment = aclPredicateSql({
      userId: '00000000-0000-0000-0000-000000000001',
      permissions: ['document:read'],
      clientAccess: { mode: 'all' },
    });

    expect(fragment.sql).not.toContain('client_scope_id = ANY(?::uuid[])');
    expect(fragment.sql).toContain('AND TRUE');
    // No client array bound — only the 5 fixed ACL bindings.
    expect(fragment.bindings).toHaveLength(5);
  });

  it('T112 drops rows rejected by the record-level verifier', async () => {
    const query = {
      select: vi.fn(() => query),
      where: vi.fn(() => query),
      first: vi.fn(() => query),
      andWhere: vi.fn(() => query),
      then: (
        resolve: (row: undefined) => unknown,
        reject: (reason?: unknown) => unknown,
      ) => Promise.resolve(undefined).then(resolve, reject),
    };
    const knex = vi.fn((table: string) => {
      expect(table).toBe('tickets');
      return query;
    });

    const visible = await verifyResultVisibility(
      knex as never,
      {
        userId: '00000000-0000-0000-0000-000000000001',
        tenant: 'tenant-1',
        permissions: ['ticket:read'],
        isInternal: true,
      },
      [{ type: 'ticket', id: 'ticket-missing' }],
    );

    expect(query.where).toHaveBeenCalledWith('tickets.tenant', 'tenant-1');
    expect(query.where).toHaveBeenCalledWith('ticket_id', 'ticket-missing');
    expect(visible).toEqual([]);
  });

  it('T113 emits search.acl_drift telemetry when record-level visibility rejects a row', async () => {
    const captureMessage = vi.fn();
    const previousSentry = (globalThis as { Sentry?: unknown }).Sentry;
    (globalThis as { Sentry?: unknown }).Sentry = { captureMessage };
    const query = {
      select: vi.fn(() => query),
      where: vi.fn(() => query),
      first: vi.fn(() => query),
      andWhere: vi.fn(() => query),
      then: (
        resolve: (row: undefined) => unknown,
        reject: (reason?: unknown) => unknown,
      ) => Promise.resolve(undefined).then(resolve, reject),
    };
    const knex = vi.fn(() => query);

    try {
      await verifyResultVisibility(
        knex as never,
        {
          userId: '00000000-0000-0000-0000-000000000001',
          tenant: 'tenant-1',
          permissions: ['ticket:read'],
          isInternal: true,
        },
        [{ type: 'ticket', id: 'ticket-missing' }],
      );

      expect(captureMessage).toHaveBeenCalledWith(
        'search.acl_drift',
        expect.objectContaining({
          level: 'warning',
          extra: expect.objectContaining({
            metric: 'search.acl_drift',
            objectType: 'ticket',
            objectId: 'ticket-missing',
          }),
        }),
      );
    } finally {
      (globalThis as { Sentry?: unknown }).Sentry = previousSentry;
    }
  });

  it('T114 keeps rows and emits no drift when record-level visibility agrees', async () => {
    const captureMessage = vi.fn();
    const previousSentry = (globalThis as { Sentry?: unknown }).Sentry;
    (globalThis as { Sentry?: unknown }).Sentry = { captureMessage };
    const ticketRow = { ticket_id: 'ticket-1' };
    const query = {
      select: vi.fn(() => query),
      where: vi.fn(() => query),
      first: vi.fn(() => query),
      andWhere: vi.fn(() => query),
      then: (
        resolve: (row: typeof ticketRow) => unknown,
        reject: (reason?: unknown) => unknown,
      ) => Promise.resolve(ticketRow).then(resolve, reject),
    };
    const knex = vi.fn(() => query);
    const rows = [{ type: 'ticket' as const, id: 'ticket-1' }];

    try {
      await expect(verifyResultVisibility(
        knex as never,
        {
          userId: '00000000-0000-0000-0000-000000000001',
          tenant: 'tenant-1',
          permissions: ['ticket:read'],
          isInternal: true,
        },
        rows,
      )).resolves.toEqual(rows);

      expect(captureMessage).not.toHaveBeenCalled();
    } finally {
      (globalThis as { Sentry?: unknown }).Sentry = previousSentry;
    }
  });

  it('T165 keeps internal ticket-comment hits visible for internal users', async () => {
    const makeQuery = <TRow,>(row: TRow) => {
      const query = {
        select: vi.fn(() => query),
        where: vi.fn(() => query),
        whereNull: vi.fn(() => query),
        whereRaw: vi.fn(() => query),
        first: vi.fn(() => query),
        andWhere: vi.fn(() => query),
        then: (
          resolve: (value: TRow) => unknown,
          reject: (reason?: unknown) => unknown,
        ) => Promise.resolve(row).then(resolve, reject),
      };
      return query;
    };
    const commentQuery = makeQuery({ ticket_id: 'ticket-1', is_internal: true });
    const ticketQuery = makeQuery({ ticket_id: 'ticket-1' });
    const knex: any = vi.fn((table: string) => {
      if (table === 'comments') return commentQuery;
      if (table === 'tickets') return ticketQuery;
      throw new Error(`Unexpected table ${table}`);
    });
    const rows = [{ type: 'ticket_comment' as const, id: 'comment-1' }];
    Object.assign(knex, { raw: (sql: string) => sql });

    await expect(verifyResultVisibility(
      knex as never,
      {
        userId: '00000000-0000-0000-0000-000000000001',
        tenant: 'tenant-1',
        permissions: ['ticket:read'],
        isInternal: true,
      },
      rows,
    )).resolves.toEqual(rows);

    expect(commentQuery.where).toHaveBeenCalledWith('comment_id', 'comment-1');
    expect(ticketQuery.where).toHaveBeenCalledWith('ticket_id', 'ticket-1');
  });

  it('T166 drops internal ticket-comment hits for non-internal users', async () => {
    const commentQuery = {
      select: vi.fn(() => commentQuery),
      where: vi.fn(() => commentQuery),
      whereNull: vi.fn(() => commentQuery),
      whereRaw: vi.fn(() => commentQuery),
      first: vi.fn(() => commentQuery),
      andWhere: vi.fn(() => commentQuery),
      then: (
        resolve: (value: { ticket_id: string; is_internal: boolean }) => unknown,
        reject: (reason?: unknown) => unknown,
      ) => Promise.resolve({ ticket_id: 'ticket-1', is_internal: true }).then(resolve, reject),
    };
    const knex: any = vi.fn((table: string) => {
      if (table === 'comments') return commentQuery;
      throw new Error(`Unexpected table ${table}`);
    });
    Object.assign(knex, { raw: (sql: string) => sql });

    await expect(verifyResultVisibility(
      knex as never,
      {
        userId: '00000000-0000-0000-0000-000000000002',
        tenant: 'tenant-1',
        permissions: ['ticket:read'],
        isInternal: false,
      },
      [{ type: 'ticket_comment' as const, id: 'comment-1' }],
    )).resolves.toEqual([]);

    expect(commentQuery.where).toHaveBeenCalledWith('comment_id', 'comment-1');
    expect(knex).not.toHaveBeenCalledWith('tickets');
  });

  it('L4a ticket-comment verifier hides a public-flagged comment whose thread audience is not requester from non-staff', async () => {
    const run = async (audience: string) => {
      const comment = { ticket_id: 'ticket-1', is_internal: false };
      const makeQuery = (row: unknown) => {
        const q: any = {
          select: () => q, where: () => q, whereNull: () => q, whereRaw: () => q, first: () => q, join: () => q, leftJoin: () => q,
          then: (res: any, rej: any) => Promise.resolve(row).then(res, rej),
        };
        return q;
      };
      let commentCalls = 0;
      const knex: any = vi.fn((table: string) => {
        if (table === 'comments') return makeQuery(comment);
        if (table === 'comments as c') { commentCalls++; return makeQuery({ audience }); }
        if (table === 'tickets') return makeQuery({ ticket_id: 'ticket-1' });
        throw new Error(`Unexpected table ${table}`);
      });
      knex.raw = vi.fn((sql: string) => ({ sql }));
      const result = await verifyResultVisibility(
        knex, { userId: '00000000-0000-0000-0000-000000000002', tenant: 'tenant-1', permissions: ['ticket:read'], isInternal: false },
        [{ type: 'ticket_comment' as const, id: 'comment-1' }],
      );
      return { result, commentCalls };
    };
    expect((await run('requester')).result).toHaveLength(1);
    expect((await run('organization_private')).result).toEqual([]);
    expect((await run('shared_it')).result).toEqual([]);
  });

  /**
   * Minimal fake of a filtered single-row lookup: it applies where/whereNull/andWhere
   * equality filters to the stored row, so the verifier only sees it if its filters match.
   */
  function fakeRowQuery(row: Record<string, unknown>) {
    const conditions: Array<(r: Record<string, unknown>) => boolean> = [];
    const strip = (column: string) => column.split('.').pop() as string;
    const query: any = {
      select: () => query,
      first: () => query,
      where: (column: unknown, value?: unknown) => {
        // Columns the fixture row does not carry (tenant, ids of joined tables) are not under test.
        const add = (col: string, val: unknown) =>
          conditions.push((r) => !(strip(col) in r) || r[strip(col)] === val);
        if (typeof column === 'string') add(column, value);
        else if (column && typeof column === 'object') {
          for (const [k, v] of Object.entries(column as Record<string, unknown>)) add(k, v);
        }
        return query;
      },
      andWhere: (column: string, value: unknown) => query.where(column, value),
      whereNull: (column: string) => {
        conditions.push((r) => r[strip(column)] == null);
        return query;
      },
      join: () => query,
      // The main-stream predicate: the fixture rows are all main stream.
      whereRaw: () => query,
      then: (resolve: (v: unknown) => unknown, reject: (e?: unknown) => unknown) =>
        Promise.resolve(conditions.every((c) => c(row)) ? row : undefined).then(resolve, reject),
    };
    return query;
  }

  const internalUser = {
    userId: '00000000-0000-0000-0000-000000000001',
    tenant: 'tenant-1',
    permissions: ['ticket:read'],
    isInternal: true,
  };

  it('C7 ticket_comment verifier denies soft-deleted and unpublished comments, allows published live ones', async () => {
    const ticketQuery = fakeRowQuery({ ticket_id: 'ticket-1' });
    const run = (comment: Record<string, unknown>) => {
      const knex = vi.fn((table: string) => {
        if (table === 'comments') return fakeRowQuery({ comment_id: 'comment-1', ticket_id: 'ticket-1', is_internal: false, ...comment });
        if (table === 'tickets') return ticketQuery;
        throw new Error(`Unexpected table ${table}`);
      });
      Object.assign(knex, { raw: (sql: string) => sql });
      return verifyResultVisibility(knex as never, internalUser, [{ type: 'ticket_comment' as const, id: 'comment-1' }]);
    };

    expect(await run({ deleted_at: null, publish_state: 'published' })).toHaveLength(1);
    expect(await run({ deleted_at: new Date(), publish_state: 'published' })).toEqual([]);
    expect(await run({ deleted_at: null, publish_state: 'scheduled' })).toEqual([]);
    expect(await run({ deleted_at: null, publish_state: 'canceled' })).toEqual([]);
  });

  it('C7 project_task_comment verifier denies soft-deleted comments, allows live ones', async () => {
    const run = (deletedAt: Date | null) => {
      const knex = vi.fn((table: string) => {
        if (table.startsWith('project_task_comments')) {
          return fakeRowQuery({ task_comment_id: 'tc-1', project_id: 'project-1', deleted_at: deletedAt });
        }
        if (table.startsWith('projects')) return fakeRowQuery({ project_id: 'project-1', client_id: 'client-a' });
        return fakeRowQuery({});
      });
      return verifyResultVisibility(
        knex as never,
        { ...internalUser, permissions: ['project:read'] },
        [{ type: 'project_task_comment' as const, id: 'tc-1' }],
      );
    };

    expect(await run(new Date())).toEqual([]);
    expect(await run(null)).toHaveLength(1);
  });

  it('T167 drops project hits outside the user accessible client scope', async () => {
    const projectQuery = {
      select: vi.fn(() => projectQuery),
      where: vi.fn(() => projectQuery),
      first: vi.fn(() => projectQuery),
      andWhere: vi.fn(() => projectQuery),
      then: (
        resolve: (value: { client_id: string }) => unknown,
        reject: (reason?: unknown) => unknown,
      ) => Promise.resolve({ client_id: 'client-x' }).then(resolve, reject),
    };
    const knex = vi.fn((table: string) => {
      expect(table).toBe('projects');
      return projectQuery;
    });

    await expect(verifyResultVisibility(
      knex as never,
      {
        userId: '00000000-0000-0000-0000-000000000001',
        tenant: 'tenant-1',
        permissions: ['project:read'],
        isInternal: true,
        clientAccess: { mode: 'scoped', clientIds: ['client-a'] },
      },
      [{ type: 'project' as const, id: 'project-1' }],
    )).resolves.toEqual([]);

    expect(projectQuery.where).toHaveBeenCalledWith('projects.tenant', 'tenant-1');
    expect(projectQuery.where).toHaveBeenCalledWith('project_id', 'project-1');
  });

  it('T168 drops document hits outside the user accessible client scope', async () => {
    const makeQuery = <TRow,>(row: TRow) => {
      const query = {
        select: vi.fn(() => query),
        where: vi.fn(() => query),
        first: vi.fn(() => query),
        andWhere: vi.fn(() => query),
        then: (
          resolve: (value: TRow) => unknown,
          reject: (reason?: unknown) => unknown,
        ) => Promise.resolve(row).then(resolve, reject),
      };
      return query;
    };
    // The document's associations, read through the manifest's document_entity resolver.
    const visibility = async (
      associations: Array<{ discriminator: string; id: string }>,
      clientIds: string[],
    ) => {
      const documentQuery = makeQuery({ document_id: 'document-1' });
      const associationQuery = ownershipQuery(associations.map((a) => ({ key: 'document-1', ...a })));
      const associationLookup = vi.fn(() => associationQuery);
      const associationRoot = { where: vi.fn(() => associationRoot), whereIn: associationLookup };
      const knex = documentReaderDb((table: string) => {
        if (table === 'documents') return documentQuery;
        if (table.startsWith('document_associations')) return associationRoot;
        throw new Error(`Unexpected table ${table}`);
      });
      withClientPaths(knex, {
        clients: [{ id: 'client-x', client_id: 'client-x' }, { id: 'client-a', client_id: 'client-a' }],
        tickets: [{ id: 'ticket-a', client_id: 'client-a' }],
      });
      const visible = await verifyResultVisibility(
        knex as never,
        {
          userId: '00000000-0000-0000-0000-000000000001',
          tenant: 'tenant-1',
          permissions: ['document:read'],
          isInternal: true,
          clientAccess: { mode: 'scoped', clientIds },
        },
        [{ type: 'document' as const, id: 'document-1' }],
      );
      return { visible, documentQuery, associationRoot, associationLookup };
    };

    // Linked to another client: hidden.
    const other = await visibility([{ discriminator: 'client', id: 'client-x' }], ['client-a']);
    expect(other.visible).toEqual([]);
    expect(other.documentQuery.where).toHaveBeenCalledWith('documents.tenant', 'tenant-1');
    expect(other.documentQuery.where).toHaveBeenCalledWith('document_id', 'document-1');
    expect(other.associationRoot.where).toHaveBeenCalledWith('document_associations.tenant', 'tenant-1');
    expect(other.associationLookup).toHaveBeenCalledWith('document_id', ['document-1']);

    // Linked to the user's client, directly or through its ticket: shown.
    await expect(visibility([{ discriminator: 'client', id: 'client-a' }], ['client-a']))
      .resolves.toMatchObject({ visible: [{ type: 'document', id: 'document-1' }] });
    await expect(visibility([{ discriminator: 'ticket', id: 'ticket-a' }], ['client-a']))
      .resolves.toMatchObject({ visible: [{ type: 'document', id: 'document-1' }] });

    // Matching ownership alone cannot override a denial from document authorization.
    documentPolicy.mockResolvedValueOnce([]);
    await expect(visibility([{ discriminator: 'ticket', id: 'ticket-a' }], ['client-a']))
      .resolves.toMatchObject({ visible: [] });

    // Linked to the user's client and another client: ambiguous owner, hidden.
    await expect(visibility(
      [{ discriminator: 'client', id: 'client-a' }, { discriminator: 'client', id: 'client-x' }],
      ['client-a'],
    )).resolves.toMatchObject({ visible: [] });

    // Linked to nothing that reaches a client: unknown owner, hidden from a narrowed user.
    await expect(visibility([], ['client-a'])).resolves.toMatchObject({ visible: [] });
  });

  it('T194 emits zero acl_drift for rows whose SQL and record-level ACL agree', async () => {
    const captureMessage = vi.fn();
    const previousSentry = (globalThis as { Sentry?: unknown }).Sentry;
    (globalThis as { Sentry?: unknown }).Sentry = { captureMessage };
    const makeQuery = <TRow,>(row: TRow) => {
      const query = {
        select: vi.fn(() => query),
        where: vi.fn(() => query),
        first: vi.fn(() => query),
        andWhere: vi.fn(() => query),
        then: (
          resolve: (value: TRow) => unknown,
          reject: (reason?: unknown) => unknown,
        ) => Promise.resolve(row).then(resolve, reject),
      };
      return query;
    };
    const ticketQuery = makeQuery({ ticket_id: 'ticket-1', client_id: 'client-1' });
    const documentQuery = makeQuery({ document_id: 'document-1' });
    const associationQuery = ownershipQuery([{ key: 'document-1', discriminator: 'client', id: 'client-1' }]);
    const associationRoot = { where: vi.fn(() => associationRoot), whereIn: vi.fn(() => associationQuery) };
    const knex = documentReaderDb((table: string) => {
      if (table === 'tickets') return ticketQuery;
      if (table === 'documents') return documentQuery;
      if (table.startsWith('document_associations')) return associationRoot;
      throw new Error(`Unexpected table ${table}`);
    });
    withClientPaths(knex, { clients: [{ id: 'client-1', client_id: 'client-1' }] });
    const rows = [
      { type: 'ticket' as const, id: 'ticket-1' },
      { type: 'document' as const, id: 'document-1' },
    ];

    try {
      await expect(verifyResultVisibility(
        knex as never,
        {
          userId: '00000000-0000-0000-0000-000000000001',
          tenant: 'tenant-1',
          permissions: ['ticket:read', 'document:read'],
          isInternal: true,
          clientAccess: { mode: 'scoped', clientIds: ['client-1'] },
        },
        rows,
      )).resolves.toEqual(rows);

      expect(captureMessage).not.toHaveBeenCalled();
    } finally {
      (globalThis as { Sentry?: unknown }).Sentry = previousSentry;
    }
  });

  describe('ticket client-scope verifier (alga-2026-0002976)', () => {
    const OWN = '10000000-0000-4000-8000-000000000001';
    const OTHER = '20000000-0000-4000-8000-000000000002';
    const portalUser = (clientIds: string[] = [OWN]) => ({
      userId: '00000000-0000-0000-0000-000000000002',
      tenant: 'tenant-1',
      permissions: ['ticket:read'],
      isInternal: false,
      clientAccess: { mode: 'scoped' as const, clientIds },
    });
    const makeQuery = (row: unknown) => {
      const q: any = {
        select: () => q, where: () => q, whereNull: () => q, whereRaw: () => q, first: () => q, join: () => q, leftJoin: () => q,
        then: (res: any, rej: any) => Promise.resolve(row).then(res, rej),
      };
      return q;
    };
    const ticketKnex = (ticketClientId: string | null) => {
      const knex: any = vi.fn((table: string) => {
        if (table === 'comments') return makeQuery({ ticket_id: 'ticket-1', is_internal: false });
        if (table === 'comments as c') return makeQuery({ audience: 'requester' });
        if (table === 'tickets') return makeQuery({ ticket_id: 'ticket-1', client_id: ticketClientId });
        throw new Error(`Unexpected table ${table}`);
      });
      knex.raw = vi.fn((sql: string) => ({ sql }));
      return knex;
    };
    const ticketRows = [{ type: 'ticket' as const, id: 'ticket-1' }];
    const commentRows = [{ type: 'ticket_comment' as const, id: 'comment-1' }];

    it('drops another client ticket even when the legacy index row has NULL client_scope_id', async () => {
      expect(await verifyResultVisibility(ticketKnex(OTHER), portalUser(), ticketRows)).toEqual([]);
    });

    it('drops another client requester-audience comment', async () => {
      expect(await verifyResultVisibility(ticketKnex(OTHER), portalUser(), commentRows)).toEqual([]);
    });

    it('denies a scoped principal a ticket / comment whose ticket has null client_id', async () => {
      expect(await verifyResultVisibility(ticketKnex(null), portalUser(), ticketRows)).toEqual([]);
      expect(await verifyResultVisibility(ticketKnex(null), portalUser(), commentRows)).toEqual([]);
    });

    it("keeps the principal's own client ticket and requester comment", async () => {
      expect(await verifyResultVisibility(ticketKnex(OWN), portalUser(), ticketRows)).toHaveLength(1);
      expect(await verifyResultVisibility(ticketKnex(OWN), portalUser(), commentRows)).toHaveLength(1);
    });

    it('lets an internal (mode: all) user see every ticket, including null-client ones', async () => {
      const internal = { ...internalUser, clientAccess: { mode: 'all' as const } };
      expect(await verifyResultVisibility(ticketKnex(OTHER), internal, ticketRows)).toHaveLength(1);
      expect(await verifyResultVisibility(ticketKnex(null), internal, ticketRows)).toHaveLength(1);
      expect(await verifyResultVisibility(ticketKnex(OTHER), internal, commentRows)).toHaveLength(1);
    });
  });

  describe('fail-closed verifier and closed-baseline rules (T009, F004, F008, F011)', () => {
    it('T009 drops rows with no registered authorizer and emits search.acl_drift', async () => {
      const captureMessage = vi.fn();
      const previousSentry = (globalThis as { Sentry?: unknown }).Sentry;
      (globalThis as { Sentry?: unknown }).Sentry = { captureMessage };
      const knex = vi.fn(() => {
        throw new Error('Should not query DB for an unregistered type');
      });

      try {
        const visible = await verifyResultVisibility(
          knex as never,
          {
            userId: '00000000-0000-0000-0000-000000000001',
            tenant: 'tenant-1',
            permissions: ['ticket:read'],
            isInternal: true,
            clientAccess: { mode: 'all' },
          },
          [{ type: 'unregistered_custom_type' as never, id: 'custom-1' }],
        );

        expect(visible).toEqual([]);
        expect(captureMessage).toHaveBeenCalledWith(
          'search.acl_drift',
          expect.objectContaining({
            level: 'warning',
            extra: expect.objectContaining({
              metric: 'search.acl_drift',
              objectType: 'unregistered_custom_type',
              objectId: 'custom-1',
            }),
          }),
        );
      } finally {
        (globalThis as { Sentry?: unknown }).Sentry = previousSentry;
      }
    });

    it('T009 admits explicit permissionOnly types when allowed and denies them under closed bundles', async () => {
      const knex = vi.fn(() => {
        throw new Error('permissionOnly verifier does not need DB lookup');
      });
      const boardRow = [{ type: 'board' as const, id: 'board-1' }];
      const tagRow = [{ type: 'tag' as const, id: 'tag-1' }];

      // Unrestricted internal user: admitted.
      const unrestricted = {
        userId: '00000000-0000-0000-0000-000000000001',
        tenant: 'tenant-1',
        permissions: ['ticket:read'],
        isInternal: true,
        clientAccess: { mode: 'all' as const },
      };
      expect(await verifyResultVisibility(knex as never, unrestricted, boardRow)).toEqual(boardRow);
      expect(await verifyResultVisibility(knex as never, unrestricted, tagRow)).toEqual(tagRow);

      // Closed bundle naming only ticket: both 'none' (board) and unnamed resource (tag) are denied.
      const closed = {
        ...unrestricted,
        clientAccess: {
          mode: 'by_resource' as const,
          clientIdsByResource: { ticket: ['client-a'], tag: [] },
          closedBaseline: true,
        },
      };
      expect(await verifyResultVisibility(knex as never, closed, boardRow)).toEqual([]);
      expect(await verifyResultVisibility(knex as never, closed, tagRow)).toEqual([]);
      expect(clientIdsForObjectType(closed.clientAccess, 'board')).toEqual([]);
      expect(clientIdsForObjectType(closed.clientAccess, 'invoice')).toEqual([]);
      expect(clientIdsForObjectType(closed.clientAccess, 'unknown_type')).toEqual([]);

      // Unregistered / denied types are never queried by filterSearchableTypes.
      expect(
        filterSearchableTypes(
          ['ticket', 'board', 'tag', 'invoice', 'unregistered_custom_type' as never],
          closed,
        ),
      ).toEqual(['ticket']);
    });

    it('admits explicit null grants under closedBaseline while denying unnamed and resource=none types across type filter, SQL, and verifier', async () => {
      const closedGranted = {
        userId: '00000000-0000-0000-0000-000000000001',
        tenant: 'tenant-1',
        permissions: [
          'ticket:read',
          'kb:read',
          'user:read',
          'invoice:read',
          'client:read',
          'project:read',
        ],
        isInternal: true,
        clientAccess: {
          mode: 'by_resource' as const,
          clientIdsByResource: {
            ticket: null,
            kb_article: null,
            user: null,
            tag: null,
            client: ['10000000-0000-0000-0000-000000000001'],
            project: [],
          },
          closedBaseline: true,
        },
      };

      // clientIdsForObjectType preserves explicit null grants and denies unnamed / [] / 'none' types.
      expect(clientIdsForObjectType(closedGranted.clientAccess, 'ticket')).toBeNull();
      expect(clientIdsForObjectType(closedGranted.clientAccess, 'ticket_comment')).toBeNull();
      expect(clientIdsForObjectType(closedGranted.clientAccess, 'kb_article')).toBeNull();
      expect(clientIdsForObjectType(closedGranted.clientAccess, 'user')).toBeNull();
      expect(clientIdsForObjectType(closedGranted.clientAccess, 'tag')).toBeNull();
      expect(clientIdsForObjectType(closedGranted.clientAccess, 'client')).toEqual([
        '10000000-0000-0000-0000-000000000001',
      ]);
      expect(clientIdsForObjectType(closedGranted.clientAccess, 'invoice')).toEqual([]);
      expect(clientIdsForObjectType(closedGranted.clientAccess, 'project')).toEqual([]);
      expect(clientIdsForObjectType(closedGranted.clientAccess, 'board')).toEqual([]);
      expect(clientIdsForObjectType(closedGranted.clientAccess, 'category')).toEqual([]);
      expect(clientIdsForObjectType(closedGranted.clientAccess, 'status')).toEqual([]);

      // filterSearchableTypes admits explicitly granted null resources and drops unnamed / [] / 'none' types.
      expect(
        filterSearchableTypes(
          ['ticket', 'ticket_comment', 'kb_article', 'user', 'tag', 'client', 'invoice', 'project', 'board', 'category', 'status'],
          closedGranted,
        ),
      ).toEqual(['ticket', 'ticket_comment', 'kb_article', 'user', 'tag', 'client']);

      // Empty boardIds still excludes ticket / ticket_comment even when ticket: null is granted.
      expect(
        filterSearchableTypes(
          ['ticket', 'ticket_comment', 'kb_article'],
          {
            ...closedGranted,
            clientAccess: { ...closedGranted.clientAccess, boardIds: [] },
          },
        ),
      ).toEqual(['kb_article']);

      // aclPredicateSql excludes unnamed / [] / 'none' types via NOT (object_type = ANY(?::text[])),
      // does NOT exclude explicitly granted null resources, and does not dereference null entries.
      const predicate = aclPredicateSql(closedGranted);
      expect(predicate.sql).toContain('NOT (object_type = ANY(?::text[]))');
      // bindings[5] is deniedTypes from clientScopeSql (after the 5 base ACL bindings).
      const deniedTypesBinding = predicate.bindings[5] as string[];
      expect(deniedTypesBinding).toEqual(
        expect.arrayContaining(['invoice', 'invoice_item', 'invoice_annotation', 'project', 'board', 'category', 'status']),
      );
      for (const grantedType of ['ticket', 'ticket_comment', 'kb_article', 'user', 'tag', 'client']) {
        expect(deniedTypesBinding).not.toContain(grantedType);
      }
      // Only the array-restricted resource ('client') emits a per-resource client_scope_id clause.
      expect(predicate.bindings).toContainEqual(['client']);
      expect(predicate.bindings).not.toContainEqual(['ticket', 'ticket_comment']);
      expect(predicate.bindings).not.toContainEqual(['kb_article']);

      // verifyResultVisibility admits explicitly granted null resources and rejects unnamed / 'none' types.
      const noDbKnex = vi.fn(() => {
        throw new Error('Should not query DB for permissionOnly / unrestricted kb_article / denied rows');
      });
      const kbRow = { type: 'kb_article' as const, id: 'kb-1' };
      const userRow = { type: 'user' as const, id: 'user-1' };
      const tagRow = { type: 'tag' as const, id: 'tag-1' };
      const invoiceRow = { type: 'invoice' as const, id: 'inv-1' };
      const boardRow = { type: 'board' as const, id: 'board-1' };
      const categoryRow = { type: 'category' as const, id: 'cat-1' };
      const statusRow = { type: 'status' as const, id: 'Open' };

      const visible = await verifyResultVisibility(noDbKnex as never, closedGranted, [
        kbRow,
        userRow,
        tagRow,
        invoiceRow,
        boardRow,
        categoryRow,
        statusRow,
      ]);
      expect(visible).toEqual([kbRow, userRow, tagRow]);

      // Ticket row with explicit ticket: null grant passes verifyTicket without client-ID rejection.
      const ticketBuilder: any = {
        select: () => ticketBuilder,
        where: () => ticketBuilder,
        andWhere: () => ticketBuilder,
        first: async () => ({ ticket_id: 'ticket-1', client_id: '99999999-0000-0000-0000-000000000009', board_id: 'board-1' }),
      };
      const ticketKnex = vi.fn(() => ticketBuilder);
      const ticketRow = { type: 'ticket' as const, id: 'ticket-1' };
      expect(await verifyResultVisibility(ticketKnex as never, closedGranted, [ticketRow])).toEqual([ticketRow]);
    });

    it('F008 excludes project_task_comment for client-portal principals in both type filter, SQL, and verifier', async () => {
      const portalPrincipal = {
        userId: '00000000-0000-0000-0000-000000000002',
        tenant: 'tenant-1',
        permissions: ['project:read', 'ticket:read'],
        isInternal: false,
        clientAccess: { mode: 'scoped' as const, clientIds: ['10000000-0000-0000-0000-000000000001'] },
      };

      expect(
        filterSearchableTypes(['project', 'project_task', 'project_task_comment'], portalPrincipal),
      ).toEqual(['project', 'project_task']);

      const sql = aclPredicateSql(portalPrincipal);
      expect(sql.sql).toContain('NOT (object_type = ANY(?::text[]))');
      expect(sql.bindings).toContainEqual(expect.arrayContaining(['project_task_comment', 'invoice']));

      const knex = vi.fn(() => {
        throw new Error('portal-disallowed type must fail closed before DB lookup');
      });
      expect(
        await verifyResultVisibility(knex as never, portalPrincipal, [{ type: 'project_task_comment', id: 'tc-1' }]),
      ).toEqual([]);
    });
  });
});
