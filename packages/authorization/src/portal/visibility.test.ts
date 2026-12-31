import { afterAll, describe, expect, it } from 'vitest';
import knexFactory from 'knex';
import {
  applyAssetVisibilityFilter,
  applyProjectVisibilityFilter,
  applyServiceRequestVisibilityFilter,
  resolveServiceRequestAllowedContactIds,
  serviceRequestMatchesVisibility,
  type ServiceRequestVisibilityScope,
  assetMatchesVisibility,
  projectMatchesVisibility,
  applyTicketVisibilityFilter,
  extractActiveWatcherContactIds,
  ticketMatchesVisibility,
  type TicketVisibilityScope,
} from './visibility';
import {
  compileRelationshipTemplateSql,
  evaluateRelationshipTemplate,
  type RelationshipSqlAdapter,
} from '../kernel';

const db = knexFactory({ client: 'pg' });
afterAll(async () => {
  await db.destroy();
});

const base: TicketVisibilityScope = {
  effectiveTicketScope: 'contact',
  contactId: 'c1',
  clientId: 'cl1',
  visibleBoardIds: ['b1', 'b2'],
};
const columns = { boardColumn: 't.board_id', contactColumn: 't.contact_name_id' };
const profileColumns = { ...columns, billingProfileColumn: 't.billing_profile_id' };
const allColumns = { ...profileColumns, watchListColumn: 't.attributes', contactGroupColumn: 't.contact_group_id' };

const sqlFor = (scope: TicketVisibilityScope, cols = columns) =>
  applyTicketVisibilityFilter(db('tickets as t').select('*'), scope, cols).toString();

describe('applyTicketVisibilityFilter: no-grant SQL is byte-identical to the pre-extraction filter', () => {
  // Expected strings were captured from the implementation in
  // packages/tickets/src/lib/clientPortalVisibility.ts before it moved.
  it('contact scope, no grants', () => {
    const expected =
      `select * from "tickets" as "t" where "t"."board_id" in ('b1', 'b2') and "t"."contact_name_id" = 'c1'`;
    expect(sqlFor(base)).toBe(expected);
    // A call site that knows about profiles but the contact has no grant.
    expect(sqlFor(base, profileColumns)).toBe(expected);
    // A watch-capable call site where the resolver granted nothing.
    expect(sqlFor({ ...base, watchGrant: false }, allColumns)).toBe(expected);
    // visibleContactIds that is just the contact itself is not a grant.
    expect(sqlFor({ ...base, visibleContactIds: ['c1'] }, allColumns)).toBe(expected);
  });

  it('a call site that omits the adapter columns narrows, never widens', () => {
    const expected =
      `select * from "tickets" as "t" where "t"."board_id" in ('b1', 'b2') and "t"."contact_name_id" = 'c1'`;
    const granted: TicketVisibilityScope = {
      ...base,
      grantedTicketProfileIds: ['p1'],
      watchGrant: true,
      visibilityGroupIds: ['g1'],
    };
    expect(sqlFor(granted, columns)).toBe(expected);
    expect(sqlFor(granted, { ...columns, contactGroupColumn: 't.contact_group_id' })).not.toBe(expected);
    expect(sqlFor(granted, { ...columns, billingProfileColumn: 't.billing_profile_id' })).not.toBe(expected);
    expect(sqlFor(granted, { ...columns, watchListColumn: 't.attributes' })).not.toBe(expected);
  });

  it('billing-profile grants', () => {
    expect(
      sqlFor({ ...base, grantedTicketProfileIds: ['p1', 'p2'], defaultBillingProfileId: 'p9' }, profileColumns)
    ).toBe(
      `select * from "tickets" as "t" where "t"."board_id" in ('b1', 'b2') and ("t"."contact_name_id" = 'c1' or "t"."billing_profile_id" in ('p1', 'p2'))`
    );
    expect(
      sqlFor({ ...base, grantedTicketProfileIds: ['p1', 'p9'], defaultBillingProfileId: 'p9' }, profileColumns)
    ).toBe(
      `select * from "tickets" as "t" where "t"."board_id" in ('b1', 'b2') and ("t"."contact_name_id" = 'c1' or "t"."billing_profile_id" in ('p1', 'p9') or "t"."billing_profile_id" is null)`
    );
  });

  it('board edge cases and client scope', () => {
    expect(sqlFor({ ...base, visibleBoardIds: null })).toBe(
      `select * from "tickets" as "t" where "t"."contact_name_id" = 'c1'`
    );
    expect(sqlFor({ ...base, visibleBoardIds: [] })).toBe(`select * from "tickets" as "t" where 1 = 0`);
    expect(sqlFor({ ...base, effectiveTicketScope: 'client' })).toBe(
      `select * from "tickets" as "t" where "t"."board_id" in ('b1', 'b2')`
    );
  });

  it('hierarchy and watcher grants widen the contact predicate', () => {
    expect(sqlFor({ ...base, visibleContactIds: ['c1', 'c2', 'c3'] })).toBe(
      `select * from "tickets" as "t" where "t"."board_id" in ('b1', 'b2') and "t"."contact_name_id" in ('c1', 'c2', 'c3')`
    );
    expect(sqlFor({ ...base, watchGrant: true }, allColumns)).toBe(
      `select * from "tickets" as "t" where "t"."board_id" in ('b1', 'b2') and ("t"."contact_name_id" = 'c1' or ("t"."attributes" -> 'watch_list') @> '[{"entity_type":"contact","entity_id":"c1","active":true}]'::jsonb)`
    );
  });

  it('contact groups admit their tickets under contact scope, after the board restriction', () => {
    const inGroups = { ...base, visibilityGroupIds: ['g1', 'g2'] };
    expect(sqlFor(inGroups, allColumns)).toBe(
      `select * from "tickets" as "t" where "t"."board_id" in ('b1', 'b2') and ("t"."contact_name_id" = 'c1' or "t"."contact_group_id" in ('g1', 'g2'))`
    );
    expect(sqlFor({ ...inGroups, visibilityGroupIds: [] }, allColumns)).toBe(sqlFor(base, allColumns));
    expect(sqlFor({ ...inGroups, visibleBoardIds: [] }, allColumns)).toBe(`select * from "tickets" as "t" where 1 = 0`);
    expect(sqlFor({ ...inGroups, effectiveTicketScope: 'client' }, allColumns)).toBe(
      sqlFor({ ...base, effectiveTicketScope: 'client' }, allColumns)
    );
  });

  it('rejects an unusable context', () => {
    expect(() => sqlFor({ ...base, effectiveTicketScope: 'bogus' as never })).toThrow(/invalid effective scope/);
    expect(() => sqlFor({ ...base, contactId: '' })).toThrow(/requires a contact/);
  });
});

