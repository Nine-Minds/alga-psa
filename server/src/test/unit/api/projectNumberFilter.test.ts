import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectService } from '../../../lib/api/services/ProjectService';
import { projectListQuerySchema } from '../../../lib/api/schemas/project';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

const state = vi.hoisted(() => ({ redactions: [] as string[] }));
vi.mock('../../../lib/api/controllers/authorizationKernel', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, createPredicateGuard: vi.fn(async () => actual.buildPredicateGuard('project', state.redactions)) };
});

describe('REST projects list filters by project number', () => {
  const tenant = randomUUID(), foreignTenant = randomUUID();
  let fixture: ReturnType<typeof itilSqliteKnex>;
  let service: ProjectService;
  const context = { tenant, userId: randomUUID(), user: { user_type: 'internal' } } as any;

  beforeEach(async () => {
    state.redactions = [];
    fixture = itilSqliteKnex();
    // SQLite LIKE is case-insensitive; the production query remains PostgreSQL ILIKE.
    const execute = (fixture.db.client as any)._query;
    (fixture.db.client as any)._query = (_: unknown, query: any) => execute(_, { ...query, sql: query.sql.replace(/\bilike\b/gi, 'like') });
    fixture.sqlite.exec(`
      CREATE TABLE projects (tenant text, project_id text, project_number text, project_name text,
        description text, client_id text, is_inactive boolean, created_at text);
    `);
    await fixture.db('projects').insert([
      { tenant, project_id: 'p4', project_number: 'PROJECT0004', project_name: 'Exchange rollout', description: 'Tenant migration' },
      { tenant, project_id: 'p40', project_number: 'PROJECT0040', project_name: 'Firewall refresh', description: null },
      { tenant, project_id: 'none', project_number: null, project_name: 'Unnumbered', description: null },
      { tenant: foreignTenant, project_id: 'foreign', project_number: 'PROJECT0004', project_name: 'Foreign', description: null },
    ]);
    service = new ProjectService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: fixture.db });
  });
  afterEach(async () => fixture.close());

  const list = (filters: Record<string, unknown>) =>
    service.list({ page: 1, limit: 25, sort: 'project_name', order: 'asc' } as any, context, filters as any);

  it('accepts project_number in the list query schema', () => {
    const parsed = projectListQuerySchema.parse({ project_number: 'PROJECT0004' });
    expect(parsed.project_number).toBe('PROJECT0004');
  });

  it('matches the number case-insensitively as a substring within the tenant', async () => {
    const exact = await list({ project_number: 'PROJECT0004' });
    expect(exact.data.map((project) => project.project_id)).toEqual(['p4']);
    expect(exact.total).toBe(1);

    const lowercased = await list({ project_number: 'project0004' });
    expect(lowercased.data.map((project) => project.project_id)).toEqual(['p4']);

    // Substring, so the digits alone are enough; an unknown number matches nothing.
    const digits = await list({ project_number: '0004' });
    expect(digits.data.map((project) => project.project_id)).toEqual(['p4']);
    expect((await list({ project_number: 'PROJECT9999' })).data).toEqual([]);

    // Sorted by project_name: Exchange rollout (p4), then Firewall refresh (p40).
    const prefix = await list({ project_number: 'PROJECT00' });
    expect(prefix.data.map((project) => project.project_id)).toEqual(['p4', 'p40']);
  });

  it('finds a project by number through the generic search filter', async () => {
    const results = await list({ search: 'PROJECT0040' });
    expect(results.data.map((project) => project.project_id)).toEqual(['p40']);
  });

  it('matches nothing when the number is redacted for the caller', async () => {
    state.redactions = ['project_number'];
    expect((await list({ project_number: 'PROJECT0004' })).data).toEqual([]);
    // The number also drops out of the search column list, so it cannot be probed through `search`.
    expect((await list({ search: 'PROJECT0040' })).data).toEqual([]);
  });
});
