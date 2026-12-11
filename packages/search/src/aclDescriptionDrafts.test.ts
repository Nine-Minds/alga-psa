import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  sessions: [] as Array<{ tenant: string; document_ids: string[]; created_by: string; state: string }>,
  documentAllowed: true,
}));
vi.mock('@alga-psa/shared/lib/documentAuthorization', () => ({
  authorizeAndRedactDocuments: async (_trx: unknown, _tenant: unknown, _user: unknown, documents: unknown[]) => state.documentAllowed ? documents : [],
}));
vi.mock('@alga-psa/db', () => ({ tenantDb: (_db: unknown, tenant: string) => ({
  table: (table: string) => {
    const ids: string[] = [];
    const query: any = {
      where: (arg: unknown) => { if (typeof arg === 'function') arg(query); return query; },
      orWhereRaw: (_sql: string, bindings: string[]) => { ids.push(...JSON.parse(bindings[0])); return query; },
      select: () => table === 'project_task_description_upload_sessions'
        ? Promise.resolve(state.sessions.filter(session => session.tenant === tenant && session.document_ids.some(id => ids.includes(id))))
        : query,
      first: async () => table === 'users' ? { user_id: 'owner', tenant, user_type: 'internal' } : tenant === 'tenant' ? { document_id: 'image', created_by: 'owner', is_client_visible: false } : undefined,
    };
    return query;
  },
}) }));
vi.mock('@alga-psa/core/logger', () => ({ default: { warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
import { verifyResultVisibility, type SearchAclPrincipal } from './acl';

const row = { type: 'document' as const, id: 'image' };
const db = { transaction: (fn: any) => fn({}) } as any;
const principal = (userId = 'other'): SearchAclPrincipal => ({
  userId, tenant: 'tenant', permissions: ['document:read'], isInternal: true,
  clientAccess: { mode: 'all' }, audienceReader: { kind: 'staff', tenant: 'tenant' },
});
beforeEach(() => {
  state.documentAllowed = true;
  state.sessions = [{ tenant: 'tenant', document_ids: ['image'], created_by: 'owner', state: 'open' }];
});
describe('description upload metadata in document search', () => {
  it('hides a pending upload from ordinary staff with document search permission', async () => {
    expect(await verifyResultVisibility(db, principal(), [row])).toEqual([]);
  });
  it('lets the uploader discover their own pending upload', async () => {
    expect(await verifyResultVisibility(db, principal('owner'), [row])).toEqual([row]);
  });
  it('hides discarded uploads even from their uploader', async () => {
    state.sessions[0].state = 'discarded';
    expect(await verifyResultVisibility(db, principal('owner'), [row])).toEqual([]);
  });
  it('allows saved images once commit removes their IDs from the session', async () => {
    state.sessions[0].state = 'saved'; state.sessions[0].document_ids = [];
    expect(await verifyResultVisibility(db, principal(), [row])).toEqual([row]);
  });
  it('hides committed image metadata when the parent task/document policy denies ordinary staff', async () => {
    state.sessions[0].document_ids = [];
    state.documentAllowed = false;
    expect(await verifyResultVisibility(db, principal(), [row])).toEqual([]);
  });
  it('still hides unused uploads in a committed session', async () => {
    state.sessions[0].state = 'saved';
    expect(await verifyResultVisibility(db, principal(), [row])).toEqual([]);
  });
  it('does not expose documents to a foreign or missing tenant', async () => {
    for (const tenant of ['foreign', undefined]) {
      expect(await verifyResultVisibility(db, { ...principal('owner'), tenant }, [row])).toEqual([]);
    }
  });
  it('ignores another tenant’s session and unrelated pending IDs', async () => {
    state.sessions[0].tenant = 'foreign';
    expect(await verifyResultVisibility(db, principal(), [row])).toEqual([row]);
    state.sessions[0].tenant = 'tenant'; state.sessions[0].document_ids = ['another-image'];
    expect(await verifyResultVisibility(db, principal(), [row])).toEqual([row]);
  });
  it('does not grant an uploader access denied by the existing document policy', async () => {
    state.documentAllowed = false;
    expect(await verifyResultVisibility(db, { ...principal('owner'), audienceReader: null }, [row])).toEqual([]);
  });
});
