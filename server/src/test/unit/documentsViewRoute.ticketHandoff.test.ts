import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  rows: {} as Record<string, any[]>, deniedTicket: 'destination-ticket',
  deniedPermission: '', denyDocument: false, getReadStream: vi.fn(),
  user: { tenant: 'tenant-mc15', user_id: 'reader', user_type: 'internal', seat_reader: false, roles: [{ role_id: 'staff' }] },
}));

// The PostgreSQL suite covers the handoff transaction. Model its resulting rows
// here with real ticket/document kernels, discovery, file lookup and byte route.
function query(table: string, tenant?: string) {
  const predicates: Array<(row: any) => boolean> = tenant ? [row => row.tenant === tenant] : [];
  const rows = () => (h.rows[table] ?? []).filter(row => predicates.every(test => test(row)));
  const q: any = {
    where(column: any, value?: any) {
      if (typeof column === 'object') for (const [key, expected] of Object.entries(column)) q.where(key, expected);
      else if (typeof column === 'string') predicates.push(row => row[column] === value);
      return q;
    },
    whereIn(column: string, values: any[]) { predicates.push(row => values.includes(row[column])); return q; },
    select: () => q,
    orderBy: () => q,
    modify(fn: any) { fn(q); return q; },
    first: async () => rows()[0],
    then: (resolve: any, reject: any) => Promise.resolve(rows()).then(resolve, reject),
  };
  return q;
}
const db = (table: string) => query(table);
vi.mock('@alga-psa/db', () => ({
  tenantDb: (_conn: any, tenant: string) => ({
    table: (table: string) => query(table, tenant), unscoped: (table: string) => query(table), tenantJoin: (joined: any) => joined,
  }),
  withTransaction: async (_db: any, fn: any) => fn(db),
}));
vi.mock('server/src/lib/db', () => ({
  createTenantKnex: async () => ({ knex: db, tenant: h.user.tenant }),
  runWithTenant: async (_tenant: string, fn: any) => fn(),
}));
vi.mock('@/lib/db/db', () => ({ getConnection: async () => db }));
vi.mock('@/lib/api/coManagedWorkspaceDenial', () => ({ coManagedWorkspaceDenial: async () => null }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: async () => h.user }));
vi.mock('@alga-psa/authorization/rbac', () => ({
  hasPermission: async (_user: any, resource: string, action: string) => `${resource}:${action}` !== h.deniedPermission,
}));
vi.mock('@alga-psa/authorization/bundles/service', async original => ({
  ...await original<typeof import('@alga-psa/authorization/bundles/service')>(),
  loadAuthorizationEvaluationSnapshot: async () => ({
    roleIds: [], teamIds: [], managedUserIds: [], portfolioClientIds: [],
    rules: h.deniedTicket ? [{
      rule_id: 'deny-destination', resource_type: 'ticket', action: 'read', template_key: 'own', config: {},
    }] : [],
  }),
  resolveBundleNarrowingRulesForEvaluation: async (_trx: any, input: any) => {
    // Ordinary document access is allowed; only the destination ticket is denied.
    if (input.resource.type === 'document' && h.denyDocument) {
      return [{ id: 'deny-record', resource: input.resource.type, action: 'read', templateKey: 'own' }];
    }
    return [];
  },
}));
vi.mock('@shared/lib/documentProductReadScope', () => ({ applyDocumentProductReadScope: () => {} }));
vi.mock('@shared/lib/meetingDocumentAdmission', () => ({
  admitMeetingDocumentsForBrowser: async (_trx: any, _tenant: any, _identify: any, documents: any[]) => ({ documents }),
}));
vi.mock('@alga-psa/storage', () => ({
  StorageProviderFactory: { createProvider: async () => ({ getReadStream: h.getReadStream }) },
  FileStoreModel: { findById: async () => h.rows.external_files[0] },
}));

