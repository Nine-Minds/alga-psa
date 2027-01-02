/**
 * No-DB tests for the client pulse, driving the real action against a knex that
 * compiles statements instead of running them.
 *
 * Two things are pinned here, both from the 2026-10 production failure where the
 * client screen served nothing but "Could not load the client snapshot":
 *  1. the payments aggregate joins on `tenant` as well as `invoice_id`, so Citus
 *     can push the join to one shard instead of reaching for a second node's
 *     connection mid-transaction;
 *  2. a section that fails costs the snapshot that one card, not the page — and
 *     it unwinds through a savepoint, because a failed statement aborts the
 *     enclosing transaction and a bare try/catch would take the rest with it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import knexFactory from 'knex';

const TENANT = '11111111-1111-1111-1111-111111111111';
const CLIENT_ID = '22222222-2222-2222-2222-222222222222';

const createTenantKnexMock = vi.hoisted(() => vi.fn());
const hasPermissionMock = vi.hoisted(() => vi.fn(async (..._args: any[]) => true));
const authorizedDocumentMock = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/shared/lib/documentAccess', () => ({
  getAuthorizedDocumentById: authorizedDocumentMock,
}));
const assignmentRows = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>>, timezone: null as string | null }));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: unknown[]) =>
    fn(
      { user_id: 'user-1', user_type: 'internal' },
      { tenant: '11111111-1111-1111-1111-111111111111' },
      ...args,
    ),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: hasPermissionMock,
}));

const clientScopePermitsMock = vi.hoisted(() => vi.fn(async (..._args: any[]) => true));
const clientScopeNarrowingMock = vi.hoisted(() =>
  vi.fn(async (..._args: any[]) => ({ apply: (query: any) => query })),
);
const createClientScopeContextMock = vi.hoisted(() =>
  vi.fn(async (..._args: any[]) => ({
    permits: clientScopePermitsMock,
    narrowing: clientScopeNarrowingMock,
  })),
);
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: createClientScopeContextMock,
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: createTenantKnexMock,
    withTransaction: async (db: unknown, callback: (trx: unknown) => Promise<unknown>) => callback(db),
  };
});

// The document read scope: null (nothing narrows the caller) unless a test hands one in.
const documentReadScopeMock = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null));
vi.mock('@alga-psa/shared/lib/documentAuthorization', () => ({
  resolveDocumentReadScope: documentReadScopeMock,
  isDocumentFieldRedacted: (document: object, field: string) => !Object.prototype.hasOwnProperty.call(document, field),
}));

vi.mock('../lib/documentsHelpers', () => ({
  getContactAvatarUrlsBatchAsync: async () => new Map<string, string | null>(),
}));

vi.mock('@alga-psa/shared/billingClients/billingProfiles', () => ({
  listClientBillingProfiles: async () => [
    { billing_profile_id: 'profile-1', name: 'Default', is_default: true },
  ],
}));

import { getClientPulse } from './clientPulseActions';

type Rows = Record<string, unknown>[];

/**
 * A stand-in transaction: every builder compiles to SQL, the statement is
 * recorded, and `respond` decides what the statement "returns" (or throws).
 */
function recordingKnex(respond: (sql: string) => Rows) {
  const knex = knexFactory({ client: 'pg' });
  const statements: string[] = [];

  (knex.client as any).runner = (builder: any) => ({
    run: async () => {
      const compiled = builder.toSQL();
      const { sql, method } = Array.isArray(compiled) ? compiled[0] : compiled;
      statements.push(sql);
      const rows = respond(sql);
      return method === 'first' ? rows[0] : rows;
    },
  });

  return { knex, statements };
}

const clientRow = {
  client_id: CLIENT_ID,
  client_name: 'Acme Corp',
  created_at: '2024-01-01T00:00:00.000Z',
  client_since: null,
  url: 'example.com',
  account_manager_id: null,
  is_inactive: false,
  properties: {},
  notes: null,
  notes_document_id: null,
  first_name: null,
  last_name: null,
  username: null,
  email: null,
};

const defaultRespond = (sql: string): Rows =>
  sql.includes('from "clients" as "c"') ? [clientRow]
    : sql.includes('from "tenant_settings"') ? [{ settings: assignmentRows.timezone ? { timezone: assignmentRows.timezone } : {} }]
      : sql.includes('from "client_contracts" as "cc"') ? assignmentRows.rows
        : [];

const findStatement = (statements: string[], fragment: string): string => {
  const match = statements.find((sql) => sql.includes(fragment));
  expect(match, `no statement containing ${fragment}`).toBeDefined();
  return match!;
};

