import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RequestLocalAuthorizationCache, type BundleNarrowingRule } from '@alga-psa/authorization/kernel';
import type { ServiceRequestReadScope } from '@alga-psa/authorization/serviceRequestReadAuthorization';

let currentUser: any;

const createTenantKnexMock = vi.fn();
const withTransactionMock = vi.fn();
const getVisibilityContextMock = vi.fn();
const applyTicketVisibilityFilterMock = vi.fn((query) => query);
const hasPermissionMock = vi.fn(async () => true);
const hasBillingReadPermissionMock = vi.fn(async () => true);
const createReadScopeMock = vi.fn();

vi.mock('@alga-psa/authorization/serviceRequestReadAuthorization', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/authorization/serviceRequestReadAuthorization')>(),
  createServiceRequestReadScope: (...args: unknown[]) => createReadScopeMock(...args),
}));

vi.mock('@alga-psa/notifications/notifications/emailLocaleResolver', () => ({
  getTenantDefaultLocale: async () => 'en-US',
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => async (...args: any[]) =>
    action(currentUser, { tenant: currentUser.tenant }, ...args),
  hasPermission: (...args: any[]) => hasPermissionMock(...args),
}));

vi.mock('@alga-psa/db', () => ({
  portalInvoiceProfileFilter: async () => () => {},
  createTenantKnex: (...args: any[]) => createTenantKnexMock(...args),
  withTransaction: (...args: any[]) => withTransactionMock(...args),
  tenantDb: (conn: any, _tenant: string) => ({
    table: (table: string) => conn(table),
    unscoped: (table: string) => conn(table),
    tenantJoin: (query: any, _table?: string, _left?: string, _right?: string, options: any = {}) => {
      const join = options?.type === 'left' ? query.leftJoin : query.join;
      return typeof join === 'function' ? join.call(query) : query;
    },
  }),
}));

// The invoice tile and the invoice/quote activity ride on the portal billing
// gate, which lives in @alga-psa/billing and is re-exported here.
vi.mock('./clientBillingPermissions', () => ({
  hasClientBillingReadPermission: (...args: any[]) => hasBillingReadPermissionMock(...args),
  getClientIdFromPortalUser: vi.fn(),
}));

vi.mock('@alga-psa/tickets/lib', () => ({
  applyTicketVisibilityFilter: (...args: any[]) => applyTicketVisibilityFilterMock(...args),
}));

// The dashboard now imports the visibility context resolver from the `.server` subpath
// (@alga-psa/tickets/lib/clientPortalVisibility.server), so it must be mocked there.
vi.mock('@alga-psa/tickets/lib/clientPortalVisibility.server', () => ({
  getClientContactVisibilityContext: (...args: any[]) => getVisibilityContextMock(...args),
}));

