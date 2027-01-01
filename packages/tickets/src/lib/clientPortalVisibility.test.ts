import { describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: any) => ({
    table: (table: string) => conn(table),
    tenantJoin: (query: any) => query.join?.() ?? query,
  }),
}));

import {
  applyTicketVisibilityFilter,
  ticketMatchesVisibility,
} from './clientPortalVisibility';
import { getClientContactVisibilityContext } from './clientPortalVisibility.server';

function makeQueryBuilder() {
  return {
    where: vi.fn().mockReturnThis(),
    whereRaw: vi.fn().mockReturnThis(),
    whereIn: vi.fn().mockReturnThis(),
    orWhereIn: vi.fn().mockReturnThis(),
    orWhereNull: vi.fn().mockReturnThis(),
  } as any;
}

/** Runs the nested builder the profile-grant branch passes to `where()`. */
function capturedGroupedPredicate(query: any) {
  const grouped = query.where.mock.calls.find(
    ([first]: any[]) => typeof first === 'function'
  );
  if (!grouped) return null;
  const inner = makeQueryBuilder();
  grouped[0](inner);
  return inner;
}

type GroupRow = {
  group_id: string;
  ticket_scope?: string;
  asset_scope?: string;
  project_scope?: string;
  service_request_scope?: string | null;
  limits_portal_visibility?: boolean | null;
  /** Members of the contact's client. */
  members?: string[];
};

function buildTrx(params: {
  contact?: { contact_name_id: string; client_id: string | null; is_client_admin?: boolean };
  /** The one group the contact is in, with `boardIds` as its boards; `groups` for several. */
  group?: GroupRow;
  boardIds?: string[];
  groups?: Array<GroupRow & { boardIds?: string[] }>;
  boards?: Array<{ board_id: string; client_portal_visible: boolean }>;
  profiles?: Array<{ billing_profile_id: string; is_default: boolean }>;
  grants?: Array<{ billing_profile_id: string }>;
  /** (contact, manager) edges the hierarchy query returns for the client. */
  reports?: Array<{ contact_name_id: string; manager_contact_id: string | null }>;
  /** Tickets the shared-workspace resolver finds for the contact subtree. */
  workspaceTickets?: string[];
  /** Assets the shared-workspace resolver finds for the contact subtree. */
  workspaceAssets?: string[];
}) {
  const groups = params.groups ?? (params.group ? [{ ...params.group, boardIds: params.boardIds }] : []);
  return ((table: string) => {
    if (table === 'boards') {
      return {
        select: vi.fn().mockResolvedValue(params.boards ?? []),
      };
    }

    if (table === 'client_billing_profiles') {
      return {
        where: vi.fn().mockReturnValue({
          select: vi.fn().mockResolvedValue(params.profiles ?? []),
        }),
      };
    }

    if (table === 'billing_profile_contacts') {
      return {
        where: vi.fn().mockReturnValue({
          select: vi.fn().mockResolvedValue(params.grants ?? []),
        }),
      };
    }

    if (table === 'contacts') {
      const builder: any = {
        first: vi.fn().mockResolvedValue(params.contact),
        whereNotNull: vi.fn().mockReturnValue({
          select: vi.fn().mockResolvedValue(params.reports ?? []),
        }),
      };
      builder.where = vi.fn().mockReturnValue(builder);
      return builder;
    }

    if (table === 'client_portal_visibility_group_contacts as cvgc') {
      return {
        where: vi.fn().mockReturnThis(),
        select: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockResolvedValue(groups.map((group) => ({ ticket_scope: 'client', ...group }))),
        whereIn: vi.fn((_column: string, ids: string[]) => ({
          select: vi.fn().mockResolvedValue(groups
            .filter((group) => ids.includes(group.group_id))
            .flatMap((group) => (group.members ?? ['contact-1']).map((contact_name_id) => ({ group_id: group.group_id, contact_name_id })))),
        })),
      };
    }

    // FR-E7 / FR-E7b: the shared-workspace grants are resolved to id lists
    // here instead of being correlated inside the predicates (Citus cannot push
    // a correlated subquery down to a distributed table).
    if (table === 'asset_associations as aa' || table === 'asset_group_members as m') {
      const rows =
        table === 'asset_associations as aa'
          ? (params.workspaceTickets ?? []).map((entity_id) => ({ entity_id }))
          : (params.workspaceAssets ?? []).map((asset_id) => ({ asset_id }));
      return {
        where: vi.fn().mockReturnValue({
          whereIn: vi.fn().mockReturnValue({
            distinct: vi.fn().mockResolvedValue(rows),
          }),
        }),
      };
    }

    if (table === 'client_portal_visibility_group_boards as cvgb') {
      let groupIds: string[] = [];
      const query = {
        whereIn: vi.fn((_column: string, ids: string[]) => {
          groupIds = ids;
          return query;
        }),
        select: vi.fn(async () => groups
          .filter((group) => groupIds.includes(group.group_id))
          .flatMap((group) => (group.boardIds ?? []).map((board_id) => ({ group_id: group.group_id, board_id })))),
      };
      return query;
    }

    throw new Error(`Unexpected table: ${table}`);
  }) as any;
}

