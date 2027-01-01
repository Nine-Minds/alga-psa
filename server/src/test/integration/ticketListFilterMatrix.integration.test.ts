import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { Temporal } from '@js-temporal/polyfill';

import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import type { PredicateGroup } from '@alga-psa/predicates';
import { TICKET_STATUS_FILTER_ALL, createTicketStatusNameFilterValue } from '@alga-psa/tickets/lib';
import { parseReturnFilters } from '@alga-psa/tickets/lib/ticketFilterUtils';
import { decodeTicketWhere, encodeTicketWhere } from '@alga-psa/tickets/lib/ticketWhereUrl';
import { openTicket, ticketReportHref } from '@alga-psa/shared/lib/ticketQuery/ticketPopulation';
import { contactGroupTicketsHref } from '../../../../packages/clients/src/lib/contactGroupTicketsHref';
import { TICKET_ASSIGNEE_ME, type TicketStat, type ITicketListFilters } from '@alga-psa/types';

/**
 * Table-driven proof for the ticket list filters, all of which compile through the predicate
 * compiler (packages/tickets/src/lib/ticketQuerySchema.ts). Every case names the exact tickets it
 * expects, in individual and bundled view, and asserts the page total.
 *
 * Fixture (one tenant, names are the ids used below):
 *   T1  openA      b1  Open    p1  catA          agent X, +resource Y  c1/k1(VIP)  tag urgent
 *   T2  closedA1   b1  Closed  p2  catA > catA1  team tm1 (Y member)   c2/k2       due -2d, awaiting_client
 *   T3  inactiveB  b2* Open    p1  catB          unassigned            c1/k3       due +3d, tag later
 *   T4  noBoard    -   Open    p2  -             agent Y               c2/-        due today 23:58, awaiting_internal, SLA breached
 *   M   master     b1  Open    p1  -             unassigned            c2/k2       SLA on track
 *   CH1 child of M b1  Open    p1  -             unassigned            c1/k1(VIP)  tag urgent
 *   CH2 child of M b1  Open    p1  -             unassigned            c2/k2       SLA paused
 *   T5  noClient   b1  Open    p1  -             unassigned            -/-         (no client, contact, category, due date or SLA)
 *   (contact group g1 of c1 is on T1, T3 and CH1; g2 of c2 is on T2)
 *   (b2 is an inactive board; c1 carries the client VIP tag; k1 the contact VIP tag)
 */

const authMocks = vi.hoisted(() => ({
  user: null as any,
  tenant: null as string | null,
  hasPermission: vi.fn(),
  scheduleJobAt: vi.fn(),
  cancelScheduledJob: vi.fn().mockResolvedValue(true),
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn().mockResolvedValue(undefined),
  publishWorkflowEvent: vi.fn().mockResolvedValue(undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (action: any) => (...args: any[]) =>
    action(authMocks.user, { tenant: authMocks.tenant }, ...args),
  hasPermission: (...args: any[]) => authMocks.hasPermission(...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: (...args: any[]) => authMocks.hasPermission(...args) }));
// The list read itself asks here: the background export runs it without the auth package.
vi.mock('@alga-psa/authorization/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/rbac')>()),
  hasPermission: (...args: any[]) => authMocks.hasPermission(...args),
}));
vi.mock('@alga-psa/formatting/avatarUtils', () => ({
  getClientLogoUrl: vi.fn().mockResolvedValue(null),
  getUserAvatarUrl: vi.fn().mockResolvedValue(null),
  getClientLogoUrlsBatch: vi.fn().mockResolvedValue(new Map()),
  getEntityImageUrlsBatch: vi.fn().mockResolvedValue(new Map()),
}));

const describeDb = await describeWithDb();

type OptimizedActions = typeof import('@alga-psa/tickets/actions/optimizedTicketActions');
let optimized: OptimizedActions;
let db: Knex;
/** True when beforeAll dropped tickets.client_id NOT NULL, so afterAll must put it back. */
let droppedClientIdNotNull = false;

const TICKET_NAMES = ['T1', 'T2', 'T3', 'T4', 'T5', 'M', 'CH1', 'CH2'] as const;
type TicketName = (typeof TICKET_NAMES)[number];

interface Fixture {
  tenantId: string;
  actorId: string;
  agentX: string;
  agentY: string;
  team: string;
  b1: string;
  b2: string;
  sOpen1: string;
  sClosed1: string;
  p2: string;
  catA: string;
  catA1: string;
  catB: string;
  c1: string;
  c2: string;
  k1: string;
  /** Contact groups of c1 and of c2. */
  g1: string;
  g2: string;
  /** Locations of c1: the warehouse K1 works at, and the head office K3 works at. */
  locWarehouse: string;
  locHeadOffice: string;
  vipContactTag: string;
  vipClientTag: string;
  urgentTag: string;
  ticketIds: Record<TicketName, string>;
}

let fx: Fixture;
let idToName: Map<string, TicketName>;
let foreign: { tenantId: string; vipContactTag: string; locationId: string; clientId: string };

const DAY = 24 * 3600 * 1000;
const DUE_FILTER_NOW = Temporal.Instant.from('2026-12-30T23:57:00Z');

async function insertTagDef(tenant: string, text: string, type: string): Promise<string> {
  const tagId = uuidv4();
  await db('tag_definitions').insert({ tenant, tag_id: tagId, tag_text: text, tagged_type: type });
  return tagId;
}

async function mapTag(tenant: string, tagId: string, taggedId: string, type: string): Promise<void> {
  await db('tag_mappings').insert({ tenant, tag_id: tagId, tagged_id: taggedId, tagged_type: type });
}

async function seedTenantBase(label: string) {
  const tenantId = uuidv4();
  const actorId = uuidv4();
  await db('tenants').insert({
    tenant: tenantId,
    client_name: `${label} ${tenantId.slice(0, 8)}`,
    email: `${label}-${tenantId.slice(0, 8)}@example.com`,
    product_code: 'psa',
  });
  const user = (id: string, name: string, type: 'internal' | 'client' = 'internal') => ({
    tenant: tenantId,
    user_id: id,
    username: `${name}-${id.slice(0, 8)}`,
    hashed_password: 'not-used',
    email: `${name}-${id.slice(0, 8)}@example.com`,
    first_name: name,
    last_name: label,
    user_type: type,
    is_inactive: false,
    timezone: 'UTC',
  });
  await db('users').insert(user(actorId, 'Actor'));
  return { tenantId, actorId, user };
}

async function seedFixture(): Promise<void> {
  const { tenantId, actorId, user } = await seedTenantBase('Matrix');
  const agentX = uuidv4();
  const agentY = uuidv4();
  await db('users').insert([user(agentX, 'AgentX'), user(agentY, 'AgentY')]);
  const team = uuidv4();
  await db('teams').insert({ tenant: tenantId, team_id: team, team_name: 'Team 1', manager_id: actorId });
  await db('team_members').insert({ tenant: tenantId, team_id: team, user_id: agentY, role: 'member' });

  const b1 = uuidv4();
  const b2 = uuidv4();
  await db('boards').insert([
    { tenant: tenantId, board_id: b1, board_name: 'Active Board', is_default: true, is_inactive: false },
    { tenant: tenantId, board_id: b2, board_name: 'Inactive Board', is_default: false, is_inactive: true },
  ]);
  const sOpen1 = uuidv4();
  const sClosed1 = uuidv4();
  const sOpen2 = uuidv4();
  const status = (id: string, board: string, name: string, closed: boolean, order: number) => ({
    tenant: tenantId, status_id: id, board_id: board, name, status_type: 'ticket',
    is_closed: closed, is_default: false, created_by: actorId, order_number: order,
  });
  await db('statuses').insert([
    status(sOpen1, b1, 'Open', false, 10),
    status(sClosed1, b1, 'Closed', true, 20),
    status(sOpen2, b2, 'Open', false, 10),
  ]);
  const p1 = uuidv4();
  const p2 = uuidv4();
  await db('priorities').insert([
    { tenant: tenantId, priority_id: p1, priority_name: 'High', created_by: actorId, order_number: 10 },
    { tenant: tenantId, priority_id: p2, priority_name: 'Low', created_by: actorId, order_number: 20 },
  ]);
  const catA = uuidv4();
  const catA1 = uuidv4();
  const catB = uuidv4();
  await db('categories').insert([
    { tenant: tenantId, category_id: catA, category_name: 'A', created_by: actorId, display_order: 1 },
    { tenant: tenantId, category_id: catA1, category_name: 'A1', parent_category: catA, created_by: actorId, display_order: 2 },
    { tenant: tenantId, category_id: catB, category_name: 'B', created_by: actorId, display_order: 3 },
  ]);
  const slaPolicy = uuidv4();
  await db('sla_policies').insert({ tenant: tenantId, sla_policy_id: slaPolicy, policy_name: 'Std' });

  const c1 = uuidv4();
  const c2 = uuidv4();
  await db('clients').insert([
    { tenant: tenantId, client_id: c1, client_name: 'Client One', is_inactive: false },
    { tenant: tenantId, client_id: c2, client_name: 'Client Two', is_inactive: false },
  ]);
  const k1 = uuidv4();
  const k2 = uuidv4();
  const k3 = uuidv4();
  const contact = (id: string, client: string, name: string) => ({
    tenant: tenantId, contact_name_id: id, client_id: client, full_name: name, email: `${id.slice(0, 8)}@example.com`,
  });
  await db('contacts').insert([contact(k1, c1, 'K1'), contact(k2, c2, 'K2'), contact(k3, c1, 'K3')]);

  const g1 = uuidv4();
  const g2 = uuidv4();
  await db('client_portal_visibility_groups').insert([
    { tenant: tenantId, group_id: g1, client_id: c1, name: 'Approvers', limits_portal_visibility: false },
    { tenant: tenantId, group_id: g2, client_id: c2, name: 'Billing contacts', limits_portal_visibility: false },
  ]);

  // Where people work: K1 at the warehouse, K3 at the head office, K2 nowhere in particular.
  const locWarehouse = uuidv4();
  const locHeadOffice = uuidv4();
  const location = (id: string, client: string, name: string, line1: string, isDefault: boolean) => ({
    tenant: tenantId, location_id: id, client_id: client, location_name: name,
    address_line1: line1, city: 'Testville', country_code: 'US', country_name: 'United States',
    is_default: isDefault, is_active: true,
  });
  await db('client_locations').insert([
    location(locWarehouse, c1, 'Warehouse', '1 Warehouse Way', true),
    location(locHeadOffice, c1, 'Head office', '2 Head Office Row', false),
  ]);
  await db('contact_locations').insert([
    { tenant: tenantId, contact_name_id: k1, location_id: locWarehouse, is_primary: true },
    { tenant: tenantId, contact_name_id: k3, location_id: locHeadOffice, is_primary: true },
  ]);

  const vipContactTag = await insertTagDef(tenantId, 'VIP', 'contact');
  const vipClientTag = await insertTagDef(tenantId, 'VIP', 'client');
  const urgentTag = await insertTagDef(tenantId, 'urgent', 'ticket');
  const laterTag = await insertTagDef(tenantId, 'later', 'ticket');
  const billingTag = await insertTagDef(tenantId, 'Billing', 'contact');
  await mapTag(tenantId, vipContactTag, k1, 'contact');
  await mapTag(tenantId, billingTag, k3, 'contact');
  await mapTag(tenantId, vipClientTag, c1, 'client');

  const now = Date.now();
  const dueNow = DUE_FILTER_NOW.epochMilliseconds;
  const startOfTodayUtc = new Date(new Date(dueNow).setUTCHours(0, 0, 0, 0)).getTime();
  const ids = Object.fromEntries(TICKET_NAMES.map((name) => [name, uuidv4()])) as Record<TicketName, string>;
  let seq = 0;
  const ticket = (name: TicketName, fields: Record<string, unknown>) => {
    seq += 1;
    return {
      tenant: tenantId,
      ticket_id: ids[name],
      ticket_number: `MX-${name}-${seq}`,
      title: `Ticket ${name}`,
      priority_id: p1,
      entered_by: actorId,
      entered_at: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)),
      ...fields,
    };
  };
  await db('tickets').insert([
    ticket('M', {
      board_id: b1, status_id: sOpen1, client_id: c2, contact_name_id: k2,
      sla_policy_id: slaPolicy,
      sla_response_due_at: new Date(now + DAY), sla_resolution_due_at: new Date(now + 2 * DAY),
    }),
  ]);
  await db('tickets').insert([
    ticket('T1', { board_id: b1, status_id: sOpen1, category_id: catA, assigned_to: agentX, client_id: c1, contact_name_id: k1, contact_group_id: g1, location_id: locWarehouse }),
    ticket('T2', {
      board_id: b1, status_id: sClosed1, priority_id: p2, category_id: catA, subcategory_id: catA1,
      assigned_team_id: team, client_id: c2, contact_name_id: k2, contact_group_id: g2,
      due_date: new Date(dueNow - 2 * DAY), response_state: 'awaiting_client',
    }),
    ticket('T3', {
      board_id: b2, status_id: sOpen2, category_id: catB, client_id: c1, contact_name_id: k3, contact_group_id: g1,
      location_id: locHeadOffice,
      due_date: new Date(dueNow + 3 * DAY),
    }),
    ticket('T4', {
      board_id: null, status_id: sOpen1, priority_id: p2, assigned_to: agentY, client_id: c2, contact_name_id: null,
      due_date: new Date(startOfTodayUtc + (23 * 60 + 58) * 60 * 1000), response_state: 'awaiting_internal',
      sla_policy_id: slaPolicy, sla_response_due_at: new Date(now - DAY),
    }),
    ticket('T5', { board_id: b1, status_id: sOpen1, client_id: null, contact_name_id: null }),
    ticket('CH1', { board_id: b1, status_id: sOpen1, client_id: c1, contact_name_id: k1, contact_group_id: g1, master_ticket_id: ids.M }),
    ticket('CH2', {
      board_id: b1, status_id: sOpen1, client_id: c2, contact_name_id: k2, master_ticket_id: ids.M,
      sla_policy_id: slaPolicy, sla_paused_at: new Date(now - 3600 * 1000),
    }),
  ]);
  await mapTag(tenantId, urgentTag, ids.T1, 'ticket');
  await mapTag(tenantId, urgentTag, ids.CH1, 'ticket');
  await mapTag(tenantId, laterTag, ids.T3, 'ticket');
  await db('ticket_resources').insert({
    tenant: tenantId, ticket_id: ids.T1, assigned_to: agentX, additional_user_id: agentY, role: 'support',
  });

  fx = {
    tenantId, actorId, agentX, agentY, team, b1, b2, sOpen1, sClosed1, p2, catA, catA1, catB,
    c1, c2, k1, g1, g2, locWarehouse, locHeadOffice, vipContactTag, vipClientTag, urgentTag, ticketIds: ids,
  };
  idToName = new Map(TICKET_NAMES.map((name) => [ids[name], name]));

  // A second tenant with its own VIP contact tag on a ticket; its ids must never match here.
  const other = await seedTenantBase('Foreign');
  const foreignClient = uuidv4();
  const foreignContact = uuidv4();
  const foreignBoard = uuidv4();
  const foreignStatus = uuidv4();
  const foreignPriority = uuidv4();
  await db('clients').insert({ tenant: other.tenantId, client_id: foreignClient, client_name: 'F', is_inactive: false });
  await db('contacts').insert({
    tenant: other.tenantId, contact_name_id: foreignContact, client_id: foreignClient, full_name: 'F', email: 'f@example.com',
  });
  await db('boards').insert({ tenant: other.tenantId, board_id: foreignBoard, board_name: 'FB', is_default: true, is_inactive: false });
  await db('statuses').insert({
    tenant: other.tenantId, status_id: foreignStatus, board_id: foreignBoard, name: 'Open', status_type: 'ticket',
    is_closed: false, is_default: true, created_by: other.actorId, order_number: 10,
  });
  await db('priorities').insert({
    tenant: other.tenantId, priority_id: foreignPriority, priority_name: 'High', created_by: other.actorId, order_number: 10,
  });
  const foreignTicket = uuidv4();
  await db('tickets').insert({
    tenant: other.tenantId, ticket_id: foreignTicket, ticket_number: 'MX-F-1', title: 'Foreign',
    client_id: foreignClient, contact_name_id: foreignContact, board_id: foreignBoard,
    status_id: foreignStatus, priority_id: foreignPriority, entered_by: other.actorId,
  });
  const foreignVip = await insertTagDef(other.tenantId, 'VIP', 'contact');
  await mapTag(other.tenantId, foreignVip, foreignContact, 'contact');
  const foreignLocation = uuidv4();
  await db('client_locations').insert({
    tenant: other.tenantId, location_id: foreignLocation, client_id: foreignClient,
    location_name: 'Warehouse', address_line1: '1 Warehouse Way', city: 'Testville',
    country_code: 'US', country_name: 'United States', is_default: true, is_active: true,
  });
  await db('contact_locations').insert({
    tenant: other.tenantId, contact_name_id: foreignContact, location_id: foreignLocation, is_primary: true,
  });
  foreign = { tenantId: other.tenantId, vipContactTag: foreignVip, locationId: foreignLocation, clientId: foreignClient };
}