describe('ticketMatchesVisibility', () => {
  const record = { clientId: 'cl1', boardId: 'b1', contactId: 'c1' };

  it('requires the same client and an allowed board', () => {
    expect(ticketMatchesVisibility(record, base)).toBe(true);
    expect(ticketMatchesVisibility({ ...record, clientId: 'other' }, base)).toBe(false);
    expect(ticketMatchesVisibility({ ...record, boardId: 'b9' }, base)).toBe(false);
    expect(ticketMatchesVisibility({ ...record, boardId: null }, base)).toBe(false);
    expect(ticketMatchesVisibility(record, { ...base, visibleBoardIds: null })).toBe(true);
    expect(ticketMatchesVisibility(record, { ...base, visibleBoardIds: [] })).toBe(false);
    expect(ticketMatchesVisibility(null, base)).toBe(false);
    expect(ticketMatchesVisibility(record, null)).toBe(false);
  });

  it('client scope sees contact-less tickets, contact scope does not', () => {
    const noContact = { ...record, contactId: null };
    expect(ticketMatchesVisibility(noContact, { ...base, effectiveTicketScope: 'client' })).toBe(true);
    expect(ticketMatchesVisibility(noContact, base)).toBe(false);
  });

  it('reports are visible only through visibleContactIds', () => {
    const report = { ...record, contactId: 'c2' };
    expect(ticketMatchesVisibility(report, base)).toBe(false);
    expect(ticketMatchesVisibility(report, { ...base, visibleContactIds: ['c1', 'c2'] })).toBe(true);
  });

  it('billing-profile grants, including the NULL-profile rule', () => {
    const scope = { ...base, grantedTicketProfileIds: ['p1'], defaultBillingProfileId: 'p1' };
    const other = { ...record, contactId: 'c9' };
    expect(ticketMatchesVisibility({ ...other, billingProfileId: 'p1' }, scope)).toBe(true);
    expect(ticketMatchesVisibility({ ...other, billingProfileId: 'p2' }, scope)).toBe(false);
    expect(ticketMatchesVisibility({ ...other, billingProfileId: null }, scope)).toBe(true);
    // Column not loaded: never widens.
    expect(ticketMatchesVisibility({ ...other }, scope)).toBe(false);
    // NULL profile only counts when the default profile is the granted one.
    expect(
      ticketMatchesVisibility({ ...other, billingProfileId: null }, { ...scope, defaultBillingProfileId: 'p9' })
    ).toBe(false);
  });

  it('watchers see a ticket only with the grant and an own entry', () => {
    const other = { ...record, contactId: 'c9', watcherContactIds: ['c1'] };
    expect(ticketMatchesVisibility(other, base)).toBe(false);
    expect(ticketMatchesVisibility(other, { ...base, watchGrant: true })).toBe(true);
    expect(
      ticketMatchesVisibility({ ...other, watcherContactIds: ['c2'] }, { ...base, watchGrant: true })
    ).toBe(false);
  });

  it('a group ticket is visible to a member, within the boards and the client', () => {
    const shared = { ...record, contactId: 'c9', contactGroupId: 'g1' };
    const member = { ...base, visibilityGroupIds: ['g1'] };
    expect(ticketMatchesVisibility(shared, member)).toBe(true);
    expect(ticketMatchesVisibility({ ...shared, contactId: null }, member)).toBe(true);
    // Absent membership or a column that was not loaded never widens.
    expect(ticketMatchesVisibility(shared, base)).toBe(false);
    expect(ticketMatchesVisibility({ ...shared, contactGroupId: undefined }, member)).toBe(false);
    expect(ticketMatchesVisibility({ ...shared, contactGroupId: 'g2' }, member)).toBe(false);
    expect(ticketMatchesVisibility({ ...shared, boardId: 'b9' }, member)).toBe(false);
    expect(ticketMatchesVisibility({ ...shared, clientId: 'cl2' }, member)).toBe(false);
    // A manager gets nothing from a group that only a report is in.
    expect(ticketMatchesVisibility(shared, { ...base, visibleContactIds: ['c1', 'c2'] })).toBe(false);
  });
});