const baseVisibility = { ticketScope: 'client' as const, effectiveTicketScope: 'client' as const, isClientAdmin: false, contactId: 'contact-1', clientId: 'client-1', visibilityGroupIds: [], visibleBoardIds: null };
const columns = { boardColumn: 't.board_id', contactColumn: 't.contact_name_id' };

describe('client portal visibility resolver', () => {
  it('T005: returns unrestricted access when a contact has no assigned visibility group', async () => {
    const trx = buildTrx({
      contact: {
        contact_name_id: 'contact-1',
        client_id: 'client-1',
      },
    });

    await expect(
      getClientContactVisibilityContext(trx, 'tenant-1', 'contact-1')
    ).resolves.toEqual({
      ticketScope: 'client',
      effectiveTicketScope: 'client',
      assetScope: 'client',
      effectiveAssetScope: 'client',
      projectScope: 'client',
      effectiveProjectScope: 'client',
      serviceRequestScope: 'contact',
      effectiveServiceRequestScope: 'contact',
      isClientAdmin: false,
      contactId: 'contact-1',
      clientId: 'client-1',
      visibilityGroupIds: [],
      visibleBoardIds: null,
      visibleContactIds: ['contact-1'],
      sameGroupContactIds: [],
      grantedTicketProfileIds: [],
      defaultBillingProfileId: null,
    });
  });

  it('T006: returns exactly the assigned group board IDs for a restricted contact', async () => {
    const trx = buildTrx({
      contact: {
        contact_name_id: 'contact-1',
        client_id: 'client-1',
      },
      group: {
        group_id: 'group-1',
      },
      boardIds: ['board-1', 'board-2'],
    });

    await expect(
      getClientContactVisibilityContext(trx, 'tenant-1', 'contact-1')
    ).resolves.toEqual({
      ticketScope: 'client',
      effectiveTicketScope: 'client',
      assetScope: 'client',
      effectiveAssetScope: 'client',
      projectScope: 'client',
      effectiveProjectScope: 'client',
      serviceRequestScope: 'contact',
      effectiveServiceRequestScope: 'contact',
      visibleContactIds: ['contact-1'],
      sameGroupContactIds: ['contact-1'],
      isClientAdmin: false,
      contactId: 'contact-1',
      clientId: 'client-1',
      visibilityGroupIds: ['group-1'],
      visibleBoardIds: ['board-1', 'board-2'],
      grantedTicketProfileIds: [],
      defaultBillingProfileId: null,
    });
  });

  it('T007: joins the groups on the client of the contact, so a group of another client grants nothing', async () => {
    const trx = buildTrx({ contact: { contact_name_id: 'contact-1', client_id: 'client-1' } });
    const memberships: any[] = [];
    const spy = ((table: string) => {
      const query = trx(table);
      if (table === 'client_portal_visibility_group_contacts as cvgc') memberships.push(query);
      return query;
    }) as any;

    await getClientContactVisibilityContext(spy, 'tenant-1', 'contact-1');

    expect(memberships).toHaveLength(1);
    expect(memberships[0].where).toHaveBeenCalledWith({ 'cvgc.contact_name_id': 'contact-1', 'cvg.client_id': 'client-1' });
  });

  it('reads the other members of the groups on the client of the contact too', async () => {
    const trx = buildTrx({ contact: { contact_name_id: 'contact-1', client_id: 'client-1' }, group: { group_id: 'g', service_request_scope: 'group' } });
    const memberships: any[] = [];
    await getClientContactVisibilityContext(((table: string) => {
      const query = trx(table);
      if (table === 'client_portal_visibility_group_contacts as cvgc') memberships.push(query);
      return query;
    }) as any, 'tenant-1', 'contact-1');

    expect(memberships).toHaveLength(2);
    expect(memberships[1].where).toHaveBeenCalledWith({ 'c.client_id': 'client-1' });
    expect(memberships[1].whereIn).toHaveBeenCalledWith('cvgc.group_id', ['g']);
  });

  it('T011: returns an empty board list when an assigned visibility group has no board memberships', async () => {
    const trx = buildTrx({
      contact: {
        contact_name_id: 'contact-1',
        client_id: 'client-1',
      },
      group: {
        group_id: 'group-empty',
      },
      boardIds: [],
    });

    await expect(
      getClientContactVisibilityContext(trx, 'tenant-1', 'contact-1')
    ).resolves.toEqual({
      ticketScope: 'client',
      effectiveTicketScope: 'client',
      assetScope: 'client',
      effectiveAssetScope: 'client',
      projectScope: 'client',
      effectiveProjectScope: 'client',
      serviceRequestScope: 'contact',
      effectiveServiceRequestScope: 'contact',
      visibleContactIds: ['contact-1'],
      sameGroupContactIds: ['contact-1'],
      isClientAdmin: false,
      contactId: 'contact-1',
      clientId: 'client-1',
      visibilityGroupIds: ['group-empty'],
      visibleBoardIds: [],
      grantedTicketProfileIds: [],
      defaultBillingProfileId: null,
    });
  });

  it('fails closed for restricted groups with no valid boards and keeps the query chainable', () => {
    const query = makeQueryBuilder();
    expect(applyTicketVisibilityFilter(query, { ...baseVisibility, visibleBoardIds: [] }, columns)).toBe(query);
    expect(query.whereRaw).toHaveBeenCalledWith('1 = 0');
  });

  it('does not apply a board filter for unrestricted contacts', () => {
    const query = makeQueryBuilder();
    expect(applyTicketVisibilityFilter(query, baseVisibility, columns)).toBe(query);
    expect(query.whereRaw).not.toHaveBeenCalled();
    expect(query.whereIn).not.toHaveBeenCalled();
  });

  it('drops boards hidden from the client portal even when the assigned group includes them', async () => {
    const trx = buildTrx({
      contact: { contact_name_id: 'contact-1', client_id: 'client-1' },
      group: { group_id: 'group-1' },
      boardIds: ['board-1', 'board-2'],
      boards: [
        { board_id: 'board-1', client_portal_visible: true },
        { board_id: 'board-2', client_portal_visible: false },
      ],
    });

    await expect(
      getClientContactVisibilityContext(trx, 'tenant-1', 'contact-1')
    ).resolves.toMatchObject({ visibleBoardIds: ['board-1'] });
  });

  it('materializes the allow-list for unassigned contacts when any board is hidden from the portal', async () => {
    const trx = buildTrx({
      contact: { contact_name_id: 'contact-1', client_id: 'client-1' },
      boards: [
        { board_id: 'board-1', client_portal_visible: true },
        { board_id: 'board-2', client_portal_visible: false },
        { board_id: 'board-3', client_portal_visible: true },
      ],
    });

    await expect(
      getClientContactVisibilityContext(trx, 'tenant-1', 'contact-1')
    ).resolves.toMatchObject({ visibilityGroupIds: [], visibleBoardIds: ['board-1', 'board-3'] });
  });
});

