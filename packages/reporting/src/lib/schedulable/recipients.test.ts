import { beforeEach, describe, expect, it, vi } from 'vitest';

const checkAccessMock = vi.fn();
const tenantDbMock = vi.fn();

vi.mock('./reportAccess', () => ({
  checkScheduledReportAccess: (...args: unknown[]) => checkAccessMock(...args),
  createReportAccessCaches: () => ({ authorization: undefined, permissions: new Map() }),
}));
vi.mock('@alga-psa/db', () => ({
  tenantDb: (...args: unknown[]) => tenantDbMock(...args),
}));

const { listClientContactOptions, listEligibleUserRecipients, qualifyRecipients } = await import('./recipients');
const { findSchedulableReport } = await import('./catalog');

const TENANT = '11111111-1111-1111-1111-111111111111';
const WORKLOAD = findSchedulableReport('ticket-workload')!;
const DEFERRED = findSchedulableReport('deferred-revenue')!;
/** The shape card b0b0cae0 will register: per-client and opted in to contacts. */
const SHAREABLE = { ...WORKLOAD, reportId: 'client-service-summary', perClient: true, clientShareable: true };

const entitlement = { productCode: 'psa' as const, tier: 'pro' as const };

/**
 * The slice of the tenant-scoped builder these functions use: whereIn / where /
 * whereNot / whereNotNull / orderBy / select. Rows are filtered in memory so a
 * test states the data, not the SQL.
 */
function fakeTenantDb(tables: Record<string, Array<Record<string, unknown>>>) {
  return {
    table(name: string) {
      let rows = [...(tables[name] ?? [])];
      const builder: any = {
        whereIn(column: string, values: unknown[]) {
          rows = rows.filter((row) => values.includes(row[column]));
          return builder;
        },
        where(criteria: Record<string, unknown> | string, value?: unknown) {
          if (typeof criteria === 'string') {
            rows = rows.filter((row) => row[criteria] === value);
          } else {
            rows = rows.filter((row) =>
              Object.entries(criteria).every(([key, expected]) => row[key] === expected),
            );
          }
          return builder;
        },
        whereNot(column: string, value: unknown) {
          rows = rows.filter((row) => row[column] !== value);
          return builder;
        },
        whereNotNull(column: string) {
          rows = rows.filter((row) => row[column] !== null && row[column] !== undefined);
          return builder;
        },
        orderBy() {
          return builder;
        },
        select() {
          return Promise.resolve(rows);
        },
        // The batched permission prefill joins and selects distinct user ids;
        // this fake has no role tables, so it answers with nothing and the
        // mocked access rule (which ignores the cache) decides as before.
        distinct() {
          return Promise.resolve([]);
        },
      };
      return builder;
    },
    tenantJoin() {
      return undefined;
    },
  };
}

beforeEach(() => {
  checkAccessMock.mockReset().mockResolvedValue({ ok: true });
  tenantDbMock.mockReset();
});

describe('qualifyRecipients: internal users', () => {
  const USERS = [
    { user_id: 'u-ok', email: 'ok@example.com', first_name: 'Ada', last_name: 'Lovelace', user_type: 'internal', is_inactive: false, tenant: TENANT },
    { user_id: 'u-noemail', email: null, first_name: 'No', last_name: 'Mail', user_type: 'internal', is_inactive: false, tenant: TENANT },
  ];

  it('qualifies a user the access rule admits', async () => {
    tenantDbMock.mockReturnValue(fakeTenantDb({ users: USERS }));
    const result = await qualifyRecipients({} as never, {
      tenant: TENANT,
      report: WORKLOAD,
      clientId: null,
      entitlement,
      userIds: ['u-ok', 'u-ok'],
      contactIds: [],
    });
    expect(result.users).toEqual([
      { userId: 'u-ok', email: 'ok@example.com', name: 'Ada Lovelace', locale: null },
    ]);
    expect(result.refused).toEqual([]);
  });

  it('refuses a recipient the access rule refuses, with the rule’s own reason', async () => {
    // The reviewer's case: a technician without billing read must not be sent
    // Deferred Revenue just because the owner can see it.
    tenantDbMock.mockReturnValue(fakeTenantDb({ users: USERS }));
    checkAccessMock.mockResolvedValue({
      ok: false,
      reason: 'missing_permission',
      detail: 'Missing the reports:read permission',
    });
    const result = await qualifyRecipients({} as never, {
      tenant: TENANT,
      report: DEFERRED,
      clientId: null,
      entitlement,
      userIds: ['u-ok'],
      contactIds: [],
    });
    expect(result.users).toEqual([]);
    expect(result.refused).toEqual([
      {
        kind: 'user',
        id: 'u-ok',
        code: 'missing_permission',
        reason: 'Missing the reports:read permission',
      },
    ]);
  });

  it('refuses a client-narrowed recipient of a tenant-wide report', async () => {
    tenantDbMock.mockReturnValue(fakeTenantDb({ users: USERS }));
    checkAccessMock.mockResolvedValue({
      ok: false,
      reason: 'client_narrowed_user',
      detail: 'ticket-workload covers the whole workspace, which this user’s client scope does not',
    });
    const result = await qualifyRecipients({} as never, {
      tenant: TENANT,
      report: WORKLOAD,
      clientId: null,
      entitlement,
      userIds: ['u-ok'],
      contactIds: [],
    });
    expect(result.refused[0]).toMatchObject({
      kind: 'user',
      id: 'u-ok',
      code: 'client_narrowed_user',
    });
  });

  it('refuses a user who no longer exists or has no address, without asking the rule', async () => {
    tenantDbMock.mockReturnValue(fakeTenantDb({ users: USERS }));
    const result = await qualifyRecipients({} as never, {
      tenant: TENANT,
      report: WORKLOAD,
      clientId: null,
      entitlement,
      userIds: ['u-gone', 'u-noemail'],
      contactIds: [],
    });
    expect(result.users).toEqual([]);
    expect(result.refused.map((refusal) => refusal.id)).toEqual(['u-gone', 'u-noemail']);
    expect(result.refused.map((refusal) => refusal.code)).toEqual(['user_missing', 'user_no_email']);
    expect(checkAccessMock).not.toHaveBeenCalled();
  });
});

