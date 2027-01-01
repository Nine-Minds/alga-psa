import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectReadableRecord } from '@alga-psa/authorization/recordProjection';
import { TicketService } from '../../../lib/api/services/TicketService';
import { getTicketById } from '@alga-psa/tickets/actions/ticketActions';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

const state = vi.hoisted(() => ({
  db: null as any,
  user: null as any,
  redactedFields: [] as string[],
}));

// Supply an authenticated, unrestricted reader; keep SQL joins and response projection real.
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: state.db, tenant: state.user.tenant }),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/auth')>(),
  withAuth: (action: any) => (...args: any[]) => action(state.user, { tenant: state.user.tenant }, ...args),
}));
vi.mock('@alga-psa/formatting/avatarUtils', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/formatting/avatarUtils')>(),
  getClientLogoUrl: async () => null,
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
// This SQLite fixture exercises response SQL. PostgreSQL suites exercise the authorization snapshot and locks.
vi.mock('@alga-psa/authorization/bundles/service', async original => ({
  ...await original<typeof import('@alga-psa/authorization/bundles/service')>(),
  loadAuthorizationEvaluationSnapshot: async () => ({
    roleIds: [], teamIds: [], managedUserIds: [], portfolioClientIds: [], rules: [],
  }),
}));
vi.mock('@alga-psa/authorization/subject', () => ({ resolveAuthorizationSubject: async () => ({}) }));
vi.mock('@alga-psa/authorization/kernel', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/authorization/kernel')>(),
  createAuthorizationKernel: () => ({
    authorizeResource: async () => ({ allowed: true, redactedFields: state.redactedFields }),
  }),
}));
vi.mock('../../../lib/api/controllers/authorizationKernel', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  createPredicateGuard: async () => ({ readable: () => true }),
}));
vi.mock('@alga-psa/shared/lib/humanWork/seatAssigneeAudience', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  resolveSeatAssigneeAudience: async () => null,
  restrictToSeatAudience: (query: unknown) => query,
}));
vi.mock('@alga-psa/tags/lib/loadDisplayTags', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  loadDisplayTagsForEntities: async () => new Map(),
}));

