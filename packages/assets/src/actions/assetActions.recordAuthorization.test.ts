/**
 * alga-2026-0002940: updateAsset / deleteAsset make their per-record decision with the caller's real action.
 * Bundle rules match on exact resource + action, so a subject allowed to READ an asset but barred from
 * UPDATING it (restricted-asset-operator: read = selected_clients, update = same_team) must be refused and
 * the row left untouched.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const TENANT = 'a0000000-0000-4000-8000-00000000000a';
const CLIENT_ID = 'b0000000-0000-4000-8000-00000000000b';
const ASSET_ID = 'f0000000-0000-4000-8000-00000000000f';
const OTHER_ASSET_ID = 'f0000000-0000-4000-8000-000000000010';
const NOW_ISO = '2026-06-12T12:00:00.000Z';

type Row = Record<string, any>;

// LEVERAGE: pattern asset-actions-inmemory-harness — this knex QB mock is copied from
// assetActions.customTypes.test.ts (and assetActions.postCommit.test.ts); a shared
// hoistable harness would let each asset action test stay a page long.
const h = vi.hoisted(() => {
  const TENANT = 'a0000000-0000-4000-8000-00000000000a';

  const dbState: Record<string, Row[]> = {};
  let uuidCounter = 0;

  const nextUuid = () => {
    uuidCounter += 1;
    return `c0000000-0000-4000-8000-${String(uuidCounter).padStart(12, '0')}`;
  };

  const resetDb = () => {
    for (const key of Object.keys(dbState)) delete dbState[key];
    for (const table of [
      'assets', 'asset_type_registry', 'asset_history', 'asset_relationships', 'asset_associations',
      'document_associations',
      'team_members', 'users', 'user_roles', 'user_client_portfolios', 'clients', 'workstation_assets', 'network_device_assets',
      'server_assets', 'mobile_device_assets', 'printer_assets',
    ]) {
      dbState[table] = [];
    }
    // The status registry backs FR-B3 validation on every asset write.
    dbState.asset_statuses = [
      { tenant: TENANT, status_id: 'st-active', slug: 'active', label: 'Active', kind: 'deployable', is_builtin: true, is_active: true, display_order: 0 },
      { tenant: TENANT, status_id: 'st-in-stock', slug: 'in_stock', label: 'In stock', kind: 'deployable', is_builtin: true, is_active: true, display_order: 1 },
      { tenant: TENANT, status_id: 'st-maintenance', slug: 'maintenance', label: 'In maintenance', kind: 'pending', is_builtin: true, is_active: true, display_order: 2 },
      { tenant: TENANT, status_id: 'st-inactive', slug: 'inactive', label: 'Inactive', kind: 'undeployable', is_builtin: true, is_active: true, display_order: 3 },
      { tenant: TENANT, status_id: 'st-retired', slug: 'retired', label: 'Retired', kind: 'archived', is_builtin: true, is_active: true, display_order: 4 },
    ];
    uuidCounter = 0;
  };

  const stripPrefix = (key: string) => (key.includes('.') ? key.split('.').pop()! : key);

  class QB {
    private readonly table: string;
    private objWheres: Array<Record<string, any>> = [];
    private inWheres: Array<{ col: string; vals: any[] }> = [];

    constructor(tableSpec: string) {
      this.table = tableSpec.split(' as ')[0];
    }

    private get rows(): Row[] {
      if (!dbState[this.table]) dbState[this.table] = [];
      return dbState[this.table];
    }

    where(arg1: any, arg2?: any) {
      if (typeof arg1 === 'function') return this;
      if (typeof arg1 === 'string') {
        this.objWheres.push({ [stripPrefix(arg1)]: arg2 });
        return this;
      }
      const normalized: Record<string, any> = {};
      for (const [key, value] of Object.entries(arg1)) normalized[stripPrefix(key)] = value;
      this.objWheres.push(normalized);
      return this;
    }

    whereRaw(sql: string, [id]: [string]) {
      if (sql !== 'alga_entity_id = ?::uuid::text') throw new Error(`Unexpected SQL in asset fixture: ${sql}`);
      return this.where({ alga_entity_id: id.toLowerCase() });
    }

    andWhere(arg1: any, arg2?: any) { return this.where(arg1, arg2); }
    orWhere() { return this; }
    whereIn(col: string, vals: any[]) { this.inWheres.push({ col: stripPrefix(col), vals }); return this; }
    select(..._cols: any[]) { return this; }
    private nullWheres: Array<{ col: string; isNull: boolean }> = [];
    whereNull(col: string) { this.nullWheres.push({ col: stripPrefix(col), isNull: true }); return this; }
    whereNotNull(col: string) { this.nullWheres.push({ col: stripPrefix(col), isNull: false }); return this; }
    join(_table: any, _fn: any) { return this; }
    leftJoin(_table: any, _fn: any) { return this; }
    orderBy() { return this; }
    // Single-threaded fixture queries do not contend for row locks.
    forUpdate() { return this; }
    forShare() { return this; }

    private filtered(): Row[] {
      let rows = [...this.rows];
      for (const where of this.objWheres) {
        rows = rows.filter((row) => Object.entries(where).every(([k, v]) => row[k] === v));
      }
      for (const { col, vals } of this.inWheres) {
        rows = rows.filter((row) => vals.includes(row[col]));
      }
      for (const { col, isNull } of this.nullWheres) {
        rows = rows.filter((row) => (isNull ? row[col] === null || row[col] === undefined : row[col] !== null && row[col] !== undefined));
      }
      return rows;
    }

    private detached(): Row[] {
      return this.filtered().map((row) => ({ ...row }));
    }

    first() { return Promise.resolve(this.detached()[0]); }

    insert(data: Row | Row[]) {
      const incoming = (Array.isArray(data) ? data : [data]).map((row) => {
        const copy: Row = { ...row };
        if (this.table === 'assets' && !copy.asset_id) copy.asset_id = nextUuid();
        if (typeof copy.attributes === 'string') copy.attributes = JSON.parse(copy.attributes);
        return copy;
      });
      if (this.table === 'ticket_resources') {
        for (const resource of incoming) {
          if (resource.assigned_to === resource.additional_user_id || !dbState.tickets.some(ticket =>
            ticket.tenant === resource.tenant && ticket.ticket_id === resource.ticket_id && ticket.assigned_to === resource.assigned_to)) {
            throw new Error('ticket_resources assignment constraint violation');
          }
        }
      }
      this.rows.push(...incoming);
      const result: any = Promise.resolve(incoming);
      result.returning = () => Promise.resolve(incoming);
      return result;
    }

    update(patch: Row) {
      const rows = this.filtered();
      if (this.table === 'tickets' && 'assigned_to' in patch) {
        for (const ticket of rows) {
          if (ticket.assigned_to !== patch.assigned_to && dbState.ticket_resources.some(resource =>
            resource.tenant === ticket.tenant && resource.ticket_id === ticket.ticket_id && resource.assigned_to === ticket.assigned_to)) {
            throw new Error('ticket_resources composite foreign key violation');
          }
        }
      }
      for (const row of rows) Object.assign(row, patch);
      return Object.assign(Promise.resolve(rows.length), {
        returning: async () => rows.map(row => ({ ...row })),
      });
    }

    del() { return this.delete(); }

    delete() {
      const remaining = this.rows.filter(
        (row) =>
          !(
            this.objWheres.every((where) => Object.entries(where).every(([k, v]) => row[k] === v)) &&
            this.inWheres.every(({ col, vals }) => vals.includes(row[col]))
          )
      );
      const removed = this.rows.length - remaining.length;
      dbState[this.table] = remaining;
      return Promise.resolve(removed);
    }

    then(resolve: (value: any) => void, reject?: (reason: unknown) => void) {
      return Promise.resolve(this.detached()).then(resolve, reject);
    }

    catch(onReject: (reason: unknown) => any) {
      return Promise.resolve(this.detached()).catch(onReject);
    }
  }

  const clone = (value: any): any => {
    if (value instanceof Date) return new Date(value.getTime());
    if (Array.isArray(value)) return value.map(clone);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clone(v)]));
    }
    return value;
  };

  const knexMock: any = (tableSpec: string) => new QB(tableSpec);
  knexMock.raw = (sql: string, bindings: string) => ({ __raw: true, sql, bindings });
  knexMock.fn = { now: () => '2026-06-12T12:00:00.000Z' };
  // Real transactions roll back on throw — snapshot and restore so rollback
  // behaviour (the output-schema check lives inside the transaction) is observable.
  knexMock.transaction = async (cb: (trx: any) => Promise<any>) => {
    const snapshot = clone(dbState);
    try {
      return await cb(knexMock);
    } catch (error) {
      for (const key of Object.keys(dbState)) delete dbState[key];
      Object.assign(dbState, snapshot);
      throw error;
    }
  };
  knexMock.schema = { hasTable: async () => false };

  const mockUser = {
    user_id: 'd0000000-0000-4000-8000-00000000000d',
    user_type: 'internal' as const,
    roles: [{ role_id: 'role-1' }],
  };

  // Per-action kernel decisions: every authorizeResource request is recorded, and actions in `denied` are refused.
  const kernel = { requests: [] as Array<{ type: string; action: string; id: string }>, denied: new Set<string>() };

  // The read decision a refused ticket update consults before naming the missing permission.
  const ticketRead = { allowed: true };

  return { TENANT, dbState, knexMock, mockUser, resetDb, kernel, ticketRead };
});

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn(h.mockUser, { tenant: h.TENANT }, ...args),
  hasPermission: vi.fn(async () => true),
  localizeActionError: vi.fn(async (value: unknown) => value),
}));

vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/shared/lib/ticketActivity/writeTicketActivity', () => ({ writeTicketActivity: vi.fn() }));
vi.mock('@alga-psa/db', () => ({
  registerAfterCommit: vi.fn(),
  createTenantKnex: vi.fn(async () => ({ knex: h.knexMock, tenant: h.TENANT })),
  withTransaction: vi.fn(async (_knex: unknown, cb: (trx: unknown) => Promise<unknown>) => h.knexMock.transaction(cb)),
  recordTicketAssigneeChange: vi.fn(),
  releaseSeatTicketOnMove: vi.fn(async () => ({ assigneeCleared: false })),
  resolveEffectiveTimeZone: vi.fn(async () => 'UTC'),
  tenantDb: (conn: any, tenant: string) => ({
    table: (t: string) => conn(t).where({ tenant }),
    unscoped: (t: string, _reason?: string) => conn(t),
    tenantJoin: (q: any, t: string, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(t) ?? q) : (q.join?.(t) ?? q),
  }),
}));

vi.mock('@alga-psa/core/capability', () => ({ admits: vi.fn(async () => ({ admitted: true })) }));
vi.mock('@alga-psa/core', () => ({ deleteEntityWithValidation: vi.fn() }));

vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn(async () => undefined), publishEvent: vi.fn(async () => undefined), publishNonCatalogWorkflowEvent: vi.fn(async () => undefined), publishStoredWorkflowEvent: vi.fn(async () => undefined), publishBuiltWorkflowPayload: vi.fn(async () => undefined), publishNonCatalogEventByName: vi.fn(async () => undefined), publishUnregisteredEventType: vi.fn(async () => undefined) }));
vi.mock('@alga-psa/event-bus/workflow/dateDomainEvents', () => ({
  emitDateDomainEventOnce: vi.fn(async () => undefined),
  toTenantLocalDate: vi.fn(() => '2026-12-31'),
}));

vi.mock('@alga-psa/workflow-streams', async (importOriginal) => ({
  ...((await importOriginal()) as any),
  buildAssetAssignedPayload: vi.fn(() => ({})),
  buildAssetCreatedPayload: vi.fn(() => ({})),
  buildAssetUnassignedPayload: vi.fn(() => ({})),
  buildAssetUpdatedPayload: vi.fn(() => ({})),
  buildAssetWarrantyExpiringPayload: vi.fn(() => ({})),
  computeAssetWarrantyExpiring: vi.fn(() => null),
}));

vi.mock('@alga-psa/authorization/kernel', () => ({
  BuiltinAuthorizationKernelProvider: class {},
  BundleAuthorizationKernelProvider: class {
    constructor(_opts: unknown) {}
  },
  RequestLocalAuthorizationCache: class {},
  createAuthorizationKernel: () => {
    const authorizeResource = async (req: any) => {
      h.kernel.requests.push({ type: req.resource.type, action: req.resource.action, id: req.resource.id });
      return { allowed: !h.kernel.denied.has(`${req.resource.type}:${req.resource.action}`) && !h.kernel.denied.has(`${req.resource.type}:${req.resource.action}:${req.resource.id}`) };
    };
    return {
      authorizeResource,
      // LEVERAGE: pattern fake-kernel-mutation — hand-written kernel fakes re-model 'mutation = read, then action'; a shared test kernel built from a decision function would keep them in step with the engine.
      // Like the kernel: a mutation is refused unless read is allowed, then decided by its own action.
      authorizeMutation: async (req: any) => {
        const read = await authorizeResource({ ...req, resource: { ...req.resource, action: 'read' } });
        return read.allowed ? authorizeResource(req) : read;
      },
    };
  },
}));

vi.mock('@alga-psa/authorization/bundles/service', () => ({
  resolveBundleNarrowingRulesForEvaluation: vi.fn(async () => []),
}));

// The shared ticket guard: RBAC and the record decision are stubbed here and run for real against Postgres in
// server/src/test/integration/authorization/occurrenceTicketAuthorization.integration.test.ts.
vi.mock('@alga-psa/authorization/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/authorization/ticketRecordAuthorization', async importOriginal => ({
  ...await importOriginal<any>(),
  authorizeTicketRecordMutation: vi.fn(),
  authorizeResolvedTicketAssignment: vi.fn(),
  createTicketAuthorizationContext: vi.fn(async () => ({
    authorizationKernel: { authorizeResource: async () => ({ allowed: h.ticketRead.allowed }) },
  })),
}));
vi.mock('@alga-psa/shared/services/assets/maintenanceLifecycle', async importOriginal => ({
  ...await importOriginal<any>(),
  linkMaintenanceOccurrenceTicket: vi.fn(async () => ({ due_date: '2026-06-12', created_at: '2026-06-12', updated_at: '2026-06-12' })),
}));
vi.mock('@alga-psa/authorization/pagination', () => ({ buildAuthorizationAwarePage: vi.fn() }));
vi.mock('../lib/assetFactsService', () => ({ listAvailableAssetFactsForAsset: vi.fn(async () => []) }));

vi.mock('@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee', () => ({ assertHumanWorkAssignee: vi.fn() }));
vi.mock('@alga-psa/shared/lib/humanWork/seatAssigneeAudience', () => ({ assertActorMayAssign: vi.fn() }));
vi.mock('@shared/lib/tickets/ticketLifecycleEvents', async importOriginal => ({
  ...await importOriginal<any>(),
  captureTicketTransitionSnapshot: async () => ({}),
  publishTicketTransitionsAfterCommit: vi.fn(),
}));
vi.mock('@alga-psa/shared/workflow/adapters/workflowEventPublisher', () => ({
  WorkflowEventPublisher: class { publishTicketUpdated = vi.fn(); },
}));

import {
  updateAsset, deleteAsset, createAssetRelationship, createOccurrenceTicket, setOccurrenceTicketAssignee,
  createAssetAssociation, linkAssetToTicket, removeAssetAssociation,
} from './assetActions';
import { hasPermission as hasTicketPermission } from '@alga-psa/authorization/rbac';
import { hasPermission as hasAssetActionPermission } from '@alga-psa/auth';
import { revalidatePath } from 'next/cache';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { assertActorMayAssign } from '@alga-psa/shared/lib/humanWork/seatAssigneeAudience';
import { writeTicketActivity } from '@alga-psa/shared/lib/ticketActivity/writeTicketActivity';
import { authorizeTicketRecordMutation, authorizeResolvedTicketAssignment } from '@alga-psa/authorization/ticketRecordAuthorization';
import { linkMaintenanceOccurrenceTicket } from '@alga-psa/shared/services/assets/maintenanceLifecycle';
import { associateDocumentWithAsset, removeDocumentFromAsset } from './assetDocumentActions';
import { assertHumanWorkAssignee } from '@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee';
import { HumanWorkAssigneeInvalidError } from '@alga-psa/shared/lib/humanWork/HumanWorkOwnerRequiredError';
import { recordTicketAssigneeChange, registerAfterCommit } from '@alga-psa/db';
import { assignTeamToTicketCore, removeTeamFromTicketCore } from '@alga-psa/shared/services/tickets/teamAssignmentCore';

function seedAsset(): Row {
  const row: Row = {
    tenant: TENANT, asset_id: ASSET_ID, asset_type: 'workstation', client_id: CLIENT_ID, asset_tag: 'WS-001',
    name: 'Desk PC', status: 'active', serial_number: '', location: '', location_id: null,
    created_at: new Date(NOW_ISO), updated_at: new Date(NOW_ISO), purchase_date: null, warranty_end_date: null, attributes: null,
  };
  h.dbState.assets.push(row);
  h.dbState.workstation_assets.push({
    tenant: TENANT, asset_id: ASSET_ID, os_type: 'windows', os_version: '11', cpu_model: 'i7', cpu_cores: 8,
    ram_gb: 16, storage_type: 'ssd', storage_capacity_gb: 512, gpu_model: null, last_login: null, installed_software: [],
  });
  return row;
}

beforeEach(() => {
  h.resetDb();
  h.kernel.requests.length = 0;
  h.kernel.denied.clear();
  h.ticketRead.allowed = true;
  vi.clearAllMocks();
  vi.mocked(assertHumanWorkAssignee).mockReset().mockResolvedValue(undefined);
  vi.mocked(hasTicketPermission).mockReset().mockResolvedValue(true);
  vi.mocked(hasAssetActionPermission).mockReset().mockResolvedValue(true);
  vi.mocked(assertActorMayAssign).mockReset().mockResolvedValue(undefined);
  vi.mocked(authorizeResolvedTicketAssignment).mockReset().mockResolvedValue(undefined);
  vi.mocked(authorizeTicketRecordMutation).mockReset().mockImplementation(async ({ ticketId }) => {
    const row = h.dbState.tickets?.find(ticket => ticket.ticket_id === ticketId);
    if (!row) throw new Error('Ticket not found');
    return { ...row } as Awaited<ReturnType<typeof authorizeTicketRecordMutation>>;
  });
});

describe('maintenance reassignment after a team assignment', () => {
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const ticketId = id(1), teamId = id(2), lead = id(3), member = id(4), support = id(5), next = id(6), occurrenceId = id(7);

  async function assignLinkedTicketTeam() {
    seedAsset();
    const scheduleId = id(8);
    h.dbState.asset_maintenance_schedules = [{ tenant: TENANT, schedule_id: scheduleId, asset_id: ASSET_ID }];
    h.dbState.asset_maintenance_occurrences = [{ tenant: TENANT, occurrence_id: occurrenceId, schedule_id: scheduleId, asset_id: ASSET_ID, ticket_id: ticketId }];
    h.dbState.users = [lead, member, support, next].map(user_id => ({
      tenant: TENANT, user_id, user_type: 'internal', is_inactive: false,
    }));
    h.dbState.tickets = [{ tenant: TENANT, ticket_id: ticketId, assigned_to: null, assigned_team_id: null }];
    h.dbState.ticket_resources = [];
    h.dbState.teams = [{ tenant: TENANT, team_id: teamId, manager_id: lead }];
    // The in-memory join exposes users.is_inactive on each membership row.
    h.dbState.team_members = [lead, member].map(user_id => ({ tenant: TENANT, team_id: teamId, user_id, is_inactive: false }));
    // The team arrives through the shared core, as every ticket writer now does.
    // (@alga-psa/assets may not import @alga-psa/tickets: tickets -> inventory ->
    // assets. The webhook writer's own path is covered in packages/tickets.)
    await assignTeamToTicketCore(h.knexMock, TENANT, lead, ticketId, teamId);
    expect(h.dbState.tickets[0]).toMatchObject({ assigned_team_id: teamId, assigned_to: lead });
    expect(h.dbState.ticket_resources).toEqual([expect.objectContaining({ assigned_to: lead, additional_user_id: member, role: 'team_member' })]);
    h.dbState.ticket_resources.push({ tenant: TENANT, ticket_id: ticketId, assigned_to: lead, additional_user_id: support, role: 'support' });
    vi.clearAllMocks();
  }

  // Runs the real assignment core, maintenance action, model and resource
  // finalizer. The fixture enforces the immediate composite FK/check;
  // it is not a PostgreSQL integration test.
  it.each([next, member, support])('re-keys resources and absorbs a promoted additional agent (%s)', async principal => {
    await assignLinkedTicketTeam();
    expect(await setOccurrenceTicketAssignee(occurrenceId, principal)).toBeUndefined();
    expect(h.dbState.tickets[0]).toMatchObject({ assigned_team_id: teamId, assigned_to: principal, updated_by: h.mockUser.user_id });
    expect(h.dbState.ticket_resources).toEqual([
      { additional_user_id: member, role: 'team_member' },
      { additional_user_id: support, role: 'support' },
    ].filter(resource => resource.additional_user_id !== principal).map(resource => expect.objectContaining({ ...resource, assigned_to: principal })));
    expect(recordTicketAssigneeChange).toHaveBeenCalledExactlyOnceWith(h.knexMock, TENANT, ticketId);

    await removeTeamFromTicketCore(h.knexMock, TENANT, h.mockUser.user_id, ticketId, { mode: 'remove_all' });
    expect(h.dbState.tickets[0]).toMatchObject({ assigned_team_id: null, assigned_to: principal });
    expect(h.dbState.ticket_resources).toEqual(principal === support ? [] : [expect.objectContaining({ assigned_to: principal, additional_user_id: support, role: 'support' })]);
  });

  it('drops the team when maintenance clears a team-owned principal', async () => {
    await assignLinkedTicketTeam();
    await setOccurrenceTicketAssignee(occurrenceId, next);
    await setOccurrenceTicketAssignee(occurrenceId, null);
    expect(h.dbState.tickets[0]).toMatchObject({ assigned_team_id: null, assigned_to: null });
    expect(h.dbState.ticket_resources).toEqual([]);
  });

  it.each(['invalid', 'seat_out_of_scope'] as const)('returns a localized %s refusal and leaves assignment/resources intact', async reason => {
    await assignLinkedTicketTeam();
    const before = structuredClone(h.dbState);
    vi.mocked(assertHumanWorkAssignee).mockRejectedValueOnce(new HumanWorkAssigneeInvalidError([next], reason));
    expect(await setOccurrenceTicketAssignee(occurrenceId, next)).toMatchObject({
      messageKey: `msp/assets:errors.asset.${reason === 'seat_out_of_scope' ? 'assigneeOutOfScope' : 'assigneeInvalid'}`,
      actionError: expect.any(String),
    });
    expect(h.dbState).toEqual(before);
    expect(recordTicketAssigneeChange).not.toHaveBeenCalled();
  });

  it('still refuses maintenance assignment without asset update authorization', async () => {
    await assignLinkedTicketTeam();
    const before = structuredClone(h.dbState);
    h.kernel.denied.add('asset:update');
    expect(await setOccurrenceTicketAssignee(occurrenceId, next)).toMatchObject({ permissionError: 'Permission denied: Cannot update assets' });
    expect(h.dbState).toEqual(before);
    expect(recordTicketAssigneeChange).not.toHaveBeenCalled();
  });

  it.each(['assignee audience', 'resolved assignment'] as const)(
    'denies an assignment when the %s check refuses it',
    async (check) => {
      await assignLinkedTicketTeam();
      const before = structuredClone(h.dbState);
      const denied = new Error('Permission denied: Cannot change ticket assignment');
      if (check === 'assignee audience') vi.mocked(assertActorMayAssign).mockRejectedValueOnce(denied);
      else vi.mocked(authorizeResolvedTicketAssignment).mockRejectedValueOnce(denied);

      expect(await setOccurrenceTicketAssignee(occurrenceId, next)).toMatchObject({ permissionError: denied.message });
      expect(assertActorMayAssign).toHaveBeenCalledExactlyOnceWith(h.knexMock, TENANT, h.mockUser, [next]);
      if (check === 'assignee audience') expect(authorizeResolvedTicketAssignment).not.toHaveBeenCalled();
      else expect(authorizeResolvedTicketAssignment).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        trx: h.knexMock, assignedTo: next, teamId, lockedTicket: expect.objectContaining({ ticket_id: ticketId }),
      }));
      expect(h.dbState).toEqual(before);
      expect(recordTicketAssigneeChange).not.toHaveBeenCalled();
      expect(writeTicketActivity).not.toHaveBeenCalled();
      expect(registerAfterCommit).not.toHaveBeenCalled();
      expect(revalidatePath).not.toHaveBeenCalled();
    },
  );

  it('authorizes a repeated assignment and leaves the ticket and timeline untouched', async () => {
    await assignLinkedTicketTeam();
    const before = structuredClone(h.dbState);
    expect(await setOccurrenceTicketAssignee(occurrenceId, lead)).toBeUndefined();

    expect(authorizeTicketRecordMutation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      trx: h.knexMock, ticketId, requireUpdatePermission: true,
    }));
    expect(assertActorMayAssign).toHaveBeenCalledExactlyOnceWith(h.knexMock, TENANT, h.mockUser, [lead]);
    expect(authorizeResolvedTicketAssignment).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      trx: h.knexMock, assignedTo: lead, teamId,
    }));
    expect(h.dbState).toEqual(before);
    expect(recordTicketAssigneeChange).not.toHaveBeenCalled();
    expect(writeTicketActivity).not.toHaveBeenCalled();
    expect(registerAfterCommit).not.toHaveBeenCalled();
  });

  it('can clear a principal even if its team has lost its lead', async () => {
    await assignLinkedTicketTeam();
    h.dbState.teams[0].manager_id = null;
    expect(await setOccurrenceTicketAssignee(occurrenceId, null)).toBeUndefined();
    expect(h.dbState.tickets[0]).toMatchObject({ assigned_to: null, assigned_team_id: null });
    expect(h.dbState.ticket_resources).toEqual([]);
  });
});

describe('maintenance actions authorize the ticket (alga-2026-0003784)', () => {
  const ticketId = '00000000-0000-4000-8000-000000000001';
  const occurrenceId = '00000000-0000-4000-8000-000000000007';
  const assignee = '00000000-0000-4000-8000-000000000006';

  function seedLinkedOccurrence() {
    seedAsset();
    h.dbState.asset_maintenance_schedules = [{ tenant: TENANT, schedule_id: 'schedule-1' }];
    h.dbState.asset_maintenance_occurrences = [{ tenant: TENANT, occurrence_id: occurrenceId, schedule_id: 'schedule-1', asset_id: ASSET_ID, ticket_id: ticketId }];
    h.dbState.tickets = [{ tenant: TENANT, ticket_id: ticketId, assigned_to: null, assigned_team_id: null }];
    h.dbState.ticket_resources = [];
  }

  const actions = [
    ['link', () => createOccurrenceTicket(occurrenceId, ticketId)],
    ['reassign', () => setOccurrenceTicketAssignee(occurrenceId, assignee)],
  ] as const;

  const expectNothingWritten = (before: unknown) => {
    expect(h.dbState).toEqual(before);
    expect(linkMaintenanceOccurrenceTicket).not.toHaveBeenCalled();
    expect(recordTicketAssigneeChange).not.toHaveBeenCalled();
  };

  const updateDenied = { messageKey: 'msp/assets:errors.asset.ticketUpdateDenied' };

  it.each(actions)('%s: refuses a subject without ticket:update before any update decision', async (_name, run) => {
    seedLinkedOccurrence();
    const before = structuredClone(h.dbState);
    vi.mocked(hasTicketPermission).mockResolvedValue(false);
    expect(await run()).toMatchObject(updateDenied);
    h.ticketRead.allowed = false;
    expect(await run()).toMatchObject({ permissionError: 'Permission denied: Cannot update tickets' });
    expect(authorizeTicketRecordMutation).not.toHaveBeenCalled();
    expectNothingWritten(before);
  });

  it.each(actions)('%s: conceals a refused ticket only from someone who cannot read it', async (_name, run) => {
    seedLinkedOccurrence();
    const before = structuredClone(h.dbState);
    vi.mocked(authorizeTicketRecordMutation).mockRejectedValue(new Error('Ticket not found'));
    expect(await run()).toMatchObject(updateDenied);
    h.ticketRead.allowed = false;
    expect(await run()).toMatchObject({ messageKey: 'msp/assets:errors.asset.ticketNotFound' });
    expectNothingWritten(before);
  });

  it.each(actions)('%s: gives the asset denial without looking at the ticket', async (_name, run) => {
    seedLinkedOccurrence();
    const before = structuredClone(h.dbState);
    h.kernel.denied.add('asset:update');
    expect(await run()).toMatchObject({ permissionError: 'Permission denied: Cannot update assets' });
    expect(hasTicketPermission).not.toHaveBeenCalled();
    expect(authorizeTicketRecordMutation).not.toHaveBeenCalled();
    expectNothingWritten(before);
  });

  it('link: decides update on the supplied ticket before linking it', async () => {
    seedLinkedOccurrence();
    await createOccurrenceTicket(occurrenceId, ticketId);
    expect(authorizeTicketRecordMutation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ticketId, action: 'update', conceal: 'all', principal: { user: h.mockUser } }),
    );
    expect(vi.mocked(authorizeTicketRecordMutation).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(linkMaintenanceOccurrenceTicket).mock.invocationCallOrder[0]);
  });

  it('reassign: decides update on the linked ticket before changing its assignee', async () => {
    seedLinkedOccurrence();
    expect(await setOccurrenceTicketAssignee(occurrenceId, assignee)).toBeUndefined();
    expect(authorizeTicketRecordMutation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ticketId, action: 'update', conceal: 'all', principal: { user: h.mockUser } }),
    );
    expect(vi.mocked(authorizeTicketRecordMutation).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(recordTicketAssigneeChange).mock.invocationCallOrder[0]);
  });
});

describe('asset mutations are authorized with their own action (alga-2026-0002940)', () => {
  it('updateAsset refuses a subject whose read is allowed but update is denied, and leaves the row unchanged', async () => {
    seedAsset();
    h.kernel.denied.add('asset:update');

    const result = (await updateAsset(ASSET_ID, { name: 'Hijacked' })) as any;

    expect(result.permissionError).toBe('Permission denied: Cannot update assets');
    expect(h.dbState.assets[0].name).toBe('Desk PC');
    expect(h.kernel.requests.map((r) => r.action)).toContain('update');
  });

  it('updateAsset succeeds for a subject allowed to update, deciding with action update', async () => {
    seedAsset();

    const result = (await updateAsset(ASSET_ID, { name: 'Renamed' })) as any;

    expect(result.actionError).toBeUndefined();
    expect(h.dbState.assets[0].name).toBe('Renamed');
    expect(h.kernel.requests.map((r) => r.action)).toEqual(['read', 'read', 'update']);
  });

  it('updateAsset conceals an unreadable asset even when update is otherwise allowed', async () => {
    seedAsset();
    h.kernel.denied.add('asset:read');
    const result = (await updateAsset(ASSET_ID, { name: 'Hijacked' })) as any;
    expect(result.actionError).toContain('Asset not found');
    expect(h.dbState.assets[0].name).toBe('Desk PC');
    expect(h.kernel.requests.map((r) => r.action)).toEqual(['read']);
  });

  it('deleteAsset requires read even when delete is allowed and there is no delete bundle rule', async () => {
    seedAsset();
    h.kernel.denied.add('asset:read');
    const result = (await deleteAsset(ASSET_ID)) as any;
    expect(JSON.stringify(result)).toContain('Asset not found');
    expect(h.dbState.assets).toHaveLength(1);
    expect(h.kernel.requests.map((r) => r.action)).toEqual(['read']);
  });

  it('deleteAsset denies delete for a readable asset when delete is denied', async () => {
    seedAsset();
    h.kernel.denied.add('asset:delete');

    const result = (await deleteAsset(ASSET_ID)) as any;

    expect(result.permissionError ?? result.message ?? result.error ?? JSON.stringify(result)).toContain('Permission denied: Cannot delete assets');
    expect(h.dbState.assets).toHaveLength(1);
    expect(h.kernel.requests.map((r) => r.action)).toEqual(['read', 'read', 'delete']);
  });

  it('deleteAsset succeeds for an asset allowed by the delete rule', async () => {
    seedAsset();
    const mapping = { tenant: TENANT, alga_entity_type: 'asset', alga_entity_id: ASSET_ID };
    const retainedMappings = [
      { ...mapping, alga_entity_id: OTHER_ASSET_ID },
      { ...mapping, alga_entity_type: 'client' },
      { ...mapping, tenant: 'another-tenant' },
    ];
    h.dbState.tenant_external_entity_mappings = [mapping, ...retainedMappings];

    const result = (await deleteAsset(ASSET_ID)) as any;

    expect(result.deleted).toBe(true);
    expect(h.dbState.tenant_external_entity_mappings).toEqual(retainedMappings);
    expect(h.dbState.assets).toEqual([]);
    expect(h.kernel.requests.map((r) => r.action)).toEqual(['read', 'read', 'delete']);
  });

  it('createAssetRelationship authorizes both assets before inserting and leaves no partial relation when the second is denied', async () => {
    seedAsset();
    h.dbState.assets.push({ ...h.dbState.assets[0], asset_id: OTHER_ASSET_ID, name: 'Other asset' });
    h.kernel.denied.add(`asset:update:${OTHER_ASSET_ID}`);

    const result = (await createAssetRelationship({
      parent_asset_id: ASSET_ID,
      child_asset_id: OTHER_ASSET_ID,
      relationship_type: 'connected_to',
    } as any)) as any;

    expect(result.permissionError ?? result.message ?? JSON.stringify(result)).toContain('Permission denied: Cannot update assets');
    expect(h.kernel.requests).toEqual([
      { type: 'asset', action: 'read', id: ASSET_ID },
      { type: 'asset', action: 'read', id: ASSET_ID },
      { type: 'asset', action: 'update', id: ASSET_ID },
      { type: 'asset', action: 'read', id: OTHER_ASSET_ID },
      { type: 'asset', action: 'read', id: OTHER_ASSET_ID },
      { type: 'asset', action: 'update', id: OTHER_ASSET_ID },
    ]);
    expect(h.dbState.asset_relationships).toEqual([]);
  });

  it('document attachment checks update authorization before inserting the association', async () => {
    seedAsset();
    h.kernel.denied.add('asset:update');

    const result = (await associateDocumentWithAsset({
      tenant: TENANT,
      entity_type: 'asset',
      entity_id: ASSET_ID,
      document_id: 'e0000000-0000-4000-8000-00000000000e',
    } as any)) as any;

    expect(result.permissionError).toBe('Permission denied: Cannot associate documents with assets');
    expect(h.dbState.document_associations).toEqual([]);
    expect(h.kernel.requests.map((r) => r.action)).toEqual(['read', 'update']);
  });

  it('document detachment checks delete authorization before deleting the association', async () => {
    seedAsset();
    h.dbState.document_associations.push({
      tenant: TENANT,
      association_id: 'e0000000-0000-4000-8000-00000000000e',
      entity_type: 'asset',
      entity_id: ASSET_ID,
      document_id: 'e0000000-0000-4000-8000-00000000000d',
    });
    h.kernel.denied.add('asset:delete');

    const result = (await removeDocumentFromAsset('e0000000-0000-4000-8000-00000000000e')) as any;

    expect(result.permissionError).toBe('Permission denied: Cannot remove documents from assets');
    expect(h.dbState.document_associations).toHaveLength(1);
    expect(h.kernel.requests.map((r) => r.action)).toEqual(['read', 'delete']);
  });
});

describe('asset association writes require asset and locked ticket authorization', () => {
  const ticketId = '00000000-0000-4000-8000-000000000101';
  const association = {
    asset_id: ASSET_ID, entity_id: ticketId, entity_type: 'ticket' as const, relationship_type: 'affected' as const,
  };
  const cases = [
    { name: 'create', action: 'update', unlink: false, run: () => createAssetAssociation(association) },
    { name: 'seat link', action: 'read', unlink: false, run: () => linkAssetToTicket({ asset_id: ASSET_ID, ticket_id: ticketId }) },
    { name: 'unlink with delete', action: 'delete', unlink: true, run: () => removeAssetAssociation(ASSET_ID, ticketId, 'ticket') },
    { name: 'unlink with read', action: 'read', unlink: true, run: () => removeAssetAssociation(ASSET_ID, ticketId, 'ticket') },
  ] as const;

  function seedLink(unlink: boolean, action: string) {
    seedAsset();
    h.dbState.tickets = [{ tenant: TENANT, ticket_id: ticketId, client_id: CLIENT_ID }];
    if (unlink) h.dbState.asset_associations.push({ tenant: TENANT, ...association });
    if (unlink && action === 'read') {
      vi.mocked(hasAssetActionPermission).mockImplementation(async (_user, resource, permission) =>
        resource !== 'asset' || permission !== 'delete');
    }
  }

  function expectNoWrites(before: typeof h.dbState) {
    expect(h.dbState).toEqual(before);
    expect(registerAfterCommit).not.toHaveBeenCalled();
    expect(publishWorkflowEvent).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  }

  it.each(cases)('$name: asset policy independently denies the write', async ({ unlink, action, run }) => {
    seedLink(unlink, action);
    const before = structuredClone(h.dbState);
    h.kernel.denied.add(`asset:${action}`);

    expect(await run()).toMatchObject(action === 'read'
      ? { actionError: expect.stringContaining('Asset not found') }
      : action === 'delete' ? { messageKey: 'msp/assets:errors.asset.removeLinkDenied' }
      : { permissionError: 'Permission denied: Cannot update assets' });
    expect(authorizeTicketRecordMutation).not.toHaveBeenCalled();
    expectNoWrites(before);
  });

  it.each(cases)('$name: locked ticket policy independently denies the write', async ({ unlink, action, run }) => {
    seedLink(unlink, action);
    const before = structuredClone(h.dbState);
    vi.mocked(authorizeTicketRecordMutation).mockRejectedValueOnce(new Error('Ticket not found'));

    expect(await run()).toMatchObject({ messageKey: 'msp/assets:errors.asset.ticketUpdateDenied' });
    expect(h.kernel.requests).toContainEqual({ type: 'asset', action, id: ASSET_ID });
    expect(authorizeTicketRecordMutation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      trx: h.knexMock, ticketId, action: 'update', conceal: 'all', requireUpdatePermission: true,
    }));
    expectNoWrites(before);
  });

  it.each(cases)('$name: writes when both policies permit it', async ({ unlink, action, run }) => {
    seedLink(unlink, action);
    expect(await run()).toEqual(unlink ? undefined : expect.objectContaining(association));
    if (unlink) {
      expect(h.dbState.asset_associations).toEqual([]);
      expect(publishWorkflowEvent).toHaveBeenCalledOnce();
    } else {
      expect(h.dbState.asset_associations).toEqual([expect.objectContaining(association)]);
      expect(registerAfterCommit).toHaveBeenCalledOnce();
    }
  });
});