describe('qualifyRecipients: client contacts', () => {
  const CONTACTS = [
    { contact_name_id: 'c-a', email: 'a@client-a.test', full_name: 'Alice A', client_id: 'client-a', is_inactive: false },
    { contact_name_id: 'c-b', email: 'b@client-b.test', full_name: 'Bob B', client_id: 'client-b', is_inactive: false },
    { contact_name_id: 'c-inactive', email: 'old@client-a.test', full_name: 'Old A', client_id: 'client-a', is_inactive: true },
    { contact_name_id: 'c-noemail', email: null, full_name: 'No Mail', client_id: 'client-a', is_inactive: false },
  ];

  it('accepts a contact of the client the report is about', async () => {
    tenantDbMock.mockReturnValue(fakeTenantDb({ contacts: CONTACTS }));
    const result = await qualifyRecipients({} as never, {
      tenant: TENANT,
      report: SHAREABLE,
      clientId: 'client-a',
      entitlement,
      userIds: [],
      contactIds: ['c-a', 'c-a'],
      contactEmails: { 'c-a': 'a@client-a.test' },
    });
    expect(result.contacts).toEqual([
      { contactId: 'c-a', email: 'a@client-a.test', name: 'Alice A', clientId: 'client-a' },
    ]);
    expect(result.refused).toEqual([]);
  });

  it.each([undefined, { 'c-a': 'old@client-a.test' }])('skips a missing or changed address snapshot %j', async contactEmails => {
    tenantDbMock.mockReturnValue(fakeTenantDb({ contacts: CONTACTS }));
    const result = await qualifyRecipients({} as never, {
      tenant: TENANT, report: SHAREABLE, clientId: 'client-a', entitlement,
      userIds: [], contactIds: ['c-a'], contactEmails,
    });
    expect(result.contacts).toEqual([]);
    expect(result.refused).toMatchObject([{ id: 'c-a', code: 'contact_email_changed' }]);
  });

  it('rejects a contact of ANOTHER client', async () => {
    tenantDbMock.mockReturnValue(fakeTenantDb({ contacts: CONTACTS }));
    const result = await qualifyRecipients({} as never, {
      tenant: TENANT,
      report: SHAREABLE,
      clientId: 'client-a',
      entitlement,
      userIds: [],
      contactIds: ['c-b'],
    });
    expect(result.contacts).toEqual([]);
    expect(result.refused).toEqual([
      {
        kind: 'contact',
        id: 'c-b',
        code: 'contact_other_client',
        reason: 'The contact belongs to a different client than the report',
      },
    ]);
  });

  it('rejects an inactive contact and one with no address', async () => {
    tenantDbMock.mockReturnValue(fakeTenantDb({ contacts: CONTACTS }));
    const result = await qualifyRecipients({} as never, {
      tenant: TENANT,
      report: SHAREABLE,
      clientId: 'client-a',
      entitlement,
      userIds: [],
      contactIds: ['c-inactive', 'c-noemail', 'c-gone'],
    });
    expect(result.contacts).toEqual([]);
    expect(result.refused.map((refusal) => refusal.reason)).toEqual([
      'The contact is inactive',
      'The contact has no email address',
      'The contact no longer exists',
    ]);
    expect(result.refused.map((refusal) => refusal.code)).toEqual([
      'contact_inactive',
      'contact_no_email',
      'contact_missing',
    ]);
  });

  it('never lets a financial report reach a client contact', async () => {
    const optedIn = { ...DEFERRED, perClient: true, clientShareable: true };
    const result = await qualifyRecipients({} as never, {
      tenant: TENANT,
      report: optedIn,
      clientId: 'client-a',
      entitlement,
      userIds: [],
      contactIds: ['c-a'],
    });
    expect(result.contacts).toEqual([]);
    expect(result.refused[0]).toMatchObject({ code: 'financial_report' });
    expect(result.refused[0].reason).toContain('financial report');
    // Refused before any contact row is even read.
    expect(tenantDbMock).toHaveBeenCalledTimes(1);
  });

  it('refuses contacts on a report that never opted in', async () => {
    const result = await qualifyRecipients({} as never, {
      tenant: TENANT,
      report: WORKLOAD,
      clientId: null,
      entitlement,
      userIds: [],
      contactIds: ['c-a'],
    });
    expect(result.refused[0]).toMatchObject({ code: 'not_shareable' });
    expect(result.refused[0].reason).toContain('not shareable with client contacts');
  });
});

