import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

const state = vi.hoisted(() => ({ db: null as any, redactedFields: [] as string[], activity: vi.fn() }));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: unknown[]) => fn({ user_type: 'internal', user_id: 'viewer' }, { tenant: 'tenant-a' }, ...args),
  hasPermission: async () => true,
}));
vi.mock('@alga-psa/db', async original => ({ ...await original<any>(),
  createTenantKnex: async () => ({ knex: state.db }),
}));
vi.mock('../../lib/ticketRecordAuthorization', () => ({ authorizeTicketRecordAccess: async () => ({}) }));
vi.mock('@alga-psa/authorization/subject', () => ({ resolveAuthorizationSubject: async () => ({ tenant: 'tenant-a', userId: 'viewer', userType: 'internal', roleIds: [], teamIds: [] }) }));
vi.mock('@alga-psa/authorization/bundles/service', () => ({ resolveBundleNarrowingRulesForEvaluation: async () => [
  { resource: 'ticket', action: 'read', redactedFields: state.redactedFields, constraintKey: 'hide_sensitive_fields' },
] }));
vi.mock('@alga-psa/shared/lib/ticketActivity', async original => ({ ...await original<any>(), writeTicketActivity: (...args: unknown[]) => state.activity(...args) }));
vi.mock('./externalLinkPersistence', async original => ({ ...await original<any>(), publishExternalLinkEvent: vi.fn() }));
import { updateExternalLink, addExternalLink, findTicketByExternalLink, getTicketExternalLinks } from './externalLinkActions';

let fixture: ReturnType<typeof itilSqliteKnex>;
beforeEach(async () => {
  state.activity.mockClear();
  fixture = itilSqliteKnex(); state.db = fixture.db; state.redactedFields = [];
  fixture.sqlite.exec(`CREATE TABLE external_entity_links (tenant text, link_id text, ticket_id text, entity_id text,
    entity_type text, system text, external_id text, external_parent_id text, realm text, url text, relationship text,
    created_at text, updated_at text, portal_visible boolean);
    CREATE TABLE tenant_external_systems (tenant text, key text, label text, url_template text);`);
  await state.db('external_entity_links').insert({ tenant: 'tenant-a', link_id: 'link', ticket_id: 'ticket', entity_id: 'ticket',
    entity_type: 'ticket', system: 'psa_import', external_id: 'OLD-SECRET-42', realm: 'legacy', relationship: 'origin', portal_visible: true });
});
afterEach(async () => fixture.close());

it('returns the origin identity when readable', async () => {
  expect(await getTicketExternalLinks('ticket')).toMatchObject([{ external_id: 'OLD-SECRET-42' }]);
  expect(await findTicketByExternalLink({ system: 'psa_import', external_id: 'OLD-SECRET-42' })).toMatchObject({ ticket_id: 'ticket' });
});
it.each(['external_links.external_id', 'external_entity_links.external_id', 'external_links', '*'])(
  'withholds raw, derived and query-membership values when %s is denied', async field => {
    state.redactedFields = [field];
    expect(await getTicketExternalLinks('ticket')).toEqual([]);
    expect(await findTicketByExternalLink({ system: 'psa_import', external_id: 'OLD-SECRET-42' })).toBeNull();
    expect(await findTicketByExternalLink({ system: 'psa_import', external_id: 'absent' })).toBeNull();
    const result = await addExternalLink({ ticket_id: 'ticket', entity_type: 'ticket', entity_id: 'ticket', system: 'psa_import', external_id: 'NEW' } as any);
    expect(JSON.stringify(result)).not.toContain('OLD-SECRET');
    expect(result).toHaveProperty('permissionError');
    expect(await state.db('external_entity_links')).toHaveLength(1);
  },
);

it('stores stable system identity and translation key on portal-visibility activity', async () => {
  await state.db('external_entity_links').where({ tenant: 'tenant-a', link_id: 'link' }).update({ portal_visible: false });
  expect(await updateExternalLink('link', { portal_visible: true })).toHaveProperty('link_id', 'link');
  expect(state.activity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    eventType: 'TICKET_EXTERNAL_LINK_UPDATED',
    details: { system: 'psa_import', system_label: 'Previous PSA', system_label_key: 'externalLinks.previousPsa', external_id: 'OLD-SECRET-42' },
  }));
});