describe('a group that does not limit the portal', () => {
  const member = { contact_name_id: 'contact-1', client_id: 'client-1' };
  const named = {
    group_id: 'g', ticket_scope: 'contact', asset_scope: 'contact', project_scope: 'contact',
    limits_portal_visibility: false,
  };
  const boards = [{ board_id: 'board-1', client_portal_visible: true }, { board_id: 'board-2', client_portal_visible: false }];

  it.each([[[]], [boards]])('gives the same ticket, device and project context as no group, whatever boards and scopes it still stores', async (tenantBoards) => {
    const none = await getClientContactVisibilityContext(
      buildTrx({ contact: member, boards: tenantBoards }), 'tenant-1', 'contact-1');
    // No boardIds, reports or grants handlers are consulted: the group is dropped, not combined.
    const trx = buildTrx({ contact: member, group: named, boards: tenantBoards });
    const queried: string[] = [];
    const spy = ((table: string) => { queried.push(table); return trx(table); }) as any;

    const result = await getClientContactVisibilityContext(spy, 'tenant-1', 'contact-1');

    expect(result).toEqual({ ...none, visibilityGroupIds: ['g'], sameGroupContactIds: ['contact-1'] });
    // The members and the reports serve service requests, which the limit does not cover.
    expect(queried).toEqual([
      'contacts', 'client_portal_visibility_group_contacts as cvgc', 'client_portal_visibility_group_contacts as cvgc', 'contacts', 'boards',
    ]);
  });

  it.each([undefined, null, true])('still limits when the stored value is %s', async (limits) => {
    const result = await getClientContactVisibilityContext(
      buildTrx({ contact: member, group: { ...named, limits_portal_visibility: limits }, boardIds: [] }), 'tenant-1', 'contact-1');
    expect(result).toMatchObject({ visibleBoardIds: [], effectiveTicketScope: 'contact' });
  });

  it('next to a limiting group changes nothing: the limiting group alone decides', async () => {
    const limiting = { group_id: 'a', ticket_scope: 'contact', asset_scope: 'contact', project_scope: 'client', boardIds: ['board-1'] };
    const alone = await getClientContactVisibilityContext(
      buildTrx({ contact: member, groups: [limiting] }), 'tenant-1', 'contact-1');
    const both = await getClientContactVisibilityContext(
      buildTrx({ contact: member, groups: [limiting, { ...named, ticket_scope: 'client', asset_scope: 'client', boardIds: ['board-9'] }] }),
      'tenant-1', 'contact-1');
    expect(both).toEqual({ ...alone, visibilityGroupIds: ['a', 'g'] });
  });
});