const base: ITicketListFilters = {
  boardFilterState: 'all',
  statusId: TICKET_STATUS_FILTER_ALL,
  showOpenOnly: false,
};

function allowAll() {
  authMocks.hasPermission.mockImplementation(async () => true);
}

async function list(filters: ITicketListFilters, page = 1, pageSize = 50) {
  const result = await optimized.getTicketsForList(filters, page, pageSize);
  if (!('tickets' in (result as any))) {
    throw new Error(`ticket list returned an error: ${JSON.stringify(result)}`);
  }
  return result as { tickets: Array<{ ticket_id: string }>; totalCount: number };
}

async function names(filters: ITicketListFilters): Promise<{ names: TicketName[]; total: number }> {
  const result = await list(filters);
  return {
    names: result.tickets.map((row) => (idToName.get(row.ticket_id) ?? `UNKNOWN:${row.ticket_id}`) as TicketName).sort(),
    total: result.totalCount,
  };
}

interface MatrixCase {
  id: string;
  filters: (f: Fixture) => Partial<ITicketListFilters>;
  /** Expected tickets in the individual view. */
  individual: TicketName[];
  /** Expected tickets in the bundled view (children hidden; masters roll up through children). */
  bundled: TicketName[];
}

const EVERY: TicketName[] = ['CH1', 'CH2', 'M', 'T1', 'T2', 'T3', 'T4', 'T5'];
const TOP: TicketName[] = ['M', 'T1', 'T2', 'T3', 'T4', 'T5'];

