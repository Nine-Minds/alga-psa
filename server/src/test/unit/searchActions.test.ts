import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createTenantKnex: vi.fn(),
  resolveSearchAclPrincipal: vi.fn(),
  verifyResultVisibility: vi.fn(),
  runSearchQuery: vi.fn(),
  runSearchTypeaheadQuery: vi.fn(),
  countSearchMatches: vi.fn(),
  countSearchMatchesByType: vi.fn(),
  encodeSearchCursor: vi.fn(),
  decodeSearchCursor: vi.fn((cursor: string | undefined) => {
    if (cursor) throw Object.assign(new Error('invalid cursor'), { code: 'invalid_cursor' });
    return undefined;
  }),
  loggerInfo: vi.fn(),
  projectAccess: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (handler: unknown) => handler,
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: mocks.createTenantKnex,
  // Loaded transitively by the co-managed seat domain, which reserves its role identity at import.
  registerManagedRoleIdentity: vi.fn(),
  registerManagedRoleRefusal: vi.fn(),
  runAsRoleOwner: (_owner: string, fn: () => unknown) => fn(),
}));

vi.mock('@alga-psa/search/projectSearchAccess', () => ({ withProjectSearchAccess: (...args: any[]) => mocks.projectAccess(...args) }));

vi.mock('@alga-psa/core/logger', () => ({
  default: {
    info: mocks.loggerInfo,
  },
}));

vi.mock('@alga-psa/search/acl', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/search/acl')>()),
  resolveSearchAclPrincipal: mocks.resolveSearchAclPrincipal,
  prepareSearchVisibility: async () => undefined,
  verifyResultVisibility: mocks.verifyResultVisibility,
}));

vi.mock('@alga-psa/search/query', () => ({
  // The full search reads its page and counts in one statement; the double composes the two halves.
  runSearchPage: async (options: unknown) => ({
    hits: await mocks.runSearchQuery(options),
    countsByType: await mocks.countSearchMatchesByType(options),
  }),
  runSearchQuery: mocks.runSearchQuery,
  runSearchTypeaheadQuery: mocks.runSearchTypeaheadQuery,
  countSearchMatches: mocks.countSearchMatches,
  countSearchMatchesByType: mocks.countSearchMatchesByType,
  encodeSearchCursor: mocks.encodeSearchCursor,
  decodeSearchCursor: mocks.decodeSearchCursor,
}));

vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async (_locale: unknown, namespace: string) => ({ t: (key: string) => `${namespace}:${key}` }),
}));

import {
  searchAppAction,
  searchAppTypeaheadAction,
} from '../../lib/actions/searchActions';
import {
  searchAppInputSchema,
  searchAppResultSchema,
  SearchRateLimitError,
} from '@alga-psa/search/actions/searchActionShared';