describe('T290: ticket responses derive ITIL level from the tenant priority', () => {
  const tenant = randomUUID(), foreignTenant = randomUUID();
  const ticketId = randomUUID();
  let fixture: ReturnType<typeof itilSqliteKnex>;
  let service: TicketService;
  let context: any;

  beforeEach(async () => {
    fixture = itilSqliteKnex();
    state.db = fixture.db;
    state.user = { user_id: randomUUID(), user_type: 'internal', tenant };
    state.redactedFields = [];
    context = { tenant, userId: state.user.user_id, user: state.user };

    // Only adapt PostgreSQL syntax unrelated to priority selection. The phone table is empty,
    // so removing DISTINCT ON cannot change this fixture's results. This is not a phone test.
    const execute = (fixture.db.client as any)._query;
    (fixture.db.client as any)._query = (connection: unknown, query: any) => {
      query.sql = query.sql.replace(/::int\b/g, '').replace(/distinct on \([^)]+\)/gi, 'distinct');
      query.sql = query.sql.replace(/\bjson_build_object\(/gi, 'json_object(');
      return execute(connection, query).then((result: any) => {
        // pg decodes JSON columns automatically. SQLite returns JSON text.
        for (const row of result.response.rows) {
          for (const column of ['location_address_parts', 'attributes']) {
            if (typeof row[column] === 'string') row[column] = JSON.parse(row[column]);
          }
        }
        return result;
      });
    };
    (fixture.db.client.constructor as any).prototype._query = (fixture.db.client as any)._query;
    fixture.sqlite.function('GREATEST', { varargs: true }, (...values: any[]) =>
      values.filter(value => value !== null).sort().at(-1) ?? null);
    fixture.sqlite.exec(`
      CREATE TABLE tickets (tenant text, ticket_id text, ticket_number text, title text,
        priority_id text, itil_priority_level integer, itil_impact integer, itil_urgency integer,
        board_id text, client_id text, contact_name_id text, status_id text, category_id text,
        subcategory_id text, master_ticket_id text, entered_by text, assigned_to text,
        assigned_team_id text, location_id text, entered_at text, updated_at text,
        duplicated_from_ticket_id text, created_from_template_id text, contact_group_id text);
      CREATE TABLE priorities (tenant text, priority_id text, priority_name text, itil_priority_level integer);
      CREATE TABLE clients (tenant text, client_id text, client_name text);
      CREATE TABLE contacts (tenant text, contact_name_id text, full_name text, email text);
      CREATE TABLE client_portal_visibility_groups (tenant text, group_id text, name text);
      CREATE TABLE statuses (tenant text, status_id text, name text, is_closed integer);
      CREATE TABLE categories (tenant text, category_id text, category_name text);
      CREATE TABLE boards (tenant text, board_id text, board_name text);
      CREATE TABLE users (tenant text, user_id text, first_name text, last_name text,
        email text, username text, is_inactive integer, user_type text, phone text,
        phone_extension text, timezone text, contact_id text, icon text, created_at text,
        updated_at text, two_factor_enabled integer, two_factor_required_new_device integer,
        is_google_user integer, reports_to text, last_login_at text, last_login_method text);
      CREATE TABLE ticket_templates (tenant text, template_id text, name text);
      CREATE TABLE ticket_resources (tenant text, ticket_id text);
      CREATE TABLE comments (tenant text, ticket_id text, thread_id text, created_at text, deleted_at text, publish_state text);
      CREATE TABLE comment_threads (tenant text, thread_id text, conversation_id text);
      CREATE TABLE client_locations (tenant text, client_id text, location_id text, is_default integer,
        location_name text, address_line1 text, address_line2 text, address_line3 text, city text, state_province text,
        postal_code text, country_name text, email text, phone text);
      CREATE TABLE contact_phone_numbers (tenant text, contact_name_id text, phone_number text,
        is_default integer, updated_at text, created_at text, contact_phone_number_id text);
    `);
    await fixture.db('tickets').insert({
      tenant, ticket_id: ticketId, ticket_number: 'T-1', title: 'Priority projection',
      priority_id: 'itil', itil_priority_level: 1, itil_impact: 3, itil_urgency: 3,
    });
    await fixture.db('priorities').insert([
      { tenant, priority_id: 'itil', priority_name: 'Renamed low priority', itil_priority_level: 5 },
      { tenant, priority_id: 'custom', priority_name: 'Custom priority', itil_priority_level: null },
      // Duplicate ids deliberately prove the join cannot borrow another tenant's level.
      { tenant: foreignTenant, priority_id: 'itil', priority_name: 'Foreign priority', itil_priority_level: 2 },
      { tenant: foreignTenant, priority_id: 'foreign-only', priority_name: 'Foreign only', itil_priority_level: 4 },
    ]);
    service = new TicketService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: fixture.db });
    vi.spyOn(service, 'getTicketDocuments').mockResolvedValue([]);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fixture.close();
  });

  const read = async (surface: string) => {
    if (surface === 'action detail') return getTicketById(ticketId);
    if (surface === 'REST detail') {
      const ticket = await service.getById(ticketId, context);
      if (!ticket) throw new Error('Expected the fixture ticket to remain readable');
      return ticket;
    }
    const result = await service.list({ sort: 'title' }, context);
    expect(result.total).toBe(1);
    expect(result.data).toHaveLength(1);
    return result.data[0];
  };

  it('returns formatted location and description without exposing intermediate address fields', async () => {
    fixture.sqlite.exec('ALTER TABLE tickets ADD COLUMN attributes text');
    const clientId = randomUUID();
    const locationId = randomUUID();
    await fixture.db('clients').insert({ tenant, client_id: clientId, client_name: 'Address review' });
    await fixture.db('client_locations').insert({
      tenant, client_id: clientId, location_id: locationId,
      address_line1: '2315 W Ayleen St', address_line2: '\t\n',
      address_line3: ' Suite 4 ', city: 'Tampa', country_name: 'United States',
    });
    await fixture.db('tickets').where({ tenant, ticket_id: ticketId }).update({
      client_id: clientId, location_id: locationId,
      attributes: JSON.stringify({ description: 'Address review' }),
    });

    const ticket = await read('REST detail');
    expect(ticket).toMatchObject({
      location_address: '2315 W Ayleen St, Suite 4, Tampa, United States',
      description_html: '<p>Address review</p>',
    });
    expect(ticket).not.toHaveProperty('location_address_parts');
  });

  describe.each(['REST list', 'REST detail', 'action detail'])('%s', surface => {
    it.each([
      { stored: 1, priority: 'itil', expected: 5 },
      { stored: null, priority: 'itil', expected: 5 },
      { stored: 1, priority: 'custom', expected: null },
      { stored: 1, priority: 'missing', expected: null },
      { stored: 1, priority: 'foreign-only', expected: null },
      { stored: 1, priority: null, expected: null },
    ])('returns $expected for legacy $stored and priority $priority', async ({ stored, priority, expected }) => {
      await fixture.db('tickets').where({ tenant, ticket_id: ticketId })
        .update({ itil_priority_level: stored, priority_id: priority });

      // REST controllers use this same projector. Serialize the final response so a missing
      // value (undefined) cannot accidentally pass as the required explicit null.
      const response = JSON.parse(JSON.stringify(projectReadableRecord('ticket', await read(surface), [])));
      expect(response).toMatchObject({ ticket_id: ticketId, itil_priority_level: expected });
      expect(await fixture.db('tickets').where({ tenant, ticket_id: ticketId }).first())
        .toMatchObject({ itil_priority_level: stored, priority_id: priority, itil_impact: 3, itil_urgency: 3 });
    });

    it('keeps the derived field subject to response redaction', async () => {
      state.redactedFields = ['itil_priority_level'];
      const response = JSON.parse(JSON.stringify(projectReadableRecord(
        'ticket', await read(surface), state.redactedFields,
      )));
      expect(response).not.toHaveProperty('itil_priority_level');
    });
  });
});
