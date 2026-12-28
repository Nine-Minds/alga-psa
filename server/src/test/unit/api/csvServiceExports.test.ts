import { parseCSV } from '@alga-psa/core/csvParser';
import knexFactory from 'knex';
import { afterAll, expect, it, vi } from 'vitest';
import { ContactService } from '@/lib/api/services/ContactService';
import { ProjectService } from '@/lib/api/services/ProjectService';
import { TimeEntryService } from '@/lib/api/services/TimeEntryService';

const db = knexFactory({ client: 'pg' });
const context = { tenant: 'tenant', userId: 'reader' };
const labels = ['=', '+', '-', '@', '\t', '\r'].map(prefix => `${prefix}Name, "North"`);
vi.spyOn(db.client, 'acquireConnection').mockResolvedValue({});
vi.spyOn(db.client, 'releaseConnection').mockResolvedValue(undefined);
const query = vi.spyOn(db.client, 'query');

vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({ narrowing: async () => ({ apply: () => undefined }) }),
}));
vi.mock('@/lib/api/controllers/authorizationKernel', () => ({ createPredicateGuard: async () => ({}) }));
vi.mock('@alga-psa/shared/models/contactLocation', () => ({
  getContactLocationsForContacts: async () => new Map(),
}));
vi.mock('@alga-psa/scheduling/lib/timeEntryAuthorizationSql', () => ({
  resolveFullTimeEntryReadScope: async () => ({
    apply: () => undefined,
    isFieldHidden: () => false,
    projectRows: (rows: unknown[]) => rows,
  }),
}));
vi.mock('@alga-psa/scheduling/lib/timeEntryMode', () => ({ resolveTimeEntryMode: async () => 'commercial' }));
vi.mock('@alga-psa/scheduling/lib/timeSource', () => ({ delegateRest: async () => ({ handled: false }) }));

afterAll(() => db.destroy());

function returnRows(rows: unknown[]) {
  query.mockImplementation(async (_connection, statement) => ({
    ...statement, response: { command: 'SELECT', rows },
  }));
}

it('quotes and neutralizes contact names and phone text from the API export service', async () => {
  returnRows(labels.map((full_name, index) => ({
    contact_name_id: String(index), full_name, default_phone_number: full_name,
  })));
  const service = new ContactService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db });
  const csv = await service.exportContacts({}, 'csv', context);
  expect(parseCSV(csv, { header: true })).toEqual(
    labels.map(label => expect.objectContaining({ 'Full Name': `'${label}`, Phone: `'${label}` })),
  );
});

it('quotes and neutralizes project names in the direct project service CSV export', async () => {
  returnRows(labels.map(project_name => ({ project_name })));
  const service = new ProjectService();
  vi.spyOn(service as any, 'getDbForContext').mockResolvedValue(db);
  const csv = await service.exportProjects({}, 'csv', context);
  expect(parseCSV(csv, { header: true })).toEqual(labels.map(label => ({ project_name: `'${label}` })));
});

it('quotes and neutralizes time-entry notes while retaining decimal hour strings', async () => {
  returnRows(labels.map(notes => ({
    notes, duration_hours: '0.50', start_time: '2026-12-27T12:00:00Z', end_time: '2026-12-27T12:30:00Z',
  })));
  const service = new TimeEntryService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant: context.tenant });
  const csv = await service.exportTimeEntries({ format: 'csv' } as Parameters<typeof service.exportTimeEntries>[0], context);
  expect(parseCSV(csv, { header: true })).toEqual(
    labels.map(label => expect.objectContaining({ Notes: `'${label}`, 'Duration (Hours)': '0.50' })),
  );
});