describe('search actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.projectAccess.mockImplementation((knex, _tenant, _user, _auth, work) => work(knex));
    mocks.countSearchMatches.mockResolvedValue(0);
    mocks.countSearchMatchesByType.mockResolvedValue({});
  });

  it('T153 emits search query count and latency telemetry for full search calls', async () => {
    const knex = { tenant: 'knex' };
    const acl = {
      userId: 'user-telemetry-1',
      tenant: 'tenant-1',
      permissions: ['client:read'],
      isInternal: true,
      clientAccess: { mode: 'all' },
    };
    const hits = [{
      type: 'client',
      id: 'client-telemetry-1',
      title: 'ACME Corp',
      url: '/msp/clients/client-telemetry-1',
      score: 1,
      updatedAt: new Date('2026-05-13T12:00:00.000Z'),
      metadata: {},
    }];

    mocks.createTenantKnex.mockResolvedValue({ knex, tenant: 'tenant-1' });
    mocks.resolveSearchAclPrincipal.mockResolvedValue(acl);
    mocks.runSearchQuery.mockResolvedValue(hits);
    mocks.verifyResultVisibility.mockResolvedValue(hits);

    await searchAppAction(
      {
        user_id: 'user-telemetry-1',
        tenant: 'tenant-1',
        user_type: 'client',
        clientId: 'client-1',
      },
      { tenant: 'tenant-1' },
      { query: 'acme', limit: 10 },
    );

    expect(mocks.loggerInfo).toHaveBeenCalledWith('[Search] metric', expect.objectContaining({
      metric: 'search.query.count',
      variant: 'full',
      tenant: 'tenant-1',
      userId: 'user-telemetry-1',
    }));
    expect(mocks.loggerInfo).toHaveBeenCalledWith('[Search] metric', expect.objectContaining({
      metric: 'search.query.latency_ms',
      variant: 'full',
      tenant: 'tenant-1',
      userId: 'user-telemetry-1',
      value: expect.any(Number),
    }));
  });

  it('T154 emits search.query.empty when a full search returns zero visible results', async () => {
    const knex = { tenant: 'knex' };
    const acl = {
      userId: 'user-telemetry-empty',
      tenant: 'tenant-1',
      permissions: ['client:read'],
      isInternal: true,
      clientAccess: { mode: 'all' },
    };

    mocks.createTenantKnex.mockResolvedValue({ knex, tenant: 'tenant-1' });
    mocks.resolveSearchAclPrincipal.mockResolvedValue(acl);
    mocks.runSearchQuery.mockResolvedValue([]);
    mocks.verifyResultVisibility.mockResolvedValue([]);

    await searchAppAction(
      {
        user_id: 'user-telemetry-empty',
        tenant: 'tenant-1',
        user_type: 'client',
        clientId: 'client-1',
      },
      { tenant: 'tenant-1' },
      { query: 'missing', limit: 10 },
    );

    expect(mocks.loggerInfo).toHaveBeenCalledWith('[Search] metric', expect.objectContaining({
      metric: 'search.query.empty',
      variant: 'full',
      tenant: 'tenant-1',
      userId: 'user-telemetry-empty',
    }));
  });

  it('T155 rate limits typeahead after 30 calls per second for one user', async () => {
    const knex = { tenant: 'knex' };
    const acl = {
      userId: 'user-typeahead-rate-limit',
      tenant: 'tenant-rate-limit',
      permissions: ['client:read'],
      isInternal: true,
      clientAccess: { mode: 'all' },
    };
    const user = {
      user_id: 'user-typeahead-rate-limit',
      tenant: 'tenant-rate-limit',
      user_type: 'client',
      clientId: 'client-1',
    };

    mocks.createTenantKnex.mockResolvedValue({ knex, tenant: 'tenant-rate-limit' });
    mocks.resolveSearchAclPrincipal.mockResolvedValue(acl);
    mocks.runSearchQuery.mockResolvedValue([]);
    mocks.countSearchMatchesByType.mockResolvedValue({});
    mocks.verifyResultVisibility.mockResolvedValue([]);

    for (let index = 0; index < 30; index += 1) {
      await expect(searchAppTypeaheadAction(
        user,
        { tenant: 'tenant-rate-limit' },
        { query: `acme ${index}` },
      )).resolves.toMatchObject({ totalCount: 0 });
    }

    await expect(searchAppTypeaheadAction(
      user,
      { tenant: 'tenant-rate-limit' },
      { query: 'acme overflow' },
    )).rejects.toBeInstanceOf(SearchRateLimitError);
  });

  it('T156 rate limits full search after 10 calls per second for one user', async () => {
    const knex = { tenant: 'knex' };
    const acl = {
      userId: 'user-full-rate-limit',
      tenant: 'tenant-full-rate-limit',
      permissions: ['client:read'],
      isInternal: true,
      clientAccess: { mode: 'all' },
    };
    const user = {
      user_id: 'user-full-rate-limit',
      tenant: 'tenant-full-rate-limit',
      user_type: 'client',
      clientId: 'client-1',
    };

    mocks.createTenantKnex.mockResolvedValue({ knex, tenant: 'tenant-full-rate-limit' });
    mocks.resolveSearchAclPrincipal.mockResolvedValue(acl);
    mocks.runSearchQuery.mockResolvedValue([]);
    mocks.verifyResultVisibility.mockResolvedValue([]);

    for (let index = 0; index < 10; index += 1) {
      await expect(searchAppAction(
        user,
        { tenant: 'tenant-full-rate-limit' },
        { query: `acme ${index}`, limit: 10 },
      )).resolves.toMatchObject({ totalCount: 0 });
    }

    await expect(searchAppAction(
      user,
      { tenant: 'tenant-full-rate-limit' },
      { query: 'acme overflow', limit: 10 },
    )).rejects.toBeInstanceOf(SearchRateLimitError);
  });

  it('T160 returns ACME client as the top full-search result across client and ticket hits', async () => {
    const knex = { tenant: 'knex' };
    const acl = {
      userId: 'user-acceptance-acme',
      tenant: 'tenant-acceptance-acme',
      permissions: ['client:read', 'ticket:read'],
      isInternal: true,
      clientAccess: { mode: 'all' },
    };
    const hits = [
      {
        type: 'client',
        id: 'client-acme',
        title: 'ACME Corp',
        subtitle: 'support@acme.example',
        url: '/msp/clients/client-acme',
        score: 9.8,
        updatedAt: new Date('2026-05-13T12:00:00.000Z'),
        metadata: {},
      },
      {
        type: 'ticket',
        id: 'ticket-acme-1',
        title: 'ACME printer offline',
        subtitle: 'ACME Corp | TIC-1023',
        url: '/msp/tickets/ticket-acme-1',
        score: 8.5,
        updatedAt: new Date('2026-05-13T11:00:00.000Z'),
        metadata: { identifier: 'TIC-1023' },
      },
    ];

    mocks.createTenantKnex.mockResolvedValue({ knex, tenant: 'tenant-acceptance-acme' });
    mocks.resolveSearchAclPrincipal.mockResolvedValue(acl);
    mocks.runSearchQuery.mockResolvedValue(hits);
    mocks.verifyResultVisibility.mockResolvedValue(hits);
    mocks.countSearchMatchesByType.mockResolvedValue({ client: 1, ticket: 1 });

    const result = await searchAppAction(
      {
        user_id: 'user-acceptance-acme',
        tenant: 'tenant-acceptance-acme',
        user_type: 'client',
        clientId: 'client-acme',
      },
      { tenant: 'tenant-acceptance-acme' },
      { query: 'acme', limit: 10 },
    );

    expect(result.results[0]).toMatchObject({
      type: 'client',
      id: 'client-acme',
      title: 'ACME Corp',
    });
    expect(result.groups.client).toBe(1);
    expect(result.groups.ticket).toBe(1);
  });

  it('translates a title that a field policy hides, and leaves a request with the same name alone', async () => {
    const hit = (id: string) => ({
      type: 'service_request_submission', id, title: 'Service request', url: `/msp/service-requests/${id}`,
      score: 1, updatedAt: new Date('2026-05-13T12:00:00.000Z'), metadata: {},
    });
    const hits = [{ ...hit('hidden'), titleHidden: true }, hit('named')];
    mocks.createTenantKnex.mockResolvedValue({ knex: { tenant: 'knex' }, tenant: 'tenant-1' });
    mocks.resolveSearchAclPrincipal.mockResolvedValue({
      userId: 'user-hidden-title', tenant: 'tenant-1', permissions: ['service_request:read'],
      isInternal: true, clientAccess: { mode: 'all' },
    });
    mocks.runSearchQuery.mockResolvedValue(hits);
    mocks.verifyResultVisibility.mockResolvedValue(hits);
    const user = { user_id: 'user-hidden-title', tenant: 'tenant-1', user_type: 'client', clientId: 'client-1' };

    for (const action of [searchAppAction, searchAppTypeaheadAction]) {
      const { results } = await action(user, { tenant: 'tenant-1' }, { query: 'answer' });
      expect(results.map(row => row.title)).toEqual(['msp/core:search.unnamedRequest', 'Service request']);
      expect(results[0]).not.toHaveProperty('titleHidden');
    }
  });

  it('T106 resolves the user permission set exactly once per full search action call', async () => {
    const knex = { tenant: 'knex' };
    const acl = {
      userId: 'user-1',
      tenant: 'tenant-1',
      permissions: ['client:read'],
      roles: ['technician'],
      isInternal: true,
      clientAccess: { mode: 'all' },
    };
    const hits = [{
      type: 'client',
      id: 'client-1',
      title: 'ACME Corp',
      url: '/msp/clients/client-1',
      score: 1,
      updatedAt: new Date('2026-05-13T12:00:00.000Z'),
      metadata: {},
    }];

    mocks.createTenantKnex.mockResolvedValue({ knex, tenant: 'tenant-1' });
    mocks.resolveSearchAclPrincipal.mockResolvedValue(acl);
    mocks.runSearchQuery.mockResolvedValue(hits);
    mocks.verifyResultVisibility.mockResolvedValue(hits);

    await searchAppAction(
      {
        user_id: 'user-1',
        tenant: 'tenant-1',
        user_type: 'client',
        clientId: 'client-1',
      },
      { tenant: 'tenant-1' },
      { query: 'acme', limit: 10 },
    );

    expect(mocks.resolveSearchAclPrincipal).toHaveBeenCalledTimes(1);
    expect(mocks.resolveSearchAclPrincipal).toHaveBeenCalledWith(
      knex,
      expect.any(Object),
      { mode: 'scoped', clientIds: ['client-1'] },
      expect.anything(),
    );
    expect(mocks.runSearchQuery).toHaveBeenCalledWith(expect.objectContaining({ acl }));
    expect(mocks.resolveSearchAclPrincipal).toHaveBeenCalledTimes(1);
  });

  it('T115 returns grouped counts per object type', async () => {
    const knex = { tenant: 'knex' };
    const acl = {
      userId: 'user-2',
      tenant: 'tenant-1',
      permissions: ['client:read', 'ticket:read'],
      isInternal: true,
      clientAccess: { mode: 'all' },
    };
    const hits = [
      {
        type: 'client',
        id: 'client-1',
        title: 'ACME Corp',
        url: '/msp/clients/client-1',
        score: 1,
        updatedAt: new Date('2026-05-13T12:00:00.000Z'),
        metadata: {},
      },
      {
        type: 'ticket',
        id: 'ticket-1',
        title: 'Cannot access VPN',
        url: '/msp/tickets/ticket-1',
        score: 0.9,
        updatedAt: new Date('2026-05-13T12:00:00.000Z'),
        metadata: {},
      },
      {
        type: 'ticket',
        id: 'ticket-2',
        title: 'Printer offline',
        url: '/msp/tickets/ticket-2',
        score: 0.8,
        updatedAt: new Date('2026-05-13T12:00:00.000Z'),
        metadata: {},
      },
    ];

    mocks.createTenantKnex.mockResolvedValue({ knex, tenant: 'tenant-1' });
    mocks.resolveSearchAclPrincipal.mockResolvedValue(acl);
    mocks.runSearchQuery.mockResolvedValue(hits);
    mocks.verifyResultVisibility.mockResolvedValue(hits);
    mocks.countSearchMatchesByType.mockResolvedValue({ client: 1, ticket: 2 });

    const result = await searchAppAction(
      {
        user_id: 'user-2',
        tenant: 'tenant-1',
        user_type: 'client',
        clientId: 'client-1',
      },
      { tenant: 'tenant-1' },
      { query: 'acme', limit: 10 },
    );

    expect(result.totalCount).toBe(3);
    expect(result.groups.client).toBe(1);
    expect(result.groups.ticket).toBe(2);
    expect(result.groups.document).toBe(0);
  });

  it('T116 exports searchAppAction through withAuth', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/lib/actions/searchActions.ts'), 'utf8');

    expect(source).toContain('export const searchAppAction = withAuth(async (');
  });

  it('T117 passes the authenticated tenant into the search query for tenant isolation', async () => {
    const knex = { tenant: 'knex' };
    const acl = {
      userId: 'user-3',
      tenant: 'tenant-a',
      permissions: ['client:read'],
      isInternal: true,
      clientAccess: { mode: 'all' },
    };

    mocks.createTenantKnex.mockResolvedValue({ knex, tenant: 'tenant-a' });
    mocks.resolveSearchAclPrincipal.mockResolvedValue(acl);
    mocks.runSearchQuery.mockResolvedValue([]);
    mocks.verifyResultVisibility.mockResolvedValue([]);

    await searchAppAction(
      {
        user_id: 'user-3',
        tenant: 'tenant-a',
        user_type: 'client',
        clientId: 'client-1',
      },
      { tenant: 'tenant-a' },
      { query: 'acme', limit: 10 },
    );

    expect(mocks.runSearchQuery).toHaveBeenCalledWith(expect.objectContaining({
      tenant: 'tenant-a',
    }));
    expect(mocks.runSearchQuery).not.toHaveBeenCalledWith(expect.objectContaining({
      tenant: 'tenant-b',
    }));
  });

  it('T187 only queries entity types covered by the user permission set', async () => {
    const knex = { tenant: 'knex' };
    const acl = {
      userId: 'user-type-filter',
      tenant: 'tenant-type-filter',
      permissions: ['client:read'],
      isInternal: true,
      clientAccess: { mode: 'all' },
    };

    mocks.createTenantKnex.mockResolvedValue({ knex, tenant: 'tenant-type-filter' });
    mocks.resolveSearchAclPrincipal.mockResolvedValue(acl);
    mocks.runSearchQuery.mockResolvedValue([]);
    mocks.verifyResultVisibility.mockResolvedValue([]);

    await searchAppAction(
      {
        user_id: 'user-type-filter',
        tenant: 'tenant-type-filter',
        user_type: 'client',
        clientId: 'client-1',
      },
      { tenant: 'tenant-type-filter' },
      { query: 'acme', types: ['client', 'ticket', 'document'], limit: 10 },
    );

    expect(mocks.runSearchQuery).toHaveBeenCalledWith(expect.objectContaining({
      allowedTypes: ['client'],
    }));
  });

  it('T188 propagates malformed cursor as a typed action error', async () => {
    const knex = { tenant: 'knex' };
    const acl = {
      userId: 'user-bad-cursor',
      tenant: 'tenant-bad-cursor',
      permissions: ['client:read'],
      isInternal: true,
      clientAccess: { mode: 'all' },
    };
    const cursorError = Object.assign(new Error('Search cursor is invalid'), {
      code: 'invalid_cursor',
    });

    mocks.createTenantKnex.mockResolvedValue({ knex, tenant: 'tenant-bad-cursor' });
    mocks.resolveSearchAclPrincipal.mockResolvedValue(acl);
    mocks.runSearchQuery.mockRejectedValue(cursorError);

    await expect(searchAppAction(
      {
        user_id: 'user-bad-cursor',
        tenant: 'tenant-bad-cursor',
        user_type: 'client',
        clientId: 'client-1',
      },
      { tenant: 'tenant-bad-cursor' },
      { query: 'acme', cursor: 'not-a-valid-cursor' },
    )).rejects.toMatchObject({ code: 'invalid_cursor' });
  });

  it('T193 keeps full-search action p95 latency below 500ms under mocked medium-tenant load', async () => {
    const knex = { tenant: 'knex' };
    const acl = {
      userId: 'user-latency',
      tenant: 'tenant-latency',
      permissions: ['client:read'],
      isInternal: true,
      clientAccess: { mode: 'all' },
    };
    const elapsedSamples: number[] = [];

    mocks.createTenantKnex.mockResolvedValue({ knex, tenant: 'tenant-latency' });
    mocks.resolveSearchAclPrincipal.mockResolvedValue(acl);
    mocks.runSearchQuery.mockResolvedValue([]);
    mocks.verifyResultVisibility.mockResolvedValue([]);

    for (let index = 0; index < 20; index += 1) {
      const startedAt = performance.now();
      await searchAppAction(
        {
          user_id: `user-latency-${index}`,
          tenant: 'tenant-latency',
          user_type: 'client',
          clientId: 'client-1',
        },
        { tenant: 'tenant-latency' },
        { query: `acme ${index}`, limit: 25 },
      );
      elapsedSamples.push(performance.now() - startedAt);
    }

    const sorted = [...elapsedSamples].sort((a, b) => a - b);
    const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1] ?? Infinity;
    expect(p95).toBeLessThan(500);
  });

  it('T202 excludes unregistered EE orphan object types from search queries', async () => {
    const knex = { tenant: 'knex' };
    const acl = {
      userId: 'user-orphan-ee',
      tenant: 'tenant-orphan-ee',
      permissions: [
        'client:read',
        'ticket:read',
        'document:read',
        'contract:read',
        'workflow_task:read',
        'admin',
      ],
      isInternal: true,
      clientAccess: { mode: 'all' },
    };

    mocks.createTenantKnex.mockResolvedValue({ knex, tenant: 'tenant-orphan-ee' });
    mocks.resolveSearchAclPrincipal.mockResolvedValue(acl);
    mocks.runSearchQuery.mockResolvedValue([]);
    mocks.verifyResultVisibility.mockResolvedValue([]);

    await searchAppAction(
      {
        user_id: 'user-orphan-ee',
        tenant: 'tenant-orphan-ee',
        user_type: 'client',
        clientId: 'client-1',
      },
      { tenant: 'tenant-orphan-ee' },
      { query: 'chat history', limit: 25 },
    );

    const call = mocks.runSearchQuery.mock.calls[0]?.[0] as { allowedTypes: string[] };
    expect(call.allowedTypes).not.toContain('ee_chat_history');
  });

  it('T118 returns at most five typeahead rows without snippets', async () => {
    const knex = { tenant: 'knex' };
    const acl = {
      userId: 'user-4',
      tenant: 'tenant-1',
      permissions: ['client:read'],
      isInternal: true,
      clientAccess: { mode: 'all' },
    };
    const hits = Array.from({ length: 6 }, (_, index) => ({
      type: 'client',
      id: `client-${index}`,
      title: `Client ${index}`,
      url: `/msp/clients/client-${index}`,
      score: 1 - index / 10,
      updatedAt: new Date('2026-05-13T12:00:00.000Z'),
      metadata: {},
      snippet: '<mark>Client</mark>',
    }));

    mocks.createTenantKnex.mockResolvedValue({ knex, tenant: 'tenant-1' });
    mocks.resolveSearchAclPrincipal.mockResolvedValue(acl);
    mocks.runSearchQuery.mockResolvedValue(hits);
    mocks.verifyResultVisibility.mockResolvedValue(hits);
    mocks.countSearchMatchesByType.mockResolvedValue({ client: 6 });

    const result = await searchAppTypeaheadAction(
      {
        user_id: 'user-4',
        tenant: 'tenant-1',
        user_type: 'client',
        clientId: 'client-1',
      },
      { tenant: 'tenant-1' },
      { query: 'acme' },
    );

    expect(result.results).toHaveLength(5);
    expect(result.totalCount).toBe(6);
    expect(result.results.every((row) => row.snippet === undefined)).toBe(true);
    expect(mocks.runSearchQuery).toHaveBeenCalledWith(expect.objectContaining({ acl, limit: 6, includeSnippets: false }));
    expect(mocks.runSearchTypeaheadQuery).not.toHaveBeenCalled();
    expect(mocks.countSearchMatches).not.toHaveBeenCalled();
  });

  it('T119 keeps mocked typeahead action overhead below 100ms', async () => {
    const knex = { tenant: 'knex' };
    const acl = {
      userId: 'user-5',
      tenant: 'tenant-1',
      permissions: ['client:read'],
      isInternal: true,
      clientAccess: { mode: 'all' },
    };

    mocks.createTenantKnex.mockResolvedValue({ knex, tenant: 'tenant-1' });
    mocks.resolveSearchAclPrincipal.mockResolvedValue(acl);
    mocks.runSearchQuery.mockResolvedValue([]);
    mocks.countSearchMatchesByType.mockResolvedValue({});
    mocks.verifyResultVisibility.mockResolvedValue([]);

    const startedAt = performance.now();
    await searchAppTypeaheadAction(
      {
        user_id: 'user-5',
        tenant: 'tenant-1',
        user_type: 'client',
        clientId: 'client-1',
      },
      { tenant: 'tenant-1' },
      { query: 'acme' },
    );
    const elapsedMs = performance.now() - startedAt;

    expect(elapsedMs).toBeLessThan(100);
  });

  it('T120 rejects invalid search action input', () => {
    expect(searchAppInputSchema.safeParse({ query: '' }).success).toBe(false);
    expect(searchAppInputSchema.safeParse({ query: 'x'.repeat(201) }).success).toBe(false);
    expect(searchAppInputSchema.safeParse({ query: 'acme', types: ['not_a_type'] }).success).toBe(false);
    expect(searchAppInputSchema.safeParse({ query: 'acme', limit: 101 }).success).toBe(false);
  });

  it('T121 requires a non-empty url on every result row', () => {
    const groups = Object.fromEntries(
      [
        'client', 'contact', 'user', 'ticket', 'ticket_comment', 'project', 'project_phase',
        'project_task', 'project_task_comment', 'asset', 'invoice', 'invoice_item',
        'invoice_annotation', 'contract', 'client_contract', 'document', 'kb_article',
        'service_catalog', 'service_request_submission', 'service_request_definition',
        'workflow_task', 'interaction', 'schedule_entry', 'time_entry', 'board', 'category',
        'tag',
      ].map((type) => [type, 0]),
    );

    expect(searchAppResultSchema.safeParse({
      results: [{
        type: 'client',
        id: 'client-1',
        title: 'ACME Corp',
        url: '',
        score: 1,
        updatedAt: '2026-05-13T12:00:00.000Z',
      }],
      groups,
      totalCount: 1,
    }).success).toBe(false);
  });

  it('routes full search and typeahead through withProjectSearchAccess and passes the searchIndex on', () => {
    const source = readFileSync(resolve(__dirname, '../../lib/actions/searchActions.ts'), 'utf8');
    expect(source).toContain("from '@alga-psa/search/projectSearchAccess'");
    expect(source.match(/withProjectSearchAccess\(knex, tenant, user/g)).toHaveLength(2);
    expect(source).toContain('runAppSearch(accessKnex, tenant, user, parsedInput, searchIndex, hiddenTitleLabel)');
    expect(source).toContain('runAppTypeahead(accessKnex, tenant, user, parsedInput, searchIndex, hiddenTitleLabel)');
  });

  it('routes full search and typeahead through the admitted project relation', async () => {
    const knex = { tenant: 'admitted-connection' };
    const searchIndex = { sql: '(SELECT * FROM redacted_index) s', bindings: ['admitted'] };
    const user = { user_id: 'relation-reader', user_type: 'client', tenant: 'tenant-1', clientId: 'client-1' };
    mocks.createTenantKnex.mockResolvedValue({ knex: { tenant: 'raw-connection' } });
    mocks.projectAccess.mockImplementation((_db, _tenant, _user, _auth, work) => work(knex, searchIndex));
    mocks.resolveSearchAclPrincipal.mockResolvedValue({ userId: user.user_id, tenant: user.tenant, permissions: ['client:read'], clientAccess: { mode: 'scoped', clientIds: ['client-1'] } });
    mocks.runSearchQuery.mockResolvedValue([]);
    await searchAppAction(user, { tenant: user.tenant }, { query: 'safe' });
    await searchAppTypeaheadAction(user, { tenant: user.tenant }, { query: 'safe' });
    expect(mocks.projectAccess).toHaveBeenCalledTimes(2);
    expect(mocks.runSearchQuery).toHaveBeenCalledTimes(2);
    for (const [options] of mocks.runSearchQuery.mock.calls) {
      expect(options).toMatchObject({ knex, searchIndex, tenant: user.tenant });
    }
  });
});