describe('contact scope', () => {
  it.each([false, true])('resolves the admin override once (admin=%s), preserving boards', async (admin) => {
    const result = await getClientContactVisibilityContext(buildTrx({
      contact: { contact_name_id: 'contact-1', client_id: 'client-1', is_client_admin: admin },
      group: { group_id: 'g', ticket_scope: 'contact' },
      boardIds: ['board-1'],
    }), 'tenant-1', 'contact-1');
    expect(result).toMatchObject({ ticketScope: 'contact', effectiveTicketScope: admin ? 'client' : 'contact', isClientAdmin: admin, visibleBoardIds: ['board-1'] });
    const query = makeQueryBuilder();
    applyTicketVisibilityFilter(query, result, columns);
    expect(query.whereIn).toHaveBeenCalledWith('t.board_id', ['board-1']);
    if (admin) expect(query.where).not.toHaveBeenCalled();
    else expect(query.where).toHaveBeenCalledWith('t.contact_name_id', 'contact-1');
  });

  it('TM005: loads only granted profiles that belong to the contact\'s own client', async () => {
    const result = await getClientContactVisibilityContext(buildTrx({
      contact: { contact_name_id: 'contact-1', client_id: 'client-1' },
      group: { group_id: 'g', ticket_scope: 'contact' },
      boardIds: ['board-1'],
      profiles: [
        { billing_profile_id: 'profile-default', is_default: true },
        { billing_profile_id: 'profile-north', is_default: false },
      ],
      // 'profile-elsewhere' is a leftover association pointing at another
      // client's profile; it must not widen what this contact can read.
      grants: [{ billing_profile_id: 'profile-north' }, { billing_profile_id: 'profile-elsewhere' }],
    }), 'tenant-1', 'contact-1');

    expect(result).toMatchObject({
      grantedTicketProfileIds: ['profile-north'],
      defaultBillingProfileId: 'profile-default',
    });
  });

  it('resolves me plus every direct and indirect report, and grants watcher visibility', async () => {
    const result = await getClientContactVisibilityContext(buildTrx({
      contact: { contact_name_id: 'contact-1', client_id: 'client-1' },
      group: { group_id: 'g', ticket_scope: 'contact' },
      boardIds: ['board-1'],
      reports: [
        { contact_name_id: 'contact-2', manager_contact_id: 'contact-1' },
        { contact_name_id: 'contact-3', manager_contact_id: 'contact-2' },
        // Reports to someone outside my subtree.
        { contact_name_id: 'contact-9', manager_contact_id: 'contact-8' },
        // My own manager is above me, not below.
        { contact_name_id: 'contact-1', manager_contact_id: 'contact-0' },
      ],
    }), 'tenant-1', 'contact-1');

    expect(result.visibleContactIds).toEqual(['contact-1', 'contact-2', 'contact-3']);
    expect(result.watchGrant).toBe(true);
  });

  it('terminates on a reporting cycle and never lists the contact twice', async () => {
    const result = await getClientContactVisibilityContext(buildTrx({
      contact: { contact_name_id: 'contact-1', client_id: 'client-1' },
      group: { group_id: 'g', ticket_scope: 'contact' },
      boardIds: ['board-1'],
      reports: [
        { contact_name_id: 'contact-2', manager_contact_id: 'contact-1' },
        { contact_name_id: 'contact-3', manager_contact_id: 'contact-2' },
        { contact_name_id: 'contact-1', manager_contact_id: 'contact-3' },
      ],
    }), 'tenant-1', 'contact-1');

    expect(result.visibleContactIds).toEqual(['contact-1', 'contact-2', 'contact-3']);
  });

  it('a contact with no group, a client-scoped group, or the admin override gets no ticket hierarchy or watcher grant', async () => {
    const contact = { contact_name_id: 'contact-1', client_id: 'client-1' };
    const reports = [{ contact_name_id: 'contact-2', manager_contact_id: 'contact-1' }];
    const ungrouped = await getClientContactVisibilityContext(
      buildTrx({ contact, reports }),
      'tenant-1',
      'contact-1'
    );
    // The locked service-request fallback is contact scope, so the ungrouped
    // non-admin resolves the reporting tree for service requests only.
    expect(ungrouped.effectiveServiceRequestScope).toBe('contact');
    expect(ungrouped.visibleContactIds).toEqual(['contact-1', 'contact-2']);
    expect(ungrouped.watchGrant).toBeUndefined();

    const results = await Promise.all([
      getClientContactVisibilityContext(buildTrx({ contact, group: { group_id: 'g', ticket_scope: 'client', service_request_scope: 'client' }, boardIds: ['b'], reports }), 'tenant-1', 'contact-1'),
      getClientContactVisibilityContext(buildTrx({ contact: { ...contact, is_client_admin: true }, group: { group_id: 'g', ticket_scope: 'contact' }, boardIds: ['b'], reports }), 'tenant-1', 'contact-1'),
    ]);
    for (const result of results) {
      expect(result.visibleContactIds).toBeUndefined();
      expect(result.watchGrant).toBeUndefined();
    }
  });

  it('resolves asset and project scope independently of ticket scope, and the reports-to subtree for either', async () => {
    const contact = { contact_name_id: 'contact-1', client_id: 'client-1' };
    const reports = [{ contact_name_id: 'contact-2', manager_contact_id: 'contact-1' }];
    const group = { group_id: 'g', ticket_scope: 'client', asset_scope: 'contact', project_scope: 'client' };

    const devicesOnly = await getClientContactVisibilityContext(buildTrx({ contact, group, boardIds: ['b'], reports }), 'tenant-1', 'contact-1');
    expect(devicesOnly).toMatchObject({
      effectiveTicketScope: 'client',
      assetScope: 'contact',
      effectiveAssetScope: 'contact',
      projectScope: 'client',
      effectiveProjectScope: 'client',
      visibleContactIds: ['contact-1', 'contact-2'],
    });
    // Ticket grants stay off while tickets are client-scoped.
    expect(devicesOnly.watchGrant).toBeUndefined();

    const projectsOnly = await getClientContactVisibilityContext(
      buildTrx({ contact, group: { ...group, asset_scope: 'client', project_scope: 'contact' }, boardIds: ['b'], reports }),
      'tenant-1',
      'contact-1'
    );
    expect(projectsOnly).toMatchObject({ effectiveAssetScope: 'client', effectiveProjectScope: 'contact', visibleContactIds: ['contact-1', 'contact-2'] });
  });

  it('the client-admin override forces asset and project scope to client, and no group means client', async () => {
    const contact = { contact_name_id: 'contact-1', client_id: 'client-1' };
    const group = { group_id: 'g', ticket_scope: 'contact', asset_scope: 'contact', project_scope: 'contact' };
    const admin = await getClientContactVisibilityContext(buildTrx({ contact: { ...contact, is_client_admin: true }, group, boardIds: ['b'] }), 'tenant-1', 'contact-1');
    expect(admin).toMatchObject({ assetScope: 'contact', effectiveAssetScope: 'client', projectScope: 'contact', effectiveProjectScope: 'client', effectiveTicketScope: 'client' });
    expect(admin.visibleContactIds).toBeUndefined();

    const ungrouped = await getClientContactVisibilityContext(buildTrx({ contact: contact }), 'tenant-1', 'contact-1');
    expect(ungrouped).toMatchObject({ effectiveAssetScope: 'client', effectiveProjectScope: 'client' });
  });

  it('resolves the shared-workspace ticket and device ids each contact-scoped grant needs', async () => {
    const contact = { contact_name_id: 'contact-1', client_id: 'client-1' };
    const workspace = { workspaceTickets: ['ticket-7'], workspaceAssets: ['asset-9'] };

    const both = await getClientContactVisibilityContext(buildTrx({
      contact,
      group: { group_id: 'g', ticket_scope: 'contact', asset_scope: 'contact' },
      boardIds: ['board-1'],
      ...workspace,
    }), 'tenant-1', 'contact-1');
    expect(both).toMatchObject({ workspaceTicketIds: ['ticket-7'], workspaceAssetIds: ['asset-9'] });
    // There is no project membership model, so the project grant stays empty.
    expect(both.workspaceProjectIds).toBeUndefined();

    // Each scope pulls only its own list.
    const ticketsOnly = await getClientContactVisibilityContext(buildTrx({
      contact,
      group: { group_id: 'g', ticket_scope: 'contact', asset_scope: 'client' },
      boardIds: ['board-1'],
      ...workspace,
    }), 'tenant-1', 'contact-1');
    expect(ticketsOnly.workspaceTicketIds).toEqual(['ticket-7']);
    expect(ticketsOnly.workspaceAssetIds).toBeUndefined();

    const devicesOnly = await getClientContactVisibilityContext(buildTrx({
      contact,
      group: { group_id: 'g', ticket_scope: 'client', asset_scope: 'contact' },
      boardIds: ['board-1'],
      ...workspace,
    }), 'tenant-1', 'contact-1');
    expect(devicesOnly.workspaceAssetIds).toEqual(['asset-9']);
    expect(devicesOnly.workspaceTicketIds).toBeUndefined();
  });

  it('never resolves workspace ids for a client-scoped contact or a client admin', async () => {
    const contact = { contact_name_id: 'contact-1', client_id: 'client-1' };
    // buildTrx throws on tables it is not asked about, and the workspace tables
    // are deliberately left out here: reaching them would fail the test.
    const trxWithoutWorkspaceTables = (params: Parameters<typeof buildTrx>[0]) => {
      const trx = buildTrx(params);
      return ((table: string) => {
        if (table === 'asset_associations as aa' || table === 'asset_group_members as m') {
          throw new Error(`Unexpected workspace query: ${table}`);
        }
        return trx(table);
      }) as any;
    };

    for (const params of [
      { contact, group: { group_id: 'g', ticket_scope: 'client', asset_scope: 'client' }, boardIds: ['b'] },
      { contact: { ...contact, is_client_admin: true }, group: { group_id: 'g', ticket_scope: 'contact', asset_scope: 'contact' }, boardIds: ['b'] },
      { contact: contact },
    ]) {
      const result = await getClientContactVisibilityContext(trxWithoutWorkspaceTables(params), 'tenant-1', 'contact-1');
      expect(result.workspaceTicketIds).toBeUndefined();
      expect(result.workspaceAssetIds).toBeUndefined();
    }
  });

  it('rejects a group with an invalid asset or project scope', async () => {
    const contact = { contact_name_id: 'contact-1', client_id: 'client-1' };
    await expect(
      getClientContactVisibilityContext(
        buildTrx({ contact, group: { group_id: 'g', ticket_scope: 'client', asset_scope: 'everything' }, boardIds: ['b'] }),
        'tenant-1',
        'contact-1'
      )
    ).rejects.toThrow('invalid ticket, asset or project scope');
  });

  it('does not query grants for a client-scoped contact', async () => {
    // buildTrx throws on tables it is not asked about, so reaching the grant
    // tables here would fail the test outright.
    await expect(getClientContactVisibilityContext(buildTrx({
      contact: { contact_name_id: 'contact-1', client_id: 'client-1' },
      group: { group_id: 'g', ticket_scope: 'client' },
      boardIds: ['board-1'],
    }), 'tenant-1', 'contact-1')).resolves.toMatchObject({ grantedTicketProfileIds: [] });
  });

  it('fails closed when a stored scope is invalid', async () => {
    const contact = { contact_name_id: 'contact-1', client_id: 'client-1' };
    await expect(getClientContactVisibilityContext(buildTrx({ contact, group: { group_id: 'g', ticket_scope: 'bad' } }), 'tenant-1', 'contact-1'))
      .rejects.toThrow('invalid ticket, asset or project scope');
  });
});