describe('getClientPulse', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hasPermissionMock.mockResolvedValue(true);
    clientScopePermitsMock.mockResolvedValue(true);
    clientScopeNarrowingMock.mockResolvedValue({ apply: (query: any) => query });
    createClientScopeContextMock.mockResolvedValue({
      permits: clientScopePermitsMock,
      narrowing: clientScopeNarrowingMock,
    });
    authorizedDocumentMock.mockResolvedValue({ document_id: 'note-document', content: '' });
    assignmentRows.rows = [];
    assignmentRows.timezone = null;
  });

  it('selects client_name and populates record.clientName', async () => {
    const { knex, statements } = recordingKnex(defaultRespond);
    createTenantKnexMock.mockResolvedValue({ knex });

    const pulse = await getClientPulse(CLIENT_ID) as any;

    const clientQuery = findStatement(statements, 'from "clients" as "c"');
    expect(clientQuery).toContain('"c"."client_name"');
    expect(pulse.record.clientName).toBe('Acme Corp');
  });

  it('separates outstanding invoices by currency before totaling the Money card', async () => {
    const { knex } = recordingKnex(sql => sql.includes('from "invoices" as "i"') ? [
      { currency_code: 'USD', total_amount: 2500 },
      { currency_code: 'EUR', total_amount: 1500 },
    ] : defaultRespond(sql));
    createTenantKnexMock.mockResolvedValue({ knex });
    expect(await getClientPulse(CLIENT_ID)).toMatchObject({
      money: { byCurrency: [
        { currencyCode: 'USD', outstandingTotalCents: 2500 },
        { currencyCode: 'EUR', outstandingTotalCents: 1500 },
      ] },
    });
  });

  it('groups drafts and both material sources independently of the AR currency', async () => {
    const { knex, statements } = recordingKnex(sql => {
      if (sql.includes('from "invoices" as "i"')) return [{ currency_code: 'EUR', total_amount: 1500 }];
      if (sql.includes('from "invoices"')) return sql.includes('group by') ? [
        { currency_code: 'JPY', count: '1', total: '10000' },
        { currency_code: 'KWD', count: '1', total: '1500' },
      ] : [{ invoice_id: 'draft-1', currency_code: 'JPY', total_amount: 10000 }];
      if (sql.includes('from "ticket_materials"')) return [{ currency_code: 'USD', total_cents: '400', material_count: 1 }];
      if (sql.includes('from "project_materials"')) return [
        { currency_code: 'USD', total_cents: '600', material_count: 2 },
        { currency_code: 'GBP', total_cents: '300', material_count: 1 },
      ];
      return defaultRespond(sql);
    });
    createTenantKnexMock.mockResolvedValue({ knex });
    const pulse = await getClientPulse(CLIENT_ID) as any;
    expect(pulse.money.wip).toMatchObject({
      unbilledMaterialCount: 4, unbilledMaterialsCents: null,
      materialsByCurrency: [
        { currencyCode: 'GBP', amountCents: 300 }, { currencyCode: 'USD', amountCents: 1000 },
      ],
    });
    expect(pulse.attention).toContainEqual(expect.objectContaining({
      kind: 'draft_invoices', count: 2,
      amountsByCurrency: [
        { currencyCode: 'JPY', amountCents: 10000 }, { currencyCode: 'KWD', amountCents: 1500 },
      ],
    }));
    for (const table of ['ticket_materials', 'project_materials']) {
      expect(findStatement(statements, `from "${table}"`)).toContain('group by "currency_code"');
    }
  });

  it('joins the completed-payments aggregate on the tenant distribution key', async () => {
    const { knex, statements } = recordingKnex(defaultRespond);
    createTenantKnexMock.mockResolvedValue({ knex });

    await getClientPulse(CLIENT_ID);

    const invoices = findStatement(statements, 'from "invoices" as "i"');
    expect(invoices).toContain('"ip"."invoice_id" = "i"."invoice_id"');
    expect(invoices).toContain('"ip"."tenant" = "i"."tenant"');
    // The aggregate can only be joined on the key if it carries it.
    expect(invoices).toContain('group by "tenant", "invoice_id"');
  });

  it('serves the rest of the snapshot when one section fails', async () => {
    const { knex, statements } = recordingKnex((sql) => {
      if (sql.includes('from "invoices" as "i"')) {
        throw new Error('connection to the server was lost');
      }
      return defaultRespond(sql);
    });
    createTenantKnexMock.mockResolvedValue({ knex });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const pulse = await getClientPulse(CLIENT_ID) as any;

    expect(pulse.money).toBeUndefined();
    expect(pulse.record).toBeDefined();
    expect(pulse.people).toBeDefined();
    expect(pulse.service).toBeDefined();
    expect(pulse.installBase).toBeDefined();
    expect(pulse.documents).toBeDefined();
    // Permissions still describe what the caller may see, so the UI keeps
    // offering the billing surfaces it has access to.
    expect(pulse.permissions.billing).toBe(true);
    expect(consoleError).toHaveBeenCalled();

    // The failure unwound through its own savepoint, which is what leaves the
    // transaction usable for the sections that follow.
    expect(statements).toContain('ROLLBACK TO SAVEPOINT client_pulse_money');
    expect(statements.filter((sql) => sql.startsWith('SAVEPOINT'))).toEqual([
      'SAVEPOINT client_pulse_service',
      'SAVEPOINT client_pulse_money',
      'SAVEPOINT client_pulse_install_base',
      'SAVEPOINT client_pulse_documents',
    ]);

    consoleError.mockRestore();
  });

  // A co-managed seat technician reads only some of a client's documents. The documents card counts and names
  // what the caller's document read scope admits, not every document associated with the client.
  it('narrows the documents card by the caller\'s document read scope', async () => {
    const { knex, statements } = recordingKnex(defaultRespond);
    createTenantKnexMock.mockResolvedValue({ knex });
    const apply = vi.fn((query: any, alias: string) => query.whereRaw(`${alias}.is_client_visible = true /* scoped */`));
    documentReadScopeMock.mockResolvedValueOnce({ apply, applyToEntityFolders: vi.fn() });

    const pulse = await getClientPulse(CLIENT_ID) as any;

    expect(pulse.documents).toBeDefined();
    expect(apply).toHaveBeenCalledWith(expect.anything(), 'd');
    const documentStatements = statements.filter((sql) => sql.includes('from "documents" as "d"'));
    expect(documentStatements).toHaveLength(2);
    for (const sql of documentStatements) expect(sql).toContain('/* scoped */');
  });

  it('still fails the whole snapshot when the client itself cannot be read', async () => {
    const { knex } = recordingKnex(() => []);
    createTenantKnexMock.mockResolvedValue({ knex });

    const result = await getClientPulse(CLIENT_ID) as any;

    expect(result.actionError).toBe('Client not found');
  });

  describe('client scope gate', () => {
    it('returns Client not found, with no queries, for a client outside the caller\'s scope', async () => {
      const { knex, statements } = recordingKnex(defaultRespond);
      createTenantKnexMock.mockResolvedValue({ knex });
      clientScopePermitsMock.mockResolvedValue(false);

      const result = await getClientPulse(CLIENT_ID) as any;

      expect(result.actionError).toBe('Client not found');
      expect(result.pulse ?? result.record).toBeUndefined();
      expect(clientScopePermitsMock).toHaveBeenCalledWith('client', CLIENT_ID);
      expect(statements).toEqual([]);
    });

    it('fails closed when the scope check itself throws', async () => {
      const { knex, statements } = recordingKnex(defaultRespond);
      createTenantKnexMock.mockResolvedValue({ knex });
      clientScopePermitsMock.mockRejectedValue(new Error('scope lookup failed'));
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

      // The unmapped error propagates; no pulse is served.
      await expect(getClientPulse(CLIENT_ID)).rejects.toThrow('scope lookup failed');
      expect(statements).toEqual([]);
      consoleError.mockRestore();
    });
  });

  describe('shared note preview authorization', () => {
    const preview = async () => {
      const { knex } = recordingKnex((sql) => {
        if (sql.includes('from "clients" as "c"')) {
          return [{ ...clientRow, notes_document_id: 'note-document', notes: 'legacy copy of protected text' }];
        }
        if (sql.includes('from "document_block_content"')) {
          return [{ block_data: [{ type: 'paragraph', content: [{ type: 'text', text: 'protected note' }] }],
            updated_at: '2026-11-20T00:00:00.000Z' }];
        }
        return [];
      });
      createTenantKnexMock.mockResolvedValue({ knex });
      return (await getClientPulse(CLIENT_ID) as any).notes;
    };

    it('shows an authorized readable document preview', async () => {
      expect(await preview()).toEqual({ hasNotes: true, previewLines: ['protected note'],
        lastEditedAt: '2026-11-20T00:00:00.000Z' });
    });

    it.each([
      ['redacted content', { document_id: 'note-document' }],
      ['denied document', null],
    ])('hides %s without falling back to a legacy copy', async (_name, document) => {
      authorizedDocumentMock.mockResolvedValue(document);
      expect(await preview()).toEqual({ hasNotes: false, previewLines: [], lastEditedAt: null });
    });

    it('hides linked note content when document-read permission is missing', async () => {
      hasPermissionMock.mockImplementation(async (_user, resource, action) =>
        !(resource === 'document' && action === 'read'));
      expect(await preview()).toEqual({ hasNotes: false, previewLines: [], lastEditedAt: null });
    });
  });

  it('counts only distinct assignments that resolve to Active using tenant-local today', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-01T01:00:00.000Z'));
    assignmentRows.timezone = 'America/Los_Angeles'; // tenant today is Apr 30 while UTC today is May 1
    assignmentRows.rows = [
      { contract_id: 'future', is_active: true, start_date: '2026-05-01', end_date: null, contract_status: 'active' },
      { contract_id: 'arrived', is_active: true, start_date: '2026-04-30', end_date: null, contract_status: 'active' },
      { contract_id: 'arrived', is_active: true, start_date: '2026-04-30', end_date: null, contract_status: 'active' },
      { contract_id: 'draft', is_active: true, start_date: '2026-04-01', end_date: null, contract_status: 'draft' },
    ];
    const { knex } = recordingKnex(defaultRespond);
    createTenantKnexMock.mockResolvedValue({ knex });

    try {
      const pulse = await getClientPulse(CLIENT_ID) as any;
      expect(pulse.money.activeContractCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