import { authorizeAndRedactDocuments, getAuthorizedDocumentByFileId } from '@alga-psa/documents/actions/documentActions';
import { authorizeAndRedactDocuments as authorizeDocumentRows } from '@shared/lib/documentAuthorization';
import { canReadTicket } from '@alga-psa/authorization/portal/ticketAccess.server';
import { GET } from '../../app/api/documents/view/[fileId]/route';

const image = { tenant: 'tenant-mc15', document_id: 'image', file_id: 'file', created_by: 'uploader', is_client_visible: false };
const destination = { tenant: 'tenant-mc15', document_id: 'image', entity_type: 'ticket', entity_id: 'destination-ticket' };
const view = () => GET(new NextRequest('https://isolated-mc15.invalid/api/documents/view/file'), { params: Promise.resolve({ fileId: 'file' }) });

beforeEach(() => {
  h.deniedTicket = 'destination-ticket'; h.deniedPermission = ''; h.denyDocument = false;
  h.rows = {
    documents: [image],
    external_files: [{ tenant: h.user.tenant, file_id: 'file', is_deleted: false, mime_type: 'image/png', file_size: 4, storage_path: 'mc15/image.png' }],
    // Both source comment ownership records and the source association are gone.
    document_associations: [destination],
    tickets: [
      { tenant: h.user.tenant, ticket_id: 'source-ticket', entered_by: h.user.user_id },
      { tenant: h.user.tenant, ticket_id: 'destination-ticket', entered_by: 'uploader' },
    ],
    users: [{ ...h.user, is_inactive: false }],
    user_roles: [{ tenant: h.user.tenant, user_id: 'reader', role_id: 'staff' }],
  };
  h.getReadStream.mockReset().mockImplementation(async () => new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array([1, 2, 3, 4])); controller.close(); },
  }));
});

describe('ticket handoff image destination authorization', () => {
  it('denies discovery and bytes to staff with document access but destination-ticket denial', async () => {
    expect(await canReadTicket(db as any, h.user.tenant, h.user.user_id, 'source-ticket')).toBe(true);
    expect(await canReadTicket(db as any, h.user.tenant, h.user.user_id, 'destination-ticket')).toBe(false);
    h.rows.document_associations = [];
    expect(await authorizeAndRedactDocuments(db as any, h.user.tenant, h.user as any, [image] as any)).toEqual([image]);
    h.rows.document_associations = [destination];
    expect(await authorizeAndRedactDocuments(db as any, h.user.tenant, h.user as any, [image] as any)).toEqual([]);
    expect(await getAuthorizedDocumentByFileId(db as any, h.user.tenant, h.user as any, 'file')).toBeNull();
    const response = await view();
    expect(response.status).toBe(403);
    expect(await response.text()).toBe('Forbidden');
    expect(h.getReadStream).not.toHaveBeenCalled();
  });

  it('enforces destination permissions with preloaded associations too', async () => {
    const associations = new Map([['image', [destination]]]);
    h.rows.document_associations = [];
    expect(await authorizeDocumentRows(db as any, h.user.tenant, h.user as any, [image] as any, undefined, associations)).toEqual([]);
    h.deniedTicket = '';
    expect(await authorizeDocumentRows(db as any, h.user.tenant, h.user as any, [image] as any, undefined, associations)).toEqual([image]);
  });

  it('serves the durable image after source withdrawal when the destination is readable', async () => {
    h.deniedTicket = '';
    expect(await authorizeAndRedactDocuments(db as any, h.user.tenant, h.user as any, [image] as any)).toEqual([image]);
    const response = await view();
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
  });

  it.each(['ticket:read', 'document policy'])('still requires %s when the destination record is readable', async denial => {
    h.deniedTicket = '';
    if (denial === 'document policy') h.denyDocument = true;
    else h.deniedPermission = denial;
    expect(await authorizeAndRedactDocuments(db as any, h.user.tenant, h.user as any, [image] as any)).toEqual([]);
    expect((await view()).status).toBe(403);
    expect(h.getReadStream).not.toHaveBeenCalled();
  });
});