describe('service request scope resolution', () => {
  const contact = { contact_name_id: 'contact-1', client_id: 'client-1' };
  const reports = [{ contact_name_id: 'report', manager_contact_id: 'contact-1' }];
  const sharing = { group_id: 'hr', service_request_scope: 'group', members: ['contact-1', 'hr-member'] };
  const ownOnly = { group_id: 'it', service_request_scope: 'contact', members: ['contact-1', 'it-member'] };
  const wholeClient = { group_id: 'owners', service_request_scope: 'client', members: ['contact-1', 'owner'] };
  const resolve = (groups: Parameters<typeof buildTrx>[0]['groups'], is_client_admin = false) =>
    getClientContactVisibilityContext(buildTrx({ contact: { ...contact, is_client_admin }, groups, reports }), 'tenant-1', 'contact-1');

  // The setting is outside the limit switch, so both kinds of group give the same answer.
  it.each([true, false])('adds up what the groups share when they limit the portal=%s', async (limits_portal_visibility) => {
    const of = (...groups: GroupRow[]) => groups.map((group) => ({ ...group, limits_portal_visibility, boardIds: ['b'] }));

    expect(await resolve(of(ownOnly))).toMatchObject({ effectiveServiceRequestScope: 'contact', visibleContactIds: ['contact-1', 'report'] });
    expect((await resolve(of(ownOnly))).groupContactIds).toBeUndefined();

    expect(await resolve(of(sharing))).toMatchObject({ effectiveServiceRequestScope: 'group', groupContactIds: ['contact-1', 'report', 'hr-member'] });

    // The members of the group set to 'contact' do not come along.
    expect(await resolve(of(sharing, ownOnly))).toMatchObject({
      effectiveServiceRequestScope: 'group',
      groupContactIds: ['contact-1', 'report', 'hr-member'],
      sameGroupContactIds: ['contact-1', 'hr-member', 'it-member'],
    });

    const widest = await resolve(of(sharing, wholeClient));
    expect(widest).toMatchObject({ serviceRequestScope: 'client', effectiveServiceRequestScope: 'client' });
    expect(widest.groupContactIds).toBeUndefined();
  });

  it('a contact in no group sees its own and its reports\' requests; a client admin sees all', async () => {
    expect(await resolve([])).toMatchObject({
      serviceRequestScope: 'contact',
      effectiveServiceRequestScope: 'contact',
      visibleContactIds: ['contact-1', 'report'],
      sameGroupContactIds: [],
    });

    const admin = await resolve([], true);
    expect(admin).toMatchObject({ serviceRequestScope: 'contact', effectiveServiceRequestScope: 'client', sameGroupContactIds: [] });
    expect(admin.visibleContactIds).toBeUndefined();
  });

  it('a client admin in a group sees all, and still knows who shares the group', async () => {
    const admin = await resolve([sharing], true);
    expect(admin).toMatchObject({ serviceRequestScope: 'group', effectiveServiceRequestScope: 'client', sameGroupContactIds: ['contact-1', 'hr-member'] });
    expect(admin.groupContactIds).toBeUndefined();
  });

  it('never reads a missing scope from ticket_scope, which a non-limiting group fills with client', async () => {
    const result = await resolve([{ group_id: 'g', ticket_scope: 'client', service_request_scope: null, limits_portal_visibility: false }]);
    expect(result.effectiveServiceRequestScope).toBe('contact');
  });

  it.each([true, false])('rejects an invalid stored scope when the group limits=%s', async (limits_portal_visibility) => {
    await expect(resolve([{ group_id: 'g', service_request_scope: 'everything', limits_portal_visibility, boardIds: ['b'] }]))
      .rejects.toThrow('invalid service request scope');
  });
});

