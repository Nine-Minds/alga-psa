import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useNativeCoManagedVerdict } from '@shared/workflow/runtime/actions/__tests__/helpers/nativeCoManagedVerdict';

type RegisteredAction = {
  id: string;
  inputSchema: any;
  handler: (input: any, ctx: any) => Promise<any>;
};

type TableRow = Record<string, any>;
type TableMap = Record<string, TableRow[]>;

type RuntimeState = {
  registeredActions: RegisteredAction[];
  currentTenantTx: {
    tenantId: string;
    actorUserId: string;
    workflowId: string;
    lineage: string[];
    trx: any;
  } | null;
  tables: TableMap;
  createTicketMock: ReturnType<typeof vi.fn>;
  updateTicketMock: ReturnType<typeof vi.fn>;
  createCommentMock: ReturnType<typeof vi.fn>;
  createWithEffectsMock: ReturnType<typeof vi.fn>;
};

const runtimeState = vi.hoisted<RuntimeState>(() => ({
  registeredActions: [],
  currentTenantTx: null,
  tables: {},
  createTicketMock: vi.fn(),
  updateTicketMock: vi.fn(),
  createCommentMock: vi.fn(),
  createWithEffectsMock: vi.fn(),
}));

vi.mock('@shared/workflow/runtime/registries/actionRegistry', () => ({
  getActionRegistryV2: () => ({
    register: (action: RegisteredAction) => {
      runtimeState.registeredActions.push(action);
    },
    get: (id: string, _version?: number) =>
      runtimeState.registeredActions.find((action) => action.id === id),
  }),
}));

vi.mock('@shared/workflow/runtime/actions/businessOperations/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/workflow/runtime/actions/businessOperations/shared')>();

  return {
    ...actual,
    withTenantTransaction: async (_ctx: any, fn: any) => {
      if (!runtimeState.currentTenantTx) {
        throw new Error('Missing tenant transaction context');
      }

      return fn(runtimeState.currentTenantTx);
    },
    requirePermission: async () => {},
    writeRunAudit: async () => {},
  };
});

vi.mock('@shared/models/ticketModel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/models/ticketModel')>();

  return {
    TicketModel: {
      getDefaultStatusId: actual.TicketModel.getDefaultStatusId.bind(actual.TicketModel),
      createTicket: runtimeState.createTicketMock,
      updateTicket: runtimeState.updateTicketMock,
      createComment: runtimeState.createCommentMock,
    },
  };
});

vi.mock('@shared/services/tickets/createTicketWithSideEffects', () => ({
  createTicketWithSideEffects: runtimeState.createWithEffectsMock,
}));

vi.mock('@shared/workflow/runtime/registries/workflowEmailRegistry', () => ({
  getWorkflowEmailProvider: () => ({
    TenantEmailService: {
      getInstance: () => ({
        sendEmail: vi.fn().mockResolvedValue({ success: true }),
      }),
    },
    StaticTemplateProcessor: class StaticTemplateProcessor {},
  }),
}));

import { registerTicketActions } from '@shared/workflow/runtime/actions/businessOperations/tickets';

class FakeJoinClause {
  pairs: Array<{ left: string; right: string }> = [];
  values: Array<{ column: string; value: any }> = [];

  andOnVal(column: string, _operator: string, value: any): this {
    this.values.push({ column, value });
    return this;
  }

  on(left: string, operatorOrRight: string, maybeRight?: string): this {
    this.pairs.push({ left, right: maybeRight ?? operatorOrRight });
    return this;
  }

  andOn(left: string, operatorOrRight: string, maybeRight?: string): this {
    return this.on(left, operatorOrRight, maybeRight);
  }
}

class FakeQueryBuilder {
  private conditions: Array<{ column: string; value: any }> = [];
  private whereInConditions: Array<{ column: string; values: any[] }> = [];
  private notNullColumns: string[] = [];
  private orderings: Array<{ column: string; direction: 'asc' | 'desc' }> = [];
  private selectedColumns: string[] | null = null;
  private joinTableName: string | null = null;
  private joinAlias: string | null = null;
  private joinType: 'inner' | 'left' = 'inner';
  private joinPairs: Array<{ left: string; right: string }> = [];
  private joinValues: Array<{ column: string; value: any }> = [];

  constructor(
    private readonly tableName: string,
    private readonly tables: TableMap
  ) {}