describe('listEligibleUserRecipients', () => {
  const ROSTER = [
    { user_id: 'u-1', email: 'one@example.com', first_name: 'One', last_name: 'A', user_type: 'internal', is_inactive: false, tenant: TENANT },
    { user_id: 'u-2', email: 'two@example.com', first_name: 'Two', last_name: 'B', user_type: 'internal', is_inactive: false, tenant: TENANT },
    { user_id: 'u-3', email: 'three@example.com', first_name: 'Three', last_name: 'C', user_type: 'internal', is_inactive: false, tenant: TENANT },
  ];

  /** Records which tables were read, so the query count can be asserted. */
  function countingTenantDb(rows: Array<Record<string, unknown>>, reads: string[]) {
    return {
      table(name: string) {
        reads.push(name);
        const builder: any = {
          where: () => builder,
          whereIn: () => builder,
          whereNot: () => builder,
          whereNotNull: () => builder,
          orderBy: () => builder,
          select: () => Promise.resolve(name === 'users' ? rows : []),
          distinct: () => Promise.resolve([]),
        };
        return builder;
      },
      tenantJoin: () => undefined,
    };
  }

  it('delegates each recipient to the authoritative access policy', async () => {
    const reads: string[] = [];
    tenantDbMock.mockReturnValue(countingTenantDb(ROSTER, reads));
    const eligible = await listEligibleUserRecipients({} as never, {
      tenant: TENANT,
      report: WORKLOAD,
      clientId: null,
      entitlement,
    });
    expect(eligible.map((option) => option.userId)).toEqual(['u-1', 'u-2', 'u-3']);
    // Recipient enumeration does not maintain a second permission policy.
    expect(reads.filter((table) => table === 'user_roles as ur')).toHaveLength(0);
    expect(checkAccessMock).toHaveBeenCalledTimes(ROSTER.length);
    expect(reads.filter((table) => table === 'users')).toHaveLength(1);
  });

  it('shares one access-rule cache across the roster', async () => {
    const reads: string[] = [];
    tenantDbMock.mockReturnValue(countingTenantDb(ROSTER, reads));
    await listEligibleUserRecipients({} as never, {
      tenant: TENANT,
      report: WORKLOAD,
      clientId: null,
      entitlement,
    });
    const caches = checkAccessMock.mock.calls.map((call) => (call[1] as { caches?: unknown }).caches);
    expect(caches).toHaveLength(ROSTER.length);
    expect(new Set(caches).size).toBe(1);
  });
});

describe('listClientContactOptions', () => {
  it('offers only active contacts of that one client that have an address', async () => {
    tenantDbMock.mockReturnValue(
      fakeTenantDb({
        contacts: [
          { contact_name_id: 'c-a', email: 'a@client-a.test', full_name: 'Alice A', client_id: 'client-a', is_inactive: false },
          { contact_name_id: 'c-inactive', email: 'old@client-a.test', full_name: 'Old A', client_id: 'client-a', is_inactive: true },
          { contact_name_id: 'c-noemail', email: null, full_name: 'No Mail', client_id: 'client-a', is_inactive: false },
          { contact_name_id: 'c-b', email: 'b@client-b.test', full_name: 'Bob B', client_id: 'client-b', is_inactive: false },
        ],
      }),
    );
    const options = await listClientContactOptions({} as never, TENANT, 'client-a');
    expect(options.map((option) => option.contactId)).toEqual(['c-a']);
  });
});
