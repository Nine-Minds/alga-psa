import { randomUUID } from 'node:crypto';
import { createInstance } from 'i18next';
import { JSDOM } from 'jsdom';
import { createElement } from 'react';
import type { Knex } from 'knex';
import { renderToStaticMarkup } from 'react-dom/server';
import { canReadTicket, canWriteTicket } from '@alga-psa/authorization/portal/ticketAccess.server';
import { createTicketRelationshipSqlAdapter } from '@alga-psa/authorization/clientScopeSqlAdapters';
import { createServiceRequestReadScope } from '@alga-psa/authorization/serviceRequestReadAuthorization';
import { getClientTickets, getClientTicketDetails } from '../../../../packages/client-portal/src/actions/client-portal-actions/client-tickets';
import { getClientDocuments } from '../../../../packages/client-portal/src/actions/client-portal-actions/client-documents';
import { discardCommentAttachmentDrafts } from '@alga-psa/tickets/actions/comment-actions/commentAttachmentDraftActions';
import { areDocumentUploadTargetsAuthorized } from '@alga-psa/documents/lib/documentPermissions';
import { getAuthorizedDocumentByFileId, getDocumentByTicketId, getDocumentCountsForEntities } from '@alga-psa/documents/actions/documentActions';
import { assertDocumentUploadAllowed } from '@alga-psa/documents/lib/documentUploadAuthorization';
import { compileRelationshipTemplateSql, evaluateRelationshipTemplate } from '@alga-psa/authorization/kernel';
import { getClientContactVisibilityContext } from '@alga-psa/authorization/portal/visibility.server';
import { createServiceRequestRelationshipSqlAdapter } from '@alga-psa/authorization/serviceRequestReadAuthorization';
import admin from '../../../public/locales/en/msp/admin.json';
import englishDashboard from '../../../public/locales/en/client-portal.json';
import englishRequests from '../../../public/locales/en/client-portal/service-requests.json';
import frenchDashboard from '../../../public/locales/fr/client-portal.json';
import frenchRequests from '../../../public/locales/fr/client-portal/service-requests.json';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAuthorizationBundle, createBundleAssignment, publishBundleRevision, setBundleRevisionBaseline, upsertBundleRule } from '@alga-psa/authorization/bundles/service';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import { ContactModel } from '@alga-psa/shared/models/contactModel';
import User from '@alga-psa/db/models/user';
import { prepareSearchVisibility, registerSearchVisibilityVerifier, resolveSearchAclPrincipal, verifyResultVisibility } from '@alga-psa/search/acl';
import { getIndexer } from '@alga-psa/search';
import { runAppSearch, runAppTypeahead, resolveClientAccess } from '@alga-psa/search/runAppSearch';
import { runSearchPage } from '@alga-psa/search/query';
import { upsertSearchDoc } from '@alga-psa/search/upsert';
import { reindexRowsAfterWatermark } from '@alga-psa/jobs/lib/handlers/searchReconcileHandler';
import { deleteTicketChildRecords } from '@alga-psa/tickets/lib/deleteTicketChildRecords';
import type { IUserWithRoles } from '@alga-psa/types';
import { registerServerLocaleResolver } from '@alga-psa/ui/lib/i18n/serverOnly';
import { contactGroupIds, setContactGroups } from '../../../test-utils/contactGroups';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createClient, createContact, createTenant, createUser } from '../../../test-utils/testDataFactory';
import { listMyServiceRequestSubmissionsAction, getMyServiceRequestSubmissionDetailAction, getMyServiceRequestLinkedTicketAction, addMyServiceRequestCommentAction } from '../../app/client-portal/request-services/my-requests/actions';
import { listMyRecentServiceRequestsAction } from '../../app/client-portal/request-services/actions';
import { readMyCatalogSubmissions } from '../../app/client-portal/request-services/catalogSubmissionReads';
import ServiceRequestsPage from '../../app/client-portal/request-services/page';
import MyRequestsPage from '../../app/client-portal/request-services/my-requests/page';
import MyRequestDetailPage from '../../app/client-portal/request-services/my-requests/[submissionId]/page';
import { getDashboardMetrics, getRecentActivity, type RecentActivity } from '../../../../packages/client-portal/src/actions/client-portal-actions/dashboard';
import {
  addClientPortalVisibilityGroupMember,
  createClientPortalVisibilityGroup,
  getClientPortalVisibilityGroup,
  removeClientPortalVisibilityGroupMember,
  updateClientPortalVisibilityGroup,
} from '../../../../packages/client-portal/src/actions/client-portal-actions/visibilityGroupActions';
import {
  createClientContactGroup,
  deleteClientContactGroup,
  listClientContactGroups,
  updateClientContactGroup,
  type ClientContactGroup,
} from '../../../../packages/clients/src/actions/contactGroupActions';
import { DashboardActivityTitle } from '../../../../packages/client-portal/src/components/dashboard/DashboardActivityTitle';
import { recordServiceRequestSubmissionAudit } from '../../lib/service-requests/submissionAudit';
import { addTicketCommentWithCache } from '@alga-psa/tickets/actions/optimizedTicketActions';
import { publishScheduledCommentHandler } from '../../lib/jobs/handlers/publishScheduledCommentHandler';

let db: Knex;
let trx: Knex.Transaction;
let viewer: IUserWithRoles;

vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/auth')>(),
  // These tests supply an authenticated identity. All submission read decisions run in production code.
  withAuth: (action: (user: IUserWithRoles, ctx: { tenant: string }, ...args: unknown[]) => unknown) =>
    (...args: unknown[]) => runWithTenant(viewer.tenant, () => action(viewer, { tenant: viewer.tenant }, ...args)),
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: trx }),
  getConnection: async () => trx,
}));

vi.mock('server/src/lib/db/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('server/src/lib/db/db')>(),
  getConnection: async () => trx,
}));

// The publication job's events have no bus here; the database transition is what is under test.
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/event-bus/publishers')>(),
  publishBuiltWorkflowPayload: vi.fn(),
  publishWorkflowEvent: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('../../app/client-portal/request-services/my-requests/[submissionId]/ServiceRequestConversation', () => ({
  ServiceRequestConversation: ({ initialView }: { initialView: { ticket: { ticket_number: string | null } } }) =>
    createElement('div', null, initialView.ticket.ticket_number),
}));

// The real component prints nothing on the server, which would hide what the page hands it.
vi.mock('../../app/client-portal/request-services/my-requests/[submissionId]/RequestDateTime', () => ({
  RequestDateTime: ({ value, unknownLabel, sentence }: { value: Date | string; unknownLabel: string; sentence?: string }) => {
    const date = Number.isNaN(new Date(value).getTime()) ? unknownLabel : new Date(value).toISOString();
    return createElement('span', null, sentence === 'submittedAt' ? `Submitted: ${date}` : date);
  },
}));

vi.mock('next/cache', async (importOriginal) => ({
  ...await importOriginal<typeof import('next/cache')>(),
  revalidatePath: vi.fn(),
}));