  where(columnOrConditions: string | Record<string, any>, value?: any): this {
    if (typeof columnOrConditions === 'string') {
      this.conditions.push({ column: columnOrConditions, value });
    } else {
      Object.entries(columnOrConditions).forEach(([column, entryValue]) => {
        this.conditions.push({ column, value: entryValue });
      });
    }

    return this;
  }

  andWhere(columnOrConditions: string | Record<string, any>, value?: any): this {
    return this.where(columnOrConditions, value);
  }

  whereIn(column: string, values: any[]): this {
    this.whereInConditions.push({ column, values });
    return this;
  }

  whereNotNull(column: string): this {
    this.notNullColumns.push(column);
    return this;
  }

  join(tableName: string, callback: (this: FakeJoinClause, clause?: FakeJoinClause) => void): this {
    return this.addJoin('inner', tableName, callback);
  }

  leftJoin(tableName: string, callback: (this: FakeJoinClause, clause?: FakeJoinClause) => void): this {
    return this.addJoin('left', tableName, callback);
  }

  private addJoin(
    type: 'inner' | 'left',
    tableExpression: string,
    callback: (this: FakeJoinClause, clause?: FakeJoinClause) => void,
  ): this {
    const clause = new FakeJoinClause();
    callback.call(clause, clause);
    const [name, alias] = tableExpression.split(/\s+as\s+/i).map((part) => part.trim());
    this.joinTableName = name;
    this.joinAlias = alias ?? null;
    this.joinType = type;
    this.joinPairs = clause.pairs;
    this.joinValues = clause.values;
    return this;
  }

  orderBy(column: string, direction: 'asc' | 'desc' = 'asc'): this {
    this.orderings.push({ column, direction });
    return this;
  }

  select(...columns: string[]): this {
    this.selectedColumns = columns.length > 0 ? columns : null;
    return this;
  }