describe('client portal dashboard visibility enforcement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    applyTicketVisibilityFilterMock.mockImplementation((query) => query);
    hasPermissionMock.mockImplementation(async () => true);
    hasBillingReadPermissionMock.mockImplementation(async () => true);
    currentUser = {
      user_id: 'client-user-1',
      user_type: 'client',
      email: 'client@example.com',
      contact_id: 'contact-1',
      tenant: 'tenant-1',
    };
    createTenantKnexMock.mockResolvedValue({ knex: {} as any });
    mockReadScope();
  });

  it('T017: ticket-backed dashboard counts respect the assigned visibility group boards', async () => {
    const ticketsQuery = {
      where: vi.fn().mockReturnThis(),
      count: vi.fn().mockResolvedValue([{ count: 4 }]),
    };

    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) => {
      const trx = (table: string) => {
        if (table === 'contacts') {
          return {
            where: vi.fn().mockReturnValue({
              select: vi.fn().mockReturnValue({
                first: vi.fn().mockResolvedValue({ client_id: 'client-1' }),
              }),
            }),
          };
        }

        if (table === 'tickets') {
          return ticketsQuery;
        }

        // The active-devices count asks the registry which slugs are deployable.
        if (table === 'asset_statuses') {
          return {
            where: vi.fn().mockReturnValue({ pluck: vi.fn().mockResolvedValue(['active', 'in_stock']) }),
          };
        }

        if (
          table === 'projects' ||
          table === 'invoices' ||
          table === 'assets' ||
          table === 'service_request_submissions'
        ) {
          return {
            clone() { return this; },
            where: vi.fn().mockReturnThis(),
            whereNull: vi.fn().mockReturnThis(),
            andWhere: vi.fn().mockReturnThis(),
            whereIn: vi.fn().mockReturnThis(),
            modify: vi.fn().mockReturnThis(),
            count: vi.fn().mockResolvedValue([{ count: 1 }]),
          };
        }

        throw new Error(`Unexpected table: ${table}`);
      };

      return callback(trx);
    });

    getVisibilityContextMock.mockResolvedValue({
      contactId: 'contact-1',
      clientId: 'client-1',
      visibilityGroupIds: ['group-1'],
      visibleBoardIds: ['board-1'],
    });

    const { getDashboardMetrics } = await import('./dashboard');
    const metrics = await getDashboardMetrics();

    expect(applyTicketVisibilityFilterMock).toHaveBeenCalledWith(
      ticketsQuery,
      expect.objectContaining({ visibleBoardIds: ['board-1'] }),
      { boardColumn: 'tickets.board_id', contactColumn: 'tickets.contact_name_id', billingProfileColumn: 'tickets.billing_profile_id', watchListColumn: 'tickets.attributes', contactGroupColumn: 'tickets.contact_group_id' }
    );
    expect(metrics.openTickets).toBe(4);
  });

  it('skips the project count and project activity when the role lacks project:read', async () => {
    hasPermissionMock.mockImplementation(async (_user: any, resource: string) => resource !== 'project');

    const tablesQueried: string[] = [];
    withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) =>
      callback(Object.assign((table: string) => {
        tablesQueried.push(table);
        if (table === 'contacts') {
          return chain([{ client_id: 'client-1', contact_name_id: 'contact-1' }]);
        }
        if (table === 'projects') {
          return chain([{ name: 'Hidden rollout', timestamp: '2026-10-01T00:00:00Z' }]);
        }
        return chain([]);
      }, { raw: vi.fn() }))
    );

    getVisibilityContextMock.mockResolvedValue({
      contactId: 'contact-1',
      clientId: 'client-1',
      visibilityGroupIds: ['group-1'],
      visibleBoardIds: ['board-1'],
    });

    const { getDashboardMetrics, getRecentActivity } = await import('./dashboard');

    expect(await getDashboardMetrics()).toMatchObject({ activeProjects: 0 });
    // Fails closed before the query runs, not by filtering rows afterwards.
    expect(tablesQueried).not.toContain('projects');

    const activity = await getRecentActivity();
    expect(JSON.stringify(activity)).not.toContain('Hidden rollout');
    expect(tablesQueried).not.toContain('projects');
  });

  // alga-2026-0003317: the dashboard was the one portal surface that read
  // tickets, invoices and quotes with no RBAC gate at all, so a portal role
  // with every ticket permission unchecked still read colleagues' ticket
  // titles and comment excerpts off the landing page.
  it('skips the ticket count and ticket activity when the role lacks ticket:read', async () => {
    hasPermissionMock.mockImplementation(async (_user: any, resource: string) => resource !== 'ticket');

    const tablesQueried = buildPortalTrx();

    const { getDashboardMetrics, getRecentActivity } = await import('./dashboard');

    expect(await getDashboardMetrics()).toMatchObject({ openTickets: 0 });
    // Fails closed before the query runs, not by filtering rows afterwards.
    expect(tablesQueried).not.toContain('tickets');

    const activity = await getRecentActivity();
    expect(JSON.stringify(activity)).not.toContain('Hidden ticket');
    expect(tablesQueried).not.toContain('tickets');
  });

  it('skips the invoice count and invoice/quote activity when the role lacks billing:read', async () => {
    hasBillingReadPermissionMock.mockImplementation(async () => false);

    const tablesQueried = buildPortalTrx();

    const { getDashboardMetrics, getRecentActivity } = await import('./dashboard');

    const metrics = await getDashboardMetrics();
    expect(metrics).toMatchObject({ canReadBilling: false });
    expect(metrics).not.toHaveProperty('pendingInvoices');
    expect(tablesQueried).not.toContain('invoices');

    const activity = await getRecentActivity();
    expect(JSON.stringify(activity)).not.toContain('INV-HIDDEN');
    expect(JSON.stringify(activity)).not.toContain('Q-HIDDEN');
    expect(tablesQueried).not.toContain('invoices as inv');
    expect(tablesQueried).not.toContain('quotes');
  });

  it('keeps tickets, invoices and quotes for a role granted both permissions', async () => {
    const tablesQueried = buildPortalTrx();

    const { getDashboardMetrics, getRecentActivity } = await import('./dashboard');

    expect(await getDashboardMetrics()).toMatchObject({ openTickets: 1, pendingInvoices: 1 });
    expect(tablesQueried).toContain('tickets');
    expect(tablesQueried).toContain('invoices');

    const serialized = JSON.stringify(await getRecentActivity());
    expect(serialized).toContain('Hidden ticket');
    expect(serialized).toContain('INV-HIDDEN');
    expect(serialized).toContain('Q-HIDDEN');
  });
});