describe('extractActiveWatcherContactIds', () => {
  it('keeps only active contact entries with a resolved entity_id', () => {
    expect(
      extractActiveWatcherContactIds({
        watch_list: [
          { email: 'a@x.com', active: true, entity_type: 'contact', entity_id: 'c1' },
          { email: 'b@x.com', active: false, entity_type: 'contact', entity_id: 'c2' },
          { email: 'c@x.com', active: true, entity_type: 'user', entity_id: 'u1' },
          { email: 'd@x.com', active: true },
          { email: 'e@x.com', active: true, entity_type: 'contact' },
        ],
      })
    ).toEqual(['c1']);
    expect(extractActiveWatcherContactIds(null)).toEqual([]);
    expect(extractActiveWatcherContactIds({ watch_list: 'nope' })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Parity: the SQL filter, the kernel `matches` and the kernel `compileSql`
// must agree. SQL cannot be executed here (the DB-backed suite does that), so
// the kernel SQL is pinned to be exactly the client restriction plus the shared
// filter's output, and `matches` is pinned against the same decision table.
// ---------------------------------------------------------------------------
describe('kernel contact_visibility parity with the shared predicate', () => {
  const adapter: RelationshipSqlAdapter = {
    ownerColumn: 't.entered_by',
    clientColumn: 't.client_id',
    boardColumn: 't.board_id',
    contactColumn: 't.contact_name_id',
    billingProfileColumn: 't.billing_profile_id',
    watchListColumn: 't.attributes',
    contactGroupColumn: 't.contact_group_id',
    teamColumn: 't.assigned_team_id',
    applyAssignedUsers() {
      /* not used by contact_visibility */
    },
  };
  const subject = { tenant: 'tenant-1', userId: 'u1', userType: 'client' as const };

  const kernelSql = (scope: TicketVisibilityScope | null, ad = adapter) => {
    const query = db('tickets as t').select('*');
    query.where(function (this: typeof query) {
      compileRelationshipTemplateSql(this, 'contact_visibility', { subject, contactVisibility: scope, adapter: ad });
    });
    return query.toString();
  };

  const scopes: Array<[string, TicketVisibilityScope]> = [
    ['contact, no grants', base],
    ['contact, boards unrestricted', { ...base, visibleBoardIds: null }],
    ['client scope', { ...base, effectiveTicketScope: 'client' }],
    ['contact, profile grant', { ...base, grantedTicketProfileIds: ['p1'], defaultBillingProfileId: 'p1' }],
    ['contact, hierarchy', { ...base, visibleContactIds: ['c1', 'c2'] }],
    ['contact, watcher', { ...base, watchGrant: true }],
    ['contact, in groups', { ...base, visibilityGroupIds: ['g1'] }],
    [
      'contact, everything',
      {
        ...base,
        visibleContactIds: ['c1', 'c2'],
        grantedTicketProfileIds: ['p1'],
        defaultBillingProfileId: 'p1',
        watchGrant: true,
        visibilityGroupIds: ['g1'],
      },
    ],
  ];

  it.each(scopes)('compileSql = client restriction + shared filter (%s)', (_name, scope) => {
    const shared = applyTicketVisibilityFilter(db('tickets as t').select('*'), scope, allColumns).toString();
    const wherePart = shared.slice(shared.indexOf(' where ') + ' where '.length);
    expect(kernelSql(scope)).toBe(
      `select * from "tickets" as "t" where ("t"."client_id" = 'cl1' and ${wherePart})`
    );
  });

  it('compileSql fails closed when the context is missing or the adapter is incomplete', () => {
    expect(kernelSql(null)).toBe(`select * from "tickets" as "t" where (1 = 0)`);
    expect(kernelSql(base, { ...adapter, contactColumn: undefined })).toBe(
      `select * from "tickets" as "t" where ("t"."client_id" = 'cl1' and "t"."board_id" in ('b1', 'b2') and 1 = 0)`
    );
    // No billing/watch/group columns on the adapter: grants cannot widen.
    const granted = { ...base, grantedTicketProfileIds: ['p1'], watchGrant: true, visibilityGroupIds: ['g1'] };
    expect(kernelSql(granted, { ...adapter, billingProfileColumn: undefined, watchListColumn: undefined, contactGroupColumn: undefined })).toBe(
      kernelSql(base)
    );
  });

  const records = [
    { name: 'own', record: { clientId: 'cl1', boardId: 'b1', contactId: 'c1' } },
    { name: 'report', record: { clientId: 'cl1', boardId: 'b1', contactId: 'c2' } },
    { name: 'peer', record: { clientId: 'cl1', boardId: 'b1', contactId: 'c3' } },
    { name: 'no contact', record: { clientId: 'cl1', boardId: 'b1', contactId: null } },
    { name: 'wrong board', record: { clientId: 'cl1', boardId: 'b9', contactId: 'c1' } },
    { name: 'other client', record: { clientId: 'cl2', boardId: 'b1', contactId: 'c1' } },
    { name: 'profile p1', record: { clientId: 'cl1', boardId: 'b1', contactId: 'c3', billingProfileId: 'p1' } },
    { name: 'no profile', record: { clientId: 'cl1', boardId: 'b1', contactId: 'c3', billingProfileId: null } },
    { name: 'watched', record: { clientId: 'cl1', boardId: 'b1', contactId: 'c3', watcherContactIds: ['c1'] } },
    { name: 'group g1', record: { clientId: 'cl1', boardId: 'b1', contactId: 'c3', contactGroupId: 'g1' } },
    { name: 'group g2', record: { clientId: 'cl1', boardId: 'b1', contactId: 'c3', contactGroupId: 'g2' } },
  ];

  it.each(scopes)('kernel matches = shared predicate (%s)', (_name, scope) => {
    for (const { name, record } of records) {
      expect(
        evaluateRelationshipTemplate('contact_visibility', {
          subject,
          resource: { type: 'ticket', action: 'read' },
          record,
          contactVisibility: scope,
        }),
        name
      ).toBe(ticketMatchesVisibility(record, scope));
    }
  });
});

describe('asset and project visibility filters', () => {
  const owned = { contactId: 'c1', clientId: 'cl1' };
  const assetCols = { contactColumn: 'assets.contact_name_id', clientColumn: 'assets.client_id' };
  const projectCols = { contactColumn: 'projects.contact_name_id', clientColumn: 'projects.client_id' };
  const assetSql = (ctx: Parameters<typeof applyAssetVisibilityFilter>[1]) =>
    applyAssetVisibilityFilter(db('assets').select('*'), ctx, assetCols).toString();
  const projectSql = (ctx: Parameters<typeof applyProjectVisibilityFilter>[1]) =>
    applyProjectVisibilityFilter(db('projects').select('*'), ctx, projectCols).toString();

  it('client scope is just the client restriction', () => {
    expect(assetSql({ ...owned, effectiveAssetScope: 'client' })).toBe(
      `select * from "assets" where "assets"."client_id" = 'cl1'`
    );
    expect(projectSql({ ...owned, effectiveProjectScope: 'client' })).toBe(
      `select * from "projects" where "projects"."client_id" = 'cl1'`
    );
  });

  it('contact scope restricts to me and my reports; unassigned rows never match', () => {
    expect(assetSql({ ...owned, effectiveAssetScope: 'contact' })).toBe(
      `select * from "assets" where "assets"."client_id" = 'cl1' and "assets"."contact_name_id" = 'c1'`
    );
    expect(projectSql({ ...owned, effectiveProjectScope: 'contact', visibleContactIds: ['c1', 'c2'] })).toBe(
      `select * from "projects" where "projects"."client_id" = 'cl1' and "projects"."contact_name_id" in ('c1', 'c2')`
    );
  });

  it('an absent effective scope narrows, and the scopes are independent', () => {
    expect(assetSql({ ...owned })).toBe(assetSql({ ...owned, effectiveAssetScope: 'contact' }));
    expect(projectSql({ ...owned })).toBe(projectSql({ ...owned, effectiveProjectScope: 'contact' }));
    // Contact-scoped devices do not make projects contact-scoped.
    expect(projectSql({ ...owned, effectiveAssetScope: 'contact', effectiveProjectScope: 'client' })).toBe(
      `select * from "projects" where "projects"."client_id" = 'cl1'`
    );
  });

  it('a context with no client matches nothing', () => {
    expect(assetSql({ contactId: 'c1', clientId: '', effectiveAssetScope: 'client' })).toContain('1 = 0');
  });

  const records = [
    { name: 'own', record: { clientId: 'cl1', contactId: 'c1' } },
    { name: 'report', record: { clientId: 'cl1', contactId: 'c2' } },
    { name: 'peer', record: { clientId: 'cl1', contactId: 'c3' } },
    { name: 'unassigned', record: { clientId: 'cl1', contactId: null } },
    { name: 'other client', record: { clientId: 'cl2', contactId: 'c1' } },
  ];

  it('the in-memory predicates agree with the SQL semantics', () => {
    const contactScoped = { ...owned, visibleContactIds: ['c1', 'c2'], effectiveAssetScope: 'contact' as const, effectiveProjectScope: 'contact' as const };
    const clientScoped = { ...owned, effectiveAssetScope: 'client' as const, effectiveProjectScope: 'client' as const };
    const names = (fn: typeof assetMatchesVisibility, ctx: typeof contactScoped | typeof clientScoped) =>
      records.filter(({ record }) => fn(record, ctx)).map(({ name }) => name);
    for (const fn of [assetMatchesVisibility, projectMatchesVisibility]) {
      expect(names(fn, contactScoped)).toEqual(['own', 'report']);
      expect(names(fn, clientScoped)).toEqual(['own', 'report', 'peer', 'unassigned']);
    }
    expect(assetMatchesVisibility(records[0].record, null)).toBe(false);
  });
});

// The workspace grants are resolved to id lists by the context builder
// (visibility.server.ts) rather than correlated in SQL: CitusDB refuses to push
// down a subquery that correlates on the distribution column, so the predicates
// below must stay plain `IN (...)` restrictions with no subquery at all.
describe('applyTicketVisibilityFilter: shared-workspace tickets (FR-E7b)', () => {
  const workspaceColumns = {
    ...allColumns,
    sharedWorkspaceTickets: {
      ticketIdColumn: 't.ticket_id',
      closedColumn: 't.is_closed',
    },
  };
  const withIds = (scope: TicketVisibilityScope, ids = ['tk1', 'tk2']) => ({ ...scope, workspaceTicketIds: ids });

  it('T155: admits a colleague\u2019s ticket on a workspace the contact uses', () => {
    const sql = sqlFor(withIds({ ...base, visibleContactIds: ['c1', 'c2'] }), workspaceColumns);

    expect(sql).toBe(
      `select * from "tickets" as "t" where "t"."board_id" in ('b1', 'b2') and ("t"."contact_name_id" in ('c1', 'c2')` +
        ` or ("t"."ticket_id" in ('tk1', 'tk2') and "t"."is_closed" IS NOT TRUE))`
    );
    // Citus-safety is the whole point of the id list: no correlated subquery.
    expect(sql).not.toContain('exists');
    expect(sql).not.toContain('select 1');
  });

  it('T156: restricts the inclusion to OPEN tickets', () => {
    const sql = sqlFor(withIds(base), workspaceColumns);

    // Without this predicate a closed ticket about the hot desk stays visible
    // to whoever occupies it next, which FR-E7b does not grant.
    expect(sql).toContain(`("t"."ticket_id" in ('tk1', 'tk2') and "t"."is_closed" IS NOT TRUE)`);
  });

  it('T156: omitting the option (the write gate) emits no workspace clause', () => {
    const writeGate = sqlFor(withIds({ ...base, watchGrant: true }), allColumns);
    const readGate = sqlFor(withIds({ ...base, watchGrant: true }), workspaceColumns);

    expect(readGate).toContain(`"t"."ticket_id" in ('tk1', 'tk2')`);
    expect(writeGate).not.toContain('ticket_id');
    expect(writeGate).not.toContain('is_closed');
    // Requester and watcher still pass, which is what a write gate must allow.
    expect(writeGate).toContain(`"t"."contact_name_id" = 'c1'`);
    expect(writeGate).toContain('watch_list');
  });

  it('T155: a context that resolved no workspace tickets narrows', () => {
    const noGrant = sqlFor(base, workspaceColumns);
    const emptyGrant = sqlFor(withIds(base, []), workspaceColumns);
    const plain = sqlFor(base, allColumns);

    expect(noGrant).toBe(plain);
    expect(emptyGrant).toBe(plain);
  });

  it('T157: client ticket scope is unaffected by the workspace inclusion', () => {
    const clientScoped = sqlFor(withIds({ ...base, effectiveTicketScope: 'client' }), workspaceColumns);

    expect(clientScoped).not.toContain('ticket_id');
    expect(clientScoped).not.toContain('contact_name_id');
  });
});

describe('applyAssetVisibilityFilter: shared-workspace assets (FR-E7)', () => {
  const workspaceCols = {
    contactColumn: 'assets.contact_name_id',
    clientColumn: 'assets.client_id',
    sharedWorkspace: { sharedWorkspaceIdColumn: 'assets.asset_id' },
  };
  const sql = (ctx: Parameters<typeof applyAssetVisibilityFilter>[1], cols = workspaceCols) =>
    applyAssetVisibilityFilter(db('assets').select('*'), ctx, cols).toString();
  const contactScoped = {
    contactId: 'c1',
    clientId: 'cl1',
    effectiveAssetScope: 'contact' as const,
    workspaceAssetIds: ['a1', 'a2'],
  };

  it('T118: contact scope admits a workspace asset the contact is a user of', () => {
    const generated = sql(contactScoped);

    expect(generated).toBe(
      `select * from "assets" where "assets"."client_id" = 'cl1'` +
        ` and ("assets"."contact_name_id" in ('c1') or "assets"."asset_id" in ('a1', 'a2'))`
    );
    expect(generated).not.toContain('exists');
    expect(generated).not.toContain('select 1');
  });

  it('T119: a manager also sees the workspaces their reports use', () => {
    // The resolver widens the id list with the reports' workspaces; the
    // predicate widens the assignment side in step.
    const generated = sql({ ...contactScoped, visibleContactIds: ['c1', 'c2'], workspaceAssetIds: ['a1', 'a3'] });

    expect(generated).toContain(`"assets"."contact_name_id" in ('c1', 'c2')`);
    expect(generated).toContain(`"assets"."asset_id" in ('a1', 'a3')`);
  });

  it('T120: client asset scope is unchanged by the workspace extension', () => {
    const generated = sql({ ...contactScoped, effectiveAssetScope: 'client' });

    expect(generated).toBe(`select * from "assets" where "assets"."client_id" = 'cl1'`);
  });

  it('T118: a call site or context without workspace ids still narrows', () => {
    const narrowed = `select * from "assets" where "assets"."client_id" = 'cl1' and "assets"."contact_name_id" = 'c1'`;
    // Call site not taught about workspaces.
    expect(
      sql(contactScoped, { contactColumn: 'assets.contact_name_id', clientColumn: 'assets.client_id' } as typeof workspaceCols)
    ).toBe(narrowed);
    // Context that resolved no workspace membership.
    expect(sql({ ...contactScoped, workspaceAssetIds: [] })).toBe(narrowed);
    expect(sql({ contactId: 'c1', clientId: 'cl1', effectiveAssetScope: 'contact' })).toBe(narrowed);
  });
});

describe('applyProjectVisibilityFilter: shared-workspace projects (FR-E7)', () => {
  // Nothing populates `workspaceProjectIds` today, but the predicate has to be
  // as Citus-safe as the asset one the day something does \u2014 and asset ids must
  // never satisfy the project grant.
  const workspaceCols = {
    contactColumn: 'projects.contact_name_id',
    clientColumn: 'projects.client_id',
    sharedWorkspace: { sharedWorkspaceIdColumn: 'projects.project_id' },
  };
  const sql = (ctx: Parameters<typeof applyProjectVisibilityFilter>[1]) =>
    applyProjectVisibilityFilter(db('projects').select('*'), ctx, workspaceCols).toString();
  const contactScoped = { contactId: 'c1', clientId: 'cl1', effectiveProjectScope: 'contact' as const };

  it('emits the same plain id restriction, with no subquery', () => {
    const generated = sql({ ...contactScoped, workspaceProjectIds: ['p1', 'p2'] });

    expect(generated).toBe(
      `select * from "projects" where "projects"."client_id" = 'cl1'` +
        ` and ("projects"."contact_name_id" in ('c1') or "projects"."project_id" in ('p1', 'p2'))`
    );
    expect(generated).not.toContain('exists');
  });

  it('an absent or asset-only grant narrows', () => {
    const narrowed = `select * from "projects" where "projects"."client_id" = 'cl1' and "projects"."contact_name_id" = 'c1'`;

    expect(sql(contactScoped)).toBe(narrowed);
    expect(sql({ ...contactScoped, workspaceProjectIds: [] })).toBe(narrowed);
    // Device membership is not project membership.
    expect(sql({ ...contactScoped, workspaceAssetIds: ['a1'] })).toBe(narrowed);
  });
});


describe('service request visibility predicates', () => {
  const serviceColumns = { clientColumn: 's.client_id', contactColumn: 's.contact_id' };
  const serviceSql = (scope: ServiceRequestVisibilityScope) =>
    applyServiceRequestVisibilityFilter(db('service_request_submissions as s').select('*'), scope, serviceColumns).toString();

  const clientScope: ServiceRequestVisibilityScope = {
    contactId: 'c1',
    clientId: 'cl1',
    effectiveServiceRequestScope: 'client',
    visibleContactIds: ['c1', 'c2'],
  };
  const contactScope: ServiceRequestVisibilityScope = {
    contactId: 'c1',
    clientId: 'cl1',
    effectiveServiceRequestScope: 'contact',
    visibleContactIds: ['c1', 'c2'],
  };
  const groupScope: ServiceRequestVisibilityScope = {
    contactId: 'c1',
    clientId: 'cl1',
    effectiveServiceRequestScope: 'group',
    visibleContactIds: ['c1', 'c2'],
    groupContactIds: ['c1', 'c2', 'c3'],
  };

  it('client scope restricts to the client only', () => {
    expect(serviceSql(clientScope)).toBe(
      `select * from "service_request_submissions" as "s" where "s"."client_id" = 'cl1'`
    );
  });

  it('contact scope restricts to the contact and reporting tree', () => {
    expect(serviceSql(contactScope)).toBe(
      `select * from "service_request_submissions" as "s" where "s"."client_id" = 'cl1' and "s"."contact_id" in ('c1', 'c2')`
    );
    expect(serviceSql({ ...contactScope, visibleContactIds: [] })).toBe(
      `select * from "service_request_submissions" as "s" where "s"."client_id" = 'cl1' and "s"."contact_id" = 'c1'`
    );
  });

  it('group scope includes same-group contacts and narrows when the group list is absent', () => {
    expect(serviceSql(groupScope)).toBe(
      `select * from "service_request_submissions" as "s" where "s"."client_id" = 'cl1' and "s"."contact_id" in ('c1', 'c2', 'c3')`
    );
    expect(serviceSql({ ...groupScope, groupContactIds: undefined })).toBe(
      `select * from "service_request_submissions" as "s" where "s"."client_id" = 'cl1' and "s"."contact_id" in ('c1', 'c2')`
    );
  });

  it.each([
    { ...groupScope, effectiveServiceRequestScope: undefined, serviceRequestScope: 'group' as const },
    { ...groupScope, effectiveServiceRequestScope: undefined, serviceRequestScope: 'client' as const },
    { ...groupScope, effectiveServiceRequestScope: 'bogus' as never, serviceRequestScope: 'group' as const },
  ])('uses only the reporting tree with an absent or invalid effective scope ($serviceRequestScope)', (scope) => {
    expect(serviceSql(scope)).toContain(`"s"."contact_id" in ('c1', 'c2')`);
    expect(serviceRequestMatchesVisibility({ clientId: 'cl1', contactId: 'c2' }, scope)).toBe(true);
    expect(serviceRequestMatchesVisibility({ clientId: 'cl1', contactId: 'c3' }, scope)).toBe(false);
    expect(serviceRequestMatchesVisibility({ clientId: 'cl1', contactId: null }, scope)).toBe(false);
  });

  it.each([
    { ...clientScope, clientId: '' },
    { ...clientScope, contactId: '' },
    { ...clientScope, contactId: undefined as never },
    { ...clientScope, contactId: ' ' },
    { ...contactScope, contactId: '' },
  ])('denies when viewer identity is incomplete ($effectiveServiceRequestScope)', (scope) => {
    expect(serviceSql(scope)).toBe(
      `select * from "service_request_submissions" as "s" where 1 = 0`
    );
    expect(serviceRequestMatchesVisibility({ clientId: 'cl1', contactId: null }, scope)).toBe(false);
    expect(serviceRequestMatchesVisibility({ clientId: 'cl1', contactId: 'c2' }, scope)).toBe(false);
  });

  it('resolves allowed contact ids without widening to client scope', () => {
    expect(resolveServiceRequestAllowedContactIds(contactScope)).toEqual(['c1', 'c2']);
    expect(resolveServiceRequestAllowedContactIds(groupScope)).toEqual(['c1', 'c2', 'c3']);
    expect(resolveServiceRequestAllowedContactIds({ ...groupScope, groupContactIds: undefined })).toEqual(['c1', 'c2']);
  });

  it('JS serviceRequestMatchesVisibility mirrors the SQL predicate', () => {
    expect(serviceRequestMatchesVisibility({ clientId: 'cl1', contactId: null }, clientScope)).toBe(true);
    expect(serviceRequestMatchesVisibility({ clientId: 'other', contactId: 'c1' }, clientScope)).toBe(false);
    expect(serviceRequestMatchesVisibility({ clientId: 'cl1', contactId: 'c2' }, contactScope)).toBe(true);
    expect(serviceRequestMatchesVisibility({ clientId: 'cl1', contactId: 'c9' }, contactScope)).toBe(false);
    expect(serviceRequestMatchesVisibility({ clientId: 'cl1', contactId: null }, contactScope)).toBe(false);
    expect(serviceRequestMatchesVisibility({ clientId: 'cl1', contactId: 'c3' }, groupScope)).toBe(true);
    expect(serviceRequestMatchesVisibility({ clientId: 'cl1', contactId: 'c3' }, contactScope)).toBe(false);
    expect(serviceRequestMatchesVisibility({ clientId: 'cl1', contactId: 'c3' }, { ...groupScope, groupContactIds: undefined })).toBe(false);
    expect(serviceRequestMatchesVisibility(null, contactScope)).toBe(false);
    expect(serviceRequestMatchesVisibility({ clientId: 'cl1', contactId: 'c1' }, null)).toBe(false);
  });
});