  then<TResult1 = TableRow[], TResult2 = never>(
    onfulfilled?: ((value: TableRow[]) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve(this.execute()).then(onfulfilled, onrejected);
  }

  async first(): Promise<TableRow | undefined> {
    return this.execute()[0];
  }

  async delete(): Promise<number> {
    const table = this.tables[this.tableName] ?? [];
    const matchingRows = new Set(this.executeBaseRows());
    this.tables[this.tableName] = table.filter((row) => !matchingRows.has(row));
    return matchingRows.size;
  }

  async insert(data: TableRow | TableRow[]): Promise<TableRow[]> {
    const rows = Array.isArray(data) ? data : [data];
    const table = this.tables[this.tableName] ?? [];
    const inserted = rows.map((row, index) => ({
      assignment_id: row.assignment_id ?? `${this.tableName}-${table.length + index + 1}`,
      ...row,
    }));
    this.tables[this.tableName] = [...table, ...inserted];
    return inserted;
  }

  async update(updateData: TableRow): Promise<TableRow[]> {
    const rows = this.executeBaseRows();
    rows.forEach((row) => Object.assign(row, updateData));
    return rows;
  }

  private execute(): TableRow[] {
    const rows = this.joinTableName ? this.executeJoinedRows() : this.executeBaseRows();
    const sortedRows = rows.sort((left, right) => {
      for (const ordering of this.orderings) {
        const leftValue = this.getColumnValue(left, ordering.column);
        const rightValue = this.getColumnValue(right, ordering.column);

        if (leftValue === rightValue) continue;
        if (leftValue == null) return ordering.direction === 'asc' ? 1 : -1;
        if (rightValue == null) return ordering.direction === 'asc' ? -1 : 1;
        if (leftValue < rightValue) return ordering.direction === 'asc' ? -1 : 1;
        if (leftValue > rightValue) return ordering.direction === 'asc' ? 1 : -1;
      }
      return 0;
    });

    if (!this.selectedColumns) {
      return sortedRows;
    }

    return sortedRows.map((row) => {
      const next: TableRow = {};
      this.selectedColumns?.forEach((column) => {
        next[this.selectKey(column)] = this.getColumnValue(row, column);
      });
      return next;
    });
  }

  private executeBaseRows(): TableRow[] {
    const rows = [...(this.tables[this.tableName] ?? [])];
    return rows.filter((row) => this.matches(row));
  }

  private executeJoinedRows(): TableRow[] {
    const leftRows = this.tables[this.tableName] ?? [];
    const rightRows = this.tables[this.joinTableName!] ?? [];
    const joined: TableRow[] = [];

    for (const leftRow of leftRows) {
      let matched = false;
      for (const rightRow of rightRows) {
        const joinMatches = this.joinPairs.every(({ left, right }) => {
          const leftValue = this.getColumnValueFromTables(leftRow, rightRow, left);
          const rightValue = this.getColumnValueFromTables(leftRow, rightRow, right);
          return leftValue === rightValue;
        }) && this.joinValues.every(({ column, value }) => this.getColumnValueFromTables(leftRow, rightRow, column) === value);

        if (!joinMatches) continue;
        matched = true;

        joined.push({
          ...leftRow,
          ...rightRow,
          ...this.prefixRow(this.tableName, leftRow),
          ...this.prefixRow(this.joinTableName!, rightRow),
          ...(this.joinAlias ? this.prefixRow(this.joinAlias, rightRow) : {}),
        });
      }
      // A left join keeps an unmatched row, with every joined column null.
      if (!matched && this.joinType === 'left') {
        joined.push({ ...leftRow, ...this.prefixRow(this.tableName, leftRow) });
      }
    }

    return joined.filter((row) => this.matches(row));
  }

  private matches(row: TableRow): boolean {
    return this.conditions.every(({ column, value }) => this.getColumnValue(row, column) === value)
      && this.whereInConditions.every(({ column, values }) => values.includes(this.getColumnValue(row, column)))
      && this.notNullColumns.every((column) => this.getColumnValue(row, column) != null);
  }

  private prefixRow(prefix: string, row: TableRow): TableRow {
    return Object.fromEntries(Object.entries(row).map(([key, value]) => [`${prefix}.${key}`, value]));
  }

  private getColumnValue(row: TableRow, column: string): any {
    const sourceColumn = this.sourceColumn(column);
    if (sourceColumn in row) {
      return row[sourceColumn];
    }

    const segments = sourceColumn.split('.');
    // A joined table's column absent from the row is the null side of a left join.
    if (segments.length > 1 && (segments[0] === this.joinTableName || segments[0] === this.joinAlias)) return null;
    return segments.length > 1 ? row[segments[segments.length - 1]] : row[sourceColumn];
  }

  private getColumnValueFromTables(leftRow: TableRow, rightRow: TableRow, column: string): any {
    const sourceColumn = this.sourceColumn(column);
    const [prefix, key] = sourceColumn.includes('.') ? sourceColumn.split('.', 2) : [this.tableName, sourceColumn];
    if (prefix === this.tableName) {
      return leftRow[key];
    }
    if (prefix === this.joinTableName || prefix === this.joinAlias) {
      return rightRow[key];
    }
    return undefined;
  }

  private selectKey(column: string): string {
    const aliasMatch = column.match(/\s+as\s+(.+)$/i);
    if (aliasMatch) {
      return aliasMatch[1].trim();
    }

    const parts = column.split('.');
    return parts[parts.length - 1];
  }

  private sourceColumn(column: string): string {
    return column.replace(/\s+as\s+.+$/i, '').trim();
  }
}

function createFakeTrx(tables: TableMap) {
  return ((tableName: string) => new FakeQueryBuilder(tableName, tables)) as any;
}

function setTenantTx(tables: TableMap): void {
  runtimeState.tables = tables;
  runtimeState.currentTenantTx = {
    tenantId: 'tenant-1',
    actorUserId: 'actor-1',
    workflowId: 'workflow-1',
    lineage: [],
    trx: createFakeTrx(tables),
  };
}

function getAction(actionId: string): RegisteredAction {
  const action = runtimeState.registeredActions.find((entry) => entry.id === actionId);
  if (!action) {
    throw new Error(`Expected registered action ${actionId}`);
  }
  return action;
}

function createActionContext() {
  return {
    runId: 'run-1',
    stepPath: 'step-1',
    tenantId: 'tenant-1',
    idempotencyKey: 'key-1',
    attempt: 1,
    nowIso: () => '2026-04-20T00:00:00.000Z',
    env: {},
  };
}

const IDS = {
  client: '00000000-0000-0000-0000-000000000001',
  board: '00000000-0000-0000-0000-000000000002',
  priority: '00000000-0000-0000-0000-000000000003',
  ticket: '00000000-0000-0000-0000-000000000004',
  userOld: '00000000-0000-0000-0000-000000000010',
  user1: '00000000-0000-0000-0000-000000000011',
  user2: '00000000-0000-0000-0000-000000000012',
  userNew: '00000000-0000-0000-0000-000000000013',
  userC: '00000000-0000-0000-0000-000000000014',
  lead1: '00000000-0000-0000-0000-000000000015',
  member1: '00000000-0000-0000-0000-000000000016',
  member2: '00000000-0000-0000-0000-000000000017',
  userExtra: '00000000-0000-0000-0000-000000000018',
  team1: '00000000-0000-0000-0000-000000000019',
  boardDefaultPriority: '00000000-0000-0000-0000-000000000020',
};

function activeInternalUser(userId: string): TableRow {
  return {
    tenant: 'tenant-1',
    user_id: userId,
    user_type: 'internal',
    is_inactive: false,
  };
}

describe('workflow ticket assignment model runtime', () => {
  useNativeCoManagedVerdict();
  beforeEach(() => {
    runtimeState.registeredActions.length = 0;
    runtimeState.currentTenantTx = null;
    runtimeState.tables = {};
    runtimeState.createTicketMock.mockReset();
    runtimeState.updateTicketMock.mockReset();
    runtimeState.createCommentMock.mockReset();
    runtimeState.createWithEffectsMock.mockReset();
    runtimeState.createWithEffectsMock.mockResolvedValue({ ticketId: IDS.ticket, ticketNumber: 'T-1' });

    runtimeState.createTicketMock.mockImplementation(async (input: any) => ({
      ticket_id: IDS.ticket,
      ticket_number: 'T-1',
      title: input.title,
      assigned_to: input.assigned_to ?? null,
      assigned_team_id: input.assigned_team_id ?? null,
      status_id: input.status_id ?? 'status-1',
      priority_id: input.priority_id ?? IDS.priority,
      entered_at: '2026-04-20T00:00:00.000Z',
      attributes: input.attributes ?? {},
    }));

    runtimeState.updateTicketMock.mockImplementation(async (ticketId: string, updateData: any, tenant: string) => {
      const table = runtimeState.tables.tickets ?? [];
      const ticket = table.find((row) => row.ticket_id === ticketId && row.tenant === tenant);
      if (ticket) {
        Object.assign(ticket, updateData, { updated_at: '2026-04-20T00:00:00.000Z' });
      }
      return {
        ...(ticket ?? { ticket_id: ticketId, tenant }),
        ...updateData,
        updated_at: '2026-04-20T00:00:00.000Z',
        attributes: updateData.attributes ?? ticket?.attributes ?? {},
      };
    });

    registerTicketActions();
  });

  it('T002: tickets.create with primary user plus additional users hands the resolved assignment to createTicketWithSideEffects', async () => {
    setTenantTx({
      users: [activeInternalUser(IDS.user1), activeInternalUser(IDS.user2)],
      tickets: [
        {
          tenant: 'tenant-1',
          ticket_id: IDS.ticket,
          status_id: 'status-1',
          created_at: '2026-04-20T00:00:00.000Z',
          entered_at: '2026-04-20T00:00:00.000Z',
        },
      ],
    });

    const action = getAction('tickets.create');
    const result = await action.handler(
      {
        client_id: IDS.client,
        title: 'Workflow created ticket',
        description: 'Created from workflow',
        board_id: IDS.board,
        priority_id: IDS.priority,
        assignment: {
          primary: { type: 'user', id: IDS.user1 },
          additional_user_ids: [IDS.user1, IDS.user2, IDS.user2],
        },
      },
      createActionContext()
    );

    expect(runtimeState.createWithEffectsMock).toHaveBeenCalledTimes(1);
    const [, tenant, serviceInput] = runtimeState.createWithEffectsMock.mock.calls[0];
    expect(tenant).toBe('tenant-1');
    expect(serviceInput.actor).toEqual(
      expect.objectContaining({ type: 'workflow', userId: 'actor-1', workflowId: 'workflow-1', lineage: [] })
    );
    expect(serviceInput.ticket).toEqual(
      expect.objectContaining({ assigned_to: IDS.user1, source: 'workflow' })
    );
    expect(serviceInput.teamId ?? undefined).toBeUndefined();
    // Primary is excluded and duplicates collapse; the service de-dupes against existing rows.
    expect(serviceInput.additionalAgentIds).toEqual([IDS.user2]);
    expect(serviceInput.notificationSuppression).toEqual({
      suppressInternalNotifications: false,
      suppressContactNotifications: true,
    });
    expect(result.ticket_id).toBe(IDS.ticket);
  });

  it('tickets.create reports the priority the ticket was saved with, not the one the step asked for', async () => {
    // The create runs with `boardFieldPolicy: 'fallback'` (D7/R6), so a priority of the family the
    // board does not use becomes the board's default priority (R7) instead of dropping the ticket.
    // A later step branching on this action's output has to see the priority the ticket has. The
    // fall-back itself runs against Postgres in `itilCreateWriters.integration.test.ts` (T146);
    // here the persistence seam is mocked and stands in for its result.
    setTenantTx({ tickets: [] });
    runtimeState.createWithEffectsMock.mockImplementation(async () => {
      runtimeState.tables.tickets = [
        {
          tenant: 'tenant-1',
          ticket_id: IDS.ticket,
          status_id: 'status-1',
          priority_id: IDS.boardDefaultPriority,
          entered_at: '2026-04-20T00:00:00.000Z',
        },
      ];
      return { ticketId: IDS.ticket, ticketNumber: 'T-1' };
    });

    const action = getAction('tickets.create');
    const result = await action.handler(
      {
        client_id: IDS.client,
        title: 'Workflow created ticket',
        description: 'Created from workflow',
        board_id: IDS.board,
        priority_id: IDS.priority,
      },
      createActionContext()
    );

    expect(result.priority_id).toBe(IDS.boardDefaultPriority);
    expect(result.priority_id).not.toBe(IDS.priority);
    // The other fields the output carries come from the stored row for the same reason.
    expect(result.status_id).toBe('status-1');
  });

  it('T003: tickets.create rejects non-empty additional_user_ids when assignment.primary is null', () => {
    const action = getAction('tickets.create');
    const parse = action.inputSchema.safeParse({
      client_id: IDS.client,
      title: 'Workflow created ticket',
      description: 'Created from workflow',
      board_id: IDS.board,
      priority_id: IDS.priority,
      assignment: {
        primary: null,
        additional_user_ids: [IDS.user2],
      },
    });

    expect(parse.success).toBe(false);
    expect(parse.error.issues.some((issue) => issue.message === 'additional_user_ids requires a primary assignment')).toBe(true);
  });

  it('clears a team and resources through model update when workflow primary is null', async () => {
    setTenantTx({
      tickets: [{ tenant: 'tenant-1', ticket_id: IDS.ticket, board_id: IDS.board,
        title: 'Assigned', assigned_to: IDS.userOld, assigned_team_id: IDS.team1,
        attributes: {}, updated_at: '2026-04-19T00:00:00.000Z' }],
      ticket_resources: [{ tenant: 'tenant-1', ticket_id: IDS.ticket,
        assigned_to: IDS.userOld, additional_user_id: IDS.userC, role: 'support' }],
    });
    const action = getAction('tickets.update_fields');
    const input = action.inputSchema.parse({ ticket_id: IDS.ticket, patch: { assignment: { primary: null } } });
    await action.handler(input, createActionContext());
    expect(runtimeState.updateTicketMock).toHaveBeenCalledWith(IDS.ticket,
      expect.objectContaining({ assigned_to: null, assigned_team_id: null }),
      'tenant-1', expect.anything(),
      expect.objectContaining({ actor: expect.objectContaining({ actorType: 'workflow' }), source: 'workflow' }),
      {}, undefined, undefined, expect.any(String));
    expect(runtimeState.tables.tickets[0]).toMatchObject({ assigned_to: null, assigned_team_id: null });
    expect(runtimeState.tables.ticket_resources).toEqual([]);
    // tickets.assign requires a primary; its nullable assigned_to is an output field.
    expect(getAction('tickets.assign').inputSchema.safeParse({ ticket_id: IDS.ticket, assignment: { primary: null } }).success).toBe(false);
  });

  it('T004: tickets.update_fields with patch.assignment atomically replaces both primary assignment and additional users', async () => {
    setTenantTx({
      tickets: [
        {
          tenant: 'tenant-1',
          ticket_id: IDS.ticket,
          board_id: IDS.board,
          title: 'Existing ticket',
          status_id: 'status-1',
          priority_id: IDS.priority,
          assigned_to: IDS.userOld,
          assigned_team_id: null,
          attributes: {},
          updated_at: '2026-04-19T00:00:00.000Z',
        },
      ],
      priorities: [{ tenant: 'tenant-1', priority_id: IDS.priority }],
      users: [
        activeInternalUser(IDS.userOld),
        activeInternalUser(IDS.userNew),
        activeInternalUser(IDS.userC),
      ],
      ticket_resources: [
        {
          tenant: 'tenant-1',
          ticket_id: IDS.ticket,
          assigned_to: IDS.userOld,
          additional_user_id: '00000000-0000-0000-0000-000000000021',
          role: 'support',
        },
        {
          tenant: 'tenant-1',
          ticket_id: IDS.ticket,
          assigned_to: IDS.userOld,
          additional_user_id: '00000000-0000-0000-0000-000000000022',
          role: 'support',
        },
      ],
    });

    const action = getAction('tickets.update_fields');
    const result = await action.handler(
      {
        ticket_id: IDS.ticket,
        patch: {
          assignment: {
            primary: { type: 'user', id: IDS.userNew },
            additional_user_ids: [IDS.userC],
          },
        },
      },
      createActionContext()
    );

    expect(result.ticket_id).toBe(IDS.ticket);
    expect(runtimeState.tables.tickets[0]).toMatchObject({
      assigned_to: IDS.userNew,
      assigned_team_id: null,
    });
    expect(runtimeState.tables.ticket_resources).toEqual([
      expect.objectContaining({
        ticket_id: IDS.ticket,
        assigned_to: IDS.userNew,
        additional_user_id: IDS.userC,
        role: 'support',
      }),
    ]);
  });

  it('T005: tickets.assign with team primary plus explicit additional_user_ids unions team expansion and explicit users, de-dupes, and excludes the resolved primary assignee', async () => {
    setTenantTx({
      tickets: [
        {
          tenant: 'tenant-1',
          ticket_id: IDS.ticket,
          assigned_to: IDS.userOld,
          assigned_team_id: null,
          updated_at: '2026-04-19T00:00:00.000Z',
        },
      ],
      teams: [
        {
          tenant: 'tenant-1',
          team_id: IDS.team1,
          manager_id: IDS.lead1,
        },
      ],
      team_members: [
        { tenant: 'tenant-1', team_id: IDS.team1, user_id: IDS.lead1, created_at: '2026-04-01T00:00:00.000Z' },
        { tenant: 'tenant-1', team_id: IDS.team1, user_id: IDS.member1, created_at: '2026-04-01T00:00:01.000Z' },
        { tenant: 'tenant-1', team_id: IDS.team1, user_id: IDS.member2, created_at: '2026-04-01T00:00:02.000Z' },
      ],
      users: [
        activeInternalUser(IDS.userOld),
        activeInternalUser(IDS.lead1),
        activeInternalUser(IDS.member1),
        activeInternalUser(IDS.member2),
        activeInternalUser(IDS.userExtra),
      ],
      ticket_resources: [
        {
          tenant: 'tenant-1',
          ticket_id: IDS.ticket,
          assigned_to: IDS.userOld,
          additional_user_id: '00000000-0000-0000-0000-000000000023',
          role: 'support',
        },
      ],
    });

    const action = getAction('tickets.assign');
    const result = await action.handler(
      {
        ticket_id: IDS.ticket,
        assignment: {
          primary: { type: 'team', id: IDS.team1 },
          additional_user_ids: [IDS.member2, IDS.userExtra, IDS.lead1],
        },
        no_op_if_already_assigned: false,
      },
      createActionContext()
    );

    expect(result.assigned_to).toBe(IDS.lead1);
    expect(runtimeState.tables.tickets[0]).toMatchObject({
      assigned_to: IDS.lead1,
      assigned_team_id: IDS.team1,
    });

    const additionalUsers = (runtimeState.tables.ticket_resources ?? [])
      .map((row) => ({ userId: row.additional_user_id, role: row.role }))
      .sort((left, right) => left.userId.localeCompare(right.userId));

    expect(additionalUsers).toEqual([
      { userId: IDS.member1, role: 'team_member' },
      { userId: IDS.member2, role: 'team_member' },
      { userId: IDS.userExtra, role: 'support' },
    ]);
  });
});