describe('billing-profile ticket grants', () => {
  const contactScope = {
    ticketScope: 'contact' as const,
    effectiveTicketScope: 'contact' as const,
    isClientAdmin: false,
    contactId: 'contact-1',
    clientId: 'client-1',
    visibilityGroupIds: ['g'],
    visibleBoardIds: null,
  };
  const profileColumns = { ...columns, billingProfileColumn: 't.billing_profile_id' };

  it('TM001: with no grants the predicate is exactly today\'s own-tickets rule', () => {
    const query = makeQueryBuilder();
    applyTicketVisibilityFilter(
      query,
      { ...contactScope, grantedTicketProfileIds: [], defaultBillingProfileId: 'profile-default' },
      profileColumns
    );
    expect(query.where).toHaveBeenCalledWith('t.contact_name_id', 'contact-1');
    expect(capturedGroupedPredicate(query)).toBeNull();
  });

  it('TM002: a granted profile widens to own tickets OR that profile', () => {
    const query = makeQueryBuilder();
    applyTicketVisibilityFilter(
      query,
      {
        ...contactScope,
        grantedTicketProfileIds: ['profile-north'],
        defaultBillingProfileId: 'profile-default',
      },
      profileColumns
    );

    const inner = capturedGroupedPredicate(query);
    expect(inner.where).toHaveBeenCalledWith('t.contact_name_id', 'contact-1');
    expect(inner.orWhereIn).toHaveBeenCalledWith('t.billing_profile_id', ['profile-north']);
    // The default was not granted, so unattributed tickets stay hidden.
    expect(inner.orWhereNull).not.toHaveBeenCalled();
  });

  it('TM002: granting the client default also reveals unattributed tickets', () => {
    const query = makeQueryBuilder();
    applyTicketVisibilityFilter(
      query,
      {
        ...contactScope,
        grantedTicketProfileIds: ['profile-default'],
        defaultBillingProfileId: 'profile-default',
      },
      profileColumns
    );

    const inner = capturedGroupedPredicate(query);
    expect(inner.orWhereIn).toHaveBeenCalledWith('t.billing_profile_id', ['profile-default']);
    expect(inner.orWhereNull).toHaveBeenCalledWith('t.billing_profile_id');
  });

  it('TM003: client scope and the admin override ignore grants entirely', () => {
    for (const visibility of [
      { ...contactScope, ticketScope: 'client' as const, effectiveTicketScope: 'client' as const },
      { ...contactScope, isClientAdmin: true, effectiveTicketScope: 'client' as const },
    ]) {
      const query = makeQueryBuilder();
      applyTicketVisibilityFilter(
        query,
        { ...visibility, grantedTicketProfileIds: ['profile-north'], defaultBillingProfileId: 'profile-default' },
        profileColumns
      );
      expect(query.where).not.toHaveBeenCalled();
      expect(query.whereIn).not.toHaveBeenCalled();
    }
  });

  it('TM004: a call site that omits the profile column narrows instead of widening', () => {
    const query = makeQueryBuilder();
    applyTicketVisibilityFilter(
      query,
      {
        ...contactScope,
        grantedTicketProfileIds: ['profile-north'],
        defaultBillingProfileId: 'profile-default',
      },
      columns
    );
    expect(query.where).toHaveBeenCalledWith('t.contact_name_id', 'contact-1');
    expect(capturedGroupedPredicate(query)).toBeNull();
  });

  it('keeps the board restriction alongside a profile grant', () => {
    const query = makeQueryBuilder();
    applyTicketVisibilityFilter(
      query,
      {
        ...contactScope,
        visibleBoardIds: ['board-1'],
        grantedTicketProfileIds: ['profile-north'],
        defaultBillingProfileId: 'profile-default',
      },
      profileColumns
    );
    expect(query.whereIn).toHaveBeenCalledWith('t.board_id', ['board-1']);
    expect(capturedGroupedPredicate(query)).not.toBeNull();
  });
});