const CASES: MatrixCase[] = [
  { id: 'baseline', filters: () => ({}), individual: EVERY, bundled: TOP },

  // Boards
  { id: 'board-include-b1', filters: (f) => ({ boardIds: [f.b1] }), individual: ['CH1', 'CH2', 'M', 'T1', 'T2', 'T5'], bundled: ['M', 'T1', 'T2', 'T5'] },
  { id: 'board-include-legacy-single', filters: (f) => ({ boardId: f.b2 }), individual: ['T3'], bundled: ['T3'] },
  { id: 'board-include-no-board', filters: () => ({ boardIds: ['no-board'] }), individual: ['T4'], bundled: ['T4'] },
  { id: 'board-include-b1-and-no-board', filters: (f) => ({ boardIds: [f.b1, 'no-board'] }), individual: ['CH1', 'CH2', 'M', 'T1', 'T2', 'T4', 'T5'], bundled: ['M', 'T1', 'T2', 'T4', 'T5'] },
  { id: 'board-include-inactive-explicit-beats-state', filters: (f) => ({ boardIds: [f.b2], boardFilterState: 'active' }), individual: ['T3'], bundled: ['T3'] },
  { id: 'board-exclude-b1', filters: (f) => ({ excludeBoardIds: [f.b1] }), individual: ['T3', 'T4'], bundled: ['T3', 'T4'] },
  { id: 'board-exclude-no-board', filters: () => ({ excludeBoardIds: ['no-board'] }), individual: ['CH1', 'CH2', 'M', 'T1', 'T2', 'T3', 'T5'], bundled: ['M', 'T1', 'T2', 'T3', 'T5'] },
  { id: 'board-state-active', filters: () => ({ boardFilterState: 'active' }), individual: ['CH1', 'CH2', 'M', 'T1', 'T2', 'T5'], bundled: ['M', 'T1', 'T2', 'T5'] },
  { id: 'board-state-inactive', filters: () => ({ boardFilterState: 'inactive' }), individual: ['T3'], bundled: ['T3'] },

  // Status
  { id: 'status-open-only', filters: () => ({ statusId: undefined, showOpenOnly: true }), individual: ['CH1', 'CH2', 'M', 'T1', 'T3', 'T4', 'T5'], bundled: ['M', 'T1', 'T3', 'T4', 'T5'] },
  { id: 'status-by-name-spans-boards', filters: () => ({ statusId: createTicketStatusNameFilterValue('Open') }), individual: ['CH1', 'CH2', 'M', 'T1', 'T3', 'T4', 'T5'], bundled: ['M', 'T1', 'T3', 'T4', 'T5'] },
  { id: 'status-by-id', filters: (f) => ({ statusId: f.sClosed1 }), individual: ['T2'], bundled: ['T2'] },

  // Priority
  { id: 'priority-by-id', filters: (f) => ({ priorityId: f.p2 }), individual: ['T2', 'T4'], bundled: ['T2', 'T4'] },

  // Category
  { id: 'category-parent-matches-subcategorized', filters: (f) => ({ categoryIds: [f.catA] }), individual: ['T1', 'T2'], bundled: ['T1', 'T2'] },
  { id: 'category-subcategory', filters: (f) => ({ categoryIds: [f.catA1] }), individual: ['T2'], bundled: ['T2'] },
  { id: 'category-legacy-single', filters: (f) => ({ categoryId: f.catB }), individual: ['T3'], bundled: ['T3'] },
  { id: 'category-none', filters: () => ({ categoryIds: ['no-category'] }), individual: ['CH1', 'CH2', 'M', 'T4', 'T5'], bundled: ['M', 'T4', 'T5'] },
  { id: 'category-b-or-none', filters: (f) => ({ categoryIds: [f.catB, 'no-category'] }), individual: ['CH1', 'CH2', 'M', 'T3', 'T4', 'T5'], bundled: ['M', 'T3', 'T4', 'T5'] },
  { id: 'category-exclude-parent-keeps-uncategorized', filters: (f) => ({ excludeCategoryIds: [f.catA] }), individual: ['CH1', 'CH2', 'M', 'T3', 'T4', 'T5'], bundled: ['M', 'T3', 'T4', 'T5'] },
  { id: 'category-exclude-subcategory', filters: (f) => ({ excludeCategoryIds: [f.catA1] }), individual: ['CH1', 'CH2', 'M', 'T1', 'T3', 'T4', 'T5'], bundled: ['M', 'T1', 'T3', 'T4', 'T5'] },
  { id: 'category-exclude-none', filters: () => ({ excludeCategoryIds: ['no-category'] }), individual: ['T1', 'T2', 'T3'], bundled: ['T1', 'T2', 'T3'] },

  // Assignment
  { id: 'assignee-user', filters: (f) => ({ assignedToIds: [f.agentX] }), individual: ['T1'], bundled: ['T1'] },
  { id: 'assignee-team', filters: (f) => ({ assignedTeamIds: [f.team] }), individual: ['T2'], bundled: ['T2'] },
  { id: 'assignee-unassigned-means-no-assigned-to', filters: () => ({ includeUnassigned: true }), individual: ['CH1', 'CH2', 'M', 'T2', 'T3', 'T5'], bundled: ['M', 'T2', 'T3', 'T5'] },
  { id: 'assignee-user-or-unassigned', filters: (f) => ({ assignedToIds: [f.agentX], includeUnassigned: true }), individual: ['CH1', 'CH2', 'M', 'T1', 'T2', 'T3', 'T5'], bundled: ['M', 'T1', 'T2', 'T3', 'T5'] },
  { id: 'assignee-user-or-team', filters: (f) => ({ assignedToIds: [f.agentX], assignedTeamIds: [f.team] }), individual: ['T1', 'T2'], bundled: ['T1', 'T2'] },

  // Due date (the actor's time zone is UTC)
  { id: 'due-overdue', filters: () => ({ dueDateFilter: 'overdue' }), individual: ['T2'], bundled: ['T2'] },
  { id: 'due-upcoming-7d', filters: () => ({ dueDateFilter: 'upcoming' }), individual: ['T3', 'T4'], bundled: ['T3', 'T4'] },
  { id: 'due-today', filters: () => ({ dueDateFilter: 'today' }), individual: ['T4'], bundled: ['T4'] },
  { id: 'due-none', filters: () => ({ dueDateFilter: 'no_due_date' }), individual: ['CH1', 'CH2', 'M', 'T1', 'T5'], bundled: ['M', 'T1', 'T5'] },
  { id: 'due-before', filters: () => ({ dueDateFilter: 'before', dueDateTo: DUE_FILTER_NOW.toString() }), individual: ['T2'], bundled: ['T2'] },
  { id: 'due-after', filters: () => ({ dueDateFilter: 'after', dueDateFrom: DUE_FILTER_NOW.toString() }), individual: ['T3', 'T4'], bundled: ['T3', 'T4'] },
  { id: 'due-custom-range', filters: () => ({ dueDateFilter: 'custom', dueDateFrom: DUE_FILTER_NOW.subtract({ hours: 72 }).toString(), dueDateTo: DUE_FILTER_NOW.toString() }), individual: ['T2'], bundled: ['T2'] },

  // Response state
  { id: 'response-awaiting-client', filters: () => ({ responseState: 'awaiting_client' }), individual: ['T2'], bundled: ['T2'] },
  { id: 'response-awaiting-internal', filters: () => ({ responseState: 'awaiting_internal' }), individual: ['T4'], bundled: ['T4'] },
  { id: 'response-none-means-null', filters: () => ({ responseState: 'none' }), individual: ['CH1', 'CH2', 'M', 'T1', 'T3', 'T5'], bundled: ['M', 'T1', 'T3', 'T5'] },

  // SLA (a bundled master matches on its own SLA only)
  { id: 'sla-has', filters: () => ({ slaStatusFilter: 'has_sla' }), individual: ['CH2', 'M', 'T4'], bundled: ['M', 'T4'] },
  { id: 'sla-none', filters: () => ({ slaStatusFilter: 'no_sla' }), individual: ['CH1', 'T1', 'T2', 'T3', 'T5'], bundled: ['T1', 'T2', 'T3', 'T5'] },
  { id: 'sla-breached', filters: () => ({ slaStatusFilter: 'breached' }), individual: ['T4'], bundled: ['T4'] },
  { id: 'sla-on-track', filters: () => ({ slaStatusFilter: 'on_track' }), individual: ['M'], bundled: ['M'] },
  { id: 'sla-paused', filters: () => ({ slaStatusFilter: 'paused' }), individual: ['CH2'], bundled: [] },

  // Client, contact and ticket tags roll up to a bundle master through its children
  { id: 'client-id', filters: (f) => ({ clientId: f.c1 }), individual: ['CH1', 'T1', 'T3'], bundled: ['M', 'T1', 'T3'] },
  // Client include / exclude as a `where` row. A ticket with no client (T5) never matches "any of"
  // and always matches "none of"; in the bundled view "none of c1" hides M because its child CH1 is c1.
  { id: 'client-where-any-of-c1', filters: (f) => ({ where: { join: 'and', clauses: [{ path: 'client.id', operator: 'in', value: [f.c1] }] } }), individual: ['CH1', 'T1', 'T3'], bundled: ['M', 'T1', 'T3'] },
  { id: 'client-where-any-of-c2', filters: (f) => ({ where: { join: 'and', clauses: [{ path: 'client.id', operator: 'in', value: [f.c2] }] } }), individual: ['CH2', 'M', 'T2', 'T4'], bundled: ['M', 'T2', 'T4'] },
  { id: 'client-where-any-of-c1-c2-excludes-no-client', filters: (f) => ({ where: { join: 'and', clauses: [{ path: 'client.id', operator: 'in', value: [f.c1, f.c2] }] } }), individual: ['CH1', 'CH2', 'M', 'T1', 'T2', 'T3', 'T4'], bundled: ['M', 'T1', 'T2', 'T3', 'T4'] },
  { id: 'client-where-none-of-c1-keeps-no-client-and-hides-bundle', filters: (f) => ({ where: { join: 'and', clauses: [{ path: 'client.id', operator: 'not_in', value: [f.c1] }] } }), individual: ['CH2', 'M', 'T2', 'T4', 'T5'], bundled: ['T2', 'T4', 'T5'] },
  { id: 'client-where-none-of-c1-c2-leaves-only-no-client', filters: (f) => ({ where: { join: 'and', clauses: [{ path: 'client.id', operator: 'not_in', value: [f.c1, f.c2] }] } }), individual: ['T5'], bundled: ['T5'] },
  { id: 'client-where-other-tenant-client-matches-nothing', filters: () => ({ where: { join: 'and', clauses: [{ path: 'client.id', operator: 'in', value: [foreign.clientId] }] } }), individual: [], bundled: [] },
  { id: 'client-where-none-of-other-tenant-client-keeps-everything', filters: () => ({ where: { join: 'and', clauses: [{ path: 'client.id', operator: 'not_in', value: [foreign.clientId] }] } }), individual: EVERY, bundled: TOP },
  // Legacy clientId still compiles for server callers, and an explicit row wins over it.
  { id: 'client-legacy-id-with-where-row-row-wins', filters: (f) => ({ clientId: f.c1, where: { join: 'and', clauses: [{ path: 'client.id', operator: 'in', value: [f.c2] }] } }), individual: ['CH2', 'M', 'T2', 'T4'], bundled: ['M', 'T2', 'T4'] },
  { id: 'client-legacy-id-with-not-in-row-row-wins', filters: (f) => ({ clientId: f.c1, where: { join: 'and', clauses: [{ path: 'client.id', operator: 'not_in', value: [f.c1] }] } }), individual: ['CH2', 'M', 'T2', 'T4', 'T5'], bundled: ['T2', 'T4', 'T5'] },
  { id: 'contact-id', filters: (f) => ({ contactId: f.k1 }), individual: ['CH1', 'T1'], bundled: ['M', 'T1'] },
  { id: 'ticket-tags-legacy-text', filters: () => ({ tags: ['urgent'] }), individual: ['CH1', 'T1'], bundled: ['M', 'T1'] },
  { id: 'ticket-tags-where-empty-in-matches-nothing', filters: () => ({ where: { join: 'and', clauses: [{ path: 'tags', operator: 'in', value: [] }] } }), individual: [], bundled: [] },
  { id: 'ticket-tags-legacy-unknown-text', filters: () => ({ tags: ['no-such-tag'] }), individual: [], bundled: [] },

  // New predicate dimensions
  { id: 'contact-tags-any-of-vip', filters: (f) => ({ where: { join: 'and', clauses: [{ path: 'contact.tags', operator: 'in', value: [f.vipContactTag] }] } }), individual: ['CH1', 'T1'], bundled: ['M', 'T1'] },
  { id: 'contact-tags-none-of-vip-keeps-no-contact', filters: (f) => ({ where: { join: 'and', clauses: [{ path: 'contact.tags', operator: 'not_in', value: [f.vipContactTag] }] } }), individual: ['CH2', 'M', 'T2', 'T3', 'T4', 'T5'], bundled: ['T2', 'T3', 'T4', 'T5'] },
  { id: 'contact-tags-none', filters: () => ({ where: { join: 'and', clauses: [{ path: 'contact.tags', operator: 'is_empty' }] } }), individual: ['CH2', 'M', 'T2', 'T4', 'T5'], bundled: ['T2', 'T4', 'T5'] },
  { id: 'client-tags-any-of-vip', filters: (f) => ({ where: { join: 'and', clauses: [{ path: 'client.tags', operator: 'in', value: [f.vipClientTag] }] } }), individual: ['CH1', 'T1', 'T3'], bundled: ['M', 'T1', 'T3'] },
  { id: 'client-tags-none-of-vip', filters: (f) => ({ where: { join: 'and', clauses: [{ path: 'client.tags', operator: 'not_in', value: [f.vipClientTag] }] } }), individual: ['CH2', 'M', 'T2', 'T4', 'T5'], bundled: ['T2', 'T4', 'T5'] },
  { id: 'where-combines-with-legacy-keys', filters: (f) => ({ boardIds: [f.b1], where: { join: 'and', clauses: [{ path: 'contact.tags', operator: 'in', value: [f.vipContactTag] }] } }), individual: ['CH1', 'T1'], bundled: ['M', 'T1'] },
  { id: 'where-two-clauses-and', filters: (f) => ({ where: { join: 'and', clauses: [{ path: 'contact.tags', operator: 'in', value: [f.vipContactTag] }, { path: 'client.tags', operator: 'not_in', value: [f.vipClientTag] }] } }), individual: [], bundled: [] },
  { id: 'where-ticket-tags-by-definition-id', filters: (f) => ({ where: { join: 'and', clauses: [{ path: 'tags', operator: 'in', value: [f.urgentTag] }] } }), individual: ['CH1', 'T1'], bundled: ['M', 'T1'] },
  { id: 'where-other-tenant-tag-id-matches-nothing', filters: () => ({ where: { join: 'and', clauses: [{ path: 'contact.tags', operator: 'in', value: [foreign.vipContactTag] }] } }), individual: [], bundled: [] },

  // Location of the ticket: a clause on the ticket's own column, so a bundle master never matches
  // through a child (SEMANTICS.md, "self or any child").
  { id: 'location-in-warehouse', filters: (f) => ({ where: { join: 'and', clauses: [{ path: 'location_id', operator: 'in', value: [f.locWarehouse] }] } }), individual: ['T1'], bundled: ['T1'] },
  { id: 'location-in-both-c1-locations', filters: (f) => ({ where: { join: 'and', clauses: [{ path: 'location_id', operator: 'in', value: [f.locWarehouse, f.locHeadOffice] }] } }), individual: ['T1', 'T3'], bundled: ['T1', 'T3'] },
  { id: 'location-is-empty', filters: () => ({ where: { join: 'and', clauses: [{ path: 'location_id', operator: 'is_empty' }] } }), individual: ['CH1', 'CH2', 'M', 'T2', 'T4', 'T5'], bundled: ['M', 'T2', 'T4', 'T5'] },
  // not_in is exactly NOT in, so a ticket with no location is included.
  { id: 'location-not-in-warehouse-keeps-no-location', filters: (f) => ({ where: { join: 'and', clauses: [{ path: 'location_id', operator: 'not_in', value: [f.locWarehouse] }] } }), individual: ['CH1', 'CH2', 'M', 'T2', 'T3', 'T4', 'T5'], bundled: ['M', 'T2', 'T3', 'T4', 'T5'] },

  // Contact group of the ticket: the ticket's own column too, so no roll-up from a child either.
  { id: 'contact-group-in-g1', filters: (f) => ({ where: { join: 'and', clauses: [{ path: 'contact_group_id', operator: 'in', value: [f.g1] }] } }), individual: ['CH1', 'T1', 'T3'], bundled: ['T1', 'T3'] },
  { id: 'contact-group-in-both', filters: (f) => ({ where: { join: 'and', clauses: [{ path: 'contact_group_id', operator: 'in', value: [f.g1, f.g2] }] } }), individual: ['CH1', 'T1', 'T2', 'T3'], bundled: ['T1', 'T2', 'T3'] },
  { id: 'contact-group-is-empty', filters: () => ({ where: { join: 'and', clauses: [{ path: 'contact_group_id', operator: 'is_empty' }] } }), individual: ['CH2', 'M', 'T4', 'T5'], bundled: ['M', 'T4', 'T5'] },
  { id: 'contact-group-not-in-g1-keeps-no-group', filters: (f) => ({ where: { join: 'and', clauses: [{ path: 'contact_group_id', operator: 'not_in', value: [f.g1] }] } }), individual: ['CH2', 'M', 'T2', 'T4', 'T5'], bundled: ['M', 'T2', 'T4', 'T5'] },

  // Where the requester works: a set two hops out, which does roll up to a bundle master
  { id: 'contact-locations-any-of-warehouse', filters: (f) => ({ where: { join: 'and', clauses: [{ path: 'contact.locations', operator: 'in', value: [f.locWarehouse] }] } }), individual: ['CH1', 'T1'], bundled: ['M', 'T1'] },
  { id: 'contact-locations-none-of-warehouse-keeps-no-contact', filters: (f) => ({ where: { join: 'and', clauses: [{ path: 'contact.locations', operator: 'not_in', value: [f.locWarehouse] }] } }), individual: ['CH2', 'M', 'T2', 'T3', 'T4', 'T5'], bundled: ['T2', 'T3', 'T4', 'T5'] },
  { id: 'contact-locations-none', filters: () => ({ where: { join: 'and', clauses: [{ path: 'contact.locations', operator: 'is_empty' }] } }), individual: ['CH2', 'M', 'T2', 'T4', 'T5'], bundled: ['T2', 'T4', 'T5'] },
  // Live-change focus: `ticket_id in [...]` is a plain column clause of the list query.
  { id: 'ticket-id-in-two', filters: (f) => ({ where: { join: 'and', clauses: [{ path: 'ticket_id', operator: 'in', value: [f.ticketIds.T1, f.ticketIds.T4] }] } }), individual: ['T1', 'T4'], bundled: ['T1', 'T4'] },
  { id: 'ticket-id-in-closed-and-inactive-board-tickets', filters: (f) => ({ where: { join: 'and', clauses: [{ path: 'ticket_id', operator: 'in', value: [f.ticketIds.T2, f.ticketIds.T3] }] } }), individual: ['T2', 'T3'], bundled: ['T2', 'T3'] },
  { id: 'ticket-id-in-unknown-id-matches-nothing', filters: () => ({ where: { join: 'and', clauses: [{ path: 'ticket_id', operator: 'in', value: [uuidv4()] }] } }), individual: [], bundled: [] },
  { id: 'ticket-id-in-narrowed-by-another-clause', filters: (f) => ({ where: { join: 'and', clauses: [{ path: 'ticket_id', operator: 'in', value: [f.ticketIds.T1, f.ticketIds.T2] }, { path: 'status_closed', operator: 'equals', value: true }] } }), individual: ['T2'], bundled: ['T2'] },
  { id: 'contact-locations-other-tenant-location-matches-nothing', filters: () => ({ where: { join: 'and', clauses: [{ path: 'contact.locations', operator: 'in', value: [foreign.locationId] }] } }), individual: [], bundled: [] },
];

