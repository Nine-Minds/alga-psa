import { beforeEach, describe, expect, it, vi } from 'vitest';
import ProjectModel from '../models/project';
import { loadAuthorizedProjectProjections, assertProjectFieldsWritable, authorizeAndProjectProjectRecords, authorizeProjectRecordsForDisplay, projectRecord } from './projectReadProjection';


const mocks = vi.hoisted(() => ({
  decisions: new Map<string, { allowed: boolean; redactedFields: string[] }>(),
  getByIds: vi.fn(),
  getMaskedByIds: vi.fn(),
}));

const identities = [
  { project_id: 'redacted', assigned_to: null, client_id: 'client-a' },
  { project_id: 'allowed', assigned_to: null, client_id: 'client-b' },
  { project_id: 'denied', assigned_to: null, client_id: 'client-c' },
];
vi.mock('@alga-psa/authorization/projectReadAuthorization', () => ({
  authorizeProjectsByIds: async (_trx: unknown, _tenant: string, _user: unknown, ids: string[]) =>
    identities.filter((project) => ids.includes(project.project_id)).map((project) => ({
      project, ...(mocks.decisions.get(project.project_id) ?? { allowed: false, redactedFields: [] }),
    })),
}));
vi.mock('../models/project', async importOriginal => ({ default: {
  ...(await importOriginal<typeof import('../models/project')>()).default,
  getByIds: mocks.getByIds,
  getMaskedByIds: mocks.getMaskedByIds,
} }));

describe('loadAuthorizedProjectProjections', () => {
  beforeEach(() => {
    mocks.decisions.clear();
    mocks.getByIds.mockReset();
    mocks.getMaskedByIds.mockReset();
  });

  it('returns a masked projection for an allowing redacted decision, preserves normal access, and omits denied projects', async () => {
    mocks.decisions.set('redacted', { allowed: true, redactedFields: ['description', 'client_name'] });
    mocks.decisions.set('allowed', { allowed: true, redactedFields: [] });
    mocks.decisions.set('denied', { allowed: false, redactedFields: [] });
    mocks.getMaskedByIds.mockResolvedValue([{
      project_id: 'redacted', project_name: 'Restricted project', description: null, client_name: null,
    }]);
    mocks.getByIds.mockResolvedValue([{
      project_id: 'allowed', project_name: 'Visible project', description: 'Visible description', client_name: 'Visible client',
    }]);

    const result = await loadAuthorizedProjectProjections({} as never, 'tenant', { user_id: 'user' } as never,
      ['redacted', 'allowed', 'denied']);

    expect(result).toEqual([
      { project: { project_id: 'redacted', project_name: 'Restricted project', client_name: null, hiddenEditFields: expect.arrayContaining(['client_name', 'description', 'client_id']) }, redactedFields: ['client_name', 'description'] },
      { project: { project_id: 'allowed', project_name: 'Visible project', description: 'Visible description', client_name: 'Visible client' }, redactedFields: [] },
    ]);
    expect(mocks.getMaskedByIds).toHaveBeenCalledWith(expect.anything(), 'tenant', ['redacted'], ['client_name', 'description']);
    expect(mocks.getByIds).toHaveBeenCalledWith(expect.anything(), 'tenant', ['allowed']);
  });

  it('drops a project whose identity the redactions hide instead of returning it with a NULL identity', async () => {
    mocks.decisions.set('redacted', { allowed: true, redactedFields: ['project_number'] });
    mocks.getMaskedByIds.mockResolvedValue([{ project_id: 'redacted', project_name: 'Restricted project', project_number: null }]);

    const result = await loadAuthorizedProjectProjections({} as never, 'tenant', { user_id: 'user' } as never, ['redacted']);

    expect(result).toEqual([]);

  });
});

const rows = [
  {
    project_id: 'p1',
    project_name: 'Visible project',
    description: 'confidential description',
    client_id: 'c1',
    client_name: 'Confidential client',
    assigned_to: 'u1',
    assigned_to_first_name: 'Hidden',
    assigned_to_last_name: 'Manager',
    assigned_user: { first_name: 'Hidden', last_name: 'Manager' },
    contact_name_id: 'contact1',
    contact_name: 'Hidden contact',
    status: 'status1',
    status_name: 'Hidden status',
    is_closed: true,
  },
  { project_id: 'p2', project_name: 'Denied project', description: 'not returned' },
];

describe('project read projection', () => {
  it('projects allowed-but-redacted list and detail records and removes derived values', async () => {
    const authorize = async (row: (typeof rows)[number]) => ({
      allowed: row.project_id === 'p1',
      redactedFields: ['projects.description', 'client_name', 'assigned_to_first_name', 'contact_name', 'status_name'],
    });

    const list = await authorizeAndProjectProjectRecords(rows, authorize);
    const detail = await authorizeAndProjectProjectRecords([rows[0]], authorize);

    expect(list).toHaveLength(1);
    expect(list[0]).not.toHaveProperty('description');
    expect(list[0]).not.toHaveProperty('client_id');
    expect(list[0]).not.toHaveProperty('client_name');
    expect(list[0]).not.toHaveProperty('assigned_to');
    expect(list[0]).not.toHaveProperty('assigned_to_first_name');
    expect(list[0]).not.toHaveProperty('assigned_to_last_name');
    expect(list[0]).not.toHaveProperty('assigned_user');
    expect(list[0]).not.toHaveProperty('contact_name');
    expect(list[0]).not.toHaveProperty('status_name');
    expect(list[0]).not.toHaveProperty('is_closed');
    expect(detail[0]).toEqual(list[0]);
    expect(detail[0]).toHaveProperty('project_name', 'Visible project');
  });

  it('rejects a write to a field hidden by the effective update decision', () => {
    expect(() => assertProjectFieldsWritable(['description'], ['description'])).toThrow(/redacted project field/);
    expect(() => assertProjectFieldsWritable(['description'], ['project_name'])).not.toThrow();
    expect(() => assertProjectFieldsWritable(['*'], ['project_name'])).toThrow(/redacted project field/);
  });

  it('wildcard redaction suppresses records before display enrichment', async () => {
    const row = { ...rows[0] } as any;
    let enrichmentCalls = 0;
    const decisions = await authorizeProjectRecordsForDisplay([row], async () => ({
      allowed: true,
      redactedFields: ['*'],
    }), async (projected) => {
      enrichmentCalls++;
      return projected;
    });
    expect(enrichmentCalls).toBe(0);
    expect(decisions).toEqual([]);
  });

  it('actual display enrichment does not recreate wildcard-hidden fields', async () => {
    const projected = projectRecord({ ...rows[0] } as any, ['*']);
    const enriched = await ProjectModel.enrichDisplayData({} as any, 'tenant', [projected as any]);
    expect(enriched).toEqual([{}]);
    expect(await authorizeAndProjectProjectRecords([{ ...rows[0] }], async () => ({ allowed: true, redactedFields: ['*'] }))).toEqual([]);
  });
});