/**
 * A transaction whose ticket / invoice / quote tables all have exactly one row,
 * so a gate that fails closed is visible both as a zeroed count and as a table
 * that was never queried. Returns the list of queried tables.
 */
function buildPortalTrx(): string[] {
  const tablesQueried: string[] = [];
  withTransactionMock.mockImplementation(async (_db: any, callback: (trx: any) => Promise<any>) =>
    callback(Object.assign((table: string) => {
      tablesQueried.push(table);
      if (table === 'contacts') {
        return chain([{ client_id: 'client-1', contact_name_id: 'contact-1' }]);
      }
      if (table === 'tickets') {
        return chain([{
          title: 'Hidden ticket',
          client_id: 'client-1',
          board_id: 'board-1',
          is_closed: false,
          timestamp: '2026-10-01T00:00:00Z',
          description: null,
        }]);
      }
      if (table === 'invoices' || table === 'invoices as inv') {
        return chain([{
          invoice_number: 'INV-HIDDEN',
          client_id: 'client-1',
          total: 1000,
          timestamp: '2026-10-01T00:00:00Z',
        }]);
      }
      if (table === 'quotes') {
        return chain([{
          quote_number: 'Q-HIDDEN', is_template: false, sent_at: '2026-10-01T00:00:00Z',
          client_id: 'client-1',
          title: 'Quote',
          status: 'sent',
          timestamp: '2026-10-01T00:00:00Z',
        }]);
      }
      return chain([]);
    }, { raw: vi.fn() }))
  );

  getVisibilityContextMock.mockResolvedValue({
    contactId: 'contact-1',
    clientId: 'client-1',
    visibilityGroupIds: ['group-1'],
    visibleBoardIds: ['board-1'],
  });

  return tablesQueried;
}

