import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  rows: {} as Record<string, any[]>, nextId: 0, deniedCopy: '', transactions: [] as any[],
}));
const sourceId = '00000000-0000-4000-8000-000000000001';
const contactIds = ['00000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000004'];
const imageId = '00000000-0000-4000-8000-000000000002';
const description = JSON.stringify([{ type: 'image', props: { url: `/api/documents/view/${imageId}` } }]);
function table(name: string): any {
  let selected = state.rows[name] ?? [];
  const query: any = {
    where: (criteria: any) => {
      if (typeof criteria === 'object') selected = selected.filter(row => Object.entries(criteria).every(([key, value]) => row[key] === value));
      return query;
    },
    whereIn: () => query, select: () => query, orderBy: () => query,
    first: async () => selected[0],
    then: (resolve: any, reject: any) => Promise.resolve(selected).then(resolve, reject),
  };
  return query;
}
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  tenantDb: () => ({ table, tenantJoin: (query: any) => query }),
  withTransaction: async (_db: unknown, callback: any) => {
    const before = structuredClone(state.rows);
    const trx = {};
    state.transactions.push(trx);
    try { return await callback(trx); }
    catch (error) { state.rows = before; throw error; }
  },
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'author', user_type: 'internal', tenant: 'tenant' }, { tenant: 'tenant' }, ...args),
  withOptionalAuth: (fn: any) => fn,
  localizeActionError: async (error: unknown) => error,
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/authorization/bundles/service', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/authorization/bundles/service')>(),
  loadAuthorizationEvaluationSnapshot: async () => ({
    roleIds: [], teamIds: [], managedUserIds: [], portfolioClientIds: [], rules: [],
  }),
}));
vi.mock('@alga-psa/authorization/kernel', () => ({
  RequestLocalAuthorizationCache: class {}, BuiltinAuthorizationKernelProvider: class {}, BundleAuthorizationKernelProvider: class {},
  createAuthorizationKernel: () => ({ authorizeResource: async () => ({ allowed: true }) }),
}));
vi.mock('../lib/ticketCreateAuthorization', () => ({ assertTicketCreateAllowed: vi.fn() }));
vi.mock('../lib/ticketFieldReferences', async original => ({
  ...await original<any>(), resolveTicketPriorityFieldsOrThrow: async () => ({}),
}));
vi.mock('@alga-psa/tags/models/tagMapping', () => ({ default: { getByEntity: async () => [] } }));
const createCopy = vi.hoisted(() => vi.fn());
const associateImages = vi.hoisted(() => vi.fn());
const recordCopy = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/shared/services/tickets/createTicketWithSideEffects', () => ({ createTicketWithSideEffects: createCopy }));
vi.mock('@alga-psa/shared/lib/taskDescriptionUploadSession', () => ({ associateCreatedTicketDescriptionImages: associateImages }));
vi.mock('../lib/ticketDuplicate', async original => ({ ...await original<any>(), recordDuplicateCopy: recordCopy }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
import { duplicateTicketBatch } from './ticketActions';

beforeEach(() => {
  vi.clearAllMocks();
  state.nextId = 0; state.deniedCopy = ''; state.transactions = [];
  state.rows = { tickets: [{ ticket_id: sourceId, client_id: 'client', attributes: { description } }], associations: [],
    contacts: contactIds.map(contact_name_id => ({ contact_name_id, client_id: 'client' })) };
  createCopy.mockImplementation(async (_trx, _tenant, input) => {
    const ticketId = `copy-${++state.nextId}`;
    state.rows.tickets.push({ ticket_id: ticketId, description: input.ticket.description, contact_name_id: input.ticket.contact_id });
    return { ticketId, ticketNumber: String(state.nextId) };
  });
  associateImages.mockImplementation(async (_trx, tenant, user, ticketId, content) => {
    expect(state.rows.tickets.some(ticket => ticket.ticket_id === ticketId)).toBe(true);
    expect({ tenant, user, content }).toMatchObject({ tenant: 'tenant', user: { user_id: 'author' }, content: description });
    if (ticketId === state.deniedCopy) throw new Error('Permission denied: Cannot share description images');
    state.rows.associations.push({ ticketId, imageId });
  });
});

describe('batch duplicate description images', () => {
  it.each(['', 'copy-1'])('associates each copy in its creation transaction and isolates denial (%s)', async deniedCopy => {
    state.deniedCopy = deniedCopy;
    const result = await duplicateTicketBatch(sourceId, [
      { key: 'first', title: 'First copy', contactId: contactIds[0] },
      { key: 'second', title: 'Second copy', contactId: contactIds[1] },
    ], { copyChecklist: true });
    expect(result).toMatchObject({
      created: deniedCopy ? [{ key: 'second', ticketId: 'copy-2' }] : [{ ticketId: 'copy-1' }, { ticketId: 'copy-2' }],
      failed: deniedCopy ? [{ key: 'first', message: expect.stringContaining('Permission denied') }] : [],
    });
    expect(associateImages).toHaveBeenCalledTimes(2);
    expect(state.rows.tickets.find(row => row.ticket_id === 'copy-2')?.contact_name_id).toBe(contactIds[1]);
    for (let index = 0; index < 2; index++) {
      expect(associateImages.mock.calls[index][0]).toBe(createCopy.mock.calls[index][0]);
      expect(associateImages.mock.calls[index][0]).toBe(state.transactions[index + 1]);
    }
    expect(state.rows.associations.map(row => row.ticketId)).toEqual(deniedCopy ? ['copy-2'] : ['copy-1', 'copy-2']);
    expect(state.rows.tickets.map(row => row.ticket_id)).toEqual(deniedCopy ? [sourceId, 'copy-2'] : [sourceId, 'copy-1', 'copy-2']);
    expect(recordCopy).toHaveBeenCalledTimes(deniedCopy ? 1 : 2);
  });
});