describe('a contact in several limiting groups', () => {
  const contact = { contact_name_id: 'contact-1', client_id: 'client-1' };
  const allOnBoard1 = { group_id: 'all', ticket_scope: 'client', boardIds: ['board-1'] };
  const ownOnBoard2 = { group_id: 'own', ticket_scope: 'contact', boardIds: ['board-2'] };
  const resolve = (groups: Array<GroupRow & { boardIds?: string[] }>, extra: Partial<Parameters<typeof buildTrx>[0]> = {}) =>
    getClientContactVisibilityContext(buildTrx({ contact, groups, ...extra }), 'tenant-1', 'contact-1');

  it('sees every ticket on one board and only its own on the other', async () => {
    const visibility = await resolve([allOnBoard1, ownOnBoard2]);
    expect(visibility).toMatchObject({
      effectiveTicketScope: 'contact',
      visibilityGroupIds: ['all', 'own'],
      visibleBoardIds: ['board-1', 'board-2'],
      wholeClientBoardIds: ['board-1'],
    });

    const query = makeQueryBuilder();
    applyTicketVisibilityFilter(query, visibility, columns);
    expect(query.whereIn).toHaveBeenCalledWith('t.board_id', ['board-1', 'board-2']);
    const inner = capturedGroupedPredicate(query);
    expect(inner.where).toHaveBeenCalledWith('t.contact_name_id', 'contact-1');
    expect(inner.orWhereIn).toHaveBeenCalledWith('t.board_id', ['board-1']);

    const sees = (board_id: string, contact_name_id: string) =>
      ticketMatchesVisibility({ clientId: 'client-1', boardId: board_id, contactId: contact_name_id }, visibility);
    expect(sees('board-1', 'someone-else')).toBe(true);
    expect(sees('board-2', 'contact-1')).toBe(true);
    expect(sees('board-2', 'someone-else')).toBe(false);
    expect(sees('board-3', 'contact-1')).toBe(false);
  });

  it('sees every ticket on a board that one of its groups opens for the whole client', async () => {
    const visibility = await resolve([allOnBoard1, { ...ownOnBoard2, boardIds: ['board-1', 'board-2'] }]);
    expect(visibility.wholeClientBoardIds).toEqual(['board-1']);
  });

  it('is client scope when every board it sees is open for the whole client', async () => {
    const visibility = await resolve([allOnBoard1, { ...ownOnBoard2, boardIds: ['board-1'] }]);
    expect(visibility).toMatchObject({ effectiveTicketScope: 'client', visibleBoardIds: ['board-1'] });
    expect(visibility.wholeClientBoardIds).toBeUndefined();
  });

  it('never opens a board hidden from the portal', async () => {
    const visibility = await resolve([allOnBoard1, ownOnBoard2], {
      boards: [{ board_id: 'board-1', client_portal_visible: false }, { board_id: 'board-2', client_portal_visible: true }],
    });
    expect(visibility).toMatchObject({ effectiveTicketScope: 'contact', visibleBoardIds: ['board-2'] });
    expect(visibility.wholeClientBoardIds).toBeUndefined();
  });

  it('takes the widest device and project scope', async () => {
    const visibility = await resolve([
      { ...allOnBoard1, asset_scope: 'contact', project_scope: 'client' },
      { ...ownOnBoard2, asset_scope: 'contact', project_scope: 'contact' },
    ]);
    expect(visibility).toMatchObject({ effectiveAssetScope: 'contact', effectiveProjectScope: 'client' });
  });

  it('a group without boards adds none', async () => {
    expect((await resolve([allOnBoard1, { ...ownOnBoard2, boardIds: [] }])).visibleBoardIds).toEqual(['board-1']);
  });

  it('a client admin sees every ticket on the boards of all its groups', async () => {
    const visibility = await getClientContactVisibilityContext(
      buildTrx({ contact: { ...contact, is_client_admin: true }, groups: [allOnBoard1, ownOnBoard2] }), 'tenant-1', 'contact-1');
    expect(visibility).toMatchObject({ effectiveTicketScope: 'client', visibleBoardIds: ['board-1', 'board-2'] });
    expect(visibility.wholeClientBoardIds).toBeUndefined();
  });
});