vi.mock('@/lib/serverProductRouteGuard', () => ({ enforceServerProductRoute: async () => null }));
vi.mock('next/navigation', async (importOriginal) => ({
  ...await importOriginal<typeof import('next/navigation')>(),
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const type = 'service_request_submission' as const;
const markers = ['viewer', 'direct', 'indirect', 'same', 'different', 'unattributed', 'other'] as const;
type Marker = typeof markers[number];
const contactRows: Marker[] = ['viewer', 'direct', 'indirect'];
const groupRows: Marker[] = [...contactRows, 'same'];
const companyRows: Marker[] = [...groupRows, 'different', 'unattributed'];
/** The one statement that reads the members of the viewer's groups. */
const groupMembersQuery = /^select .* from "client_portal_visibility_group_contacts" as "cvgc" inner join "contacts"/i;
const policyFieldPaths = (field: string) => [
  field, `fields.${field}`, `values.${field}`, `fields.values.${field}`,
  `service_request_submission.${field}`, `fields.service_request_submission.${field}`,
  `service_request_submissions.${field}`, `fields.service_request_submissions.${field}`,
];

async function renderActivityTitle(activity: RecentActivity, language: 'en' | 'fr') {
  const i18n = createInstance();
  await i18n.init({
    lng: language,
    resources: {
      en: { 'client-portal': englishDashboard, 'client-portal/service-requests': englishRequests },
      fr: { 'client-portal': frenchDashboard, 'client-portal/service-requests': frenchRequests },
    },
  });
  const t = i18n.getFixedT(language, 'client-portal');
  const markup = renderToStaticMarkup(createElement(DashboardActivityTitle, { activity, t }));
  return JSDOM.fragment(markup).textContent;
}

async function seed({ submissions = true } = {}) {
  const tenant = await createTenant(trx, 'Service request visibility review');
  const table = (name: string) => tenantDb(trx, tenant).table(name);
  const client = await createClient(trx, tenant, 'Orchid Company');
  const otherClient = await createClient(trx, tenant, 'Jasmine Company');
  const contactIds = {
    viewer: await createContact(trx, tenant, client, { fullName: 'Viewer' }),
    direct: await createContact(trx, tenant, client, { fullName: 'Direct Report' }),
    indirect: await createContact(trx, tenant, client, { fullName: 'Indirect Report' }),
    same: await createContact(trx, tenant, client, { fullName: 'Same Group' }),
    different: await createContact(trx, tenant, client, { fullName: 'Different Group' }),
    unattributed: null,
    other: await createContact(trx, tenant, otherClient, { fullName: 'Other Company' }),
  };
  const viewerId = await createUser(trx, tenant, { user_type: 'client', contact_id: contactIds.viewer });
  const internalId = await createUser(trx, tenant);
  const group = randomUUID();
  const differentGroup = randomUUID();
  await table('client_portal_visibility_groups').insert([
    { tenant, group_id: group, client_id: client, name: 'Orchid group', service_request_scope: 'group' },
    { tenant, group_id: differentGroup, client_id: client, name: 'Different group', service_request_scope: 'contact' },
  ]);
  await setContactGroups(trx, tenant, contactIds.viewer, group);
  await setContactGroups(trx, tenant, contactIds.same, group);
  await setContactGroups(trx, tenant, contactIds.different, differentGroup);
  await table('contacts').where({ contact_name_id: contactIds.direct }).update({ manager_contact_id: contactIds.viewer });
  await table('contacts').where({ contact_name_id: contactIds.indirect }).update({ manager_contact_id: contactIds.direct });

  for (const [userId, isClient] of [[viewerId, true], [internalId, false]] as const) {
    const roleId = randomUUID();
    await table('roles').insert({ tenant, role_id: roleId, role_name: `Fixture search ${userId}`, client: isClient, msp: !isClient });
    const permissions = [{ resource: 'service_request', action: 'read' }, { resource: 'service_catalog', action: 'read' }];
    if (isClient) permissions.push({ resource: 'ticket', action: 'read' });
    else permissions.push({ resource: 'contact', action: 'read' }, { resource: 'contact', action: 'update' });
    for (const permission of permissions) {
      const flags = { ...permission, client: isClient, msp: !isClient };
      const existing = await table('permissions').where(flags).first('permission_id');
      const permissionId = existing?.permission_id ?? randomUUID();
      if (!existing) await table('permissions').insert({ tenant, permission_id: permissionId, ...flags });
      await table('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
    }
    await table('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
  }
  const clientUser = await runWithTenant(tenant, () => User.getUserWithRoles(trx, viewerId));
  viewer = { ...clientUser, clientId: client } as IUserWithRoles;
  const internal = await runWithTenant(tenant, () => User.getUserWithRoles(trx, internalId)) as IUserWithRoles;
  const ids = Object.fromEntries(markers.map(key => [key, randomUUID()])) as Record<Marker, string>;
  const names = Object.fromEntries(markers.map(key => [key, `titletest${key}`])) as Record<Marker, string>;
  const definitionId = randomUUID();
  const provider = {
    execution_provider: 'store-only', execution_config: {},
    form_behavior_provider: 'basic', form_behavior_config: {},
    visibility_provider: 'all-authenticated-client-users', visibility_config: {},
  };
  await table('service_request_definitions').insert({
    tenant, definition_id: definitionId, name: 'Orchid review', form_schema: { fields: [] },
    lifecycle_state: 'published', ...provider,
  });
  for (const [i, key] of (submissions ? markers : []).entries()) {
    const version = randomUUID();
    await table('service_request_definition_versions').insert({
      tenant, definition_id: definitionId, version_id: version, version_number: i + 1,
      name: names[key], form_schema_snapshot: { fields: [], settings: { successMessage: `Confirmation for ${key}` } },
      ...provider,
    });
    const date = new Date(Date.UTC(2026, 11, 21, 12, markers.length - i));
    const status = key === 'viewer' ? 'failed' : key === 'direct' ? 'cancelled' : key === 'indirect' ? 'pending' : 'succeeded';
    await table('service_request_submissions').insert({
      tenant, submission_id: ids[key], definition_id: definitionId, definition_version_id: version,
      client_id: key === 'other' ? otherClient : client, contact_id: contactIds[key],
      requester_user_id: key === 'viewer' || key === 'direct' ? viewerId : null,
      submitted_by_user_id: key === 'direct' ? internalId : null,
      request_name: names[key], submitted_payload: { publicNote: `orchid public${key}`, privateNote: `privatetest${key} orchid orchid orchid` },
      created_at: date, updated_at: date, execution_status: status,
    });
    await recordServiceRequestSubmissionAudit(trx, tenant, 'service_request_submission_created', {
      submissionId: ids[key], userId: key === 'direct' ? internalId : viewerId,
    });
    if (status !== 'pending') {
      const operation = status === 'cancelled' ? 'service_request_submission_cancelled' : `service_request_submission_execution_${status}` as const;
      await recordServiceRequestSubmissionAudit(trx, tenant, operation, { submissionId: ids[key] });
    }
    await upsertSearchDoc(trx, (await getIndexer(type)!.loadOne(trx, tenant, ids[key]))!);
  }
  return { tenant, table, group, differentGroup, client, otherClient, contactIds, internal, ids, names };
}

type Fixture = Awaited<ReturnType<typeof seed>>;
async function seedVisibleTicketBoard({ tenant, table, group }: Fixture) {
  const boardId = randomUUID();
  await table('boards').insert({ tenant, board_id: boardId, board_name: 'Portal requests', client_portal_visible: true });
  await table('client_portal_visibility_group_boards').insert({ tenant, group_id: group, board_id: boardId });
  return boardId;
}

async function publishPolicy(
  fixture: Fixture,
  user: IUserWithRoles,
  templateKey: 'own' | 'same_visibility_group' | 'selected_clients' | 'same_client' | 'client_portfolio',
  redactedFields?: string[],
  { resourceType = type, action = 'read', baseline = 'open' }: {
    resourceType?: 'ticket' | typeof type;
    action?: 'read' | 'update';
    baseline?: 'open' | 'closed';
  } = {},
) {
  const { tenant, client, internal } = fixture;
  const actorUserId = internal.user_id;
  const bundle = await createAuthorizationBundle(trx, { tenant, name: `Fixture ${templateKey} ${randomUUID()}`, actorUserId });
  await upsertBundleRule(trx, {
    tenant, ...bundle, resourceType, action, templateKey, actorUserId,
    ...(redactedFields ? { constraintKey: 'hide_sensitive_fields' as const } : {}),
    config: { ...(templateKey === 'selected_clients' ? { selectedClientIds: [client] } : {}), redactedFields },
  });
  if (baseline === 'closed') {
    await setBundleRevisionBaseline(trx, { tenant, ...bundle, baseline, actorUserId });
  }
  await publishBundleRevision(trx, { tenant, ...bundle, actorUserId });
  await createBundleAssignment(trx, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: user.user_id, actorUserId });
  return bundle.bundleId;
}

const searchInput = { query: 'orchid', types: [type] };

async function search(fixture: Fixture, user = viewer, options: Partial<Parameters<typeof runAppSearch>[3]> = {}) {
  return runWithTenant(fixture.tenant, () => runAppSearch(trx, fixture.tenant, user, { ...searchInput, ...options }));
}

async function typeahead(fixture: Fixture, user = viewer, options: Partial<Parameters<typeof runAppTypeahead>[3]> = {}) {
  return runWithTenant(fixture.tenant, () => runAppTypeahead(trx, fixture.tenant, user, { ...searchInput, ...options }));
}

/** A portal user for another contact of the fixture, with the viewer's role. */
async function createPortalUser({ tenant, table, client }: Fixture, contactId: string): Promise<IUserWithRoles> {
  const userId = await createUser(trx, tenant, { user_type: 'client', contact_id: contactId });
  const { role_id } = await table('user_roles').where({ user_id: viewer.user_id }).first('role_id');
  await table('user_roles').insert({ tenant, user_id: userId, role_id });
  const user = await runWithTenant(tenant, () => User.getUserWithRoles(trx, userId));
  return { ...user, clientId: client } as IUserWithRoles;
}

async function expectLiveIds(fixture: Fixture, candidates: string[], expected: string[], user = viewer) {
  const admitted = await runWithTenant(fixture.tenant, async () => {
    const acl = await resolveSearchAclPrincipal(trx, user, await resolveClientAccess(trx, fixture.tenant, user));
    return verifyResultVisibility(trx, acl, candidates.map(id => ({ type, id })));
  });
  expect(admitted.map(row => row.id)).toEqual(expected);
}

async function expectPortalAndSearch(fixture: Fixture, expected: Marker[]) {
  const ordered = expected.map(key => fixture.ids[key]);
  const list = await listMyServiceRequestSubmissionsAction();
  expect(list.map(row => row.submission_id)).toEqual(ordered);
  const recent = await listMyRecentServiceRequestsAction(2);
  expect(recent.map(row => row.submission_id)).toEqual(ordered.slice(0, 2));
  const result = await search(fixture);
  expect(result.results.map(row => row.id)).toEqual(ordered);
  expect(result.results.map(row => row.title)).toEqual(expected.map(key => fixture.names[key]));
  expect(result.totalCount).toBe(expected.length);
  expect(result.groups[type]).toBe(expected.length);
  expect((await typeahead(fixture)).results.map(row => row.id)).toEqual(ordered.slice(0, 5));
  await expectLiveIds(fixture, markers.map(key => fixture.ids[key]), ordered);
  expect(await getDashboardMetrics()).toMatchObject({ serviceRequests: expected.length });
  const activity = await getRecentActivity();
  expect(activity).toEqual(expect.any(Array));
  expect(Array.isArray(activity) && activity.filter(row => row.type === 'service_request').map(row => row.name))
    .toEqual(expected.slice(0, 3).map(key => fixture.names[key]));
  for (const key of markers) {
    const detail = await getMyServiceRequestSubmissionDetailAction(fixture.ids[key]);
    const { successMessage: confirmation } = await readMyCatalogSubmissions(1, fixture.ids[key]);
    if (expected.includes(key)) {
      expect(detail).toMatchObject({ request_name: fixture.names[key], submitted_payload: { publicNote: `orchid public${key}` } });
      expect(confirmation).toBe(`Confirmation for ${key}`);
    } else {
      expect(detail).toBeNull();
      expect(confirmation).toBeNull();
    }
  }
}

const STALE_TICKET_UPDATE = new Date('2026-01-01T00:00:00Z');

/** Two of the viewer's requests, each linked to a long-untouched ticket on a board the portal hides. */
async function seedStaleLinkedTickets() {
  const fixture = await seed();
  const { tenant, table, ids, client, contactIds } = fixture;
  const boardId = randomUUID();
  const statusId = randomUUID();
  await table('boards').insert({ tenant, board_id: boardId, board_name: 'Internal work', client_portal_visible: false });
  await table('statuses').insert({ tenant, status_id: statusId, board_id: boardId, name: 'Open', status_type: 'ticket', item_type: 'ticket', order_number: 1, is_closed: false });
  const link = async (submissionId: string, ticketNumber: string) => {
    const ticketId = randomUUID();
    await table('tickets').insert({
      tenant, ticket_id: ticketId, ticket_number: ticketNumber, title: 'Linked request', board_id: boardId,
      client_id: client, contact_name_id: contactIds.viewer, status_id: statusId, is_closed: false,
      entered_at: STALE_TICKET_UPDATE, updated_at: STALE_TICKET_UPDATE,
    });
    await table('service_request_submissions').where({ submission_id: submissionId }).update({ created_ticket_id: ticketId });
    return ticketId;
  };
  return { ...fixture, ticketId: await link(ids.viewer, '4001'), quietTicketId: await link(ids.direct, '4002') };
}

async function addFixtureComment(
  { tenant, table, internal, ticketId }: Awaited<ReturnType<typeof seedStaleLinkedTickets>>,
  comment: Record<string, unknown>, thread: Record<string, unknown> = {},
) {
  const commentId = randomUUID();
  const threadId = randomUUID();
  await table('comment_threads').insert({
    tenant, thread_id: threadId, ticket_id: ticketId, root_comment_id: commentId,
    is_internal: false, created_by: internal.user_id, ...thread,
  });
  await table('comments').insert({
    tenant, comment_id: commentId, ticket_id: ticketId, thread_id: threadId, user_id: internal.user_id,
    author_type: 'internal', is_internal: false, is_resolution: false, note: 'Fixture comment', ...comment,
  });
  return commentId;
}

/** `ticket_updated_at` for one submission, through every portal read that serves it. */
async function portalTicketUpdateTimes(submissionId: string) {
  const inList = (rows: Array<{ submission_id: string; ticket_updated_at?: Date | string | null }>) =>
    rows.find(row => row.submission_id === submissionId)?.ticket_updated_at;
  const times = [
    inList(await listMyServiceRequestSubmissionsAction()),
    inList(await listMyRecentServiceRequestsAction(10)),
    inList((await readMyCatalogSubmissions(10)).recentSubmissions),
    (await getMyServiceRequestSubmissionDetailAction(submissionId))?.ticket_updated_at,
    (await getMyServiceRequestLinkedTicketAction(submissionId))?.ticket.ticket_updated_at,
  ];
  return times.map(time => time ? new Date(time) : time);
}

async function expectPortalTicketUpdateTime(submissionId: string, expected: Date) {
  expect(await portalTicketUpdateTimes(submissionId)).toEqual(Array(5).fill(expected));
}

describe('service-request visibility across search and portal reads', () => {
  beforeAll(async () => {
    db = await createTestDbConnection({ runSeeds: false });
  });
  beforeEach(async () => { trx = await db.transaction(); });
  afterEach(async () => { await trx?.rollback(); });
  afterAll(async () => { await db?.destroy(); });


  it('dates a request by a technician reply that leaves the ticket row untouched', async () => {
    const fixture = await seedStaleLinkedTickets();
    const { table, ids, internal, ticketId } = fixture;
    const role = await table('user_roles').where({ user_id: internal.user_id }).first('role_id');
    for (const action of ['read', 'update']) {
      const flags = { resource: 'ticket', action, client: false, msp: true };
      const permission = await table('permissions').where(flags).first('permission_id');
      const permissionId = permission?.permission_id ?? randomUUID();
      if (!permission) await table('permissions').insert({ tenant: fixture.tenant, permission_id: permissionId, ...flags });
      await table('role_permissions').insert({ tenant: fixture.tenant, role_id: role.role_id, permission_id: permissionId });
    }
    await expectPortalTicketUpdateTime(ids.viewer, STALE_TICKET_UPDATE);

    const portalViewer = viewer;
    viewer = internal;
    const reply = await addTicketCommentWithCache(ticketId, JSON.stringify([
      { type: 'paragraph', content: [{ type: 'text', text: 'We are on it', styles: {} }] },
    ]), false, false);
    viewer = portalViewer;
    expect(reply).toHaveProperty('comment_id');

    const stored = await table('comments').where({ ticket_id: ticketId }).first('created_at', 'published_at');
    expect((await table('tickets').where({ ticket_id: ticketId }).first('updated_at')).updated_at).toEqual(STALE_TICKET_UPDATE);
    await expectPortalTicketUpdateTime(ids.viewer, stored.published_at ?? stored.created_at);
    // The batched list lookup keeps each ticket's time to itself.
    await expectPortalTicketUpdateTime(ids.direct, STALE_TICKET_UPDATE);

    // A ticket change after the reply still wins.
    const later = new Date('2099-06-01T00:00:00Z');
    await table('tickets').where({ ticket_id: ticketId }).update({ updated_at: later });
    await expectPortalTicketUpdateTime(ids.viewer, later);
  });

  it('dates a request only by comments the portal serves, and a scheduled one from publication', async () => {
    const fixture = await seedStaleLinkedTickets();
    const { tenant, table, ids, ticketId } = fixture;
    const future = new Date('2099-01-01T00:00:00Z');

    await addFixtureComment(fixture, { is_internal: true, created_at: future }, { is_internal: true });
    await addFixtureComment(fixture, { created_at: future }, { is_internal: true });
    await addFixtureComment(fixture, { created_at: future }, { is_internal: true, collaboration_audience: 'shared_it' });
    const writtenAt = new Date('2026-02-01T00:00:00Z');
    const scheduled = await addFixtureComment(fixture, {
      created_at: writtenAt, publish_state: 'scheduled', scheduled_publish_at: new Date('2026-02-02T00:00:00Z'),
    });
    await expectPortalTicketUpdateTime(ids.viewer, STALE_TICKET_UPDATE);

    await runWithTenant(tenant, () => publishScheduledCommentHandler({ tenantId: tenant, ticketId, commentId: scheduled }));
    const { published_at: publishedAt } = await table('comments').where({ comment_id: scheduled }).first('published_at');
    expect(publishedAt.getTime()).toBeGreaterThan(writtenAt.getTime());
    await expectPortalTicketUpdateTime(ids.viewer, publishedAt);

    // The conversation keeps a deleted reply as a placeholder, so the time does not move back.
    await table('comments').where({ comment_id: scheduled }).update({ deleted_at: new Date() });
    await expectPortalTicketUpdateTime(ids.viewer, publishedAt);
  });

  it.each(['created_ticket_id', 'ticket_updated_at'])('adds no reply time back when a policy hides %s', async (field) => {
    const fixture = await seedStaleLinkedTickets();
    await addFixtureComment(fixture, { created_at: new Date('2099-01-01T00:00:00Z') });
    await publishPolicy(fixture, viewer, 'same_client', [field]);

    const rows = await listMyServiceRequestSubmissionsAction();
    const detail = await getMyServiceRequestSubmissionDetailAction(fixture.ids.viewer);
    for (const row of [rows.find(item => item.submission_id === fixture.ids.viewer), detail]) {
      expect(row).toBeTruthy();
      expect(row).not.toHaveProperty('ticket_updated_at');
    }
    const linked = await getMyServiceRequestLinkedTicketAction(fixture.ids.viewer);
    expect(linked?.ticket.ticket_updated_at ?? null).toBeNull();
  });

  it.each(['same_client', 'client_portfolio'] as const)('serves and writes a hidden-board public conversation under %s', async (policy) => {
    const fixture = await seed();
    const { tenant, table, ids, client, contactIds, internal } = fixture;
    await publishPolicy(fixture, viewer, policy);
    const boardId = randomUUID();
    const ticketId = randomUUID();
    const statusId = randomUUID();
    const ticketTitle = 'Privateboardconversationmarker';
    await table('boards').insert({ tenant, board_id: boardId, board_name: 'Sensitive requests', client_portal_visible: false });
    await table('statuses').insert({ tenant, status_id: statusId, board_id: boardId, name: 'Technician assigned', status_type: 'ticket', item_type: 'ticket', order_number: 1, is_closed: false });
    await table('tickets').insert({
      tenant, ticket_id: ticketId, ticket_number: '3688', title: ticketTitle,
      board_id: boardId, client_id: client, contact_name_id: contactIds.viewer, status_id: statusId, is_closed: false,
      entered_at: new Date(), updated_at: new Date('2026-12-21T15:00:00Z'), response_state: 'awaiting_client',
    });
    await table('service_request_submissions').where({ submission_id: ids.viewer })
      .update({ execution_status: 'succeeded', created_ticket_id: ticketId });
    const role = await table('user_roles').where({ user_id: viewer.user_id }).first('role_id');
    for (const [resource, action] of [['ticket', 'update'], ['document', 'read'], ['document', 'create']]) {
      const flags = { resource, action, client: true, msp: false };
      const permission = await table('permissions').where(flags).first('permission_id');
      const permissionId = permission?.permission_id ?? randomUUID();
      if (!permission) await table('permissions').insert({ tenant, permission_id: permissionId, ...flags });
      await table('role_permissions').insert({ tenant, role_id: role.role_id, permission_id: permissionId });
    }

    const createComment = async (
      note: string, comment: Record<string, unknown> = {}, thread: Record<string, unknown> = {},
    ) => {
      const commentId = randomUUID();
      const threadId = randomUUID();
      await table('comment_threads').insert({
        tenant, thread_id: threadId, ticket_id: ticketId, root_comment_id: commentId,
        is_internal: false, created_by: internal.user_id, ...thread,
      });
      await table('comments').insert({
        tenant, comment_id: commentId, ticket_id: ticketId, thread_id: threadId,
        user_id: internal.user_id, author_type: 'internal', is_internal: false, is_resolution: false, note, ...comment,
      });
      return commentId;
    };
    const hiddenThread = await createComment('private thread', {}, { is_internal: true });
    const scheduled = await createComment('scheduled text', { publish_state: 'scheduled', scheduled_publish_at: new Date('2099-01-01') });
    const restrictedRoot = await createComment('restricted root', { is_internal: true }, {
      is_internal: true, collaboration_audience: 'shared_it',
    });
    const { thread_id: restrictedThread } = await table('comments').where({ comment_id: restrictedRoot }).first('thread_id');
    const restricted = randomUUID();
    await table('comments').insert({
      tenant, ticket_id: ticketId, comment_id: restricted, thread_id: restrictedThread, parent_comment_id: restrictedRoot,
      user_id: internal.user_id, author_type: 'internal', is_internal: false, is_resolution: false, note: 'restricted audience',
    });
    const internalComment = await createComment('internal note', { is_internal: true });
    const parent = await createComment('Public technician update', {
      parent_comment_id: hiddenThread,
      metadata: { internalOrigin: 'nonpublic-metadata-marker' },
    });
    const tombstone = await createComment('deleted body', { deleted_at: new Date() });
    const createDocument = async (name: string, attachment?: { commentId?: string; clientVisible?: boolean; owner?: string }) => {
      const owner = attachment?.owner ?? viewer.user_id;
      const documentId = randomUUID();
      const fileId = randomUUID();
      await table('external_files').insert({
        tenant, file_id: fileId, file_name: name, original_name: name, mime_type: 'application/pdf',
        file_size: 12, storage_path: `/fixtures/${fileId}`, uploaded_by_id: owner,
      });
      await table('documents').insert({
        tenant, document_id: documentId, file_id: fileId, document_name: name, mime_type: 'application/pdf',
        file_size: 12, user_id: owner, created_by: owner, is_client_visible: attachment?.clientVisible ?? true,
      });
      await table('document_associations').insert({ tenant, document_id: documentId, entity_type: 'ticket', entity_id: ticketId });
      if (attachment) await table('ticket_comment_attachments').insert({
        tenant, document_id: documentId, ticket_id: ticketId, created_by: owner,
        comment_id: attachment.commentId ?? null, state: attachment.commentId ? 'attached' : 'draft',
        expires_at: new Date(Date.now() + 86400000),
      });
      return { documentId, fileId };
    };
    const publicFile = await createDocument('public.pdf', { commentId: parent, owner: internal.user_id });
    const privateFile = await createDocument('private.pdf', { commentId: parent, clientVisible: false });
    const restrictedFile = await createDocument('restricted.pdf', { commentId: restricted });
    const generalFile = await createDocument('ticket-document.pdf');
    const options = { allowServiceRequestSubmissionLink: true };
    const delivery = { allowServiceRequestCommentAttachments: true };

    expect(await canReadTicket(trx, tenant, viewer.user_id, ticketId)).toBe(false);
    expect(await canWriteTicket(trx, tenant, viewer.user_id, ticketId)).toBe(false);
    expect(await canReadTicket(trx, tenant, viewer.user_id, ticketId, options)).toBe(true);
    expect(await canWriteTicket(trx, tenant, viewer.user_id, ticketId, options)).toBe(true);
    const scope = await createServiceRequestReadScope(trx, tenant, viewer);
    expect(scope.subject).toBeTruthy();
    const query = table('tickets as t').where('t.ticket_id', ticketId);
    compileRelationshipTemplateSql(query, 'readable_via_service_request_submission', {
      subject: scope.subject!, adapter: createTicketRelationshipSqlAdapter('t', scope),
    });
    expect(await query.pluck('t.ticket_id')).toEqual([ticketId]);

    const view = await getMyServiceRequestLinkedTicketAction(ids.viewer);
    expect(view).toMatchObject({
      can_reply: true, can_view_ticket_link: false,
      ticket: { ticket_id: ticketId, ticket_number: '3688', ticket_status_name: 'Technician assigned', ticket_status_is_closed: false },
    });
    expect(view?.conversations).toEqual(expect.arrayContaining([
      expect.objectContaining({ comment_id: parent, parent_comment_id: null, note: 'Public technician update' }),
      expect.objectContaining({ comment_id: tombstone, note: '[deleted]' }),
    ]));
    expect(view?.conversations).toHaveLength(2);
    expect(JSON.stringify(view)).not.toMatch(/Privateboardconversationmarker|Sensitive requests|private thread|deleted body|restricted audience|nonpublic-metadata-marker|user_id|actor_reference_id/);
    expect(view?.documents.map(document => document.document_id)).toEqual([publicFile.documentId]);
    expect(await getMyServiceRequestSubmissionDetailAction(ids.viewer)).toMatchObject({
      requester_name: 'Viewer', ticket_status_name: 'Technician assigned', can_view_ticket_link: false,
    });
    expect((await listMyServiceRequestSubmissionsAction()).find(row => row.submission_id === ids.viewer))
      .toMatchObject({ ticket_status_name: 'Technician assigned', can_view_ticket_link: false });
    for (const file of [privateFile, restrictedFile, generalFile]) {
      expect(await getAuthorizedDocumentByFileId(trx, tenant, viewer, file.fileId, delivery)).toBeNull();
    }
    expect(await getAuthorizedDocumentByFileId(trx, tenant, viewer, publicFile.fileId, delivery))
      .toMatchObject({ document_id: publicFile.documentId });

    await expect(assertDocumentUploadAllowed(viewer, tenant, trx, { ticketId, commentAttachmentDraft: true })).resolves.toBeNull();
    await expect(assertDocumentUploadAllowed(viewer, tenant, trx, { ticketId })).resolves.toMatchObject({ permissionError: expect.any(String) });
    expect(await areDocumentUploadTargetsAuthorized(trx, tenant, viewer, { ticketId, commentAttachmentDraft: true })).toBe(true);
    expect(await areDocumentUploadTargetsAuthorized(trx, tenant, viewer, { ticketId })).toBe(false);
    const discarded = await createDocument('discard.pdf', {});
    expect(await getAuthorizedDocumentByFileId(trx, tenant, viewer, discarded.fileId, delivery))
      .toMatchObject({ document_id: discarded.documentId });
    expect(await discardCommentAttachmentDrafts({ ticketId, documentIds: [discarded.documentId] }))
      .toMatchObject({ deletedDocumentIds: [discarded.documentId] });
    expect(await getAuthorizedDocumentByFileId(trx, tenant, viewer, discarded.fileId, delivery)).toBeNull();

    const staged = await createDocument('reply.pdf', {});
    const note = JSON.stringify([{ type: 'file', props: { name: 'reply.pdf', url: `/api/documents/download/${staged.fileId}` } }]);
    for (const invalidParent of [hiddenThread, scheduled, restricted, internalComment, tombstone, randomUUID(), 'malformed']) {
      expect(await addMyServiceRequestCommentAction(ids.viewer, note, invalidParent))
        .toMatchObject({ actionError: expect.any(String) });
    }
    expect(await getMyServiceRequestLinkedTicketAction(ids.other)).toBeNull();
    expect(await getMyServiceRequestLinkedTicketAction(ids.direct)).toBeNull();
    const denied = await addMyServiceRequestCommentAction(ids.other, note, parent);
    expect(await addMyServiceRequestCommentAction(randomUUID(), note, parent)).toEqual(denied);
    const commentPublicationState = () => table('comments').where({ ticket_id: ticketId }).orderBy('comment_id')
      .select('comment_id', 'publish_state', 'comment_publication_payload', 'scheduled_publish_event_id');
    const before = await commentPublicationState();
    for (const empty of [[], [{ type: 'paragraph', content: [{ type: 'text', text: '  ', styles: {} }] }]]) {
      expect(await addMyServiceRequestCommentAction(ids.viewer, JSON.stringify(empty), parent))
        .toMatchObject({ messageKey: 'client-portal/service-requests:submissionDetail.replyEmpty' });
    }
    expect(await commentPublicationState()).toEqual(before);
    expect(await table('tickets').where({ ticket_id: ticketId }).first('response_state'))
      .toMatchObject({ response_state: 'awaiting_client' });
    expect(await table('ticket_comment_attachments').where({ document_id: staged.documentId }).first())
      .toMatchObject({ state: 'draft', comment_id: null });
    expect(await addMyServiceRequestCommentAction(ids.viewer, note, parent)).toBe(true);
    const reply = await table('comments').where({ ticket_id: ticketId, parent_comment_id: parent }).first();
    expect(reply).toMatchObject({
      is_internal: false, is_resolution: false, publish_state: 'published', author_type: 'client',
      comment_publication_payload: expect.objectContaining({ commentId: reply.comment_id }),
      scheduled_publish_event_id: expect.any(String),
    });
    expect(await table('tickets').where({ ticket_id: ticketId }).first())
      .toMatchObject({ response_state: 'awaiting_internal', updated_by: viewer.user_id });
    expect(await table('ticket_comment_attachments').where({ document_id: staged.documentId }).first())
      .toMatchObject({ state: 'attached', comment_id: reply.comment_id });
    const refreshed = await getMyServiceRequestLinkedTicketAction(ids.viewer);
    expect(refreshed?.conversations).toContainEqual(expect.objectContaining({ comment_id: reply.comment_id, parent_comment_id: parent }));
    expect(refreshed?.documents).toContainEqual(expect.objectContaining({ document_id: staged.documentId }));

    const tickets = await getClientTickets('all');
    expect(tickets).toEqual([]);
    expect(await getClientTicketDetails(ticketId)).toMatchObject({ actionError: expect.any(String) });
    expect(await getDashboardMetrics()).toMatchObject({ openTickets: 0 });
    expect(await getRecentActivity()).not.toContainEqual(expect.objectContaining({ type: 'ticket' }));
    expect(await getClientDocuments()).toMatchObject({ documents: [] });
    expect(await getDocumentByTicketId(ticketId)).toEqual([]);
    expect(await getDocumentCountsForEntities([ticketId], 'ticket')).toEqual(new Map([[ticketId, 0]]));
    await upsertSearchDoc(trx, (await getIndexer('ticket')!.loadOne(trx, tenant, ticketId))!);
    expect(await search(fixture, viewer, { query: ticketTitle, types: ['ticket'] }))
      .toMatchObject({ totalCount: 0, results: [] });

    await table('boards').where({ board_id: boardId }).update({ client_portal_visible: true });
    expect(await getMyServiceRequestLinkedTicketAction(ids.viewer)).toMatchObject({ can_view_ticket_link: false });
    await table('client_portal_visibility_group_boards').insert({ tenant, group_id: fixture.group, board_id: boardId });
    expect(await getMyServiceRequestLinkedTicketAction(ids.viewer)).toMatchObject({ can_view_ticket_link: true });
    expect(await getClientTicketDetails(ticketId)).toMatchObject({ ticket_id: ticketId });
  });

  it('uses submission contact, group, company and bundle scopes for the linked grant', async () => {
    const fixture = await seed();
    const { tenant, table, ids, client, otherClient } = fixture;
    const boardId = randomUUID();
    const ticketId = randomUUID();
    await table('boards').insert({ tenant, board_id: boardId, board_name: 'Sensitive', client_portal_visible: false });
    await table('tickets').insert({ tenant, ticket_id: ticketId, ticket_number: '3688', title: 'Linked', board_id: boardId, client_id: client });
    const link = (submissionId: string, createdTicketId: string | null = ticketId) =>
      table('service_request_submissions').where({ submission_id: submissionId }).update({ created_ticket_id: createdTicketId });
    const setScope = (service_request_scope: string) =>
      table('client_portal_visibility_groups').where({ group_id: fixture.group }).update({ service_request_scope });
    const admitted = () => canReadTicket(trx, tenant, viewer.user_id, ticketId, { allowServiceRequestSubmissionLink: true });
    await link(ids.different);
    await link(ids.other);
    expect(await admitted()).toBe(false);
    await setScope('client');
    expect(await admitted()).toBe(true);
    expect(await getMyServiceRequestLinkedTicketAction(ids.other)).toBeNull();
    await table('tickets').where({ ticket_id: ticketId }).update({ client_id: otherClient });
    expect(await admitted()).toBe(false);
    expect(await getMyServiceRequestLinkedTicketAction(ids.different)).toBeNull();
    await table('tickets').where({ ticket_id: ticketId }).update({ client_id: client });
    await link(ids.same);
    await setScope('group');
    expect(await admitted()).toBe(true);
    await setScope('contact');
    expect(await admitted()).toBe(false);
    await link(ids.viewer);
    expect(await admitted()).toBe(true);
    await publishPolicy(fixture, viewer, 'own', ['created_ticket_id']);
    expect(await admitted()).toBe(false);
    expect(await getMyServiceRequestLinkedTicketAction(ids.viewer)).toBeNull();
    await link(ids.viewer, null);
    expect(await getMyServiceRequestLinkedTicketAction(ids.viewer)).toBeNull();
  });

  it('keeps ordinary search payloads in PostgreSQL and bounds the field-policy scan', async () => {
    const fixture = await seed();
    const submissionCount = 512;
    await trx.raw(`
      WITH seeded AS (
        INSERT INTO service_request_submissions (
          tenant, submission_id, definition_id, definition_version_id, client_id, contact_id,
          request_name, submitted_payload, created_at, updated_at
        )
        SELECT s.tenant, gen_random_uuid(), s.definition_id, s.definition_version_id, s.client_id, s.contact_id,
          'volume fixture', jsonb_build_object('publicNote', 'volumesentinel',
            'privateNote', 'volumemasked ' || repeat('fixture content ', 512)), s.created_at, s.updated_at
        FROM service_request_submissions s CROSS JOIN generate_series(1, ?)
        WHERE s.tenant = ? AND s.submission_id = ?
        RETURNING tenant, submission_id, client_id, updated_at
      )
      INSERT INTO app_search_index (
        tenant, object_type, object_id, client_scope_id, required_permission, title, url, source_updated_at, search_vector
      )
      SELECT tenant, ?, submission_id::text, client_id, 'service_request:read',
        'ignored indexed title', '/stale-index-content', updated_at, ''::tsvector FROM seeded
    `, [submissionCount, fixture.tenant, fixture.ids.viewer, type]);

    const sourceReads: { payloadRows: number; bindingBytes: number }[] = [];
    const onResponse = (response: unknown, query: { sql: string; bindings?: unknown[] }) => {
      if (!query.sql.includes('service_request_submissions')) return;
      const rows = Array.isArray(response) ? response : (response as { rows?: unknown[] })?.rows ?? [];
      sourceReads.push({
        payloadRows: rows.filter(row => row && typeof row === 'object' && 'submitted_payload' in row).length,
        bindingBytes: Buffer.byteLength(JSON.stringify(query.bindings ?? [])),
      });
    };
    trx.on('query-response', onResponse);
    try {
      const page = await search(fixture, viewer, { query: 'volumesentinel', limit: 3 });
      expect(page).toMatchObject({ totalCount: submissionCount, groups: { [type]: submissionCount } });
      expect(page.results).toHaveLength(3);
      expect(page.results[0]?.snippet).toContain('<mark>volumesentinel</mark>');
      const suggestions = await typeahead(fixture, viewer, { query: 'volumesentinel' });
      expect(suggestions.totalCount).toBe(submissionCount);
      expect(suggestions.results).toHaveLength(5);
      expect(sourceReads).toHaveLength(2);
      expect(sourceReads.every(read => read.payloadRows === 0 && read.bindingBytes < 4096)).toBe(true);

      await publishPolicy(fixture, viewer, 'selected_clients', ['submitted_payload.privateNote']);
      sourceReads.length = 0;
      const restricted = await search(fixture, viewer, { query: 'volumesentinel', limit: 3 });
      expect(restricted.totalCount).toBe(submissionCount);
      expect(restricted.results.map(hit => hit.id)).toEqual(page.results.map(hit => hit.id));
      const batches = sourceReads.filter(read => read.payloadRows > 0);
      expect(batches.length).toBeGreaterThan(1);
      const maxPayloadRows = Math.max(...batches.map(read => read.payloadRows));
      const maxBindingBytes = Math.max(...sourceReads.map(read => read.bindingBytes));
      expect(maxPayloadRows).toBeLessThanOrEqual(64);
      expect(maxBindingBytes).toBeLessThan(4096);
      console.info('Submission search authorization query bounds', { submissionCount, maxPayloadRows, maxBindingBytes });
      expect((await search(fixture, viewer, { query: 'volumemasked' })).totalCount).toBe(0);
    } finally {
      trx.removeListener('query-response', onResponse);
    }
  }, 30_000);

  it.each([
    { resourceType: 'ticket', action: 'read' },
    { resourceType: type, action: 'update' },
  ] as const)('keeps search and dashboard on SQL with a $resourceType:$action field rule', async (policy) => {
    const fixture = await seed();
    await publishPolicy(fixture, viewer, 'selected_clients', [
      policy.resourceType === 'ticket' ? 'description' : 'submitted_payload',
    ], policy);
    const reads: Array<{ sql: string; rows: Record<string, unknown>[]; bindings: number }> = [];
    const onResponse = (response: unknown, query: { sql: string; bindings?: unknown[] }) => {
      if (!query.sql.includes('service_request_submissions')) return;
      const rows = Array.isArray(response) ? response : (response as { rows?: unknown[] })?.rows ?? [];
      reads.push({ sql: query.sql, rows, bindings: query.bindings?.length ?? 0 });
    };
    trx.on('query-response', onResponse);
    try {
      expect((await search(fixture)).totalCount).toBe(groupRows.length);
      expect((await typeahead(fixture)).totalCount).toBe(groupRows.length);
      const searchReads = reads.splice(0);
      expect(searchReads).toHaveLength(2);
      expect(searchReads.every(({ rows }) => rows.every(row => !Object.hasOwn(row, 'submitted_payload')))).toBe(true);

      expect(await getDashboardMetrics()).toMatchObject({ serviceRequests: groupRows.length });
      const activity = await getRecentActivity();
      expect(activity).toEqual(groupRows.slice(0, 3).map(key => expect.objectContaining({
        type: 'service_request', name: fixture.names[key],
      })));
      const [count, recent] = reads;
      expect(reads).toHaveLength(2);
      expect(count.sql).toMatch(/count\(\*\) as "count"/i);
      expect(count.rows).toEqual([{ count: String(groupRows.length) }]);
      expect(recent.sql).toMatch(/order by .* limit/i);
      expect(recent.rows).toHaveLength(3);
      expect(recent.sql).not.toContain('submitted_payload');

      console.info('Unrelated policy SQL paths', {
        policy, searchQueries: searchReads.length, searchPayloadRows: 0,
        dashboardCountRows: count.rows.length, dashboardActivityRows: recent.rows.length,
        maxBindings: Math.max(...[...searchReads, ...reads].map(read => read.bindings)),
      });
    } finally {
      trx.removeListener('query-response', onResponse);
    }
  });

  it('still denies submission reads when an assigned closed bundle omits them', async () => {
    const fixture = await seed();
    const bundleId = await publishPolicy(fixture, viewer, 'selected_clients', ['request_name'], {
      resourceType: type, action: 'update', baseline: 'closed',
    });
    await expectPortalAndSearch(fixture, []);

    const renderLists = async () => (await Promise.all([MyRequestsPage(), ServiceRequestsPage({})]))
      .map(page => JSDOM.fragment(renderToStaticMarkup(page)));
    const checkEmpty = (pages: DocumentFragment[]) => {
      for (const page of pages) {
        expect.soft(page.textContent).toContain('No service requests to display.');
        expect(page.querySelector('table')).toBeNull();
        expect(page.textContent).not.toContain(fixture.names.viewer);
      }
      expect(pages[1].textContent).toContain('No request services are currently available.');
    };
    checkEmpty(await renderLists());
    const originalViewer = viewer;
    await seed({ submissions: false });
    checkEmpty(await renderLists());

    viewer = originalViewer;
    await fixture.table('authorization_bundle_assignments').where({ bundle_id: bundleId }).update({ status: 'disabled' });
    for (const page of await renderLists()) {
      expect(page.querySelector(`table a[href$="/${fixture.ids.viewer}"]`)?.closest('tr')?.textContent).toContain(fixture.names.viewer);
      expect(page.textContent).not.toContain('No service requests to display.');
    }
  });

  it('agrees across every surface for group, contact, company, ungrouped and ungrouped admin', async () => {
    const fixture = await seed();
    const { table, group, contactIds } = fixture;
    const setScope = (service_request_scope: string) => table('client_portal_visibility_groups').where({ group_id: group }).update({ service_request_scope });
    await expectPortalAndSearch(fixture, groupRows);
    await setScope('contact');
    await expectPortalAndSearch(fixture, contactRows);
    await setScope('client');
    await expectPortalAndSearch(fixture, companyRows);
    await setContactGroups(trx, fixture.tenant, contactIds.viewer);
    await expectPortalAndSearch(fixture, contactRows);
    await table('contacts').where({ contact_name_id: contactIds.viewer }).update({ is_client_admin: true });
    await expectPortalAndSearch(fixture, companyRows);
  });

  it.each([true, false])('adds groups up on every surface, each granting only what it says (limits the portal: %s)', async (limits) => {
    const fixture = await seed();
    const { tenant, table, group, differentGroup, contactIds } = fixture;
    await table('client_portal_visibility_groups').update({ limits_portal_visibility: limits });
    await setContactGroups(trx, tenant, contactIds.viewer, group, differentGroup);
    const setScopes = async (first: string, second: string) => {
      await table('client_portal_visibility_groups').where({ group_id: group }).update({ service_request_scope: first });
      await table('client_portal_visibility_groups').where({ group_id: differentGroup }).update({ service_request_scope: second });
    };
    for (const [first, second, expected] of [
      ['contact', 'contact', contactRows],
      ['group', 'contact', groupRows],
      ['contact', 'group', [...contactRows, 'different']],
      ['group', 'group', [...groupRows, 'different']],
      ['contact', 'client', companyRows],
      ['client', 'group', companyRows],
    ] as Array<[string, string, Marker[]]>) {
      await setScopes(first, second);
      await expectPortalAndSearch(fixture, expected);
    }
    await setScopes('contact', 'contact');
    await table('contacts').where({ contact_name_id: contactIds.viewer }).update({ is_client_admin: true });
    await expectPortalAndSearch(fixture, companyRows);
  });

  it('ignores a group of another client, and a member that belongs to another client', async () => {
    const fixture = await seed();
    const { tenant, table, group, otherClient, contactIds } = fixture;
    const foreignGroup = randomUUID();
    await table('client_portal_visibility_groups').insert({
      tenant, group_id: foreignGroup, client_id: otherClient, name: 'Jasmine group', service_request_scope: 'client',
    });
    await setContactGroups(trx, tenant, contactIds.other!, foreignGroup, group);
    await setContactGroups(trx, tenant, contactIds.viewer, foreignGroup);
    await expectPortalAndSearch(fixture, contactRows);
    await table('client_portal_visibility_groups').where({ group_id: foreignGroup }).update({ service_request_scope: 'group' });
    await expectPortalAndSearch(fixture, contactRows);
    await setContactGroups(trx, tenant, contactIds.viewer, foreignGroup, group);
    await expectPortalAndSearch(fixture, groupRows);
  });

  it.each(['leaves the group', 'moves to another client', 'loses the group'])(
    'hides requests both ways on the next request when a member %s',
    async (change) => {
      const fixture = await seed();
      const { tenant, group, contactIds, internal, otherClient } = fixture;
      const [firstMember, secondMember] = [viewer, await createPortalUser(fixture, contactIds.same)];
      const seenBy = async (user: IUserWithRoles, expected: Marker[]) => {
        viewer = user;
        await expectPortalAndSearch(fixture, expected);
      };
      await seenBy(firstMember, groupRows);
      await seenBy(secondMember, ['viewer', 'same']);

      viewer = internal;
      if (change === 'leaves the group') await setContactGroups(trx, tenant, contactIds.same);
      else if (change === 'loses the group') expect(await deleteClientContactGroup(group, { confirmed: true })).toEqual({ ok: true });
      else {
        await ContactModel.updateContact(contactIds.same, { client_id: otherClient }, tenant, trx, { actorUserId: internal.user_id, source: 'ui' });
        expect(await contactGroupIds(trx, tenant, contactIds.same)).toEqual([]);
      }

      await seenBy(firstMember, contactRows);
      // The request stays with the client it was made for, so its moved author no longer reaches it.
      await seenBy(secondMember, change === 'moves to another client' ? [] : ['same']);
    });

  it('resolves contact and group membership once for mixed ticket and submission searches', async () => {
    const fixture = await seed();
    const membershipQueries: string[] = [];
    const onQuery = ({ sql }: { sql: string }) => {
      if (groupMembersQuery.test(sql)) membershipQueries.push(sql);
    };
    trx.on('query', onQuery);
    try {
      const result = await search(fixture, viewer, { types: [type, 'ticket'] });
      expect(result.results.map(row => row.id)).toEqual(groupRows.map(key => fixture.ids[key]));
      expect(membershipQueries).toHaveLength(1);
    } finally {
      trx.removeListener('query', onQuery);
    }
  });

  it('resolves group membership once per catalog render and observes membership changes on the next render', async () => {
    const { tenant, ids, contactIds, group } = await seed();
    const membershipQueries: string[] = [];
    const onQuery = ({ sql }: { sql: string }) => {
      if (groupMembersQuery.test(sql)) membershipQueries.push(sql);
    };
    const renderCatalog = async (submitted: string) => {
      membershipQueries.length = 0;
      const markup = renderToStaticMarkup(await ServiceRequestsPage({ searchParams: Promise.resolve({ submitted }) }));
      expect(membershipQueries).toHaveLength(1);
      return markup;
    };
    trx.on('query', onQuery);
    try {
      expect(await renderCatalog(ids.same)).toContain('Confirmation for same');
      const denied = await renderCatalog(ids.different);
      expect(denied).not.toContain('Confirmation for different');
      expect(denied).not.toContain('titletestdifferent');
      expect(await renderCatalog(randomUUID())).not.toContain('Confirmation for');
      expect(await renderCatalog('not-a-uuid')).not.toContain('Confirmation for');
      await setContactGroups(trx, tenant, contactIds.different, group);
      expect(await renderCatalog(ids.different)).toContain('Confirmation for different');
    } finally {
      trx.removeListener('query', onQuery);
    }
  });

  it.each(['created_at', 'createdAt', 'submitted_at', 'submittedAt'].flatMap(field => [
    field, `fields.service_request_submission.${field}`, `service_request_submissions.${field}`,
  ]))('omits creation time across portal surfaces when %s is restricted', async (field) => {
    const fixture = await seed();
    const { ids, names, table } = fixture;
    const date = new Date('2026-12-21T12:07:00Z');
    const listRow = async () => (await listMyServiceRequestSubmissionsAction()).find(row => row.submission_id === ids.viewer);
    const recentRow = async () => (await listMyRecentServiceRequestsAction(2)).find(row => row.submission_id === ids.viewer);
    const detail = () => getMyServiceRequestSubmissionDetailAction(ids.viewer);
    const renderDetail = async () => renderToStaticMarkup(
      await MyRequestDetailPage({ params: Promise.resolve({ submissionId: ids.viewer }) })
    );
    const renderCatalog = async () => renderToStaticMarkup(
      await ServiceRequestsPage({ searchParams: Promise.resolve({ submitted: ids.viewer }) })
    );
    await table('audit_logs').where({ record_id: ids.viewer, operation: 'service_request_submission_created' })
      .update({ timestamp: date });

    for (const row of [await listRow(), await recentRow(), await detail()]) {
      expect(row).toHaveProperty('submitted_at', date);
    }
    expect(await renderDetail()).toContain('Submitted:');
    expect(await renderCatalog()).toContain(`${names.viewer}, submitted`);
    expect(await getRecentActivity()).toContainEqual(expect.objectContaining({
      type: 'service_request', name: names.viewer, timestamp: date.toISOString(),
    }));

    await publishPolicy(fixture, viewer, 'selected_clients', [field]);
    expect(await getRecentActivity()).not.toContainEqual(expect.objectContaining({ name: names.viewer }));
    for (const row of [await listRow(), await recentRow(), await detail()]) {
      expect(row).toHaveProperty('submission_id', ids.viewer);
      expect(row).not.toHaveProperty('submitted_at');
    }
    const createdEvent = (await detail())?.audit_events?.find(event => event.operation === 'service_request_submission_created');
    expect(createdEvent).toBeDefined();
    expect(createdEvent).not.toHaveProperty('timestamp');
    const catalog = await renderCatalog();
    // The viewer row is failed: the banner says so rather than the author's success message.
    expect(catalog).not.toContain('Confirmation for viewer');
    expect(catalog).toContain('Request received, but not processed');
    expect(catalog).not.toContain(`${names.viewer}, submitted`);
    expect(await renderDetail()).not.toMatch(/Submitted:|Invalid Date|Unknown date/);
    for (const html of [catalog, renderToStaticMarkup(await MyRequestsPage())]) {
      const row = JSDOM.fragment(html).querySelector(`a[href$="/${ids.viewer}"]`)?.closest('tr');
      expect(row?.querySelectorAll('td')[1]?.textContent?.trim()).toBe('');
    }
  });

  it.each([
    ...[
      'contactName', 'contact_name',
      'audit_actor_name', 'auditActorName', 'actor_name', 'actorName',
      'audit_events.actor_name', 'auditEvents.actorName',
      'requester_user_id', 'requesterUserId', 'submitted_by_user_id', 'submittedByUserId',
    ].flatMap(policyFieldPaths),
    'contact_id', 'contactId',
  ])('hides the audit actor when %s is restricted', async (field) => {
    const fixture = await seed();
    const { ids, table, internal } = fixture;
    await table('users').where({ user_id: viewer.user_id }).update({
      first_name: 'Distinct', last_name: 'Requester Actor',
    });
    await table('users').where({ user_id: internal.user_id }).update({
      first_name: 'Distinct', last_name: 'Submitting Actor',
    });
    const readHistory = async (submissionId: string) => {
      const detail = await getMyServiceRequestSubmissionDetailAction(submissionId);
      return {
        detail,
        html: renderToStaticMarkup(await MyRequestDetailPage({ params: Promise.resolve({ submissionId }) })),
      };
    };
    const submissions = [
      { id: ids.viewer, actor: 'Distinct Requester Actor', outcome: 'Request processing failed' },
      { id: ids.direct, actor: 'Distinct Submitting Actor', outcome: 'Request cancelled' },
    ];
    const readable = [];
    for (const { id, actor, outcome } of submissions) {
      const { detail, html } = await readHistory(id);
      expect(detail?.audit_events).toHaveLength(2);
      expect(detail?.audit_events).toContainEqual(expect.objectContaining({
        operation: 'service_request_submission_created', actor_name: actor, timestamp: expect.any(Date),
      }));
      expect(html).toContain(actor);
      expect(html).toContain(outcome);
      readable.push({ id, actor, outcome, events: detail?.audit_events });
    }

    await publishPolicy(fixture, viewer, 'selected_clients', [field]);
    for (const { id, actor, outcome, events } of readable) {
      const { detail, html } = await readHistory(id);
      expect.soft(detail?.audit_events).toEqual(events?.map(event => ({ ...event, actor_name: null })));
      expect.soft(JSON.stringify(detail)).not.toContain(actor);
      expect.soft(html).not.toContain(actor);
      expect(html).toContain('Request submitted');
      expect(html).toContain(outcome);
    }

    await publishPolicy(fixture, viewer, 'selected_clients', ['submittedAt']);
    const { detail, html } = await readHistory(ids.viewer);
    const created = detail?.audit_events?.find(event => event.operation === 'service_request_submission_created');
    expect(created).toMatchObject({ actor_name: null });
    expect(created).not.toHaveProperty('timestamp');
    expect(detail?.audit_events?.find(event => event.operation === 'service_request_submission_execution_failed'))
      .toHaveProperty('timestamp', expect.any(Date));
    expect(html).toContain('Request submitted');
    expect(html).not.toContain('Distinct Requester Actor');
  });

  it.each(['ticket_number', 'ticketNumber'].flatMap(policyFieldPaths))(
    'hides the ticket number across portal surfaces when %s is restricted',
    async (field) => {
      const fixture = await seed();
      const { tenant, client, ids, names, table } = fixture;
      const ticketId = randomUUID();
      const boardId = await seedVisibleTicketBoard(fixture);
      const ticketNumber = 'SR3687-REDACTION-TEST';
      const ticketHref = `/client-portal/tickets/${ticketId}`;
      await table('tickets').insert({ tenant, ticket_id: ticketId, ticket_number: ticketNumber, title: 'Linked request', client_id: client, board_id: boardId, contact_name_id: fixture.contactIds.viewer });
      await table('service_request_submissions').where({ submission_id: ids.direct }).update({ created_ticket_id: ticketId });

      const readPortal = async () => {
        const catalog = await readMyCatalogSubmissions(2, ids.direct);
        expect(catalog.successMessage).toBe('Confirmation for direct');
        return [
          await getMyServiceRequestSubmissionDetailAction(ids.direct),
          (await listMyServiceRequestSubmissionsAction()).find(row => row.submission_id === ids.direct),
          (await listMyRecentServiceRequestsAction(2)).find(row => row.submission_id === ids.direct),
          catalog.recentSubmissions.find(row => row.submission_id === ids.direct),
        ] as const;
      };
      const renderPortal = async () => {
        const detail = renderToStaticMarkup(await MyRequestDetailPage({ params: Promise.resolve({ submissionId: ids.direct }) }));
        const list = renderToStaticMarkup(await MyRequestsPage());
        const catalog = renderToStaticMarkup(await ServiceRequestsPage({ searchParams: Promise.resolve({ submitted: ids.direct }) }));
        const alert = JSDOM.fragment(catalog).querySelector('[role="alert"]');
        // The direct row is cancelled: the banner must not claim success or say the author's message.
        expect(alert?.textContent).not.toContain('Confirmation for direct');
        expect(alert?.textContent).toContain('Request cancelled');
        return {
          html: [detail, list, catalog],
          links: [
            JSDOM.fragment(detail).querySelector(`a[href="${ticketHref}"]`)?.textContent,
            JSDOM.fragment(list).querySelector(`table a[href="${ticketHref}"]`)?.textContent,
            JSDOM.fragment(catalog).querySelector(`table a[href="${ticketHref}"]`)?.textContent,
            alert?.querySelector(`a[href="${ticketHref}"]`)?.textContent,
          ],
        };
      };
      const readable = await readPortal();
      for (const row of readable) expect(row).toHaveProperty('ticket_number', ticketNumber);
      expect(readable[0]?.audit_events).toHaveLength(2);
      expect((await renderPortal()).links).toEqual(Array(4).fill(`#${ticketNumber}`));

      await publishPolicy(fixture, viewer, 'selected_clients', [field]);
      const restricted = await readPortal();
      for (const row of restricted) {
        expect(row).toMatchObject({
          submission_id: ids.direct, request_name: names.direct, created_ticket_id: ticketId, execution_status: 'cancelled',
        });
        expect.soft(row).not.toHaveProperty('ticket_number');
      }
      expect(restricted[0]).toHaveProperty('audit_events', readable[0]?.audit_events);
      expect.soft(JSON.stringify(restricted)).not.toContain(ticketNumber);
      const { html, links } = await renderPortal();
      expect.soft(links).toEqual(Array(4).fill('View ticket'));
      for (const markup of html) expect.soft(markup).not.toContain(ticketNumber);
    }
  );

  it.each(['audit_events', 'auditEvents'].flatMap(policyFieldPaths))(
    'distinguishes history withheld by %s from readable empty history',
    async (field) => {
      const fixture = await seed();
      const { ids, names, table } = fixture;
      const detail = (id: string) => getMyServiceRequestSubmissionDetailAction(id);
      const renderDetail = async (id: string) => JSDOM.fragment(renderToStaticMarkup(
        await MyRequestDetailPage({ params: Promise.resolve({ submissionId: id }) }),
      ));
      const historyHeading = (page: DocumentFragment) =>
        [...page.querySelectorAll('h2')].find(heading => heading.textContent === 'History');
      await table('audit_logs').where({ record_id: ids.direct, table_name: 'service_request_submissions' }).delete();

      const auditQueries: string[] = [];
      const onQuery = ({ sql }: { sql: string }) => {
        if (sql.includes('"audit_logs"')) auditQueries.push(sql);
      };
      trx.on('query', onQuery);
      try {
        const readable = await detail(ids.viewer);
        expect(readable?.audit_events?.map(event => event.operation)).toEqual(expect.arrayContaining([
          'service_request_submission_created', 'service_request_submission_execution_failed',
        ]));
        expect(historyHeading(await renderDetail(ids.viewer))?.closest('section')?.textContent).toContain('Request submitted');
        expect(await detail(ids.direct)).toHaveProperty('audit_events', []);
        expect(historyHeading(await renderDetail(ids.direct))?.closest('section')?.textContent).toContain('No history recorded yet.');
        expect(auditQueries.length).toBeGreaterThan(0);

        await publishPolicy(fixture, viewer, 'selected_clients', [field]);
        auditQueries.length = 0;
        for (const key of ['viewer', 'direct'] as const) {
          const withheld = await detail(ids[key]);
          expect(withheld).toMatchObject({ submission_id: ids[key], request_name: names[key] });
          expect.soft(withheld).not.toHaveProperty('audit_events');
          expect.soft(JSON.stringify(withheld)).not.toContain('audit_events');
          const page = await renderDetail(ids[key]);
          expect(page.querySelector('h1')?.textContent).toBe(names[key]);
          expect.soft(historyHeading(page)).toBeUndefined();
          expect.soft(page.textContent).not.toMatch(/No history recorded yet\.|Request submitted|Request processing failed/);
        }
        expect(auditQueries).toEqual([]);
      } finally {
        trx.removeListener('query', onQuery);
      }
    },
  );

  async function seedMixedAnswers() {
    const fixture = await seed();
    const { ids, table, contactIds } = fixture;
    const id = ids.viewer;
    const successMessage = 'Unique snapshot confirmation';
    const lookupId = contactIds.same;
    const equipmentRef = `asset:${randomUUID()}`;
    const equipmentName = 'Mixed fixture loaner laptop';
    const spareRef = `product:${randomUUID()}`;
    const spareName = 'Mixed fixture spare keyboard';
    const text = 'Mixed fixture ordinary answer <tag>';
    const fields = [
      { key: 'approver', type: 'lookup', label: 'Protected approver question', lookup: { entity: 'contact', scope: 'requester-client' } },
      { key: 'equipment', type: 'equipment', label: 'Protected equipment question' },
      { key: 'approved', type: 'checkbox', label: 'Protected approval question' },
      { key: 'publicNote', type: 'short-text', label: 'Protected notes question' },
      { key: 'spare', type: 'equipment', label: 'Protected spare question' },
    ];
    const snapshot = { fields, settings: { successMessage } };
    const payload = {
      approver: lookupId, equipment: equipmentRef, approved: true, publicNote: text, spare: spareRef,
      __equipment_names: { [equipmentRef]: equipmentName, [spareRef]: spareName },
    };
    const submission = await table('service_request_submissions').where({ submission_id: id }).first('definition_version_id');
    const updateSnapshot = (form_schema_snapshot: unknown) => table('service_request_definition_versions')
      .where({ version_id: submission.definition_version_id }).update({ form_schema_snapshot });
    const updatePayload = (submitted_payload: Record<string, unknown>) => table('service_request_submissions')
      .where({ submission_id: id }).update({ submitted_payload });
    await updateSnapshot(snapshot);
    await updatePayload(payload);
    // The author's success message is only shown for a request that was processed.
    await table('service_request_submissions').where({ submission_id: id }).update({ execution_status: 'succeeded' });

    const readDetail = () => getMyServiceRequestSubmissionDetailAction(id);
    const renderDetail = async () => renderToStaticMarkup(
      await MyRequestDetailPage({ params: Promise.resolve({ submissionId: id }) }),
    );
    const readConfirmation = async () => (await readMyCatalogSubmissions(10, id)).successMessage;
    const renderConfirmation = async () => renderToStaticMarkup(
      await ServiceRequestsPage({ searchParams: Promise.resolve({ submitted: id }) }),
    );
    return {
      fixture, fields, snapshot, payload, successMessage, lookupId, equipmentRef, equipmentName, spareRef, spareName, text,
      updateSnapshot, updatePayload, readDetail, renderDetail, readConfirmation, renderConfirmation,
    };
  }

  const renderedAnswers = (markup: string) => Object.fromEntries(
    Array.from(JSDOM.fragment(markup).querySelectorAll('dt')).map(term => [
      term.textContent, term.nextElementSibling?.textContent,
    ]),
  );
  const renderedConfirmation = (markup: string) => JSDOM.fragment(markup).querySelector('[role="alert"]')?.textContent;

  it.each(['form_schema_snapshot', 'formSchemaSnapshot'].flatMap(policyFieldPaths))(
    'presents mixed answers safely when %s is restricted',
    async (field) => {
      const mixed = await seedMixedAnswers();
      const { fixture, fields, snapshot, payload, lookupId, equipmentRef, equipmentName, spareRef, spareName, text, successMessage } = mixed;
      expect(await mixed.readDetail()).toMatchObject({
        form_schema_snapshot: snapshot, submitted_payload: payload, lookup_labels: { approver: 'Same Group' },
      });
      const unrestricted = await mixed.renderDetail();
      expect(renderedAnswers(unrestricted)).toEqual({
        [fields[0].label]: 'Same Group',
        [fields[1].label]: equipmentName,
        [fields[2].label]: 'Yes',
        [fields[3].label]: text,
        [fields[4].label]: spareName,
      });
      for (const reference of [lookupId, equipmentRef, spareRef, '__equipment_names']) {
        expect(unrestricted).not.toContain(reference);
      }
      expect(await mixed.readConfirmation()).toBe(successMessage);
      expect(renderedConfirmation(await mixed.renderConfirmation())).toContain(successMessage);

      await publishPolicy(fixture, viewer, 'selected_clients', [field]);
      const detailMarkup = await mixed.renderDetail();
      expect.soft(renderedAnswers(detailMarkup)).toEqual({
        approver: 'Same Group', equipment: equipmentName, approved: 'Yes', publicNote: text, spare: spareName,
      });
      expect.soft(detailMarkup).toContain('&lt;tag&gt;');
      const detail = await mixed.readDetail();
      expect(detail).toMatchObject({
        submission_id: fixture.ids.viewer, request_name: fixture.names.viewer,
        submitted_payload: { approved: true, publicNote: text },
      });
      expect.soft(detail).not.toHaveProperty('form_schema_snapshot');
      expect.soft(await mixed.readConfirmation()).toBeNull();
      const confirmationMarkup = await mixed.renderConfirmation();
      expect(renderedConfirmation(confirmationMarkup)).toContain(fixture.names.viewer);
      for (const protectedText of [lookupId, equipmentRef, spareRef, '__equipment_names', successMessage, ...fields.map(question => question.label)]) {
        expect.soft(JSON.stringify(detail)).not.toContain(protectedText);
        expect.soft(detailMarkup).not.toContain(protectedText);
        expect.soft(confirmationMarkup).not.toContain(protectedText);
      }
    },
  );

  it.each([
    ['lookup_labels', 'submitted_payload.__equipment_names'],
    ['fields.service_request_submissions.lookupLabels.approver', 'equipment name entry'],
    ['submitted_payload.approver', 'submitted_payload.equipment'],
  ])('honors independent answer and display policies %s and %s with the snapshot withheld', async (lookupRule, equipmentRule) => {
    const mixed = await seedMixedAnswers();
    const { fixture, equipmentName, equipmentRef, lookupId, spareName, spareRef, text } = mixed;
    await publishPolicy(fixture, viewer, 'selected_clients', [
      'formSchemaSnapshot', lookupRule,
      equipmentRule === 'equipment name entry' ? `fields.service_request_submission.submittedPayload.__equipment_names.${equipmentRef}` : equipmentRule,
    ]);
    const detail = await mixed.readDetail();
    const markup = await mixed.renderDetail();
    expect(renderedAnswers(markup)).toEqual({
      approved: 'Yes', publicNote: text,
      ...(equipmentRule !== 'submitted_payload.__equipment_names' && { spare: spareName }),
    });
    for (const hidden of [lookupId, equipmentRef, spareRef, '__equipment_names', 'Same Group', equipmentName]) {
      expect(JSON.stringify(detail)).not.toContain(hidden);
      expect(markup).not.toContain(hidden);
    }
  });

  it('omits unresolved references, a missing checkbox and entries outside the withheld snapshot', async () => {
    const mixed = await seedMixedAnswers();
    const lookupId = randomUUID();
    await mixed.updatePayload({
      approver: lookupId, equipment: mixed.equipmentRef, publicNote: mixed.text, extra: 'Unclassified old answer',
    });
    await publishPolicy(mixed.fixture, viewer, 'selected_clients', ['form_schema_snapshot']);
    const detail = await mixed.readDetail();
    const markup = await mixed.renderDetail();
    expect(detail?.submitted_payload).toEqual({ publicNote: mixed.text });
    expect(renderedAnswers(markup)).toEqual({ publicNote: mixed.text });
    for (const hidden of [lookupId, mixed.equipmentRef, 'Unclassified old answer']) {
      expect(JSON.stringify(detail)).not.toContain(hidden);
      expect(markup).not.toContain(hidden);
    }
  });

  it.each(['submitted_payload.approved', 'submitted_payload'])(
    'omits a checkbox redacted by %s with the snapshot withheld',
    async (rule) => {
      const mixed = await seedMixedAnswers();
      await mixed.updatePayload({ ...mixed.payload, approved: false });
      await publishPolicy(mixed.fixture, viewer, 'selected_clients', ['form_schema_snapshot']);
      expect((await mixed.readDetail())?.submitted_payload?.approved).toBe(false);
      registerServerLocaleResolver(async () => 'fr');
      try {
        expect(renderedAnswers(await mixed.renderDetail()).approved).toBe('Non');
      } finally {
        registerServerLocaleResolver(null);
      }

      await publishPolicy(mixed.fixture, viewer, 'own', [rule]);
      const detail = await mixed.readDetail();
      const answers = renderedAnswers(await mixed.renderDetail());
      if (rule === 'submitted_payload') {
        expect(detail).not.toHaveProperty('submitted_payload');
        expect(answers).toEqual({});
      } else {
        expect(detail?.submitted_payload).toEqual({ publicNote: mixed.text });
        expect(answers).toEqual({ approver: 'Same Group', equipment: mixed.equipmentName, publicNote: mixed.text, spare: mixed.spareName });
      }
    },
  );

  it('keeps the payload fallback for a legitimate empty snapshot', async () => {
    const mixed = await seedMixedAnswers();
    await mixed.updateSnapshot({ fields: [] });
    await mixed.updatePayload({ legacy_note: mixed.text });
    expect(await mixed.readDetail()).toMatchObject({
      form_schema_snapshot: { fields: [] }, submitted_payload: { legacy_note: mixed.text },
    });
    expect(renderedAnswers(await mixed.renderDetail())).toEqual({ legacy_note: mixed.text });
    expect(await mixed.readConfirmation()).toBeNull();
  });

  const namePolicies = ['request_name', 'requestName'].flatMap(policyFieldPaths);
  it.each(namePolicies.flatMap(field => [true, false].map(dateVisible => ({ field, dateVisible }))))(
    'presents a readable request with $field withheld and date visibility $dateVisible',
    async ({ field, dateVisible }) => {
      const fixture = await seed();
      const { ids, names } = fixture;
      const id = ids.viewer;
      const href = `/client-portal/request-services/my-requests/${id}`;
      const render = async () => {
        const [detail, list, catalog] = await Promise.all([
          MyRequestDetailPage({ params: Promise.resolve({ submissionId: id }) }),
          MyRequestsPage(),
          ServiceRequestsPage({ searchParams: Promise.resolve({ submitted: id }) }),
        ]);
        return [detail, list, catalog].map(page => JSDOM.fragment(renderToStaticMarkup(page)));
      };
      const namedActivity = await getRecentActivity();
      const namedRequest = Array.isArray(namedActivity) && namedActivity.find(activity => activity.type === 'service_request');
      expect(namedRequest).toMatchObject({ name: names.viewer, status: 'failed' });
      if (!namedRequest) throw new Error('Expected named request activity');
      expect(await renderActivityTitle(namedRequest, 'en')).toBe(`Service request failed: ${names.viewer}`);
      expect(await renderActivityTitle(namedRequest, 'fr')).toBe(`Demande de service échouée : ${names.viewer}`);
      const [namedDetail, namedList, namedCatalog] = await render();
      expect(namedDetail.querySelector('h1')?.textContent).toBe(names.viewer);
      expect(namedCatalog.querySelector('[role="alert"]')?.textContent).toContain(`${names.viewer}, submitted `);
      for (const page of [namedList, namedCatalog]) {
        expect(page.querySelector(`table a[href="${href}"]`)?.closest('tr')?.cells[0].textContent).toBe(names.viewer);
      }

      await publishPolicy(fixture, viewer, 'selected_clients', [field, ...(!dateVisible ? ['submittedAt'] : [])]);
      const detail = await getMyServiceRequestSubmissionDetailAction(id);
      const listRow = (await listMyServiceRequestSubmissionsAction()).find(row => row.submission_id === id);
      for (const row of [detail, listRow]) {
        expect(row).toHaveProperty('submission_id', id);
        expect.soft(row).not.toHaveProperty('request_name');
        if (dateVisible) expect(row).toHaveProperty('submitted_at', expect.any(Date));
        else expect(row).not.toHaveProperty('submitted_at');
      }
      const [renderedDetail, list, catalog] = await render();
      expect.soft(renderedDetail.querySelector('h1')?.textContent).toBe('Unnamed request');
      const confirmation = catalog.querySelector('[role="alert"]')?.textContent;
      if (dateVisible) expect.soft(confirmation).toMatch(/Unnamed request, submitted .+/);
      else expect.soft(confirmation).toContain('Unnamed request');
      for (const page of [list, catalog]) {
        const row = page.querySelector(`table a[href="${href}"]`)?.closest('tr');
        expect.soft(row?.cells[0].textContent).toBe('Unnamed request');
        if (!dateVisible) expect(row?.cells[1].textContent?.trim()).toBe('');
      }
      const visibleText = [renderedDetail.querySelector('h1')?.textContent, confirmation].join(' ');
      expect.soft(visibleText).not.toMatch(/titletestviewer|\bundefined\b|\bnull\b|\{\{|Request submitted,|, submitted $/);
      expect(visibleText.includes(', submitted ')).toBe(dateVisible);
      if (!dateVisible) expect(renderedDetail.textContent).not.toMatch(/Submitted:|Invalid Date/);
      const activity = await getRecentActivity();
      expect(Array.isArray(activity)).toBe(true);
      const requests = Array.isArray(activity) ? activity.filter(row => row.type === 'service_request') : [];
      if (dateVisible) {
        expect(requests[0]).toMatchObject({ type: 'service_request', status: 'failed', timestamp: namedRequest.timestamp });
        expect.soft(requests[0]).not.toHaveProperty('name');
        expect.soft(await renderActivityTitle(requests[0], 'en')).toBe('Service request failed: Unnamed request');
        expect.soft(await renderActivityTitle(requests[0], 'fr')).toBe('Demande de service échouée : Demande sans nom');
      } else {
        expect(requests).toEqual([]);
        expect(detail?.audit_events?.find(event => event.operation === 'service_request_submission_created'))
          .not.toHaveProperty('timestamp');
      }
      if (dateVisible) {
        for (const searchRead of [search, typeahead]) {
          expect((await searchRead(fixture, viewer, { query: names.viewer })).results).toEqual([]);
          expect((await searchRead(fixture, viewer, { query: 'publicviewer' })).results).toContainEqual(
            expect.objectContaining({ id, title: 'Service request' }),
          );
        }
      }
    },
  );

  it.each([
    'lookup_labels', 'attachments', 'submitted_payload.notes', 'submitted_payload',
  ] as const)('renders withheld and unanswered fields accurately when %s is restricted', async (field) => {
    const fixture = await seed();
    const { ids, table, tenant, contactIds } = fixture;
    const uploadName = 'private-supporting-quote.pdf';
    const mimeType = 'application/pdf';
    const attachmentId = randomUUID();
    const submission = await table('service_request_submissions').where({ submission_id: ids.viewer }).first('definition_version_id');
    await table('service_request_definition_versions').where({ version_id: submission.definition_version_id }).update({
      form_schema_snapshot: { fields: [
        { key: 'approver', type: 'lookup', label: 'Approver', lookup: { entity: 'contact', scope: 'requester-client' } },
        { key: 'quote', type: 'file-upload', label: 'Supporting Quote' },
        { key: 'emptyUpload', type: 'file-upload', label: 'Optional Upload' },
        { key: 'notes', type: 'short-text', label: 'Private Notes' },
        { key: 'emptyText', type: 'short-text', label: 'Optional Notes' },
        { key: 'emptyLookup', type: 'lookup', label: 'Optional Approver', lookup: { entity: 'contact', scope: 'requester-client' } },
        { key: 'checkbox', type: 'checkbox', label: 'Manager Approval Required' },
      ] },
    });
    await table('service_request_submissions').where({ submission_id: ids.viewer })
      .update({ submitted_payload: { approver: contactIds.same, notes: 'Confidential text answer', checkbox: false } });
    await table('service_request_submission_attachments').insert({
      tenant, submission_id: ids.viewer, submission_attachment_id: attachmentId,
      field_key: 'quote', file_id: randomUUID(), file_name: uploadName, mime_type: mimeType,
    });

    const readDetail = () => getMyServiceRequestSubmissionDetailAction(ids.viewer);
    const renderDetail = async () => renderToStaticMarkup(
      await MyRequestDetailPage({ params: Promise.resolve({ submissionId: ids.viewer }) })
    );
    const checkDisplay = (html: string, restriction?: typeof field) => {
      const fragment = JSDOM.fragment(html);
      const sections = Array.from(fragment.querySelectorAll('section'));
      const answers = sections.find(section => section.querySelector('h2')?.textContent === 'Submitted answers');
      const attachmentsSection = sections.find(section => section.querySelector('h2')?.textContent === 'Attachments');
      const answer = (label: string) => Array.from(answers?.querySelectorAll('dt') ?? [])
        .find(term => term.textContent === label)?.nextElementSibling?.textContent;
      const payloadHidden = restriction === 'submitted_payload';
      const attachmentsVisible = restriction !== 'attachments';
      expect(answers).toBeDefined();
      expect(answer('Approver')).toBe(payloadHidden || restriction === 'lookup_labels' ? undefined : 'Same Group');
      expect(answer('Supporting Quote')).toBe(attachmentsVisible ? uploadName : undefined);
      expect(answer('Optional Upload')).toBe(attachmentsVisible ? 'No response' : undefined);
      expect(answer('Private Notes')).toBe(payloadHidden || restriction === 'submitted_payload.notes' ? undefined : 'Confidential text answer');
      expect(answer('Optional Notes')).toBe(payloadHidden ? undefined : 'No response');
      expect(answer('Optional Approver')).toBe(payloadHidden ? undefined : 'No response');
      expect(answer('Manager Approval Required')).toBe(payloadHidden ? undefined : 'No');
      expect(attachmentsSection?.textContent?.includes(uploadName) ?? false).toBe(attachmentsVisible);
      expect(attachmentsSection?.textContent?.includes(mimeType) ?? false).toBe(attachmentsVisible);
      expect(html).not.toContain(contactIds.same);
    };
    const permittedLookup = { approver: 'Same Group' };
    const permittedAttachments = [{ submission_attachment_id: attachmentId, field_key: 'quote', file_name: uploadName, mime_type: mimeType }];
    expect(await readDetail()).toMatchObject({ lookup_labels: permittedLookup, attachments: permittedAttachments });
    checkDisplay(await renderDetail());

    await publishPolicy(fixture, viewer, 'selected_clients', [field]);
    const restricted = await readDetail();
    expect(restricted).not.toHaveProperty(field);
    if (field === 'lookup_labels') {
      expect(restricted?.attachments).toEqual(permittedAttachments);
      expect(JSON.stringify(restricted)).not.toContain('Same Group');
    } else if (field === 'attachments') {
      expect(restricted?.lookup_labels).toEqual(permittedLookup);
      expect(JSON.stringify(restricted)).not.toMatch(/private-supporting-quote|application\/pdf/);
      expect(JSON.stringify(restricted)).not.toContain(attachmentId);
    } else {
      expect(JSON.stringify(restricted)).not.toContain('Confidential text answer');
    }
    checkDisplay(await renderDetail(), field);
  });

  it('projects equipment references and names before detail, search and typeahead', async () => {
    const fixture = await seed();
    const { ids, table, tenant } = fixture;
    const laptop = `asset:${randomUUID()}`;
    const display = `asset:${randomUUID()}`;
    const laptopName = 'withheldlatitude';
    const displayName = 'readablemonitor';
    const submission = await table('service_request_submissions').where({ submission_id: ids.viewer }).first('definition_version_id');
    await table('service_request_definition_versions').where({ version_id: submission.definition_version_id }).update({
      form_schema_snapshot: { fields: [
        { key: 'laptop', type: 'equipment', label: 'Laptop' },
        { key: 'display', type: 'equipment', label: 'Display' },
      ] },
    });
    await table('service_request_submissions').where({ submission_id: ids.viewer }).update({
      submitted_payload: { laptop, display, __equipment_names: { [laptop]: laptopName, [display]: displayName } },
    });
    await upsertSearchDoc(trx, (await getIndexer(type)!.loadOne(trx, tenant, ids.viewer))!);
    const readDetail = () => getMyServiceRequestSubmissionDetailAction(ids.viewer);
    const renderDetail = async () => renderToStaticMarkup(
      await MyRequestDetailPage({ params: Promise.resolve({ submissionId: ids.viewer }) }),
    );
    const expectSearch = async (query: string, admitted: boolean) => {
      const page = await search(fixture, viewer, { query });
      const suggestions = await typeahead(fixture, viewer, { query });
      for (const result of [page, suggestions]) {
        expect(result.totalCount).toBe(admitted ? 1 : 0);
        expect(result.results.map(hit => hit.id)).toEqual(admitted ? [ids.viewer] : []);
      }
      expect(page.groups[type] ?? 0).toBe(admitted ? 1 : 0);
      if (admitted) expect(page.results[0]?.snippet).toContain(`<mark>${query}</mark>`);
    };

    expect((await readDetail())?.submitted_payload).toHaveProperty('__equipment_names', { [laptop]: laptopName, [display]: displayName });
    await expectSearch(laptopName, true);
    await expectSearch(displayName, true);

    await publishPolicy(fixture, viewer, 'selected_clients', ['submitted_payload.laptop']);
    const restricted = await readDetail();
    expect(restricted?.submitted_payload).toEqual({ display, __equipment_names: { [display]: displayName } });
    expect(JSON.stringify(restricted)).not.toContain(laptop);
    expect(JSON.stringify(restricted)).not.toContain(laptopName);
    const html = await renderDetail();
    expect(html).toContain(displayName);
    expect(html).not.toContain(laptopName);
    expect(html).not.toContain('No response');
    await expectSearch(laptopName, false);
    await expectSearch(displayName, true);

    await publishPolicy(fixture, viewer, 'own', ['submitted_payload']);
    expect(await readDetail()).not.toHaveProperty('submitted_payload');
    await expectSearch(laptopName, false);
    await expectSearch(displayName, false);
  });

  it('agrees for ownership, including an internal submission made on behalf of the viewer', async () => {
    const fixture = await seed();
    await publishPolicy(fixture, viewer, 'own');
    await publishPolicy(fixture, fixture.internal, 'own');
    await expectPortalAndSearch(fixture, ['viewer']);
    expect((await search(fixture, fixture.internal)).results.map(row => row.id)).toEqual([fixture.ids.direct]);
    await expectLiveIds(fixture, Object.values(fixture.ids), [fixture.ids.direct], fixture.internal);
  });

  it('matches the policy summary for contacts who share a group with the viewer in SQL and JS', async () => {
    const { tenant, table, contactIds, client, ids } = await seed();
    const groupMemberReport = await createContact(trx, tenant, client, { fullName: 'Group member’s report' });
    await table('contacts').where({ contact_name_id: groupMemberReport }).update({ manager_contact_id: contactIds.same });
    const formerUnattributed = ids.unattributed;
    await table('service_request_submissions').where({ submission_id: formerUnattributed }).update({
      contact_id: groupMemberReport,
    });

    expect(admin.policyManagement.templateSummaries.sameVisibilityGroup).toBe(
      'records for contacts who share a contact group with the viewer'
    );
    const subject = { tenant, userId: viewer.user_id, userType: 'client', clientId: client } as const;
    const context = await getClientContactVisibilityContext(trx, tenant, contactIds.viewer);
    const submissions = () => table('service_request_submissions as submission')
      .where('submission.client_id', client)
      .select('submission.submission_id', 'submission.contact_id');

    for (const contactVisibility of [context, { ...context, sameGroupContactIds: undefined }]) {
      const expected = contactVisibility.sameGroupContactIds ? [ids.viewer, ids.same].sort() : [];
      const query = submissions();
      compileRelationshipTemplateSql(query, 'same_visibility_group', {
        subject, contactVisibility, adapter: createServiceRequestRelationshipSqlAdapter(),
      });
      const sqlIds = (await query).map(row => row.submission_id).sort();
      const jsIds = (await submissions()).filter(row => evaluateRelationshipTemplate('same_visibility_group', {
        subject, contactVisibility, resource: { type, action: 'read' }, record: { contactId: row.contact_id },
      })).map(row => row.submission_id).sort();
      expect(sqlIds).toEqual(expected);
      expect(jsIds).toEqual(expected);
    }
  });

  it('bounds dashboard authorization and keeps answers in PostgreSQL as submission volume grows', async () => {
    const fixture = await seed();
    const { tenant, table, client, otherClient, contactIds, internal, ids } = fixture;
    const groupMemberReport = await createContact(trx, tenant, client, { fullName: 'Group member’s report' });
    await table('contacts').where({ contact_name_id: groupMemberReport }).update({ manager_contact_id: contactIds.same });
    await setContactGroups(trx, tenant, contactIds.indirect, fixture.group);
    await publishPolicy(fixture, viewer, 'same_visibility_group');
    await publishPolicy(fixture, viewer, 'own', ['request_name', 'execution_status', 'submitted_payload']);

    const insertSubmissions = (start: number, end: number) => trx.raw(`
      INSERT INTO service_request_submissions (
        tenant, submission_id, definition_id, definition_version_id, client_id, contact_id,
        requester_user_id, submitted_by_user_id, request_name, submitted_payload, created_at, execution_status
      )
      SELECT s.tenant, gen_random_uuid(), s.definition_id, s.definition_version_id,
        CASE WHEN n % 8 = 6 THEN ?::uuid ELSE s.client_id END,
        (ARRAY[?::uuid, ?, ?, ?, ?, ?, ?, NULL])[1 + n % 8],
        ?::uuid, CASE WHEN n % 8 = 3 THEN ?::uuid WHEN n % 8 <> 1 THEN ?::uuid ELSE NULL END,
        'Confidential request ' || n, jsonb_build_object('private', repeat('synthetic answer ', 1024)),
        '2026-12-22T12:00:00Z'::timestamptz + n * interval '1 millisecond',
        (ARRAY['pending', CASE WHEN n % 16 = 1 THEN 'failed' ELSE 'succeeded' END, 'cancelled',
          'succeeded', 'pending', 'failed', 'succeeded', 'cancelled'])[1 + n % 8]
      FROM service_request_submissions s CROSS JOIN generate_series(?::integer, ?::integer) n
      WHERE s.tenant = ? AND s.submission_id = ?
    `, [
      otherClient, contactIds.same, contactIds.indirect, contactIds.viewer, contactIds.direct, contactIds.different,
      groupMemberReport, contactIds.other, viewer.user_id, internal.user_id, viewer.user_id,
      start, end, tenant, ids.viewer,
    ]);

    type QuerySample = { columns: string[]; rows: number; bindings: number; sql: string };
    const samples: QuerySample[] = [];
    const onResponse = (response: unknown, query: { sql: string; bindings?: unknown[] }) => {
      if (!/^select .* from "service_request_submissions"/i.test(query.sql)) return;
      const rows = response as Array<Record<string, unknown>>;
      samples.push({
        columns: Object.keys(rows[0] ?? {}).sort(),
        rows: rows.length,
        bindings: query.bindings?.length ?? 0,
        sql: query.sql,
      });
      for (const row of rows) {
        // Assert on rows actually transferred to Node, including filtered candidate queries.
        expect(row.client_id).toBe(client);
        expect([contactIds.viewer, contactIds.same, contactIds.indirect]).toContain(row.contact_id);
        expect(row.submitted_by_user_id ?? row.requester_user_id).toBe(viewer.user_id);
      }
    };

    let start = 0;
    const measures: Array<{ submissions: number; batches: number; maxRows: number; maxBindings: number; activityRows: number }> = [];
    for (const volume of [192, 960]) {
      await insertSubmissions(start, volume - 1);
      start = volume;
      const expected = 3 * volume / 8 + 1;
      samples.length = 0;
      trx.on('query-response', onResponse);
      try {
        expect(await getDashboardMetrics()).toMatchObject({ serviceRequests: expected });
        const countBatches = samples.splice(0);
        expect(countBatches).toHaveLength(Math.ceil(expected / 64));
        expect(countBatches.reduce((total, batch) => total + batch.rows, 0)).toBe(expected);
        for (const batch of countBatches) {
          expect(batch.columns).toEqual(['client_id', 'contact_id', 'requester_user_id', 'submission_id', 'submitted_by_user_id']);
        }

        const activity = await getRecentActivity();
        expect(activity).toEqual([volume - 6, volume - 7, volume - 8].map(index => ({
          type: 'service_request', title: 'Service request', status: undefined,
          timestamp: new Date(Date.UTC(2026, 11, 22, 12) + index).toISOString(),
          description: '',
        })));
        const [activityCandidates, display] = samples;
        expect(samples).toHaveLength(2);
        expect(activityCandidates.columns).toEqual(['authorization_created_at', ...countBatches[0].columns]);
        expect(display.columns).toEqual([
          'client_id', 'contact_id', 'created_at', 'execution_status', 'request_name',
          'requester_user_id', 'submission_id', 'submitted_by_user_id',
        ]);
        expect(display.rows).toBe(3);
        const queries = [...countBatches, ...samples];
        for (const { sql, rows, bindings } of queries) {
          expect(sql).not.toMatch(/submitted_payload|"service_request_submissions"\.\*/);
          expect(rows).toBeLessThanOrEqual(64);
          expect(bindings).toBeLessThanOrEqual(16);
        }
        measures.push({
          submissions: volume + markers.length, batches: countBatches.length,
          maxRows: Math.max(...queries.map(query => query.rows)),
          maxBindings: Math.max(...queries.map(query => query.bindings)),
          activityRows: display.rows,
        });
      } finally {
        trx.removeListener('query-response', onResponse);
      }
    }
    expect(measures[1].maxBindings).toBe(measures[0].maxBindings);
    console.info('Dashboard submission authorization query bounds', measures);

    await publishPolicy(fixture, viewer, 'selected_clients', ['submissionId']);
    expect(await getDashboardMetrics()).toMatchObject({ serviceRequests: 0 });
    expect(await getRecentActivity()).toEqual([]);
  });

  it('uses the same resolved group in the plan and verifier, and closes when that context is absent', async () => {
    const fixture = await seed();
    await publishPolicy(fixture, viewer, 'same_visibility_group');
    await publishPolicy(fixture, fixture.internal, 'same_visibility_group');
    const setScope = (service_request_scope: string) =>
      fixture.table('client_portal_visibility_groups').where({ group_id: fixture.group }).update({ service_request_scope });
    // The rule means "shares a group with the viewer" whatever the group's setting; the setting still caps it.
    await expectPortalAndSearch(fixture, ['viewer', 'same']);
    await setScope('client');
    await expectPortalAndSearch(fixture, ['viewer', 'same']);
    await setScope('contact');
    await expectPortalAndSearch(fixture, ['viewer']);
    expect((await search(fixture, fixture.internal)).totalCount).toBe(0);
    await expectLiveIds(fixture, Object.values(fixture.ids), [], fixture.internal);
    await fixture.table('contacts').where({ contact_name_id: fixture.contactIds.viewer }).update({ is_client_admin: true });
    await expectPortalAndSearch(fixture, ['viewer', 'same']);
    await setContactGroups(trx, fixture.tenant, fixture.contactIds.viewer);
    await expectPortalAndSearch(fixture, []);
    await fixture.table('contacts').where({ contact_name_id: fixture.contactIds.viewer }).update({ is_client_admin: false });
    await expectPortalAndSearch(fixture, []);
  });

  it('omits redacted submission identities before counts and denied direct reads', async () => {
    const fixture = await seed();
    await publishPolicy(fixture, viewer, 'selected_clients', ['submissionId']);
    await expectPortalAndSearch(fixture, []);
  });

  it.each([
    { hidden: [] },
    { hidden: ['request_name'] },
  ])('keeps a request on every surface after its ticket is deleted (hidden fields: $hidden)', async ({ hidden }) => {
    const fixture = await seed();
    const { tenant, table, ids, client, internal } = fixture;
    const ticketId = randomUUID();
    await table('tickets').insert({ tenant, ticket_id: ticketId, ticket_number: '3688', title: 'Execution result', client_id: client });
    // Written without a new timestamp, so that only the deletion leaves the index row behind its source.
    await table('service_request_submissions').where({ submission_id: ids.direct }).update({ created_ticket_id: ticketId });
    if (hidden.length > 0) {
      for (const user of [viewer, internal]) await publishPolicy(fixture, user, 'selected_clients', hidden);
    }
    const expectEverywhere = async () => {
      const own = groupRows.map(key => ids[key]).sort();
      const all = companyRows.map(key => ids[key]).concat(hidden.length > 0 ? [] : ids.other).sort();
      expect((await listMyServiceRequestSubmissionsAction()).map(row => row.submission_id).sort()).toEqual(own);
      expect(await getDashboardMetrics()).toMatchObject({ serviceRequests: own.length });
      for (const [user, expected] of [[viewer, own], [internal, all]] as const) {
        const page = await search(fixture, user);
        expect(page.results.map(row => row.id).sort()).toEqual(expected);
        expect(page.totalCount).toBe(expected.length);
        const recent = await search(fixture, user, { sort: 'recent', limit: 1 });
        const rest = await search(fixture, user, { sort: 'recent', cursor: recent.nextCursor });
        expect([...recent.results, ...rest.results].map(row => row.id).sort()).toEqual(expected);
        expect((await typeahead(fixture, user)).totalCount).toBe(expected.length);
        const admitted = await runWithTenant(tenant, async () => {
          const acl = await resolveSearchAclPrincipal(trx, user, await resolveClientAccess(trx, tenant, user));
          return verifyResultVisibility(trx, acl, Object.values(ids).map(id => ({ type, id })));
        });
        expect(admitted.map(row => row.id).sort()).toEqual(expected);
      }
    };
    await expectEverywhere();

    await runWithTenant(tenant, () => deleteTicketChildRecords(trx, ticketId, tenant, { ticket_number: '3688' }));
    await table('tickets').where({ ticket_id: ticketId }).delete();
    const live = await table('service_request_submissions').where({ submission_id: ids.direct }).first('created_ticket_id', 'updated_at');
    const indexed = await table('app_search_index').where({ object_type: type, object_id: ids.direct }).first('source_updated_at');
    expect(live.created_ticket_id).toBeNull();
    expect(live.updated_at.getTime()).not.toBe(indexed.source_updated_at.getTime());
    await expectEverywhere();

    // A later submission moves the reconcile watermark past the lagging row, which then stays as it is.
    await table('service_request_submissions').where({ submission_id: ids.same }).update({ updated_at: new Date(Date.now() + 60_000) });
    await upsertSearchDoc(trx, (await getIndexer(type)!.loadOne(trx, tenant, ids.same))!);
    expect((await reindexRowsAfterWatermark(trx, tenant, getIndexer(type)!)).reindexed).toBe(0);
    await expectEverywhere();
  });

  it('rejects missing sources, null scope, foreign tenant index rows and failed visibility resolution', async () => {
    const fixture = await seed();
    const { tenant, table, ids, group, client, internal } = fixture;
    const missing = randomUUID();
    const foreign = await createTenant(trx, 'Other tenant');
    await upsertSearchDoc(trx, {
      tenant, objectType: type, objectId: missing, title: 'orchid', url: '/missing', sourceUpdatedAt: new Date(),
      acl: { clientScopeId: client, requiredPermission: 'service_request:read' },
    });
    await upsertSearchDoc(trx, { tenant: foreign, objectType: type, objectId: ids.viewer, title: 'orchid foreigntenant', url: '/foreign', sourceUpdatedAt: new Date() });
    await table('app_search_index').where({ object_type: type, object_id: ids.direct }).delete();
    await table('app_search_index').where({ object_type: type, object_id: ids.same }).update({ client_scope_id: null });
    const expected = [ids.viewer, ids.indirect];
    expect((await search(fixture)).results.map(row => row.id)).toEqual(expected);
    expect((await search(fixture, internal, { query: 'foreigntenant' })).totalCount).toBe(0);
    await expectLiveIds(fixture, [...Object.values(ids), missing], expected);
    const internalExpected = [ids.viewer, ids.indirect, ids.different, ids.unattributed, ids.other];
    expect((await search(fixture, internal)).results.map(row => row.id)).toEqual(internalExpected);
    await expectLiveIds(fixture, [...Object.values(ids), missing], internalExpected, internal);
    // A group that is no longer the client's own grants nothing.
    await table('client_portal_visibility_groups').where({ group_id: group }).update({ client_id: fixture.otherClient });
    await expectLiveIds(fixture, [...Object.values(ids), missing], [ids.viewer, ids.indirect]);
    await table('client_portal_visibility_groups').where({ group_id: group }).update({ client_id: client });
    await table('contacts').where({ contact_name_id: fixture.contactIds.viewer }).update({ client_id: null });
    expect((await search(fixture)).totalCount).toBe(0);
    expect((await typeahead(fixture)).results).toEqual([]);
    await expectLiveIds(fixture, Object.values(ids), []);
  });

  it('uses live text and enforces index ACL hints even without a field policy', async () => {
    const fixture = await seed();
    const { table, ids, names, otherClient } = fixture;
    await table('app_search_index').where({ object_type: type, object_id: ids.viewer }).update({
      title: 'obsoleteindexedtext', subtitle: 'obsoleteindexedtext', body: 'obsoleteindexedtext',
      url: '/obsoleteindexedtext', parent_type: 'ticket', parent_id: randomUUID(),
      metadata: JSON.stringify({ identifier: 'obsolete123' }),
      search_vector: trx.raw("to_tsvector('english', 'obsoleteindexedtext')"),
    });
    await table('app_search_index').where({ object_type: type, object_id: ids.direct }).update({ is_internal_only: true });
    await table('app_search_index').where({ object_type: type, object_id: ids.same }).update({ client_scope_id: otherClient });
    for (const query of ['obsoleteindexedtext', 'obsolete123']) {
      expect(await search(fixture, viewer, { query })).toMatchObject({ totalCount: 0, groups: { [type]: 0 }, results: [] });
      expect(await typeahead(fixture, viewer, { query })).toMatchObject({ totalCount: 0, groups: { [type]: 0 }, results: [] });
    }
    const own = await search(fixture, viewer, { query: 'publicviewer' });
    expect(own.results).toEqual([expect.objectContaining({
      id: ids.viewer, title: names.viewer, url: `/msp/service-requests/${ids.viewer}`,
      parentId: undefined, subtitle: undefined, snippet: expect.stringContaining('<mark>publicviewer</mark>'),
    })]);
    expect((await search(fixture)).results.map(row => row.id)).toEqual([ids.viewer, ids.indirect]);
    await expectLiveIds(fixture, Object.values(ids), [ids.viewer, ids.indirect]);
  });

  it('creates, saves and reopens all three service-request scopes from the MSP actions', async () => {
    const fixture = await seed();
    viewer = fixture.internal;
    const payload = {
      name: 'Independent scopes', limitsPortalVisibility: true, boardIds: [], ticketScope: 'contact', assetScope: 'client', projectScope: 'contact',
    } as const;
    const saved = await createClientContactGroup(fixture.client, { ...payload, boardIds: [] });
    if (!('group_id' in saved)) throw new Error('Failed to create the fixture contact group');
    const reopen = async () => (await listClientContactGroups(fixture.client) as { groups: ClientContactGroup[] })
      .groups.find(row => row.group_id === saved.group_id);
    expect(await reopen()).toMatchObject({ service_request_scope: 'contact' });
    for (const serviceRequestScope of ['group', 'client', 'contact'] as const) {
      expect(await updateClientContactGroup(saved.group_id, { name: payload.name, limitsPortalVisibility: true, boardIds: [], serviceRequestScope }))
        .not.toHaveProperty('actionError');
      expect(await reopen()).toMatchObject({
        ticket_scope: 'contact', asset_scope: 'client', project_scope: 'contact', service_request_scope: serviceRequestScope,
      });
    }
    await updateClientContactGroup(saved.group_id, { name: 'Shares only', limitsPortalVisibility: false, serviceRequestScope: 'group' });
    await updateClientContactGroup(saved.group_id, { name: 'Renamed', limitsPortalVisibility: false });
    expect(await reopen()).toMatchObject({ name: 'Renamed', limits_portal_visibility: false, ticket_scope: 'contact', service_request_scope: 'group' });
  });

  it('persists the portal editor default, all three scopes, and group assignment removal', async () => {
    const { tenant, table, group, contactIds } = await seed();
    await table('contacts').where({ contact_name_id: contactIds.viewer }).update({ is_client_admin: true });
    const name = 'Portal editor scopes';
    const saved = await createClientPortalVisibilityGroup({ name, ticketScope: 'client', assetScope: 'contact', projectScope: 'contact' });
    if (!('group_id' in saved)) throw new Error('Failed to create the portal visibility group');
    const groupId = saved.group_id;
    const otherScopes = { ticket_scope: 'client', asset_scope: 'contact', project_scope: 'contact' };
    expect(await getClientPortalVisibilityGroup(groupId)).toMatchObject({ ...otherScopes, service_request_scope: 'contact' });
    for (const serviceRequestScope of ['contact', 'client', 'group'] as const) {
      expect(await updateClientPortalVisibilityGroup(groupId, { name, serviceRequestScope })).toBeUndefined();
      expect(await getClientPortalVisibilityGroup(groupId)).toMatchObject({ ...otherScopes, service_request_scope: serviceRequestScope });
    }
    await updateClientPortalVisibilityGroup(groupId, { name: 'Renamed in portal' });
    expect(await getClientPortalVisibilityGroup(groupId)).toMatchObject({ ...otherScopes, name: 'Renamed in portal', service_request_scope: 'group' });
    await updateClientPortalVisibilityGroup(groupId, { name: 'Unlimited', limitsPortalVisibility: false, serviceRequestScope: 'client' });
    expect(await getClientPortalVisibilityGroup(groupId)).toMatchObject({ limits_portal_visibility: false, service_request_scope: 'client' });
    const contactId = contactIds.same;
    expect(await addClientPortalVisibilityGroupMember({ contactId, groupId })).toBeUndefined();
    expect(await getClientPortalVisibilityGroup(groupId)).toMatchObject({ assigned_contact_count: 1 });
    expect(await removeClientPortalVisibilityGroupMember({ contactId, groupId })).toBeUndefined();
    expect(await getClientPortalVisibilityGroup(groupId)).toMatchObject({ assigned_contact_count: 0 });
    expect(await contactGroupIds(trx, tenant, contactId)).toEqual([group]);
  });

  it('hides a request outside the read scope from results, group counts, the total and typeahead', async () => {
    const fixture = await seed();
    const expected = groupRows.map(key => fixture.ids[key]);
    for (const page of [await search(fixture), await typeahead(fixture)]) {
      expect(page.results.map(row => row.id)).toEqual(expected);
      expect(page.groups[type]).toBe(expected.length);
      expect(page.totalCount).toBe(expected.length);
    }
    // 'different' exists and is indexed, but belongs to a group this reader is not in.
    for (const page of [await search(fixture, viewer, { query: 'publicdifferent' }), await typeahead(fixture, viewer, { query: 'publicdifferent' })]) {
      expect(page).toMatchObject({ results: [], totalCount: 0, groups: { [type]: 0 } });
    }
    for (const page of [await search(fixture, viewer, { query: 'publicsame' }), await typeahead(fixture, viewer, { query: 'publicsame' })]) {
      expect(page).toMatchObject({ totalCount: 1, groups: { [type]: 1 } });
      expect(page.results.map(row => row.id)).toEqual([fixture.ids.same]);
    }
  });

  it('admits a request under act-as only when both subjects may read it, and translates a hidden title', async () => {
    const fixture = await seed();
    const { tenant, table, ids, client, otherClient, internal } = fixture;
    const thirdClient = await createClient(trx, tenant, 'Lily Company');
    await table('service_request_submissions').where({ submission_id: ids.unattributed }).update({ client_id: thirdClient });
    await upsertSearchDoc(trx, (await getIndexer(type)!.loadOne(trx, tenant, ids.unattributed))!);
    const { role_id } = await table('user_roles').where({ user_id: internal.user_id }).first('role_id');
    const viaId = await createUser(trx, tenant);
    await table('user_roles').insert({ tenant, user_id: viaId, role_id });
    const via = await runWithTenant(tenant, () => User.getUserWithRoles(trx, viaId)) as IUserWithRoles;
    const restrict = async (user: IUserWithRoles, selectedClientIds: string[], redactedFields?: string[]) => {
      const actorUserId = internal.user_id;
      const bundle = await createAuthorizationBundle(trx, { tenant, name: `Pair ${randomUUID()}`, actorUserId });
      await upsertBundleRule(trx, {
        tenant, ...bundle, resourceType: type, action: 'read', templateKey: 'selected_clients', actorUserId,
        ...(redactedFields ? { constraintKey: 'hide_sensitive_fields' as const } : {}),
        config: { selectedClientIds, redactedFields },
      });
      await publishBundleRevision(trx, { tenant, ...bundle, actorUserId });
      await createBundleAssignment(trx, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: user.user_id, actorUserId });
    };
    await restrict(internal, [client, thirdClient]);
    await restrict(via, [client, otherClient], ['request_name']);

    const found = async (principal: unknown) => {
      const full = await search(fixture, principal as IUserWithRoles, { limit: 50 });
      const quick = await typeahead(fixture, principal as IUserWithRoles);
      expect(quick.totalCount).toBe(full.totalCount);
      expect(full.groups[type]).toBe(full.totalCount);
      return full.results.map(row => row.id).sort();
    };
    const own = companyRows.filter(key => key !== 'unattributed').map(key => ids[key]);
    expect(await found(internal)).toEqual([...own, ids.unattributed].sort());
    expect(await found(via)).toEqual([...own, ids.other].sort());
    const pair = { user: internal, viaPrincipalUserId: viaId };
    expect(await found(pair)).toEqual([...own].sort());

    const translated = await runWithTenant(tenant, () => runAppSearch(
      trx, tenant, pair, { ...searchInput, limit: 50 }, undefined, async () => 'Demande de service',
    ));
    expect(new Set(translated.results.map(row => row.title))).toEqual(new Set(['Demande de service']));
    const quick = await runWithTenant(tenant, () => runAppTypeahead(
      trx, tenant, pair, searchInput, undefined, async () => 'Demande de service',
    ));
    expect(new Set(quick.results.map(row => row.title))).toEqual(new Set(['Demande de service']));
    expect(JSON.stringify([translated, quick])).not.toContain('titletest');
  });

  it('keeps fallback verification on the projected match set', async () => {
    const fixture = await seed();
    await publishPolicy(fixture, viewer, 'selected_clients', ['request_name', 'submitted_payload.privateNote']);
    const verify = vi.fn(async (_db, _user, row) => row.id !== fixture.ids.direct);
    const restore = registerSearchVisibilityVerifier(type, verify);
    try {
      expect(await search(fixture, viewer, { query: 'titletestviewer' })).toMatchObject({ results: [], totalCount: 0, groups: { [type]: 0 } });
      expect(verify).not.toHaveBeenCalled();
      const page = await search(fixture, viewer, { limit: 1 });
      expect(page.results.map(row => row.id)).toEqual([fixture.ids.viewer]);
      expect(page.totalCount).toBe(3);
      expect(page.groups[type]).toBe(3);
      const next = await search(fixture, viewer, { cursor: page.nextCursor });
      expect(next.results.map(row => row.id)).toEqual([fixture.ids.indirect, fixture.ids.same]);
      expect((await typeahead(fixture)).results.map(row => row.id)).toEqual([fixture.ids.viewer, fixture.ids.indirect, fixture.ids.same]);
      expect(JSON.stringify(verify.mock.calls.map(call => call[2]))).not.toMatch(/titletest|privatetest/);
    } finally {
      restore();
    }
  });

  it('projects before matching, ranking, cursor paging, counts, snippets and typeahead', async () => {
    const fixture = await seed();
    const { tenant, table, ids, client, internal } = fixture;
    const ticketId = randomUUID();
    const boardId = await seedVisibleTicketBoard(fixture);
    await table('tickets').insert({
      tenant, ticket_id: ticketId, ticket_number: '3687', title: 'Execution result',
      client_id: client, board_id: boardId, contact_name_id: fixture.contactIds.viewer,
    });
    await table('service_request_submissions').where({ submission_id: ids.direct }).update({ created_ticket_id: ticketId });
    const unredactedStatuses = await listMyServiceRequestSubmissionsAction();
    expect(unredactedStatuses.map(row => row.execution_status)).toEqual(['failed', 'cancelled', 'pending', 'succeeded']);
    expect(unredactedStatuses[1]).toMatchObject({ created_ticket_id: ticketId, ticket_number: '3687' });
    const readTicketCells = async (submissionId: string) => {
      const pages = [await MyRequestsPage(), await ServiceRequestsPage({})];
      return pages.map(page => {
        const row = JSDOM.fragment(renderToStaticMarkup(page)).querySelector(`a[href$="/${submissionId}"]`)?.closest('tr');
        const headers = Array.from(row?.closest('table')?.querySelectorAll('th') ?? []);
        const ticketColumn = headers.findIndex(header => header.textContent?.trim() === 'Ticket');
        const ticketCell = row?.querySelectorAll('td')[ticketColumn];
        if (!ticketCell) throw new Error(`Ticket cell missing for submission ${submissionId}`);
        return ticketCell;
      });
    };
    for (const cell of await readTicketCells(ids.direct)) {
      expect(cell.querySelector('a')?.getAttribute('href')).toBe(`/client-portal/tickets/${ticketId}`);
    }
    for (const cell of await readTicketCells(ids.viewer)) expect(cell.textContent?.trim()).toBe('No ticket');
    expect((await listMyRecentServiceRequestsAction(2)).map(row => row.execution_status)).toEqual(['failed', 'cancelled']);
    const unrestrictedActivity = await getRecentActivity();
    expect(Array.isArray(unrestrictedActivity) && unrestrictedActivity.filter(row => row.type === 'service_request').map(row => row.status))
      .toEqual(['failed', 'cancelled', 'pending']);
    for (const [key, operation] of [['viewer', 'execution_failed'], ['direct', 'cancelled'], ['same', 'execution_succeeded'], ['indirect', null]] as const) {
      const detail = await getMyServiceRequestSubmissionDetailAction(ids[key]);
      expect(detail?.audit_events?.map(event => event.operation).sort()).toEqual([
        'service_request_submission_created',
        ...(operation ? [`service_request_submission_${operation}`] : []),
      ].sort());
      expect(detail?.audit_events?.find(event => event.operation === 'service_request_submission_created')?.actor_name).toEqual(expect.any(String));
    }
    const unrestricted = await search(fixture, viewer, { query: 'titletestviewer' });
    expect(unrestricted.results[0]).toMatchObject({ id: ids.viewer, title: fixture.names.viewer });
    for (const user of [viewer, internal]) {
      await publishPolicy(fixture, user, 'selected_clients', ['requestName', 'service_request_submissions.submittedPayload.privateNote', 'execution_status', 'contact_name']);
    }
    await table('service_request_submissions').where({ submission_id: ids.indirect }).update({
      request_name: `${fixture.names.indirect} ${'orchid '.repeat(80)}`,
      submitted_payload: { publicNote: 'orchid publicindirect', privateNote: `privatetestindirect ${'orchid '.repeat(80)}` },
    });
    await upsertSearchDoc(trx, (await getIndexer(type)!.loadOne(trx, tenant, ids.indirect))!);
    await table('app_search_index').where({ object_type: type, object_id: ids.viewer }).update({
      subtitle: 'titletestviewer', metadata: JSON.stringify({ identifier: 'hidden123', copiedAnswer: 'privatetestviewer' }),
    });
    const catalog = randomUUID();
    await upsertSearchDoc(trx, {
      tenant, objectType: 'service_catalog', objectId: catalog, title: 'orchid catalog', url: '/catalog',
      sourceUpdatedAt: new Date(), acl: { requiredPermission: 'service_catalog:read', clientScopeId: client },
    });
    for (const user of [viewer, internal]) {
      for (const query of ['titletestviewer', 'privatetestviewer', 'hidden123']) {
        const hidden = await search(fixture, user, { query });
        expect(hidden).toMatchObject({ totalCount: 0, groups: { [type]: 0 }, results: [] });
        expect(await typeahead(fixture, user, { query })).toMatchObject({ totalCount: 0, groups: { [type]: 0 }, results: [] });
      }
      const positive = await search(fixture, user, { query: 'publicviewer' });
      expect(positive.results).toEqual([expect.objectContaining({ id: ids.viewer, title: 'Service request', snippet: expect.stringContaining('<mark>publicviewer</mark>') })]);
      const expected = (user === viewer ? groupRows : companyRows).map(key => ids[key]);
      const first = await search(fixture, user, { limit: 2 });
      expect(first.results.map(row => row.id)).toEqual(expected.slice(0, 2));
      expect(first.totalCount).toBe(expected.length);
      expect(first.nextCursor).toEqual(expect.any(String));
      const continuation = await search(fixture, user, { limit: 5, cursor: first.nextCursor });
      expect(continuation.results.map(row => row.id)).toEqual(expected.slice(2));
      expect(continuation.totalCount).toBe(expected.length);
      expect(continuation.nextCursor).toBeUndefined();
      expect((await typeahead(fixture, user)).results.map(row => row.id)).toEqual(expected.slice(0, 5));
      await expectLiveIds(fixture, Object.values(ids), expected, user);
      const mixed = await search(fixture, user, { types: [type, 'service_catalog'] });
      // Service catalog definitions are internal records: the type policy withholds them from portal readers.
      const catalogIds = user === internal ? [catalog] : [];
      expect(mixed.results.map(row => row.id)).toEqual([...catalogIds, ...expected]);
      expect(mixed.totalCount).toBe(expected.length + catalogIds.length);
      expect(mixed.groups).toMatchObject({ [type]: expected.length, service_catalog: catalogIds.length });

      const page = await runWithTenant(tenant, async () => {
        const acl = await resolveSearchAclPrincipal(trx, user, await resolveClientAccess(trx, tenant, user));
        await prepareSearchVisibility(trx, acl, user, [type]);
        return runSearchPage({ knex: trx, tenant, query: 'publicviewer', allowedTypes: [type], limit: 10, acl });
      });
      expect(page.hits[0]).toMatchObject({ metadata: {}, parentId: undefined, subtitle: undefined });
      expect(JSON.stringify(page)).not.toMatch(/titletest|privatetest|hidden123/);
    }
    const hiddenList = await listMyServiceRequestSubmissionsAction();
    const hiddenRecent = await listMyRecentServiceRequestsAction(2);
    for (const cell of await readTicketCells(ids.direct)) expect(cell.textContent?.trim()).toBe('');
    for (const rows of [hiddenList, hiddenRecent]) {
      expect(rows.slice(0, 2).map(row => row.submission_id)).toEqual([ids.viewer, ids.direct]);
      for (const row of rows) {
        expect(row).not.toHaveProperty('execution_status');
        expect(row).not.toHaveProperty('created_ticket_id');
        expect(row).not.toHaveProperty('ticket_number');
      }
    }
    for (const key of ['viewer', 'direct'] as const) {
      const detail = await getMyServiceRequestSubmissionDetailAction(ids[key]);
      expect(detail).toBeTruthy();
      expect(detail).not.toHaveProperty('execution_status');
      expect(detail).not.toHaveProperty('created_ticket_id');
      expect(detail).not.toHaveProperty('ticket_number');
      expect(detail?.audit_events).toEqual([expect.objectContaining({ operation: 'service_request_submission_created', actor_name: null })]);
      expect(detail?.submitted_payload).toEqual({ publicNote: `orchid public${key}` });
    }
    const activity = await getRecentActivity();
    expect(Array.isArray(activity) && activity.filter(row => row.type === 'service_request').map(row => row.status))
      .toEqual([undefined, undefined, undefined]);
  });
});