describeDb('ticket list filter matrix (DB-backed, compiled predicates)', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection({ runSeeds: false });
    // A freshly migrated schema enforces tickets.client_id NOT NULL (the cleanup migration sets it
    // only where no row is NULL), but databases that carry client-less tickets exist and the client
    // filter must keep them under "None of". The disposable test database drops the constraint so
    // the T5 fixture (no client) can be seeded. Only a constraint this suite removed is restored
    // in afterAll.
    const clientIdColumn = await db('information_schema.columns')
      .where({ table_schema: 'public', table_name: 'tickets', column_name: 'client_id' })
      .first('is_nullable');
    if (clientIdColumn?.is_nullable === 'NO') {
      await db.raw('ALTER TABLE tickets ALTER COLUMN client_id DROP NOT NULL');
      droppedClientIdNotNull = true;
    }
    optimized = await import('@alga-psa/tickets/actions/optimizedTicketActions');
    await seedFixture();
    allowAll();
    authMocks.tenant = fx.tenantId;
    authMocks.user = { user_id: fx.actorId, user_type: 'internal', tenant: fx.tenantId };
  }, 300000);

  afterAll(async () => {
    if (droppedClientIdNotNull) {
      // The client-less fixture ticket (T5) is the only row that blocks restoring the constraint.
      // Nothing else references it, so deleting it by id is enough.
      if (fx?.ticketIds?.T5) {
        await db('tickets').where({ tenant: fx.tenantId, ticket_id: fx.ticketIds.T5 }).del();
      }
      await db.raw('ALTER TABLE tickets ALTER COLUMN client_id SET NOT NULL');
    }
    await db?.destroy().catch(() => undefined);
  }, 60000);

  describe.each(['individual', 'bundled'] as const)('%s view', (view) => {
    it.each(CASES.map((c) => [c.id, c] as const))('%s', async (_id, testCase) => {
      const expected = [...(view === 'bundled' ? testCase.bundled : testCase.individual)].sort();
      const filters = { ...base, ...testCase.filters(fx), bundleView: view } as ITicketListFilters;
      // Align due-date queries with their fixtures while leaving the SLA clock live.
      const clock = filters.dueDateFilter && vi.spyOn(Temporal.Now, 'instant').mockReturnValue(DUE_FILTER_NOW);
      const result = await names(filters).finally(() => { if (clock) clock.mockRestore(); });
      expect(result.names).toEqual(expected);
      expect(result.total).toBe(expected.length);
    });

    it('moves a ticket due just before UTC midnight from today to overdue', async () => {
      const clock = vi.spyOn(Temporal.Now, 'instant').mockReturnValue(DUE_FILTER_NOW);
      try {
        expect(await names({ ...base, bundleView: view, dueDateFilter: 'today' })).toEqual({ names: ['T4'], total: 1 });
        clock.mockReturnValue(Temporal.Instant.from('2026-12-31T00:01:00Z'));
        expect(await names({ ...base, bundleView: view, dueDateFilter: 'today' })).toEqual({ names: [], total: 0 });
        expect(await names({ ...base, bundleView: view, dueDateFilter: 'overdue' })).toEqual({ names: ['T2', 'T4'], total: 2 });
      } finally {
        clock.mockRestore();
      }
    });
  });

  // The projects package still calls ticketActions.getTicketsForList; its tag branch resolves text to
  // definition ids and compiles `tags in` (rootAlias 't'), so it must agree with the matrix above.
  describe('ticketActions.getTicketsForList tag filter', () => {
    async function legacyNames(tags: string[]): Promise<TicketName[]> {
      const legacy = await import('@alga-psa/tickets/actions/ticketActions');
      const result = await legacy.getTicketsForList({ ...base, tags } as ITicketListFilters);
      if (!Array.isArray(result)) throw new Error(`legacy list returned an error: ${JSON.stringify(result)}`);
      return result.map((row) => (idToName.get(row.ticket_id) ?? `UNKNOWN:${row.ticket_id}`) as TicketName).sort();
    }

    it('a known tag text returns only the tickets carrying that tag', async () => {
      expect(await legacyNames(['urgent'])).toEqual(['CH1', 'T1']);
    });

    it('an unknown tag text returns no tickets', async () => {
      expect(await legacyNames(['no-such-tag'])).toEqual([]);
    });

    it('known plus unknown text returns the known tag tickets', async () => {
      expect(await legacyNames(['urgent', 'no-such-tag'])).toEqual(['CH1', 'T1']);
    });
  });

  it('the link on a client’s Contact groups tab lists exactly the tickets carrying the group', async () => {
    const url = new URL(contactGroupTicketsHref(fx.g1), 'https://alga.example');
    const where: PredicateGroup = { join: 'and', clauses: [{ path: 'contact_group_id', operator: 'in', value: [fx.g1] }] };
    expect(url.searchParams.get('where')).toBe(encodeTicketWhere(where));

    // Closed tickets, an inactive board and a bundled child are all outside the default list.
    const filters = parseReturnFilters(url.search.slice(1));
    expect((await names(filters)).names).toEqual(['CH1', 'T1', 'T3']);
    await db('tickets').where({ tenant: fx.tenantId, ticket_id: fx.ticketIds.T2 }).update({ contact_group_id: fx.g1 });
    try {
      expect((await names(filters)).names).toEqual(['CH1', 'T1', 'T2', 'T3']);
    } finally {
      await db('tickets').where({ tenant: fx.tenantId, ticket_id: fx.ticketIds.T2 }).update({ contact_group_id: fx.g2 });
    }
  });

  it('applies the contact group filter on top of a report link, its quick stat counts and a selected stat', async () => {
    const url = new URL(ticketReportHref('client', [openTicket, { path: 'board_id', operator: 'equals', value: fx.b1 }]), 'https://alga.example');
    url.searchParams.set('where', encodeTicketWhere({ join: 'and', clauses: [{ path: 'contact_group_id', operator: 'in', value: [fx.g1] }] })!);
    const filters = parseReturnFilters(url.searchParams.toString());

    expect(await names(filters)).toEqual({ names: ['CH1', 'T1'], total: 2 });
    const result = await optimized.getTicketsForList(filters, 1, 30, true);
    if (!('tickets' in result)) throw new Error(JSON.stringify(result));
    expect(result.stats?.counts).toMatchObject({ open: 2, unassigned: 1 });
    expect(await names({ ...filters, quickStat: { key: 'unassigned', asOf: result.stats!.asOf } }))
      .toEqual({ names: ['CH1'], total: 1 });
  });

  it('sorts by the Contact group column in both directions', async () => {
    const where: PredicateGroup = { join: 'and', clauses: [{ path: 'contact_group_id', operator: 'is_not_empty' }] };
    const positionOfT2 = async (sortDirection: 'asc' | 'desc') => {
      const { tickets } = await list({ ...base, bundleView: 'individual', where, sortBy: 'contact_group_name', sortDirection });
      return tickets.map((row) => idToName.get(row.ticket_id)).indexOf('T2');
    };
    // T2 is the only ticket of "Billing contacts"; the other three carry "Approvers".
    expect(await positionOfT2('asc')).toBe(3);
    expect(await positionOfT2('desc')).toBe(0);
  });

  it('paginates a filtered result without losing or repeating rows (totals hold on every page)', async () => {
    const filters = { ...base, bundleView: 'individual', boardIds: [fx.b1] } as ITicketListFilters;
    const seen: TicketName[] = [];
    for (let page = 1; page <= 3; page += 1) {
      const result = await list(filters, page, 2);
      expect(result.totalCount).toBe(6);
      seen.push(...result.tickets.map((row) => idToName.get(row.ticket_id) as TicketName));
    }
    expect([...seen].sort()).toEqual(['CH1', 'CH2', 'M', 'T1', 'T2', 'T5']);
  });

  // T001: the focus request is `ticket_id in [...]` alone (see buildFocusedListFilters), so it ignores
  // the open-only default, the active-board default and the bundled view, but never widens read access.
  it('T001: a focus-shaped request returns the listed tickets regardless of status, board state or bundling', async () => {
    const focusRequest = (ids: string[]): ITicketListFilters => ({
      statusId: TICKET_STATUS_FILTER_ALL, priorityId: 'all', searchQuery: '', boardFilterState: 'all', showOpenOnly: false,
      bundleView: 'individual', sortBy: 'entered_at', sortDirection: 'desc',
      where: { join: 'and', clauses: [{ path: 'ticket_id', operator: 'in', value: ids }] },
    });
    const result = await names(focusRequest([fx.ticketIds.T2, fx.ticketIds.T3, fx.ticketIds.CH1]));
    expect(result.names).toEqual(['CH1', 'T2', 'T3']);
    expect(result.total).toBe(3);
  });

  it('T001: a ticket the caller cannot read is omitted from a ticket_id request', async () => {
    const clientUserId = uuidv4();
    await db('users').insert({
      tenant: fx.tenantId, user_id: clientUserId, username: `focus-${clientUserId.slice(0, 8)}`,
      hashed_password: 'not-used', email: `focus-${clientUserId.slice(0, 8)}@example.com`,
      first_name: 'Focus', last_name: 'Portal', user_type: 'client', is_inactive: false,
    });
    // A client-portal user of client one never sees client two's T2, even when asked for it by id.
    authMocks.user = { user_id: clientUserId, user_type: 'client', clientId: fx.c1, tenant: fx.tenantId };
    try {
      const result = await names({
        ...base, bundleView: 'individual',
        where: { join: 'and', clauses: [{ path: 'ticket_id', operator: 'in', value: [fx.ticketIds.T1, fx.ticketIds.T2] }] },
      });
      expect(result.names).not.toContain('T2');
      expect(result.names.every((name) => name === 'T1')).toBe(true);
      expect(result.total).toBe(result.names.length);
    } finally {
      authMocks.user = { user_id: fx.actorId, user_type: 'internal', tenant: fx.tenantId };
    }
  });

  it('assignedToMe matches assignee, additional agent and team member, and is bypassed with project:read', async () => {
    authMocks.user = { user_id: fx.agentY, user_type: 'internal', tenant: fx.tenantId };
    try {
      authMocks.hasPermission.mockImplementation(async (_user: any, resource: string) => resource !== 'project');
      const mine = await names({ ...base, assignedToMe: true, bundleView: 'individual' });
      expect(mine.names).toEqual(['T1', 'T2', 'T4']);
      expect(mine.total).toBe(3);

      allowAll();
      const admin = await names({ ...base, assignedToMe: true, bundleView: 'individual' });
      expect(admin.names).toEqual(EVERY);
    } finally {
      allowAll();
      authMocks.user = { user_id: fx.actorId, user_type: 'internal', tenant: fx.tenantId };
    }
  });

  it('assignee "Me" resolves to the viewer: assigned_to only, ORs with unassigned, and is never bypassed', async () => {
    const asUser = (userId: string) => {
      authMocks.user = { user_id: userId, user_type: 'internal', tenant: fx.tenantId };
    };
    try {
      // Y is the assignee of T4, an additional agent on T1 and a member of T2's team; only T4 is "Me".
      asUser(fx.agentY);
      const mineY = await names({ ...base, assignedToIds: [TICKET_ASSIGNEE_ME], bundleView: 'individual' });
      expect(mineY.names).toEqual(['T4']);
      expect(mineY.total).toBe(1);

      const mineOrUnassigned = await names({
        ...base,
        assignedToIds: [TICKET_ASSIGNEE_ME],
        includeUnassigned: true,
        bundleView: 'individual',
      });
      const unassignedOnly = await names({ ...base, includeUnassigned: true, bundleView: 'individual' });
      expect(mineOrUnassigned.names).toEqual([...new Set([...unassignedOnly.names, 'T4'])].sort());

      // The same stored filter shows another viewer their own tickets.
      asUser(fx.agentX);
      expect((await names({ ...base, assignedToIds: [TICKET_ASSIGNEE_ME], bundleView: 'individual' })).names).toEqual(['T1']);

      // project:read must not bypass "Me" (unlike assignedToMe).
      asUser(fx.agentY);
      authMocks.hasPermission.mockImplementation(async () => true);
      expect((await names({ ...base, assignedToIds: [TICKET_ASSIGNEE_ME], bundleView: 'individual' })).names).toEqual(['T4']);
    } finally {
      allowAll();
      authMocks.user = { user_id: fx.actorId, user_type: 'internal', tenant: fx.tenantId };
    }
  });

  it('a client-portal user gets the same filter results confined by their own visibility', async () => {
    const clientUserId = uuidv4();
    await db('users').insert({
      tenant: fx.tenantId, user_id: clientUserId, username: `portal-${clientUserId.slice(0, 8)}`,
      hashed_password: 'not-used', email: `portal-${clientUserId.slice(0, 8)}@example.com`,
      first_name: 'Portal', last_name: 'User', user_type: 'client', is_inactive: false,
    });
    authMocks.user = { user_id: clientUserId, user_type: 'client', clientId: fx.c1, tenant: fx.tenantId };
    try {
      const filtered = await names({
        ...base,
        bundleView: 'individual',
        where: { join: 'and', clauses: [{ path: 'contact.tags', operator: 'in', value: [fx.vipContactTag] }] },
      });
      // Whatever the portal user may see, the filter never widens it.
      expect(filtered.names.every((name) => ['CH1', 'T1'].includes(name))).toBe(true);
      expect(filtered.total).toBe(filtered.names.length);

      // Same for the location filters: a requester-location clause is still confined to the subset.
      const byLocation = await names({
        ...base,
        bundleView: 'individual',
        where: { join: 'and', clauses: [{ path: 'contact.locations', operator: 'in', value: [fx.locWarehouse] }] },
      });
      expect(byLocation.names.every((name) => ['CH1', 'T1'].includes(name))).toBe(true);
      expect(byLocation.total).toBe(byLocation.names.length);
      const atWarehouse = await names({
        ...base,
        bundleView: 'individual',
        where: { join: 'and', clauses: [{ path: 'location_id', operator: 'in', value: [fx.locWarehouse] }] },
      });
      expect(atWarehouse.names.every((name) => name === 'T1')).toBe(true);
      expect(atWarehouse.total).toBe(atWarehouse.names.length);

      // T002: a client.id row can narrow a portal user's own-client scope but never widen it.
      const noneOfOwn = await names({
        ...base,
        bundleView: 'individual',
        where: { join: 'and', clauses: [{ path: 'client.id', operator: 'not_in', value: [fx.c1] }] },
      });
      expect(noneOfOwn.names).toEqual([]);
      expect(noneOfOwn.total).toBe(0);
      const anyOfBoth = await names({
        ...base,
        bundleView: 'individual',
        where: { join: 'and', clauses: [{ path: 'client.id', operator: 'in', value: [fx.c1, fx.c2] }] },
      });
      expect(anyOfBoth.names.every((name) => ['CH1', 'T1', 'T3'].includes(name))).toBe(true);
      expect(anyOfBoth.total).toBe(anyOfBoth.names.length);
    } finally {
      authMocks.user = { user_id: fx.actorId, user_type: 'internal', tenant: fx.tenantId };
    }
  });
  async function drill(href: string, page = 1, pageSize = 30) {
    const params = new URL(href, 'http://tickets.test').searchParams;
    const decoded = decodeTicketWhere(params.get('reportWhere'));
    expect(decoded.dropped).toBe(0);
    const filters = parseReturnFilters(params.toString());
    expect(filters.reportWhere).toEqual(decoded.where);
    return list(filters, page, pageSize);
  }

  it('rejects incomplete report expressions before querying a broader ticket list', async () => {
    const valid = ticketReportHref('client', [
      openTicket,
      { path: 'priority_id', operator: 'equals', value: fx.p2 },
    ]);
    const ids = (await drill(valid)).tickets.map(row => row.ticket_id);
    expect(ids).toEqual([fx.ticketIds.T4]);

    for (const reportWhere of [null, '', 'v9:status_closed:equals:false', 'v1:status_closed:equals:false;priority_id:equals:invalid']) {
      const params = new URL(valid, 'http://tickets.test').searchParams;
      params.set('where', `v1:client.id:in:${fx.c2}`);
      if (reportWhere === null) params.delete('reportWhere');
      else params.set('reportWhere', reportWhere);
      const filters = parseReturnFilters(params.toString());
      expect(filters).toMatchObject({ invalidReportLink: true });
      const result = await optimized.getTicketsForList(filters);
      expect(result).toHaveProperty('actionError');
      expect(result).not.toHaveProperty('tickets');
    }
  });

  it('opens the exact 12 High tickets, including bundled children and a ticket on an inactive board', async () => {
    const { priority_id } = await db('tickets').where({ tenant: fx.tenantId, ticket_id: fx.ticketIds.T1 }).first('priority_id');
    const extra = Array.from({ length: 6 }, () => uuidv4());
    const customStatus = uuidv4();
    await db('statuses').insert({
      tenant: fx.tenantId, status_id: customStatus, board_id: fx.b1, status_type: 'ticket',
      name: 'Customer follow-up', is_closed: false, created_by: fx.actorId, order_number: 50,
    });
    await db('tickets').insert(extra.map((ticket_id, index) => ({
      tenant: fx.tenantId, ticket_id, ticket_number: `DRILL-${index}`, title: 'Report drill fixture',
      client_id: fx.c1, board_id: fx.b1, status_id: customStatus, priority_id, entered_by: fx.actorId,
      entered_at: new Date(Date.now() - (index * 5 + 1) * DAY),
      response_state: index === 0 ? 'awaiting_client' : null,
    })));
    try {
      const { getTicketWorkloadReport, getTicketAgingReport } = await import('@alga-psa/reporting/actions/helpdeskReportActions');
      const workload = await getTicketWorkloadReport(30);
      if (!('byPriority' in workload)) throw new Error(JSON.stringify(workload));
      const high = workload.byPriority.find(bucket => bucket.label === 'High');
      expect(high?.count).toBe(12);
      expect(high?.href).toBeDefined();
      const page1 = await drill(high!.href!, 1, 6);
      const page2 = await drill(high!.href!, 2, 6);
      expect(page1.totalCount).toBe(12);
      expect(page2.totalCount).toBe(12);
      expect([...page1.tickets, ...page2.tickets].map(row => row.ticket_id).sort()).toEqual([
        ...extra, ...(['CH1', 'CH2', 'M', 'T1', 'T3', 'T5'] as const).map(name => fx.ticketIds[name]),
      ].sort());
      expect((await drill(workload.summaryLinks!.awaitingCustomer!)).tickets.map(row => row.ticket_id)).toEqual([extra[0]]);
      expect((await drill(workload.summaryLinks!.created!)).tickets.map(row => row.ticket_id).sort()).toEqual([...extra].sort());
      const aging = await getTicketAgingReport(7);
      if (!('byAge' in aging)) throw new Error(JSON.stringify(aging));
      expect((await drill(aging.byAge[0].href!)).tickets.map(row => row.ticket_id)).toEqual([extra[0]]);
      expect((await drill(aging.byAge[1].href!)).tickets.map(row => row.ticket_id)).toEqual([extra[1]]);
      expect((await drill(aging.byAge[2].href!)).tickets.map(row => row.ticket_id).sort()).toEqual(extra.slice(2).sort());
      expect((await drill(aging.byAge[3].href!)).tickets.map(row => row.ticket_id).sort()).toEqual(
        (['CH1', 'CH2', 'M', 'T1', 'T3', 'T4', 'T5'] as const).map(name => fx.ticketIds[name]).sort(),
      );
      const ids = (...names: TicketName[]) => names.map(name => fx.ticketIds[name]);
      const everyOpen = [...extra, ...ids('CH1', 'CH2', 'M', 'T1', 'T3', 'T4', 'T5')];
      const checkPopulation = async (href: string, expected: string[], count = expected.length) => {
        const result = await drill(href);
        expect(count).toBe(expected.length);
        expect(result.tickets.map(row => row.ticket_id).sort()).toEqual([...expected].sort());
      };

      const highUrl = new URL(high!.href!, 'http://tickets.test');
      expect(highUrl.searchParams.get('reportVersion')).toBe('1');
      highUrl.searchParams.set('where', `v1:client.id:in:${fx.c2}`);
      await checkPopulation(highUrl.href, ids('M', 'CH2'));

      // The ordinary refinement includes Low tickets when opened on its own.
      const ordinary = new URL(highUrl);
      ordinary.searchParams.delete('reportVersion');
      ordinary.searchParams.delete('reportScope');
      ordinary.searchParams.delete('reportWhere');
      const ordinaryList = await list(parseReturnFilters(ordinary.searchParams.toString()));
      expect(ordinaryList.tickets.map(row => row.ticket_id).sort()).toEqual(ids('M', 'CH2', 'T2', 'T4').sort());

      const legacy = new URL(highUrl);
      legacy.searchParams.set('where', legacy.searchParams.get('reportWhere')!);
      legacy.searchParams.delete('reportVersion');
      legacy.searchParams.delete('reportWhere');
      const legacyList = await list(parseReturnFilters(legacy.searchParams.toString()));
      expect(legacyList.tickets.map(row => row.ticket_id).sort()).toEqual([
        ...extra, ...ids('CH1', 'CH2', 'M', 'T1', 'T3', 'T5'),
      ].sort());

      await checkPopulation(workload.summaryLinks!.open!, everyOpen, workload.summary.open);
      await checkPopulation(workload.summaryLinks!.closed!, [], workload.summary.closed);
      await checkPopulation(workload.summaryLinks!.awaitingInternal!, ids('T4'), workload.summary.awaitingInternal);
      await checkPopulation(aging.summaryLinks!.open!, everyOpen, aging.summary.open);

      const populations: Record<string, string[]> = {
        Open: ids('CH1', 'CH2', 'M', 'T1', 'T3', 'T4', 'T5'),
        'Customer follow-up': extra,
        High: [...extra, ...ids('CH1', 'CH2', 'M', 'T1', 'T3', 'T5')],
        Low: ids('T4'),
        'AgentX Matrix': ids('T1'),
        'AgentY Matrix': ids('T4'),
        Unassigned: [...extra, ...ids('CH1', 'CH2', 'M', 'T3', 'T5')],
        'Awaiting customer': [extra[0]],
        'Awaiting internal': ids('T4'),
        'No response state': everyOpen.filter(id => id !== extra[0] && id !== fx.ticketIds.T4),
      };
      for (const bucket of [...workload.byStatus, ...workload.byPriority, ...workload.byAssignee, ...aging.byResponseState]) {
        await checkPopulation(bucket.href!, populations[bucket.label], bucket.count);
      }
    } finally {
      await db('tickets').where({ tenant: fx.tenantId }).whereIn('ticket_id', extra).del();
      await db('statuses').where({ tenant: fx.tenantId, status_id: customStatus }).del();
    }
  }, 30000);

  it('keeps team performance in the reader’s own roster scope across the aggregate and list', async () => {
    authMocks.user = { user_id: fx.agentX, user_type: 'internal', tenant: fx.tenantId };
    authMocks.hasPermission.mockImplementation(async (_user, resource, action) => resource !== 'time_sheet' || action !== 'approve');
    try {
      const { getTeamPerformanceReport } = await import('@alga-psa/reporting/actions/helpdeskReportActions');
      const range = { from: '2026-01-03', to: '2026-01-03', timeZone: 'UTC' };
      const ticket = (name: TicketName) => db('tickets').where({ tenant: fx.tenantId, ticket_id: fx.ticketIds[name] });
      await ticket('T2').update({ assigned_to: fx.agentX, entered_at: '2026-01-03T01:00:00Z', closed_at: '2026-01-03T13:00:00Z' });
      const report = await getTeamPerformanceReport(range);
      if (!('byAssignee' in report)) throw new Error(JSON.stringify(report));
      expect(report.rosterScope).toBe('self');
      expect(report.summary.openAssignedTickets).toBe(1);
      const displayed = await drill(report.summaryLinks!.openAssignedTickets!);
      expect(displayed.tickets.map(row => row.ticket_id)).toEqual([fx.ticketIds.T1]);
      expect((await drill(report.openByAssignee[0].href!)).tickets.map(row => row.ticket_id)).toEqual([fx.ticketIds.T1]);
      const active = await drill(report.summaryLinks!.activeAssignees!);
      expect(active.tickets.map(row => row.ticket_id).sort()).toEqual([fx.ticketIds.T1, fx.ticketIds.T2].sort());
      expect(new Set(active.tickets.map(row => row.assigned_to))).toEqual(new Set([fx.agentX]));
      expect(report.summary.activeAssignees).toBe(1);

      authMocks.user = { user_id: fx.actorId, user_type: 'internal', tenant: fx.tenantId };
      const empty = await getTeamPerformanceReport({ from: '2026-01-04', to: '2026-01-04', timeZone: 'UTC' });
      if (!('byAssignee' in empty)) throw new Error(JSON.stringify(empty));
      expect(empty.summary.activeAssignees).toBe(0);
      expect((await drill(empty.summaryLinks!.activeAssignees!)).tickets).toEqual([]);
    } finally {
      await db('tickets').where({ tenant: fx.tenantId, ticket_id: fx.ticketIds.T2 })
        .update({ assigned_to: null, entered_at: '2026-01-01T00:00:03Z', closed_at: null });
      allowAll();
      authMocks.user = { user_id: fx.actorId, user_type: 'internal', tenant: fx.tenantId };
    }
  });

  it('keeps all three metrics for a ranked assignee outside the closed top ten', async () => {
    const tenant = fx.tenantId;
    const others = Array.from({ length: 11 }, () => uuidv4());
    const tickets = Array.from({ length: 28 }, () => uuidv4());
    const entered_at = new Date(Date.now() - 40 * DAY);
    const closed_at = new Date(Date.now() - DAY);
    const sample = await db('users').where({ tenant, user_id: fx.agentX })
      .first('user_type', 'hashed_password');
    await db('users').insert(others.map((user_id, index) => ({
      ...sample, tenant, user_id, username: `team-report-${index}`, email: `team-report-${index}@example.test`,
      first_name: 'Team', last_name: String(index),
    })));
    try {
      await db('tickets').insert(tickets.map((ticket_id, index) => ({
        tenant, ticket_id, ticket_number: `TEAM-METRIC-${index}`, title: 'Ranking fixture',
        board_id: fx.b1, client_id: fx.c1, entered_by: fx.actorId, priority_id: fx.p2,
        assigned_to: index < 22 ? others[Math.floor(index / 2)] : fx.agentX,
        status_id: index < 23 ? fx.sClosed1 : fx.sOpen1,
        entered_at: index < 23 ? entered_at : closed_at,
        closed_at: index < 23 ? closed_at : null,
      })));
      const { getTeamPerformanceReport } = await import('@alga-psa/reporting/actions/helpdeskReportActions');
      const report = await getTeamPerformanceReport(30);
      if (!('byAssignee' in report)) throw new Error(JSON.stringify(report));
      expect(report.byAssignee).toHaveLength(10);
      const target = report.byAssignee.find(row => row.userId === fx.agentX);
      expect(target).toMatchObject({ createdTickets: 5, closedTickets: 1, openTickets: 6 });
      expect((await drill(target!.links!.closed)).tickets.map(row => row.ticket_id)).toEqual([tickets[22]]);
      expect(report.closedByAssignee.every(bucket => bucket.count === 2)).toBe(true);
    } finally {
      await db('tickets').where({ tenant }).whereIn('ticket_id', tickets).del();
      await db('users').where({ tenant }).whereIn('user_id', others).del();
    }
  }, 30000);

  it('preserves ghost funnel filters, SLA outcomes and historical client filters in report links', async () => {
    const ticketWhere = (name: TicketName) => db('tickets').where({ tenant: fx.tenantId, ticket_id: fx.ticketIds[name] });
    await ticketWhere('M').update({ sla_response_met: false, sla_resolution_met: true });
    await ticketWhere('T2').update({ closed_at: '2026-01-03T13:00:00.000Z' });
    try {
      const { getGhostUsageReport } = await import('@alga-psa/inventory/actions/ghostUsageActions');
      const ghost = await getGhostUsageReport({ boardIds: [fx.b1], closedFrom: '2026-01-03', closedTo: '2026-01-03' });
      if (!('funnel' in ghost)) throw new Error(JSON.stringify(ghost));
      for (const key of ['closed_in_scope', 'hardware_scoped', 'candidates'] as const) {
        expect(ghost.funnel[key]).toBe(1);
        expect((await drill(ghost.funnelLinks![key]!)).tickets.map(row => row.ticket_id)).toEqual([fx.ticketIds.T2]);
      }
      expect(ghost.funnel.with_consumption).toBe(0);
      expect((await drill(ghost.funnelLinks!.with_consumption!)).tickets).toEqual([]);

      const { getSlaBreachRateReport } = await import('@alga-psa/sla/actions/slaBreachReportActions');
      const range = { from: '2026-01-01', to: '2026-01-04' };
      const breach = await getSlaBreachRateReport({ dimension: 'client', range });
      if (!('rows' in breach)) throw new Error(JSON.stringify(breach));
      expect(breach.totals.ticketCount).toBe(1);
      expect((await drill(breach.totals.href!)).tickets.map(row => row.ticket_id)).toEqual([fx.ticketIds.M]);
      expect((await drill(breach.rows[0].response.links!.breached)).tickets.map(row => row.ticket_id)).toEqual([fx.ticketIds.M]);
      expect((await drill(breach.rows[0].resolution.links!.breached)).tickets).toEqual([]);

      const { getBreachRateByPriority, getSlaOverview } = await import('@alga-psa/sla/actions/slaReportingActions');
      const slaFilters = { boardId: fx.b1, dateFrom: range.from, dateTo: range.to };
      const priority = await getBreachRateByPriority(slaFilters);
      if (!Array.isArray(priority)) throw new Error(JSON.stringify(priority));
      expect((await drill(priority[0].breachesHref!)).tickets.map(row => row.ticket_id)).toEqual([fx.ticketIds.M]);
      await ticketWhere('CH2').update({ sla_resolution_met: true });
      const overview = await getSlaOverview(slaFilters);
      if (!('compliance' in overview)) throw new Error(JSON.stringify(overview));
      expect(overview.compliance.totalTickets).toBe(2);
      expect((await drill(overview.links!.tracked)).tickets.map(row => row.ticket_id).sort()).toEqual([fx.ticketIds.M, fx.ticketIds.CH2].sort());
      expect((await drill(overview.links!.responseMeasured!)).tickets.map(row => row.ticket_id)).toEqual([fx.ticketIds.M]);
      expect(overview.pausedCount).toBe(1);
      expect((await drill(overview.links!.paused)).tickets.map(row => row.ticket_id)).toEqual([fx.ticketIds.CH2]);

      const { buildClientServiceSummary } = await import('@alga-psa/reporting/actions/report-actions/clientServiceSummary');
      const report = await buildClientServiceSummary(db, fx.tenantId, fx.c2, { rangeDays: 4, range }, 'UTC', {
        sections: ['tickets'], omitted: [], detail: true,
      });
      expect(report.tickets?.closedInPeriod).toBe(1);
      expect((await drill(report.tickets!.links!.closed)).tickets.map(row => row.ticket_id)).toEqual([fx.ticketIds.T2]);
      expect((await drill(report.tickets!.links!.openAtEnd)).tickets.map(row => row.ticket_id).sort()).toEqual(
        [fx.ticketIds.M, fx.ticketIds.CH2, fx.ticketIds.T4].sort(),
      );
    } finally {
      await ticketWhere('M').update({ sla_response_met: null, sla_resolution_met: null });
      await ticketWhere('CH2').update({ sla_resolution_met: null });
      await ticketWhere('T2').update({ closed_at: null });
    }
  }, 30000);

  it('opens separate measured SLA populations for technicians, clients and totals', async () => {
    const tenant = fx.tenantId;
    const ticket = (name: TicketName) => db('tickets').where({ tenant, ticket_id: fx.ticketIds[name] });
    const { sla_policy_id } = await ticket('M').first('sla_policy_id');
    const { getSlaBreachRateReport } = await import('@alga-psa/sla/actions/slaBreachReportActions');
    const range = { from: '2026-01-01', to: '2026-01-04' };
    try {
      await ticket('M').update({ sla_response_met: false, sla_resolution_met: true });
      await ticket('CH2').update({ sla_response_met: true });
      await ticket('T1').update({ sla_policy_id, sla_response_met: true });
      await ticket('T4').update({ sla_resolution_met: false, entered_at: '2026-01-06T00:00:00Z' });
      for (const [dimension, groups] of [
        ['technician', [[null, ['M', 'CH2'], ['M']], [fx.agentX, ['T1'], []]]],
        ['client', [[fx.c2, ['M', 'CH2'], ['M']], [fx.c1, ['T1'], []]]],
      ] as const) {
        const report = await getSlaBreachRateReport({ dimension, range });
        if (!('rows' in report)) throw new Error(JSON.stringify(report));
        expect(report.rows).toHaveLength(groups.length);
        for (const [id, response, resolution] of groups) {
          const row = report.rows.find(row => row.dimensionId === id)!;
          for (const [outcome, names] of [[row.response, response], [row.resolution, resolution]] as const) {
            expect(outcome.total).toBe(names.length);
            expect((await drill(outcome.links!.measured)).tickets.map(ticket => ticket.ticket_id).sort())
              .toEqual(names.map(name => fx.ticketIds[name]).sort());
          }
        }
        expect(report.totals.response).toMatchObject({ total: 3, breachRate: 33.3 });
        expect(report.totals.resolution).toMatchObject({ total: 1, breachRate: 0 });
        expect((await drill(report.totals.response.links!.measured)).tickets.map(ticket => ticket.ticket_id).sort())
          .toEqual([fx.ticketIds.M, fx.ticketIds.CH2, fx.ticketIds.T1].sort());
        expect((await drill(report.totals.resolution.links!.measured)).tickets.map(ticket => ticket.ticket_id))
          .toEqual([fx.ticketIds.M]);
      }
    } finally {
      await ticket('M').update({ sla_response_met: null, sla_resolution_met: null });
      await ticket('CH2').update({ sla_response_met: null });
      await ticket('T1').update({ sla_policy_id: null, sla_response_met: null });
      await ticket('T4').update({ sla_resolution_met: null, entered_at: '2026-01-01T00:00:05Z' });
    }
  }, 30000);

  it('keeps the risk card, fixed-time destination and ranked table in the same SLA date window', async () => {
    const tenant = fx.tenantId;
    const { sla_policy_id } = await db('tickets').where({ tenant, ticket_id: fx.ticketIds.M }).first('sla_policy_id');
    const asOf = '2026-01-08T14:00:00.000Z';
    const deadline = (minutes: number) => new Date(Date.parse(asOf) + minutes * 60_000).toISOString();
    const ranked = Array.from({ length: 12 }, () => uuidv4());
    ranked.splice(4, 2, ...ranked.slice(4, 6).sort());
    const [outsideBefore, outsideAfter, paused, breached, hidden] = Array.from({ length: 5 }, () => uuidv4());
    const ids = [...ranked, outsideBefore, outsideAfter, paused, breached, hidden];
    await db('tickets').insert(ids.map((ticket_id, index) => ({
      tenant, ticket_id, ticket_number: `SLA-RISK-${index}`, title: 'Risk fixture',
      board_id: fx.b1, status_id: fx.sOpen1, priority_id: fx.p2, entered_by: fx.actorId,
      client_id: ticket_id === hidden ? fx.c2 : fx.c1,
      entered_at: ticket_id === outsideBefore ? '2026-01-08T04:59:59Z' :
        ticket_id === outsideAfter ? '2026-01-09T05:00:00Z' : '2026-01-08T05:00:00Z',
      sla_policy_id, sla_started_at: deadline(-120),
      sla_response_at: index < 2 ? null : deadline(-100),
      sla_response_due_at: index < 2 ? deadline(index) : deadline(-100 - index),
      sla_resolution_due_at: index < 2 ? deadline(180) : deadline(ticket_id === breached ? -1 : index === 5 ? 4 : index),
      sla_paused_at: ticket_id === paused ? deadline(-5) : null,
    })));
    try {
      await withClientOneRestriction(['ticket'], async () => {
        const { getSlaOverview, getTicketsAtRisk } = await import('@alga-psa/sla/actions/slaReportingActions');
        const filters = { dateFrom: '2026-01-08', dateTo: '2026-01-08', timeZone: 'America/New_York' };
        const overview = await getSlaOverview(filters, asOf);
        if (!('atRiskCount' in overview)) throw new Error(JSON.stringify(overview));
        expect(overview.atRiskCount).toBe(ranked.length);
        expect((await drill(overview.links!.atRisk)).tickets.map(row => row.ticket_id).sort()).toEqual([...ranked].sort());
        const table = await getTicketsAtRisk(10, filters, asOf);
        if (!Array.isArray(table)) throw new Error(JSON.stringify(table));
        expect(table.map(row => row.ticketId)).toEqual(ranked.slice(0, 10));
        expect(table.map(row => row.dueAt)).toEqual(ranked.slice(0, 10).map((_, index) => deadline(index === 5 ? 4 : index)));
        expect(table.map(row => row.slaType)).toEqual(['response', 'response', ...Array(8).fill('resolution')]);

        const empty = { ...filters, dateFrom: '2026-01-10', dateTo: '2026-01-10' };
        const emptyOverview = await getSlaOverview(empty, asOf);
        if (!('atRiskCount' in emptyOverview)) throw new Error(JSON.stringify(emptyOverview));
        expect(emptyOverview.atRiskCount).toBe(0);
        expect((await drill(emptyOverview.links!.atRisk)).tickets).toEqual([]);
        expect(await getTicketsAtRisk(10, empty, asOf)).toEqual([]);
      });
    } finally {
      await db('tickets').where({ tenant }).whereIn('ticket_id', ids).del();
    }
  }, 30000);

  function withClientOneRestriction(resources: ('ticket' | 'client')[], check: (bundleId: string) => Promise<void>) {
    return withRestriction(resources, 'selected_clients', { selectedClientIds: [fx.c1] }, check);
  }

  async function withRestriction(
    resources: ('ticket' | 'client')[],
    template_key: 'selected_clients' | 'selected_boards',
    config: Record<string, string[]>,
    check: (bundleId: string) => Promise<void>,
  ) {
    const tenant = fx.tenantId;
    const bundle_id = uuidv4();
    const revision_id = uuidv4();
    await db('authorization_bundles').insert({
      tenant, bundle_id, bundle_key: `drilldown-scope-${bundle_id}`, name: `Restricted tickets ${bundle_id}`,
      is_system: false, status: 'active',
    });
    await db('authorization_bundle_revisions').insert({
      tenant, bundle_id, revision_id, revision_number: 1, lifecycle_state: 'published',
    });
    await db('authorization_bundles').where({ tenant, bundle_id }).update({ published_revision_id: revision_id });
    await db('authorization_bundle_rules').insert(resources.map(resource_type => ({
      tenant, bundle_id, revision_id, resource_type, action: 'read', template_key,
      effect: 'narrow', config: JSON.stringify(config), position: 0,
    })));
    await db('authorization_bundle_assignments').insert({
      tenant, bundle_id, target_type: 'user', target_id: fx.actorId, status: 'active',
    });
    try {
      await check(bundle_id);
    } finally {
      await db('authorization_bundle_assignments').where({ tenant, bundle_id }).del();
      await db('authorization_bundle_rules').where({ tenant, bundle_id }).del();
      await db('authorization_bundles').where({ tenant, bundle_id }).update({ published_revision_id: null });
      await db('authorization_bundle_revisions').where({ tenant, bundle_id }).del();
      await db('authorization_bundles').where({ tenant, bundle_id }).del();
    }
  }

  it.each([
    {
      reader: 'client-restricted', template: 'selected_clients' as const,
      config: (): Record<string, string[]> => ({ selectedClientIds: [fx.c1] }),
      // T2 is readable by neither: it belongs to the other client.
      readable: ['CH1', 'T1', 'T3'] as TicketName[],
      open: ['CH1', 'T1', 'T3'] as TicketName[], unassigned: ['CH1', 'T3'] as TicketName[], high: ['CH1', 'T1', 'T3'] as TicketName[],
    },
    {
      reader: 'board-restricted', template: 'selected_boards' as const,
      config: (): Record<string, string[]> => ({ selectedBoardIds: [fx.b1] }),
      readable: ['CH1', 'CH2', 'M', 'T1', 'T2', 'T5'] as TicketName[],
      open: ['CH1', 'CH2', 'M', 'T1', 'T5'] as TicketName[], unassigned: ['CH1', 'CH2', 'M', 'T5'] as TicketName[],
      high: ['CH1', 'CH2', 'M', 'T1', 'T5'] as TicketName[],
    },
  ])('a $reader user’s strip counts and report links equal the exact tickets they open', async scope => {
    await withRestriction(['ticket'], scope.template, scope.config(), async () => {
      const ids = (expected: TicketName[]) => expected.map(name => fx.ticketIds[name]).sort();
      const rowIds = (result: { tickets: Array<{ ticket_id: string }> }) => result.tickets.map(row => row.ticket_id).sort();

      // The list the SQL form narrows is the set the per-ticket decision allows.
      const { authorizeTicketRecordAccess } = await import('@alga-psa/authorization/ticketRecordAuthorization');
      const decided: TicketName[] = [];
      for (const name of TICKET_NAMES) {
        await db.transaction(trx => authorizeTicketRecordAccess({
          trx, tenant: fx.tenantId, user: authMocks.user, ticketId: fx.ticketIds[name], action: 'read',
        })).then(() => decided.push(name), error => {
          if (error.name !== 'TicketRecordAccessDeniedError') throw error;
        });
      }
      expect(decided.sort()).toEqual([...scope.readable].sort());
      expect(rowIds(await list({ ...base, bundleView: 'individual' }))).toEqual(ids(scope.readable));

      // Stats strip: the number, then the list that clicking it opens.
      const strip = await optimized.getTicketsForList({ ...base, bundleView: 'individual' }, 1, 30, true);
      if (!('tickets' in strip)) throw new Error(JSON.stringify(strip));
      for (const key of ['open', 'unassigned'] as const) {
        expect(strip.stats?.counts[key]).toBe(scope[key].length);
        const opened = await list({ ...base, bundleView: 'individual', quickStat: { key, asOf: strip.stats!.asOf } });
        expect(opened.totalCount).toBe(scope[key].length);
        expect(rowIds(opened)).toEqual(ids(scope[key]));
      }

      // Report link: the bucket's number, then the list behind its href.
      const { getTicketWorkloadReport } = await import('@alga-psa/reporting/actions/helpdeskReportActions');
      const report = await getTicketWorkloadReport();
      if (!('byPriority' in report)) throw new Error(JSON.stringify(report));
      const high = report.byPriority.find(bucket => bucket.label === 'High')!;
      expect(high.count).toBe(scope.high.length);
      const opened = await drill(high.href!);
      expect(opened.totalCount).toBe(high.count);
      expect(rowIds(opened)).toEqual(ids(scope.high));
      expect(report.summary.open).toBe(scope.open.length);
      expect(rowIds(await drill(report.summaryLinks!.open!))).toEqual(ids(scope.open));
    });
  }, 30000);

  it('enforces a published ticket and client restriction in counts and drill-down rows', async () => {
    await withClientOneRestriction(['ticket', 'client'], async bundle_id => {
      const tenant = fx.tenantId;
      const { getTicketWorkloadReport } = await import('@alga-psa/reporting/actions/helpdeskReportActions');
      const report = await getTicketWorkloadReport();
      if (!('byPriority' in report)) throw new Error(JSON.stringify(report));
      const high = report.byPriority.find(bucket => bucket.label === 'High');
      const expected = ['CH1', 'T1', 'T3'].map(name => fx.ticketIds[name as TicketName]).sort();
      expect(high?.count).toBe(3);
      expect((await drill(high!.href!)).tickets.map(row => row.ticket_id).sort()).toEqual(expected);
      const result = await optimized.getTicketsForList({ ...base, bundleView: 'individual' }, 1, 30, true);
      if (!('tickets' in result)) throw new Error(JSON.stringify(result));
      expect(result.stats?.counts.open).toBe(3);
      expect(result.tickets.map(row => row.ticket_id).sort()).toEqual(expected);

      await db('authorization_bundle_rules').where({ tenant, bundle_id, resource_type: 'ticket' }).update({
        constraint_key: 'hide_sensitive_fields',
        config: JSON.stringify({ selectedClientIds: [fx.c1], redactedFields: ['tickets.assignee_name'] }),
      });
      expect(await getTicketWorkloadReport()).toHaveProperty('permissionError');
      const { getSlaOverview, getSlaComplianceRate } = await import('@alga-psa/sla/actions/slaReportingActions');
      expect(await getSlaOverview()).toHaveProperty('permissionError');
      expect(await getSlaComplianceRate()).toHaveProperty('permissionError');
      expect(await optimized.getTicketsForList(parseReturnFilters(new URL(high!.href!, 'http://tickets.test').searchParams.toString())))
        .toHaveProperty('permissionError');

      await db('authorization_bundle_rules').where({ tenant, bundle_id, resource_type: 'ticket' }).update({
        config: JSON.stringify({ selectedClientIds: [fx.c1], redactedFields: ['assigned_to'] }),
      });
      const redacted = await optimized.getTicketsForList({ ...base, bundleView: 'individual' }, 1, 2, true);
      if (!('tickets' in redacted)) throw new Error(JSON.stringify(redacted));
      expect(redacted.totalCount).toBe(3);
      expect(redacted.tickets.every(ticket => !ticket.assigned_to)).toBe(true);
      expect(redacted).not.toHaveProperty('stats');
      expect(await optimized.getTicketsForList({ ...base, quickStat: { key: 'unassigned' } }))
        .toHaveProperty('permissionError');
    });
  }, 30000);

  it.each(['ticket', 'client'] as const)('matches Ghost Usage report and destination under %s restrictions', async resource => {
    const tenant = fx.tenantId;
    const { getInventoryDashboardData } = await import('@alga-psa/inventory/actions/inventoryDashboardActions');
    const { getGhostUsageReport } = await import('@alga-psa/inventory/actions/ghostUsageActions');
    const ids = Array.from({ length: 3 }, () => uuidv4());
    await db('tickets').insert(ids.map((ticket_id, index) => ({
      tenant, ticket_id, ticket_number: `GHOST-DASH-${index}`, title: 'Ghost dashboard fixture',
      board_id: fx.b1, status_id: fx.sClosed1, priority_id: fx.p2, entered_by: fx.actorId,
      client_id: index === 1 ? fx.c2 : fx.c1,
      assigned_to: fx.agentX,
      closed_at: new Date(Date.now() - (index === 2 ? 10 : 1) * DAY),
    })));
    try {
      await withClientOneRestriction([resource], async () => {
        const dashboard = await getInventoryDashboardData();
        if (!('ghost_week' in dashboard)) throw new Error(JSON.stringify(dashboard));
        const closedFrom = new URL(dashboard.ghost_week.href!, 'http://inventory.test').searchParams.get('closedFrom');
        expect(closedFrom).toBeTruthy();
        const report = await getGhostUsageReport({ closedFrom });
        if (!('funnel' in report)) throw new Error(JSON.stringify(report));
        expect(dashboard.ghost_week.count).toBe(1);
        expect(dashboard.attention.find(item => item.kind === 'ghost_tech')?.href).toBe(dashboard.ghost_week.href);
        expect(dashboard.unbilled.ghost.count).toBe(report.funnel.candidates);
        expect(report.funnel.candidates).toBe(1);
        expect((await drill(report.funnelLinks!.candidates!)).tickets.map(row => row.ticket_id)).toEqual([ids[0]]);

        authMocks.hasPermission.mockImplementation(async (_user, entity) => entity !== 'ticket');
        expect(await getGhostUsageReport({ closedFrom })).toHaveProperty('permissionError');
        const denied = await getInventoryDashboardData();
        if (!('ghost_week' in denied)) throw new Error(JSON.stringify(denied));
        expect(denied.ghost_week).toMatchObject({ count: 0, est_total: null, techs: [] });
        expect(denied.ghost_week.href).toBeUndefined();
        expect(denied.unbilled.ghost).toEqual({ count: 0, amount: null });
        expect(denied.attention.some(item => item.kind === 'ghost_tech')).toBe(false);
      });
    } finally {
      allowAll();
      await db('tickets').where({ tenant }).whereIn('ticket_id', ids).del();
    }
  }, 30000);

  it('opens exact priority and local-day SLA rate populations under ticket restrictions', async () => {
    await withClientOneRestriction(['ticket'], async () => {
      const { tenantId: tenant, ticketIds } = fx;
      const policy = await db('tickets').where({ tenant, ticket_id: ticketIds.M }).pluck('sla_policy_id');
      const ticket = (name: TicketName) => db('tickets').where({ tenant, ticket_id: ticketIds[name] });
      const fixtures = [
        ['T1', '2026-01-03T04:59:59.999Z', false, undefined],
        ['CH1', '2026-01-03T04:59:59.999Z', true, undefined],
        ['T3', '2026-01-03T05:00:00.000Z', true, fx.p2],
        ['T2', '2026-01-03T05:00:00.000Z', false, fx.p2],
      ] as const;
      const originals = await Promise.all(fixtures.map(([name]) =>
        ticket(name).first('entered_at', 'closed_at', 'priority_id', 'sla_policy_id', 'sla_response_met'),
      ));
      try {
        for (let i = 0; i < fixtures.length; i++) {
          const [name, closed_at, sla_response_met, priority_id] = fixtures[i];
          await ticket(name).update({
            entered_at: '2026-01-02T13:00:00.000Z',
            closed_at,
            priority_id: priority_id ?? originals[i].priority_id,
            sla_policy_id: policy[0],
            sla_response_met,
          });
        }
        const { getBreachRateByPriority, getSlaTrend } = await import('@alga-psa/sla/actions/slaReportingActions');
        const range = { dateFrom: '2026-01-02', dateTo: '2026-01-03', timeZone: 'America/New_York' };
        const priorities = await getBreachRateByPriority(range);
        const days = await getSlaTrend(range);
        if (!Array.isArray(priorities) || !Array.isArray(days)) throw new Error(JSON.stringify({ priorities, days }));
        expect(priorities.map(row => [row.dimensionName, row.breachRate, row.totalTickets, row.breachedCount]))
          .toEqual([['High', 50, 2, 1], ['Low', 0, 1, 0]]);
        expect(days.map(row => [row.date, row.complianceRate, row.ticketCount, row.breachCount]))
          .toEqual([['2026-01-02', 50, 2, 1], ['2026-01-03', 100, 1, 0]]);
        for (const [bucket, measured, breached] of [
          [priorities[0], ['T1', 'CH1'], ['T1']],
          [priorities[1], ['T3'], []],
          [days[0], ['T1', 'CH1'], ['T1']],
          [days[1], ['T3'], []],
        ] as const) {
          expect((await drill(bucket.ticketsHref!)).tickets.map(row => row.ticket_id).sort())
            .toEqual(measured.map(name => ticketIds[name]).sort());
          expect((await drill(bucket.breachesHref!)).tickets.map(row => row.ticket_id))
            .toEqual(breached.map(name => ticketIds[name]));
        }
      } finally {
        await Promise.all(fixtures.map(([name], i) => ticket(name).update(originals[i])));
      }
    });
  }, 30000);

  it('keeps Time Utilization entry totals while opening the distinct readable tickets across pages', async () => {
    await withClientOneRestriction(['ticket', 'client'], async (bundle_id) => {
      const { tenantId: tenant, ticketIds, actorId, agentY } = fx;
      await db('authorization_bundle_rules').where({ tenant, bundle_id, resource_type: 'ticket' }).update({
        template_key: 'selected_boards',
        config: JSON.stringify({ selectedBoardIds: [fx.b1] }),
      });

      const [otherWorkType, outsideWindow, otherUser] = [uuidv4(), uuidv4(), uuidv4()];
      const extraTickets = [otherWorkType, outsideWindow, otherUser];
      await db('tickets').insert(extraTickets.map((ticket_id, index) => ({
        tenant, ticket_id, ticket_number: `TIME-DRILL-${index}`, title: 'Time Utilization fixture',
        board_id: fx.b1, status_id: fx.sOpen1, priority_id: fx.p2, client_id: fx.c1, entered_by: actorId,
      })));

      authMocks.hasPermission.mockImplementation(async (_user, resource, action) =>
        !(resource === 'time_sheet' && action === 'approve'));
      const entry = (work_item_id: string, overrides = {}) => ({
        tenant, work_item_id, work_item_type: 'ticket', user_id: actorId,
        start_time: '2026-01-04T01:00:00Z', end_time: '2026-01-04T02:00:00Z',
        work_date: '2026-01-03', work_timezone: 'America/New_York', billable_duration: 30,
        ...overrides,
      });
      try {
        await db('time_entries').insert([
          entry(ticketIds.T1),
          entry(ticketIds.T1, { start_time: '2026-01-03T15:00:00Z', end_time: '2026-01-03T16:00:00Z' }),
          entry(ticketIds.CH1),
          entry(ticketIds.T3), // Readable client, excluded ticket board.
          entry(otherWorkType, { work_item_type: 'ad_hoc' }),
          entry(outsideWindow, { work_date: '2026-01-02' }),
          entry(otherUser, { user_id: agentY }),
          entry(ticketIds.T2), // Readable board, excluded client.
          entry(ticketIds.T3, {
            work_date: '2026-01-04', start_time: '2026-01-04T15:00:00Z', end_time: '2026-01-04T16:00:00Z',
          }),
        ]);
        const { getTimeUtilizationReport } = await import('@alga-psa/reporting/actions/helpdeskReportActions');
        const range = { from: '2026-01-03', to: '2026-01-03', timeZone: 'America/New_York' };
        const report = await getTimeUtilizationReport(range);
        if (!('byWorkType' in report)) throw new Error(JSON.stringify(report));
        expect(report.rosterScope).toBe('self');
        expect(report.summary).toMatchObject({
          entries: 5, totalHours: 5, billableHours: 2.5, nonBillableHours: 2.5, billablePercent: 50,
        });
        const [ticketBucket, otherBucket] = report.byWorkType;
        expect(ticketBucket).toMatchObject({ label: 'ticket', count: 4 });
        expect(otherBucket).toMatchObject({ label: 'ad_hoc', count: 1 });
        expect(otherBucket.href).toBeUndefined();
        const pages = await Promise.all([drill(ticketBucket.href!, 1, 1), drill(ticketBucket.href!, 2, 1)]);
        expect(pages.map(page => page.totalCount)).toEqual([2, 2]);
        expect(pages.flatMap(page => page.tickets.map(row => row.ticket_id)).sort())
          .toEqual([ticketIds.CH1, ticketIds.T1].sort());

        const empty = await getTimeUtilizationReport({ ...range, from: '2026-01-04', to: '2026-01-04' });
        if (!('byWorkType' in empty)) throw new Error(JSON.stringify(empty));
        expect(empty.byWorkType[0]).toMatchObject({ label: 'ticket', count: 1 });
        expect(await drill(empty.byWorkType[0].href!)).toMatchObject({ totalCount: 0, tickets: [] });

        const params = new URL(ticketBucket.href!, 'http://tickets.test').searchParams;
        const filters = parseReturnFilters(params.toString());
        expect(await optimized.getTicketsForList({ ...base, where: filters.reportWhere })).toHaveProperty('permissionError');
        authMocks.hasPermission.mockImplementation(async (_user, resource) => resource !== 'reports');
        expect(await optimized.getTicketsForList(filters)).toHaveProperty('permissionError');
      } finally {
        allowAll();
        await db('time_entries').where({ tenant }).del();
        await db('tickets').where({ tenant }).whereIn('ticket_id', extraTickets).del();
      }
    });
  }, 30000);

  it('deduplicates readable email tickets across messages and channels, with independent event totals', async () => {
    await withClientOneRestriction(['ticket'], async bundle_id => {
      const tenant = fx.tenantId;
      const [first, second, empty] = [uuidv4(), uuidv4(), uuidv4()];
      await db('email_providers').insert([first, second, empty].map((id, index) => ({
        tenant, id, provider_type: 'google', provider_name: ['Intake', 'Support', 'Empty'][index],
        mailbox: `${['intake', 'support', 'empty'][index]}@example.test`, is_active: true, status: 'connected',
      })));
      const events = [
        { provider: first, ticket: 'T1', received: '2025-12-31T23:50:02Z', processed: '2026-01-02T00:00:00Z' },
        { provider: first, ticket: 'T1', received: '2025-12-31T23:40:02Z' },
        { provider: first, ticket: 'T2', status: 'failed', received: '2025-12-31T23:30:03Z' },
        { provider: first, ticket: 'CH1', received: '2025-12-31T23:30:08Z' },
        { provider: second, ticket: 'T1' },
        { provider: second, ticket: 'T3', received: '2025-12-31T23:05:04Z' },
        { provider: second, ticket: 'T5', received: '2025-12-31T23:00:06Z' },
        { provider: empty, ticket: 'T1', received: '2025-12-31T23:00:02Z', processed: '2026-01-05T00:00:00Z' },
      ] as const;
      const missingEntry = db('tickets').where({ tenant, ticket_id: fx.ticketIds.CH1 });
      const original = await missingEntry.clone().first('entered_at');
      try {
        await missingEntry.clone().update({ entered_at: null });
        await db('email_processed_messages').insert(events.map((event, i) => ({
          tenant, provider_id: event.provider, ticket_id: fx.ticketIds[event.ticket], message_id: `drill-email-${i}`,
          processed_at: 'processed' in event ? event.processed : '2026-01-03T12:00:00Z',
          received_at: 'received' in event ? event.received : null,
          processing_status: 'status' in event ? event.status : 'success',
        })));
        const { getEmailChannelHealthReport } = await import('@alga-psa/reporting/actions/helpdeskReportActions');
        const range = { from: '2026-01-02', to: '2026-01-04', timeZone: 'UTC' };
        const report = await getEmailChannelHealthReport(range);
        if (!('channels' in report)) throw new Error(JSON.stringify(report));
        expect(report.summary).toMatchObject({ processedEmails: 7, failedEmails: 1, ticketsCreated: 3, avgTicketCreationMinutes: 85 / 3 });
        expect(report.byStatus).toEqual([{ label: 'success', count: 6 }, { label: 'failed', count: 1 }]);
        const summary = await drill(report.ticketsHref!);
        expect(summary.totalCount).toBe(3);
        expect(summary.tickets.map(row => row.ticket_id).sort()).toEqual([fx.ticketIds.T1, fx.ticketIds.T3, fx.ticketIds.CH1].sort());
        expect((await drill(report.avgTicketCreationHref!)).tickets.map(row => row.ticket_id).sort())
          .toEqual([fx.ticketIds.T1, fx.ticketIds.T3].sort());
        for (const [provider, processedEmails, tickets, measured, average] of [
          [first, 4, ['T1', 'CH1'], ['T1'], 15],
          [second, 3, ['T1', 'T3'], ['T3'], 55],
          [empty, 0, [], [], null],
        ] as const) {
          const channel = report.channels.find(row => row.providerId === provider)!;
          expect(channel).toMatchObject({ processedEmails, ticketsCreated: tickets.length, avgTicketCreationMinutes: average });
          if (average === null) {
            expect(channel.avgTicketCreationHref).toBeUndefined();
          } else {
            expect((await drill(channel.avgTicketCreationHref!)).tickets.map(row => row.ticket_id))
              .toEqual(measured.map(name => fx.ticketIds[name]));
          }
          const population = await drill(channel.ticketsHref!);
          expect(population.totalCount).toBe(tickets.length);
          expect(population.tickets.map(row => row.ticket_id).sort()).toEqual(tickets.map(name => fx.ticketIds[name]).sort());
        }

        const beforeWindow = await getEmailChannelHealthReport({ ...range, from: '2026-01-01', to: '2026-01-01' });
        if (!('channels' in beforeWindow)) throw new Error(JSON.stringify(beforeWindow));
        expect(beforeWindow.summary.ticketsCreated).toBe(0);
        expect((await drill(beforeWindow.ticketsHref!)).tickets).toEqual([]);

        authMocks.hasPermission.mockImplementation(async (_user, resource) => resource !== 'reports');
        expect(await optimized.getTicketsForList(parseReturnFilters(new URL(report.ticketsHref!, 'http://tickets.test').searchParams.toString())))
          .toHaveProperty('permissionError');

        const ticketRule = db('authorization_bundle_rules').where({ tenant, bundle_id, resource_type: 'ticket' });
        const assignment = db('authorization_bundle_assignments').where({ tenant, bundle_id });
        await assignment.clone().del();
        allowAll();
        const unrestricted = await getEmailChannelHealthReport(range);
        if (!('channels' in unrestricted)) throw new Error(JSON.stringify(unrestricted));
        expect(unrestricted.summary).toMatchObject({
          processedEmails: 7, failedEmails: 1, ticketsCreated: 5, avgTicketCreationMinutes: 35,
        });
        expect(unrestricted.summary.avgProcessingMinutes).toBeCloseTo(3274.097222222222);
        expect(unrestricted.channels.map(row => [row.providerName, row.processedEmails, row.failedEmails, row.ticketsCreated, row.avgTicketCreationMinutes]))
          .toEqual([['Intake', 4, 1, 3, 20], ['Support', 3, 0, 3, 57.5], ['Empty', 0, 0, 0, null]]);
        expect((await drill(unrestricted.ticketsHref!)).tickets.map(row => row.ticket_id).sort())
          .toEqual(['T1', 'T2', 'T3', 'T5', 'CH1'].map(name => fx.ticketIds[name as TicketName]).sort());

        for (const profile of ['no ticket read', 'hidden ticket fields']) {
          if (profile === 'no ticket read') {
            authMocks.hasPermission.mockImplementation(async (_user, resource) => resource !== 'ticket');
          } else {
            allowAll();
            await assignment.clone().insert({
              tenant, bundle_id, target_type: 'user', target_id: fx.actorId, status: 'active',
            });
            await ticketRule.clone().update({
              constraint_key: 'hide_sensitive_fields',
              config: JSON.stringify({ selectedClientIds: [fx.c1], redactedFields: ['entered_at'] }),
            });
          }
          const limited = await getEmailChannelHealthReport(range);
          if (!('channels' in limited)) throw new Error(JSON.stringify(limited));
          expect(limited.summary).toEqual({
            ...report.summary, ticketsCreated: null, avgTicketCreationMinutes: null,
          });
          expect(limited.byStatus).toEqual(report.byStatus);
          expect(limited.channels).toEqual(report.channels.map(channel => ({
            ...channel, ticketsCreated: null, avgTicketCreationMinutes: null,
            ticketsHref: undefined, avgTicketCreationHref: undefined,
          })));
          expect(limited.ticketsHref).toBeUndefined();
          expect(limited.avgTicketCreationHref).toBeUndefined();
        }

        const ticketScope = await import('@alga-psa/shared/lib/ticketQuery/ticketPopulationScope');
        const failure = new Error('Unexpected ticket authorization query failure');
        const spy = vi.spyOn(ticketScope, 'resolveTicketPopulationScope').mockRejectedValueOnce(failure);
        try {
          await expect(getEmailChannelHealthReport(range)).rejects.toBe(failure);
        } finally {
          spy.mockRestore();
        }
      } finally {
        await missingEntry.clone().update(original!);
        allowAll();
        await db('email_processed_messages').where({ tenant }).whereIn('provider_id', [first, second, empty]).del();
        await db('email_providers').where({ tenant }).whereIn('id', [first, second, empty]).del();
      }
    });
  }, 30000);

  it('uses separate and exact Client Service Summary average samples', async () => {
    const tenant = fx.tenantId;
    const { sla_policy_id, priority_id } = await db('tickets').where({ tenant, ticket_id: fx.ticketIds.M }).first();
    const responsePolicy = uuidv4();
    const resolutionPolicy = uuidv4();
    await db('sla_policies').insert([responsePolicy, resolutionPolicy].map((id, index) => ({
      tenant, sla_policy_id: id, policy_name: `Single target ${index}`,
    })));
    const fields = ['sla_policy_id', 'sla_started_at', 'sla_response_at', 'sla_resolution_at', 'entered_at'];
    const tickets = db('tickets').where({ tenant });
    const original = await tickets.clone().select('ticket_id', ...fields);
    const set = (name: TicketName, patch: Record<string, unknown>) => tickets.clone().where({ ticket_id: fx.ticketIds[name] }).update(patch);
    try {
      await db('sla_policy_targets').insert([
        { tenant, sla_policy_id: responsePolicy, priority_id, response_time_minutes: 30 },
        { tenant, sla_policy_id: resolutionPolicy, priority_id, resolution_time_minutes: 120 },
      ]);
      const entered_at = '2026-01-03T12:00:00Z';
      const sla_started_at = entered_at;
      const sla_response_at = '2026-01-03T12:20:00Z';
      const sla_resolution_at = '2026-01-03T13:00:00Z';
      await set('M', { sla_policy_id: responsePolicy, entered_at, sla_started_at, sla_resolution_at });
      await set('CH2', { sla_policy_id: resolutionPolicy, entered_at, sla_started_at, sla_response_at });
      await set('T2', { sla_policy_id, entered_at, sla_response_at }); // no start; no matching target
      await set('T4', { sla_policy_id: responsePolicy, sla_started_at, sla_response_at, sla_resolution_at }); // outside window
      await set('T1', { sla_policy_id: responsePolicy, entered_at, sla_started_at, sla_response_at, sla_resolution_at }); // other client

      const { buildClientServiceSummary } = await import('@alga-psa/reporting/actions/report-actions/clientServiceSummary');
      const report = await buildClientServiceSummary(db, tenant, fx.c2, {
        rangeDays: 3, range: { from: '2026-01-02', to: '2026-01-04' },
      }, 'UTC', { sections: ['sla'], omitted: [], detail: true });
      expect(report.sla).toMatchObject({
        avgResponseMinutes: 20, avgResolutionMinutes: 60, targetResponseMinutes: 30, targetResolutionMinutes: 120,
      });
      for (const [key, ticket] of [
        ['avgResponse', 'CH2'], ['avgResolution', 'M'], ['targetResponse', 'M'], ['targetResolution', 'CH2'],
      ] as const) {
        const sample = await drill(report.sla!.links![key]);
        expect(sample.totalCount).toBe(1);
        expect(sample.tickets.map(row => row.ticket_id)).toEqual([fx.ticketIds[ticket]]);
      }
    } finally {
      for (const { ticket_id, ...patch } of original) await tickets.clone().where({ ticket_id }).update(patch);
      await db('sla_policy_targets').where({ tenant }).whereIn('sla_policy_id', [responsePolicy, resolutionPolicy]).del();
      await db('sla_policies').where({ tenant }).whereIn('sla_policy_id', [responsePolicy, resolutionPolicy]).del();
    }
  }, 30000);

  it('counts the complete readable population when rules require per-row authorization', async () => {
    await withClientOneRestriction(['ticket'], async bundle_id => {
      const tenant = fx.tenantId;
      // The SQL compiler cannot express this legacy constraint. The row kernel still
      // enforces the selected-client relationship on every candidate.
      await db('authorization_bundle_rules').where({ tenant, bundle_id }).update({ constraint_key: 'legacy_row_only' });
      const asOf = '2026-10-25T12:00:00.000Z';
      const tickets = db('tickets').where({ tenant });
      const fields = ['sla_policy_id', 'sla_started_at', 'sla_response_due_at', 'response_state'];
      const original = await tickets.clone().whereIn('ticket_id', [fx.ticketIds.CH1, fx.ticketIds.T3, fx.ticketIds.T1])
        .select('ticket_id', ...fields);
      const policy = await tickets.clone().where({ ticket_id: fx.ticketIds.M }).first('sla_policy_id');
      try {
        const timer = { sla_policy_id: policy.sla_policy_id, sla_started_at: '2026-10-25T09:00:00Z' };
        await tickets.clone().where({ ticket_id: fx.ticketIds.CH1 }).update({ ...timer, sla_response_due_at: asOf });
        await tickets.clone().where({ ticket_id: fx.ticketIds.T3 }).update({ ...timer, sla_response_due_at: '2026-10-25T11:59:59Z' });
        await tickets.clone().where({ ticket_id: fx.ticketIds.T1 }).update({ response_state: 'awaiting_client' });
        const filters = { ...base, bundleView: 'individual' as const };
        const snapshot = await optimized.getTicketsForList({ ...filters, quickStat: { key: 'open', asOf } }, 1, 1, true);
        if (!('tickets' in snapshot)) throw new Error(JSON.stringify(snapshot));
        expect(snapshot.tickets).toHaveLength(1);
        expect(snapshot.totalCount).toBe(3);
        const expected: Record<TicketStat, TicketName[]> = {
          open: ['CH1', 'T1', 'T3'], unassigned: ['CH1', 'T3'], awaitingCustomer: ['T1'],
          slaAtRisk: ['CH1'], slaBreached: ['T3'],
        };
        for (const [key, expectedNames] of Object.entries(expected)) {
          expect(snapshot.stats?.counts[key as TicketStat]).toBe(expectedNames.length);
          expect(await names({ ...filters, quickStat: { key: key as TicketStat, asOf } }))
            .toEqual({ names: expectedNames, total: expectedNames.length });
        }
      } finally {
        for (const { ticket_id, ...patch } of original) await tickets.clone().where({ ticket_id }).update(patch);
      }
    });
  }, 30000);

  it('aggregates and filters quick stats at the same instant inside the selected board', async () => {
    const asOf = '2026-10-25T12:00:00.000Z';
    const fields = ['sla_policy_id', 'sla_started_at', 'sla_response_due_at', 'sla_response_met', 'sla_resolution_due_at', 'response_state'];
    const policy = await db('tickets').where({ tenant: fx.tenantId, ticket_id: fx.ticketIds.M }).first('sla_policy_id');
    const targets = ['T1', 'CH1', 'M'] as const;
    const original = await db('tickets').where({ tenant: fx.tenantId }).whereIn('ticket_id', targets.map(name => fx.ticketIds[name])).select('ticket_id', ...fields);
    const set = (name: typeof targets[number], patch: Record<string, unknown>) =>
      db('tickets').where({ tenant: fx.tenantId, ticket_id: fx.ticketIds[name] }).update(patch);
    try {
      const timer = { sla_policy_id: policy.sla_policy_id, sla_started_at: '2026-10-25T09:00:00Z', sla_resolution_due_at: null };
      await set('T1', { ...timer, sla_response_due_at: '2026-10-25T13:00:00Z', response_state: 'awaiting_client' });
      await set('CH1', { ...timer, sla_response_due_at: asOf });
      await set('M', { ...timer, sla_response_due_at: '2026-10-25T11:59:59.999Z' });
      const filters: ITicketListFilters = { ...base, boardIds: [fx.b1], bundleView: 'individual' };
      const result = await optimized.getTicketsForList({ ...filters, quickStat: { key: 'open', asOf } }, 1, 30, true);
      if (!('tickets' in result)) throw new Error(JSON.stringify(result));
      expect(result.stats?.asOf).toBe(asOf);
      const expected: Record<TicketStat, TicketName[]> = {
        open: ['CH1', 'CH2', 'M', 'T1', 'T5'],
        unassigned: ['CH1', 'CH2', 'M', 'T5'],
        awaitingCustomer: ['T1'],
        slaAtRisk: ['CH1', 'T1'],
        slaBreached: ['M'],
      };
      for (const [key, ids] of Object.entries(expected)) {
        expect(result.stats?.counts[key as TicketStat]).toBe(ids.length);
        expect((await names({ ...filters, quickStat: { key: key as TicketStat, asOf } })).names).toEqual(ids);
      }
      expect((await names({ ...filters, boardIds: [fx.b2], quickStat: { key: 'slaBreached', asOf } })).names).toEqual([]);
    } finally {
      for (const { ticket_id, ...patch } of original) {
        await db('tickets').where({ tenant: fx.tenantId, ticket_id }).update(patch);
      }
    }
  }, 30000);

  it('refreshes the selected SLA population and evaluates ordinary due-date filters at the current time', async () => {
    const tenant = fx.tenantId;
    const ticket = db('tickets').where({ tenant, ticket_id: fx.ticketIds.T1 });
    const original = await ticket.clone().first('sla_policy_id', 'sla_started_at', 'sla_response_due_at', 'due_date');
    const policy = await db('tickets').where({ tenant, ticket_id: fx.ticketIds.M }).first('sla_policy_id');
    const deadline = '2026-10-25T12:00:00.000Z';
    const filters: ITicketListFilters = { ...base, assignedToIds: [fx.agentX], bundleView: 'individual' };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(deadline));
      await ticket.clone().update({
        sla_policy_id: policy.sla_policy_id, sla_started_at: '2026-10-25T09:00:00Z',
        sla_response_due_at: deadline, due_date: deadline,
      });
      const initial = await optimized.getTicketsForList(filters, 1, 1, true);
      if (!('tickets' in initial)) throw new Error(JSON.stringify(initial));
      expect(initial.stats?.counts).toMatchObject({ slaAtRisk: 1, slaBreached: 0 });
      const selected = { ...filters, quickStat: { key: 'slaAtRisk' as const, asOf: initial.stats!.asOf } };
      expect(await names(selected)).toEqual({ names: ['T1'], total: 1 });
      expect(await names({ ...selected, dueDateFilter: 'overdue' })).toEqual({ names: [], total: 0 });

      vi.setSystemTime(new Date('2026-10-25T12:01:00.000Z'));
      // An in-memory SLA snapshot does not freeze an ordinary due-date predicate.
      expect(await names({ ...selected, dueDateFilter: 'overdue' })).toEqual({ names: ['T1'], total: 1 });
      const refreshed = await optimized.getTicketsForList({
        ...filters, dueDateFilter: 'overdue', quickStat: { key: 'slaAtRisk' },
      }, 1, 1, true);
      if (!('tickets' in refreshed)) throw new Error(JSON.stringify(refreshed));
      expect(refreshed.stats?.asOf).toBe('2026-10-25T12:01:00.000Z');
      expect(refreshed.stats?.counts).toMatchObject({ open: 1, slaAtRisk: 0, slaBreached: 1 });
      expect(refreshed.tickets).toEqual([]);
      expect(refreshed.totalCount).toBe(refreshed.stats?.counts.slaAtRisk);
      expect(await names({ ...filters, dueDateFilter: 'overdue', quickStat: { key: 'slaBreached', asOf: refreshed.stats?.asOf } }))
        .toEqual({ names: ['T1'], total: refreshed.stats?.counts.slaBreached });
    } finally {
      vi.useRealTimers();
      await ticket.clone().update(original);
    }
  }, 30000);

});
