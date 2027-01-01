/**
 * Real-Postgres checks for the co-managed policy editor option lists
 * (listCoManagedPolicyOptionsAction): the customer-side board and project lists
 * follow the signed-in user's record access, including search and paging.
 *
 * Fixture: one sponsor MSP (psa) and one customer workspace (co_managed) with an
 * active relationship; 30 permitted and 30 other projects and boards with
 * interleaved names. Nothing about authorization is mocked: RBAC rows, bundle
 * rows, portfolio rows and the kernel are real. Each run uses its own scratch
 * database.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const holder = vi.hoisted(() => ({ db: null as any, actor: null as any, user: null as any }));

vi.mock('@alga-psa/auth', async importOriginal => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (fn: any) => (...args: any[]) => fn(holder.user, { tenant: holder.actor.tenant }, ...args),
}));
vi.mock('@alga-psa/db', async importOriginal => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: async () => ({ knex: holder.db, tenant: holder.actor.tenant }),
}));
vi.mock('@/lib/co-managed/browserActor', () => ({ coManagedBrowserActor: async () => holder.actor }));
vi.mock('../../lib/co-managed/browserActor', () => ({ coManagedBrowserActor: async () => holder.actor }));

import type { CoManagedSessionActor } from '@alga-psa/co-managed';
import { coManagedParticipants, hasCoManagedEntitlement } from '@alga-psa/co-managed/capability';
import { registerCapabilityEligibility, registerCapabilityParticipation } from '@alga-psa/core/capability';
import { listCoManagedPolicyOptionsAction, type CoManagedPolicyOptionKind } from '@/lib/actions/coManagedPolicyActions';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

const describeDb = await describeWithDb();
const DAY = 86_400_000;
const pad = (n: number) => String(n).padStart(2, '0');

type Option = { id: string; name: string };
type Listing = { ok: true; options: Option[]; hasMore: boolean };
type BundleRule = { resource: string; action: string; template: 'client_portfolio' | 'selected_boards'; config?: Record<string, unknown> };

describeDb('co-managed policy editor option lists on real Postgres', { shuffle: false }, () => {
  let db: Knex;
  let msp: string, customer: string, plainCustomer: string;
  let relationshipId: string, plainRelationshipId: string;
  let clientIn: string, clientOut: string;
  let sponsorTech: CoManagedSessionActor;
  let admin: CoManagedSessionActor, restricted: CoManagedSessionActor, reader: CoManagedSessionActor,
    closed: CoManagedSessionActor, none: CoManagedSessionActor, plainAdmin: CoManagedSessionActor;
  let sponsorTeamId: string;
  const projects = { in: [] as string[], out: [] as string[] };
  const boards = { in: [] as string[], out: [] as string[] };
  const plain = { projects: [] as string[], boards: [] as string[] };

  async function actor(tenant: string, permissions: Array<[string, string]>): Promise<CoManagedSessionActor> {
    const userId = await createUser(db, tenant, { user_type: 'internal' });
    const roleId = randomUUID();
    await db('roles').insert({ tenant, role_id: roleId, role_name: `role-${roleId.slice(0, 8)}`, msp: true, client: false });
    for (const [resource, action] of permissions) {
      const existing = await db('permissions').where({ tenant, resource, action }).first('permission_id');
      const permissionId = existing?.permission_id ?? randomUUID();
      if (!existing) await db('permissions').insert({ tenant, permission_id: permissionId, resource, action, msp: true, client: false });
      await db('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
    }
    await db('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
    const sessionId = randomUUID();
    await db('sessions').insert({ tenant, session_id: sessionId, user_id: userId, expires_at: new Date(Date.now() + DAY), created_at: new Date() });
    return { kind: 'session', tenant, userId, sessionId };
  }

  /** A published bundle assigned to the user. */
  async function bundle(tenant: string, userId: string, baseline: 'open' | 'closed', rules: BundleRule[]) {
    const bundleId = randomUUID(), revisionId = randomUUID();
    await db('authorization_bundles').insert({ tenant, bundle_id: bundleId, bundle_key: `options-${bundleId.slice(0, 8)}`,
      name: `Options ${bundleId.slice(0, 8)}`, status: 'active', created_by: userId });
    await db('authorization_bundle_revisions').insert({ tenant, revision_id: revisionId, bundle_id: bundleId, revision_number: 1,
      lifecycle_state: 'published', published_at: new Date(), published_by: userId, created_by: userId, baseline });
    await db('authorization_bundle_rules').insert(rules.map((rule, position) => ({ tenant, bundle_id: bundleId, revision_id: revisionId,
      resource_type: rule.resource, action: rule.action, template_key: rule.template, effect: 'narrow', config: rule.config ?? {}, position })));
    await db('authorization_bundles').where({ tenant, bundle_id: bundleId }).update({ published_revision_id: revisionId });
    await db('authorization_bundle_assignments').insert({ tenant, bundle_id: bundleId, target_type: 'user', target_id: userId,
      status: 'active', created_by: userId });
  }

  async function restrictToIn(user: CoManagedSessionActor) {
    await db('user_client_portfolios').insert({ tenant: user.tenant, user_id: user.userId, client_id: clientIn });
    await bundle(user.tenant, user.userId, 'open', [
      { resource: 'project', action: 'read', template: 'client_portfolio' },
      { resource: 'ticket', action: 'read', template: 'selected_boards', config: { selectedBoardIds: boards.in } },
    ]);
  }

  async function statusForProjects(tenant: string, createdBy: string) {
    const statusId = randomUUID();
    await db('statuses').insert({ tenant, status_id: statusId, name: 'Planned', status_type: 'project', item_type: 'project',
      order_number: 1, is_closed: false, created_by: createdBy });
    return statusId;
  }

  let projectSequence = 0;
  async function project(tenant: string, clientId: string, statusId: string, name: string) {
    const projectId = randomUUID();
    projectSequence += 1;
    await db('projects').insert({ tenant, project_id: projectId, client_id: clientId, project_name: name, status: statusId,
      wbs_code: String(projectSequence), project_number: `PRJ-${projectSequence}` });
    return projectId;
  }

  async function board(tenant: string, name: string) {
    const boardId = randomUUID();
    await db('boards').insert({ tenant, board_id: boardId, board_name: name, is_inactive: false });
    return boardId;
  }

  async function relationship(tenant: string, sponsorClientId: string, escalationBoardId: string, acceptedBy: string) {
    const id = randomUUID();
    await db('co_management_relationships').insert({ tenant, relationship_id: id, sponsor_tenant: msp, sponsor_client_id: sponsorClientId,
      state: 'active', visibility_mode: 'board_scope', escalation_board_id: escalationBoardId, accepted_by: acceptedBy, accepted_at: new Date() });
    return id;
  }

  function actAs(user: CoManagedSessionActor) {
    holder.actor = user;
    holder.user = { user_id: user.userId, tenant: user.tenant, user_type: 'internal' };
  }

  async function list(user: CoManagedSessionActor, kind: CoManagedPolicyOptionKind, search = '', page = 0,
    relationship = user.tenant === plainCustomer ? plainRelationshipId : relationshipId) {
    actAs(user);
    return listCoManagedPolicyOptionsAction(relationship, kind, search, page);
  }

  async function listing(...args: Parameters<typeof list>): Promise<Listing> {
    const result = await list(...args);
    expect(result).toMatchObject({ ok: true });
    return result as Listing;
  }

  /** The first two pages, checked for their sizes and `hasMore`; returns every listed id. */
  async function twoPages(user: CoManagedSessionActor, kind: CoManagedPolicyOptionKind, sizes: [number, number], secondHasMore: boolean) {
    const first = await listing(user, kind, '', 0), second = await listing(user, kind, '', 1);
    expect([first.options.length, first.hasMore]).toEqual([sizes[0], true]);
    expect([second.options.length, second.hasMore]).toEqual([sizes[1], secondHasMore]);
    return [...first.options, ...second.options].map(option => option.id);
  }

  async function allPages(user: CoManagedSessionActor, kind: CoManagedPolicyOptionKind) {
    const pages: Listing[] = [];
    for (let page = 0; page < 10; page += 1) {
      const result = await listing(user, kind, '', page);
      pages.push(result);
      if (!result.hasMore) break;
    }
    return pages;
  }

  const ids = (pages: Listing[]) => pages.flatMap(page => page.options.map(option => option.id));
  const sorted = (values: string[]) => [...values].sort();
  const empty = { ok: true, options: [], hasMore: false };

  async function expectExactly(user: CoManagedSessionActor, kind: 'project' | 'board', expected: string[]) {
    const pages = await allPages(user, kind);
    expect(pages.map(page => [page.options.length, page.hasMore])).toEqual([[25, true], [5, false]]);
    expect(sorted(ids(pages))).toEqual(sorted(expected));
  }

  beforeAll(async () => {
    delete process.env.FORCE_CAPABILITIES;
    db = await createTestDbConnection({ databaseName: 'co_managed_policy_options_test' });
    holder.db = db;
    // The real capability gate, answering from this suite's database.
    registerCapabilityEligibility('co-managed', ({ tenantId }) => hasCoManagedEntitlement(tenantId, db));
    registerCapabilityParticipation('co-managed', ({ tenantIds }) => coManagedParticipants(tenantIds, db));

    msp = await createTenant(db, 'Sponsor MSP', { productCode: 'psa' });
    await db('co_managed_entitlements').insert({ tenant: msp, source: 'hosted', source_reference: `sub_${randomUUID()}`, capacity: 20,
      verified_at: new Date(Date.now() - DAY), valid_until: new Date(Date.now() + 365 * DAY) });
    const escalationBoard = await board(msp, 'Escalations');
    const sponsorClient = await createClient(db, msp, 'Sponsor client');
    const plainSponsorClient = await createClient(db, msp, 'Sponsor client without bundles');
    sponsorTech = await actor(msp, [['client', 'read'], ['ticket', 'read'], ['co_management', 'read'], ['co_management', 'manage']]);
    sponsorTeamId = randomUUID();
    await db('teams').insert({ tenant: msp, team_id: sponsorTeamId, team_name: 'Sponsor Service Desk', manager_id: sponsorTech.userId });

    customer = await createTenant(db, 'Customer', { productCode: 'co_managed' });
    clientIn = await createClient(db, customer, 'Client IN');
    clientOut = await createClient(db, customer, 'Client OUT');
    admin = await actor(customer, [['co_management', 'manage']]);
    restricted = await actor(customer, [['co_management', 'manage']]);
    reader = await actor(customer, [['co_management', 'read']]);
    closed = await actor(customer, [['co_management', 'manage']]);
    none = await actor(customer, []);
    relationshipId = await relationship(customer, sponsorClient, escalationBoard, admin.userId);

    const status = await statusForProjects(customer, admin.userId);
    // Names interleave alphabetically: IN, OUT, IN, OUT... The first five numbers repeat one name on both sides.
    for (let i = 0; i < 30; i += 1) {
      const shared = i < 5;
      projects.in.push(await project(customer, clientIn, status, shared ? 'Project 00 shared' : `Project ${pad(i)} a`));
      projects.out.push(await project(customer, clientOut, status, shared ? 'Project 00 shared' : `Project ${pad(i)} b`));
      boards.in.push(await board(customer, `Board ${pad(i)} a`));
      boards.out.push(await board(customer, `Board ${pad(i)} b`));
    }

    await restrictToIn(restricted);
    await restrictToIn(reader);
    // A closed baseline that names neither projects nor tickets.
    await db('user_client_portfolios').insert({ tenant: customer, user_id: closed.userId, client_id: clientIn });
    await bundle(customer, closed.userId, 'closed', [{ resource: 'client', action: 'read', template: 'client_portfolio' }]);

    // A second customer workspace with no bundles and no project:read permission row.
    plainCustomer = await createTenant(db, 'Customer without bundles', { productCode: 'co_managed' });
    const plainClient = await createClient(db, plainCustomer, 'Plain client');
    plainAdmin = await actor(plainCustomer, [['co_management', 'manage']]);
    plainRelationshipId = await relationship(plainCustomer, plainSponsorClient, escalationBoard, plainAdmin.userId);
    const plainStatus = await statusForProjects(plainCustomer, plainAdmin.userId);
    for (let i = 0; i < 30; i += 1) {
      plain.projects.push(await project(plainCustomer, plainClient, plainStatus, `Plain project ${pad(i)}`));
      plain.boards.push(await board(plainCustomer, `Plain board ${pad(i)}`));
    }
    await db('co_managed_provisioning_operations').insert(await provisioning(relationshipId, customer, escalationBoard, boards.in[0]));
  }, 300_000);

  /** The sponsor's own record of the relationship, which is how its side addresses it. */
  async function provisioning(id: string, customerTenant: string, escalationBoardId: string, customerBoardId: string) {
    const allocationId = randomUUID(), operationId = randomUUID(), fingerprint = 'a'.repeat(64);
    await db('co_managed_allocations').insert({ tenant: msp, allocation_id: allocationId, operation_id: operationId,
      request_fingerprint: fingerprint, customer_tenant: customerTenant, relationship_id: id, seats: 1, state: 'active' });
    return { tenant: msp, operation_id: operationId, allocation_id: allocationId, customer_tenant: customerTenant, relationship_id: id,
      requested_by: sponsorTech.userId, escalation_board_id: escalationBoardId, customer_board_id: customerBoardId,
      customer_client_id: randomUUID(), administrator_invitation_id: randomUUID(), request_fingerprint: fingerprint,
      request: JSON.stringify({}), state: 'pending_acceptance' };
  }

  afterAll(async () => {
    await db?.destroy();
  });

  it('1: a restricted manager pages through exactly the readable projects', async () => {
    await expectExactly(restricted, 'project', projects.in);
  });

  it('2: a restricted manager pages through exactly the readable boards', async () => {
    await expectExactly(restricted, 'board', boards.in);
  });

  it('3: searching for the exact name of a record outside the readable set returns nothing', async () => {
    expect(await list(restricted, 'project', 'Project 07 b')).toEqual(empty);
    expect(await list(restricted, 'board', 'Board 07 b')).toEqual(empty);
  });

  it('4: hasMore describes the readable matches when other matches exceed a page', async () => {
    // 27 more projects and boards outside the readable set and 3 inside it, sharing one search term.
    const status = (await db('statuses').where({ tenant: customer, status_type: 'project' }).first('status_id')).status_id;
    const added = { projects: [] as string[], boards: [] as string[] };
    for (let i = 0; i < 30; i += 1) {
      const inside = i >= 27;
      added.projects.push(await project(customer, inside ? clientIn : clientOut, status, `Wide match ${pad(i)}`));
      added.boards.push(await board(customer, `Wide match ${pad(i)}`));
      if (inside) boards.in.push(added.boards[i]);
    }
    await db('authorization_bundle_rules').where({ tenant: customer, template_key: 'selected_boards' })
      .update({ config: JSON.stringify({ selectedBoardIds: boards.in }) });
    try {
      for (const kind of ['project', 'board'] as const) {
        const result = await listing(restricted, kind, 'Wide match');
        expect(result.options.map(option => option.id)).toEqual((kind === 'project' ? added.projects : added.boards).slice(27));
        expect(result.hasMore).toBe(false);
      }
    } finally {
      boards.in.length = 30;
      await db('authorization_bundle_rules').where({ tenant: customer, template_key: 'selected_boards' })
        .update({ config: JSON.stringify({ selectedBoardIds: boards.in }) });
      await db('projects').where({ tenant: customer }).whereIn('project_id', added.projects).delete();
      await db('boards').where({ tenant: customer }).whereIn('board_id', added.boards).delete();
    }
  });

  it('5: a page past the readable rows is empty', async () => {
    for (const kind of ['project', 'board'] as const) expect(await list(restricted, kind, '', 2)).toEqual(empty);
  });

  it('6: exactly one page of readable matches reports no further page', async () => {
    // Numbers 05-29 are 25 readable and 25 other rows of each kind.
    const status = (await db('statuses').where({ tenant: customer, status_type: 'project' }).first('status_id')).status_id;
    const extra: string[] = [];
    for (let i = 0; i < 25; i += 1) {
      await db('projects').where({ tenant: customer, project_id: projects.in[i + 5] }).update({ project_name: `Exact ${pad(i)} a` });
      extra.push(await project(customer, clientOut, status, `Exact ${pad(i)} b`));
    }
    await db('boards').where({ tenant: customer }).whereIn('board_id', [...boards.in.slice(5), ...boards.out.slice(5)])
      .update({ board_name: db.raw("replace(board_name, 'Board', 'Exact')") });
    try {
      for (const kind of ['project', 'board'] as const) {
        const result = await listing(restricted, kind, 'Exact');
        expect([result.options.length, result.hasMore]).toEqual([25, false]);
        expect(sorted(result.options.map(option => option.id))).toEqual(sorted((kind === 'project' ? projects : boards).in.slice(5)));
      }
    } finally {
      for (let i = 5; i < 30; i += 1) {
        await db('projects').where({ tenant: customer, project_id: projects.in[i] }).update({ project_name: `Project ${pad(i)} a` });
      }
      await db('projects').where({ tenant: customer }).whereIn('project_id', extra).delete();
      await db('boards').where({ tenant: customer }).whereIn('board_id', [...boards.in, ...boards.out])
        .update({ board_name: db.raw("replace(board_name, 'Exact', 'Board')") });
    }
  });

  it('7: a user with co_management read only receives the same narrowed lists', async () => {
    await expectExactly(reader, 'project', projects.in);
    await expectExactly(reader, 'board', boards.in);
  });

  it('8: a closed baseline that names neither resource leaves no options', async () => {
    for (const kind of ['project', 'board'] as const) expect(await list(closed, kind)).toEqual(empty);
  });

  it('9: an unrestricted administrator receives every row while another user is restricted', async () => {
    for (const [kind, expected] of [['project', projects], ['board', boards]] as const) {
      const listed = await twoPages(admin, kind, [25, 25], true);
      const third = await listing(admin, kind, '', 2);
      expect([third.options.length, third.hasMore]).toEqual([10, false]);
      const all = [...listed, ...third.options.map(option => option.id)];
      expect(new Set(all).size).toBe(60);
      expect(sorted(all)).toEqual(sorted([...expected.in, ...expected.out]));
    }
  });

  it('10: a workspace without bundles or a project read permission lists every row', async () => {
    expect(await db('permissions').where({ tenant: plainCustomer, resource: 'project' })).toEqual([]);
    await expectExactly(plainAdmin, 'project', plain.projects);
    await expectExactly(plainAdmin, 'board', plain.boards);
  });

  it('11: a user without a co-management permission is refused', async () => {
    for (const kind of ['project', 'board'] as const) {
      expect(await list(none, kind)).toEqual({ ok: false, errorCode: 'PERMISSION_DENIED' });
    }
  });

  it('12: pattern characters in a search are literal and the result stays narrowed', async () => {
    const status = (await db('statuses').where({ tenant: customer, status_type: 'project' }).first('status_id')).status_id;
    const name = 'Literal 100%_\\done';
    const inside = await project(customer, clientIn, status, name);
    const outside = await project(customer, clientOut, status, name);
    const decoy = await project(customer, clientIn, status, 'Literal 100xxdone');
    const insideBoard = await board(customer, name), outsideBoard = await board(customer, `${name} other`);
    await db('authorization_bundle_rules').where({ tenant: customer, template_key: 'selected_boards' })
      .update({ config: JSON.stringify({ selectedBoardIds: [...boards.in, insideBoard] }) });
    try {
      for (const term of ['%', '_', '\\', '100%_\\done']) {
        expect((await listing(restricted, 'project', term)).options).toEqual([{ id: inside, name }]);
        expect((await listing(restricted, 'board', term)).options).toEqual([{ id: insideBoard, name }]);
      }
    } finally {
      await db('authorization_bundle_rules').where({ tenant: customer, template_key: 'selected_boards' })
        .update({ config: JSON.stringify({ selectedBoardIds: boards.in }) });
      await db('projects').where({ tenant: customer }).whereIn('project_id', [inside, outside, decoy]).delete();
      await db('boards').where({ tenant: customer }).whereIn('board_id', [insideBoard, outsideBoard]).delete();
    }
  });

  it('13: each side is refused the other side\'s option kinds', async () => {
    const invalid = { ok: false, errorCode: 'INVALID_POLICY' };
    for (const kind of ['user', 'team'] as const) expect(await list(admin, kind)).toEqual(invalid);
    for (const kind of ['board', 'project'] as const) expect(await list(sponsorTech, kind, '', 0, relationshipId)).toEqual(invalid);
  });

  it('14: the sponsor side lists its users and teams', async () => {
    const users = await listing(sponsorTech, 'user', '', 0, relationshipId);
    expect(users).toEqual({ ok: true, hasMore: false, options: [{ id: sponsorTech.userId, name: 'Test User' }] });
    expect(await listing(sponsorTech, 'team', '', 0, relationshipId))
      .toEqual({ ok: true, hasMore: false, options: [{ id: sponsorTeamId, name: 'Sponsor Service Desk' }] });
  });
});