describe('dashboard service request authorization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUser = { user_id: 'u', user_type: 'client', contact_id: 'contact-1', tenant: 'tenant-1' };
    createTenantKnexMock.mockResolvedValue({ knex: {} });
    hasPermissionMock.mockResolvedValue(false);
    hasBillingReadPermissionMock.mockResolvedValue(false);
    mockReadScope();
  });

  const ownRule: BundleNarrowingRule = {
    id: 'own', resource: 'service_request_submission', action: 'read', templateKey: 'own',
  };
  const own = submission(1, 'Viewer request', 'contact-1', 'u');
  const other = submission(2, 'Other request', 'contact-2', 'other-user');

  it.each([
    { label: 'permissive bundle', rules: [], titles: ['Other request', 'Viewer request'] },
    { label: 'own-only bundle', rules: [ownRule], titles: ['Viewer request'] },
  ])('counts and displays the same rows under a $label', async ({ rules, titles }) => {
    const { trx, visibility } = serviceRequestFixture([own, other], 'client');
    mockReadScope(rules);
    const { getDashboardMetrics, getRecentActivity } = await import('./dashboard');

    expect(await getDashboardMetrics()).toMatchObject({ serviceRequests: titles.length });
    expect(getVisibilityContextMock).toHaveBeenCalledExactlyOnceWith(trx, 'tenant-1', 'contact-1');
    expect(createReadScopeMock).toHaveBeenCalledExactlyOnceWith(trx, 'tenant-1', currentUser, {
      contactVisibility: visibility,
    });
    expect(createReadScopeMock.mock.calls[0][3].contactVisibility).toBe(visibility);

    getVisibilityContextMock.mockClear();
    createReadScopeMock.mockClear();
    const activity = await getRecentActivity();
    expect(activity).toEqual(titles.map(name => expect.objectContaining({ type: 'service_request', name })));
    expect(getVisibilityContextMock).toHaveBeenCalledExactlyOnceWith(trx, 'tenant-1', 'contact-1');
    expect(createReadScopeMock).toHaveBeenCalledExactlyOnceWith(trx, 'tenant-1', currentUser, {
      contactVisibility: visibility,
    });
    expect(createReadScopeMock.mock.calls[0][3].contactVisibility).toBe(visibility);
  });

  it.each([false, true])('narrows before aggregation and pagination with name/status redaction=%s', async (redact) => {
    const { selectedColumns } = serviceRequestFixture([
      own,
      other,
      submission(3, 'Newer denied request', 'contact-2', 'other-user'),
      // This requester is the viewer, but the submission owner takes precedence.
      { ...submission(4, 'Newest denied request', 'contact-2', 'other-user'), requester_user_id: 'u' },
    ], 'client');
    mockReadScope([redact ? { ...ownRule, redactedFields: ['request_name', 'execution_status'] } : ownRule]);
    const { getDashboardMetrics, getRecentActivity } = await import('./dashboard');

    expect(await getDashboardMetrics()).toMatchObject({ serviceRequests: 1 });
    const activity = await getRecentActivity();
    expect(activity).toEqual([{
      type: 'service_request',
      ...(!redact && { name: 'Viewer request' }),
      title: redact ? 'Service request' : 'Service request: Viewer request',
      status: redact ? undefined : 'failed',
      timestamp: own.created_at,
      description: '',
    }]);
    expect(JSON.stringify(activity)).not.toContain('internal execution error');
    expect(selectedColumns.flat()).not.toContain('execution_error_summary');
  });

  it.each([
    { scope: 'contact', ids: ['contact-1'], group: [], titles: ['Viewer request'] },
    { scope: 'contact', ids: ['contact-1', 'report'], group: [], titles: ['Report request', 'Viewer request'] },
    { scope: 'group', ids: ['contact-1', 'report'], group: ['contact-2', 'outside'], titles: ['Report request', 'Other request', 'Viewer request'] },
    { scope: 'client', ids: [], group: [], titles: ['Other request', 'Viewer request'] },
  ] satisfies Array<{
    scope: 'contact' | 'group' | 'client'; ids: string[]; group: string[]; titles: string[];
  }>)('preserves $scope visibility with reports $ids and group $group', async ({ scope, ids, group, titles }) => {
    serviceRequestFixture([
      own,
      other,
      ...(ids.includes('report') ? [submission(3, 'Report request', 'report', 'report-user')] : []),
      { ...submission(4, 'Cross-client request', 'outside', 'outside-user'), client_id: 'other-client' },
    ], scope, [...ids], [...group]);
    const { getDashboardMetrics, getRecentActivity } = await import('./dashboard');

    expect(await getDashboardMetrics()).toMatchObject({ serviceRequests: titles.length });
    expect(await getRecentActivity()).toEqual(titles.map(name => expect.objectContaining({ name })));
  });

  it('fails closed if authorization resolution rejects', async () => {
    const { executed } = serviceRequestFixture([own, other], 'client');
    createReadScopeMock.mockRejectedValue(new Error('Policy resolution failed'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { getDashboardMetrics, getRecentActivity } = await import('./dashboard');
      await expect(getDashboardMetrics()).rejects.toThrow('Policy resolution failed');
      await expect(getRecentActivity()).rejects.toThrow('Policy resolution failed');
      expect(executed).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});

it.each([false, true])('dashboard count and activity exclude sibling/NULL tickets unless admin=%s', async (admin) => {
  vi.clearAllMocks();
  currentUser = { user_id: 'u', user_type: 'client', contact_id: 'contact-1', tenant: 'tenant-1' };
  createTenantKnexMock.mockResolvedValue({ knex: {} });
  hasPermissionMock.mockImplementation(async () => true);
  hasBillingReadPermissionMock.mockImplementation(async () => true);
  const { applyTicketVisibilityFilter } = await import('../../../../tickets/src/lib/clientPortalVisibility');
  applyTicketVisibilityFilterMock.mockImplementation(applyTicketVisibilityFilter as any);
  // No group ids: the row stand-in below cannot evaluate the OR a contact group adds.
  getVisibilityContextMock.mockResolvedValue({ ticketScope: 'contact', effectiveTicketScope: admin ? 'client' : 'contact', isClientAdmin: admin, contactId: 'contact-1', clientId: 'client-1', visibilityGroupIds: [], visibleBoardIds: ['board-1'] });
  mockReadScope();
  withTransactionMock.mockImplementation(async (_db, callback) => callback(Object.assign((table: string) => {
    if (table === 'contacts') return chain([{ client_id: 'client-1', contact_name_id: 'contact-1' }]);
    if (table === 'tickets') return chain([
      { title: 'Own', client_id: 'client-1', contact_name_id: 'contact-1', board_id: 'board-1', is_closed: false, timestamp: '2026-09-12T00:00:00Z' },
      { title: 'Sibling secret', client_id: 'client-1', contact_name_id: 'contact-2', board_id: 'board-1', is_closed: false, timestamp: '2026-09-12T00:00:00Z' },
      { title: 'Unassigned', client_id: 'client-1', contact_name_id: null, board_id: 'board-1', is_closed: false, timestamp: '2026-09-12T00:00:00Z' },
      { title: 'Other board', client_id: 'client-1', contact_name_id: 'contact-1', board_id: 'board-2', is_closed: false, timestamp: '2026-09-12T00:00:00Z' },
    ]);
    return chain([]);
  }, { raw: vi.fn() })));
  const { getDashboardMetrics, getRecentActivity } = await import('./dashboard');
  expect(await getDashboardMetrics()).toMatchObject({ openTickets: admin ? 3 : 1 });
  const activity = await getRecentActivity();
  expect(Array.isArray(activity)).toBe(true);
  expect(JSON.stringify(activity)).not.toContain('Other board');
  if (admin) expect(JSON.stringify(activity)).toContain('Sibling secret');
  else {
    expect(JSON.stringify(activity)).not.toContain('Sibling secret');
    expect(JSON.stringify(activity)).not.toContain('Unassigned');
  }
});

function mockReadScope(rules: BundleNarrowingRule[] = []) {
  createReadScopeMock.mockImplementation(
    async (_trx, tenant, user, options): Promise<ServiceRequestReadScope> => ({
      tenant,
      subject: rules.length ? { tenant, userId: user.user_id, userType: 'client', clientId: 'client-1' } : null,
      rules,
      contactVisibility: options.contactVisibility,
      requestCache: new RequestLocalAuthorizationCache(),
    })
  );
}

function submission(id: number, name: string, contactId: string, owner: string) {
  return {
    tenant: 'tenant-1',
    submission_id: `submission-${id}`,
    client_id: 'client-1',
    contact_id: contactId,
    submitted_by_user_id: id === 1 ? null : owner,
    requester_user_id: owner,
    request_name: name,
    execution_status: id === 1 ? 'failed' : 'succeeded',
    execution_error_summary: 'internal execution error',
    created_at: `2026-10-0${id}T00:00:00Z`,
  };
}

function serviceRequestFixture(
  rows: ReturnType<typeof submission>[],
  scope: 'contact' | 'group' | 'client',
  visibleContactIds = ['contact-1'],
  groupContactIds: string[] = [],
) {
  const visibility = {
    contactId: 'contact-1',
    clientId: 'client-1',
    isClientAdmin: scope === 'client' && visibleContactIds.length === 0,
    visibilityGroupIds: scope === 'group' ? ['group-1'] : [],
    serviceRequestScope: scope === 'group' ? 'group' : 'contact',
    effectiveServiceRequestScope: scope,
    visibleContactIds,
    groupContactIds,
  };
  const selectedColumns: string[][] = [];
  const executed = vi.fn();
  const trx = Object.assign((table: string) => {
    if (table === 'contacts') return chain([{ client_id: 'client-1', contact_name_id: 'contact-1' }]);
    if (table === 'service_request_submissions') return requestQuery().where('tenant', 'tenant-1');
    return chain([]);
  }, { raw: (_sql: string, columns: string[]) => `${columns[0]} as authorization_created_at` });
  getVisibilityContextMock.mockResolvedValue(visibility);
  withTransactionMock.mockImplementation(async (_db, callback) => callback(trx));
  return { trx, visibility, selectedColumns, executed };

  // Execute the subset of Knex operations used by the shared helper. Keep
  // conditions, selected columns and pagination on the builder until execution.
  type Row = Record<string, unknown>;
  type Predicate = (row: Row) => boolean;
  type Condition = string | Record<string, unknown> | ((this: unknown) => void);
  function requestQuery(
    initial?: Predicate,
    state: { columns?: string[]; order?: string; limit?: number; count?: boolean } = {},
  ) {
    let predicate = initial;
    const columns = [...(state.columns ?? [])];
    let order = state.order;
    let limit = state.limit;
    let count = state.count ?? false;
    const valueFrom = (row: Row, column: string) => {
      const [table, field] = column.split('.');
      if (!field) return row[table];
      if (table !== 'service_request_submissions') throw new Error(`Unexpected alias: ${table}`);
      return row[field];
    };
    const testCondition = (condition: Condition, value: unknown): Predicate => {
      if (typeof condition === 'function') {
        const nested = requestQuery();
        condition.call(nested);
        return nested.matches;
      }
      const bindings = typeof condition === 'string' ? { [condition]: value } : condition;
      return row => Object.entries(bindings).every(([column, expected]) => valueFrom(row, column) === expected);
    };
    const and = (next: Predicate) => {
      const previous = predicate;
      predicate = row => (!previous || previous(row)) && next(row);
      return query;
    };
    const query = {
      matches: (row: Row): boolean => predicate?.(row) ?? true,
      where: (condition: Condition, value?: unknown) => and(testCondition(condition, value)),
      andWhere: (condition: Condition, value?: unknown) => and(testCondition(condition, value)),
      orWhere: (condition: Condition) => {
        const previous = predicate;
        const next = testCondition(condition, undefined);
        predicate = row => Boolean(previous?.(row)) || next(row);
        return query;
      },
      whereIn: (column: string, values: unknown[]) => and(row => values.includes(valueFrom(row, column))),
      whereNull: (column: string) => and(row => valueFrom(row, column) == null),
      whereRaw: (sql: string) => {
        if (sql !== '1 = 0') throw new Error(`Unexpected raw predicate: ${sql}`);
        return and(() => false);
      },
      clone: () => requestQuery(predicate, { columns, order, limit, count }),
      select: (selection: string | string[]) => {
        columns.push(...[selection].flat());
        selectedColumns.push(columns);
        return query;
      },
      orderBy: (column: string, direction: string) => {
        if (direction === 'desc') order ??= column;
        return query;
      },
      limit: (size: number) => { limit = size; return query; },
      count: () => { count = true; return query; },
      then: (resolve: (result: Row[]) => unknown, reject: (error: unknown) => unknown) => Promise.resolve().then(() => {
        executed();
        const matched = rows.filter(query.matches);
        if (count) return [{ count: matched.length }];
        const orderBy = order;
        if (orderBy) matched.sort((a, b) => String(valueFrom(b, orderBy)).localeCompare(String(valueFrom(a, orderBy))));
        return matched.slice(0, limit ?? matched.length).map(row => {
          if (columns.includes('service_request_submissions.*')) return row;
          return Object.fromEntries(columns.map(selection => {
            const [column, alias] = selection.split(' as ');
            return [alias ?? column.split('.').at(-1), valueFrom(row, column)];
          }));
        });
      }).then(resolve, reject),
    };
    return query;
  }
}

function chain(initial: any[]) {
  let rows = initial;
  let first = false;
  let count = false;
  const query: any = {};
  query.clone = () => chain(rows);
  for (const key of ['select', 'leftJoin', 'join', 'whereNull', 'whereNotNull', 'whereRaw', 'orWhere', 'orderBy', 'limit', 'groupBy', 'andWhere']) query[key] = vi.fn(() => query);
  query.where = vi.fn((column: any, value: any, operand?: any) => {
    // where(column, '<>', value), as the pending-Xero-number filter writes it.
    if (typeof column === 'string' && value === '<>') {
      rows = rows.filter((row) => row[column.split('.').pop()!] !== operand);
      return query;
    }
    const conditions = typeof column === 'string' ? { [column]: value } : column;
    if (conditions && typeof conditions === 'object') rows = rows.filter((row) => Object.entries(conditions).every(([key, val]) => row[key.split('.').pop()!] === val));
    return query;
  });
  query.whereIn = vi.fn((column: string, values: any[]) => { rows = rows.filter((row) => values.includes(row[column.split('.').pop()!])); return query; });
  query.pluck = (column: string) => Promise.resolve(rows.map((row) => row[column.split('.').pop()!]));
  query.modify = (fn: any) => { fn(query); return query; };
  query.first = () => { first = true; return query; };
  query.count = () => { count = true; return query; };
  query.then = (resolve: any, reject: any) => Promise.resolve(count ? [{ count: rows.length }] : first ? rows[0] : rows).then(resolve, reject);
  return query;
}
