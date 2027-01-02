import fs from 'node:fs';
import path from 'node:path';
import knexFactory from 'knex';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { coManagedProjectFamilyMask } from '@alga-psa/co-managed/projectFieldMask';

/**
 * The co-managed project relation rebuilds project-family rows from `projects` instead of reading the
 * indexed doc, so the project number the indexer writes has to be projected here too — otherwise a
 * customer-workspace reader quoting "PROJECT0004" gets nothing while the same screen in an ordinary
 * tenant pins the project. The number is a maskable co-managed field, so a reader whose redactions hide
 * it must see neither the subtitle nor the searchable identifier.
 */

const listCoManagedSharedProjects = vi.fn();
vi.mock('@alga-psa/co-managed/projectTaskQueue', () => ({
  listCoManagedSharedProjects: (...args: unknown[]) => listCoManagedSharedProjects(...args),
}));
vi.mock('@alga-psa/core/capability', () => ({ serves: vi.fn(async () => ({ served: false })) }));
vi.mock('@alga-psa/co-managed/coManagedWorkspace', () => ({ isCoManagedWorkspace: vi.fn(async () => true) }));
vi.mock('@alga-psa/co-managed/localProjectSearchPolicy', () => ({ getCoManagedLocalProjectSearchPolicy: vi.fn(async () => null) }));
vi.mock('./query', () => ({
  countSearchMatches: vi.fn(), countSearchMatchesByType: vi.fn(), runSearchQuery: vi.fn(), runSearchTypeaheadQuery: vi.fn(),
}));
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return { ...actual, withTransaction: (db: unknown, work: (trx: unknown) => unknown) => work(db) };
});

const { withSharedProjectSearchAccess } = await import('./projectSearchAccess');

const CUSTOMER_TENANT = '11111111-1111-1111-1111-111111111111';
const PROJECT_ID = '22222222-2222-2222-2222-222222222222';
const PROJECT_NUMBER = "NULLIF(btrim(COALESCE(p.project_number, '')), '')";

const knex = knexFactory({ client: 'pg' });
const actor = { tenant: '33333333-3333-3333-3333-333333333333', userId: '44444444-4444-4444-4444-444444444444', userType: 'internal' };

async function relationSql(redactedFields: string[]): Promise<string> {
  listCoManagedSharedProjects.mockResolvedValue({
    rows: [{ customerTenant: CUSTOMER_TENANT, projectId: PROJECT_ID, redactedFields }],
    next: undefined,
  });
  let captured = '';
  await withSharedProjectSearchAccess(knex as never, actor as never, 'relationship-1', async (_knex, _tenant, searchIndex) => {
    captured = searchIndex.sql;
    return null;
  });
  return captured;
}

describe('co-managed project search carries the project number', () => {
  beforeEach(() => listCoManagedSharedProjects.mockReset());

  it('projects the number as the subtitle and as metadata.identifier', async () => {
    const sql = await relationSql([]);

    // The admitted projects relation has to carry the column before the branch can project it.
    expect(sql).toContain('"project_number"');
    // Exactly one branch (the project itself) carries the identifier; phases and tasks keep '{}'.
    expect(sql.match(/jsonb_build_object\('identifier'/g)).toHaveLength(1);
    expect(sql).toContain(`CASE WHEN ${PROJECT_NUMBER} IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('identifier', ${PROJECT_NUMBER}) END as metadata`);
    expect(sql).toContain(`${PROJECT_NUMBER} as "subtitle"`);
    // A phase and a task still show the project's name, not its number.
    expect(sql.match(/"p"\."project_name" as "subtitle"/g)).toHaveLength(2);
    // The relation's vector is rebuilt from the masked projection, so the number is searchable (weight B).
    expect(sql).toContain("setweight(public.process_large_lexemes(COALESCE(safe.subtitle, '')), 'B')");
  });

  it('hides both when the reader may not read the number', async () => {
    const sql = await relationSql(['project_number']);

    expect(sql).not.toContain('jsonb_build_object');
    expect(sql).not.toContain(PROJECT_NUMBER);
    expect(sql.match(/NULL::text as "subtitle"/g)).toHaveLength(1);
    expect(sql.match(/'\{\}'::jsonb as metadata/g)).toHaveLength(3);
  });

  it('leaves out the outside keys the project and task rows are indexed with', async () => {
    const sql = await relationSql([]);
    expect(sql).not.toContain('externalIdentifier');
    expect(sql).not.toMatch(/"i"\."(subtitle|metadata|search_vector)"/);
  });

  it('admits the number column in the customer-workspace policy the relation reads', () => {
    // That path builds its own `projects` relation (one per reader policy); the branch above can only
    // project a column the policy selected, so the column stays asserted where it is chosen.
    const policy = fs.readFileSync(path.join(__dirname, '../../co-managed/src/localProjectSearchPolicy.ts'), 'utf8');
    const select = policy.split('\n').find((line) => line.includes("owner.table('projects').select("));
    expect(select).toContain("'project_number'");
  });

  it('masks the project number as the project row second line, phases and tasks by project name', () => {
    expect(coManagedProjectFamilyMask([], 'project').subtitle).toBe(false);
    expect(coManagedProjectFamilyMask(['project_number'], 'project').subtitle).toBe(true);
    expect(coManagedProjectFamilyMask(['projects.project_number'], 'project').subtitle).toBe(true);
    // The number is its own field: hiding the project's name leaves the number readable, as the project list does.
    expect(coManagedProjectFamilyMask(['project_name'], 'project').subtitle).toBe(false);
    // Phases and tasks are unchanged: their second line is the project name.
    expect(coManagedProjectFamilyMask(['project_number'], 'project_task').subtitle).toBe(false);
    expect(coManagedProjectFamilyMask(['project_name'], 'project_phase').subtitle).toBe(true);
  });
});
