import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => fn,
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

const rawMock = vi.hoisted(() => vi.fn());
const reportAccessRefusal = vi.hoisted(() => vi.fn(async (..._args: any[]): Promise<unknown> => null));

// The reports hub's access gate (internal-only, product, tier, permissions, and the refusal for a
// client-restricted viewer) is DB-backed and covered by its own contract tests in `packages/reporting`.
// This suite pins the profitability arithmetic against a stubbed knex and a hand-made user that real
// `withAuth` never produces, so the gate is stubbed open here and asked about by id below.
vi.mock('@alga-psa/reporting/catalog/assertReportAccess', () => ({
  reportAccessRefusal: (...args: any[]) => reportAccessRefusal(...args),
}));

const resolveProfitabilityFigures = vi.hoisted(() => vi.fn(async (..._args: any[]) => 'full'));
vi.mock('@alga-psa/reporting/catalog/profitabilityFigures', () => ({
  resolveProfitabilityFigures: (...args: any[]) => resolveProfitabilityFigures(...args),
}));

function makeTable(tableName: string) {
  return {
    select: vi.fn().mockReturnThis(),
    count: vi.fn().mockReturnThis(),
    first: vi.fn(async () => {
      if (tableName === 'default_billing_settings') {
        return { default_currency_code: 'USD' };
      }
      if (tableName === 'user_cost_rates') {
        return { count: '1' };
      }
      return null;
    }),
  };
}

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: { raw: rawMock } })),
  tenantDb: vi.fn((_knex: unknown, _tenant: string) => ({
    table: (tableName: string) => makeTable(tableName),
  })),
}));

import { hasPermission } from '@alga-psa/auth/rbac';
import {
  getAgreementProfitability,
  getClientProfitability,
  getProfitabilitySummary,
  getTicketProfitability,
} from './profitabilityReportActions';

const revenueRows = [
  {
    item_id: 'item-1',
    client_id: 'client-1',
    client_name: 'Acme',
    client_contract_id: 'cc-1',
    contract_id: 'contract-1',
    contract_name: 'Managed Services',
    contract_line_id: 'line-1',
    contract_line_name: 'Support',
    amount_cents: 10000,
    unconverted: false,
  },
];

const laborRows = [
  {
    entry_id: 'entry-1',
    work_date: '2026-01-10',
    work_item_type: 'ticket',
    work_item_id: 'ticket-1',
    client_id: 'client-1',
    client_name: 'Acme',
    ticket_number: 'T-100',
    ticket_title: 'Fix issue',
    contract_line_id: 'line-1',
    contract_line_name: 'Support',
    client_contract_id: 'cc-1',
    contract_id: 'contract-1',
    contract_name: 'Managed Services',
    actual_minutes: 60,
    billable_minutes: 30,
    cost_rate: 5000,
    approval_status: 'APPROVED',
  },
];

const materialRows = [
  {
    material_type: 'ticket',
    material_id: 'mat-1',
    ticket_id: 'ticket-1',
    project_id: null,
    client_id: 'client-1',
    client_name: 'Acme',
    quantity: 1,
    rate: 3000,
    material_currency_code: 'USD',
    service_cost: 1000,
    billed_invoice_id: 'invoice-1',
    invoice_currency_code: 'USD',
    exchange_rate_basis_points: null,
    revenue_cents: 3000,
    cost_cents: 1000,
    currency_mismatch: false,
    uncosted: false,
  },
];

const ticketRevenueRows = [
  {
    ticket_id: 'ticket-1',
    amount_cents: 7000,
    unconverted: false,
    attribution: 'exact',
  },
];

const allocationRows: Array<Record<string, unknown>> = [];

// The invoice charge the engine emits for a billed material (alongside
// stamping billed_invoice_id): material revenue reaches summary/client/
// agreement totals through this row, never through the material fact.
const materialChargeRow = {
  item_id: 'item-material',
  client_id: 'client-1',
  client_name: 'Acme',
  client_contract_id: null,
  contract_id: null,
  contract_name: null,
  contract_line_id: null,
  contract_line_name: null,
  amount_cents: 3000,
  unconverted: false,
};

function seedRawMocks(options?: {
  revenue?: Array<Record<string, unknown>>;
  labor?: Array<Record<string, unknown>>;
  materials?: Array<Record<string, unknown>>;
  salesOrderCogs?: Array<Record<string, unknown>>;
  ticketRevenue?: Array<Record<string, unknown>>;
  allocations?: Array<Record<string, unknown>>;
  weights?: Array<Record<string, unknown>>;
  writeDowns?: Array<Record<string, unknown>>;
}) {
  rawMock.mockImplementation(async (sql: string) => {
    if (sql.includes('WITH charge_classification')) {
      return { rows: options?.revenue ?? revenueRows };
    }
    if (sql.includes('project_billing_cap_deltas')) {
      return { rows: options?.writeDowns ?? [] };
    }
    if (sql.includes('WITH so_cogs_movements')) {
      return { rows: options?.salesOrderCogs ?? [] };
    }
    if (sql.includes('WITH ticket_allocation_weights')) {
      return { rows: options?.weights ?? [] };
    }
    if (sql.includes('FROM time_entries te')) {
      return { rows: options?.labor ?? laborRows };
    }
    if (sql.includes('WITH material_rows')) {
      return { rows: options?.materials ?? materialRows };
    }
    if (sql.includes('WITH linked_time')) {
      return { rows: options?.ticketRevenue ?? ticketRevenueRows };
    }
    if (sql.includes('WITH allocation_charges')) {
      return { rows: options?.allocations ?? allocationRows };
    }
    throw new Error('Unexpected SQL');
  });
}

describe('profitability report actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(hasPermission).mockResolvedValue(true);
    reportAccessRefusal.mockResolvedValue(null);
    seedRawMocks();
  });

  it('requires billing.read for every report action', async () => {
    vi.mocked(hasPermission).mockResolvedValue(false);
    const args = [
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31' },
    ];

    const expected = {
      permissionError: 'Permission denied: billing read required',
      messageKey: 'msp/billing:errors.permissions.billingRead',
    };
    await expect((getProfitabilitySummary as any)(...args)).resolves.toEqual(expected);
    await expect((getClientProfitability as any)(...args)).resolves.toEqual(expected);
    await expect((getAgreementProfitability as any)(...args)).resolves.toEqual(expected);
    await expect((getTicketProfitability as any)(...args)).resolves.toEqual(expected);
  });

  it('asks the reports catalog gate about profitability and returns its refusal', async () => {
    // The shape `reportAccessRefusal` returns for a non-internal caller.
    const refusal = { permissionError: 'Permission denied: reports are for internal users only' };
    reportAccessRefusal.mockResolvedValue(refusal);
    const args = [
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31' },
    ];

    await expect((getProfitabilitySummary as any)(...args)).resolves.toEqual(refusal);
    await expect((getClientProfitability as any)(...args)).resolves.toEqual(refusal);
    await expect((getAgreementProfitability as any)(...args)).resolves.toEqual(refusal);
    await expect((getTicketProfitability as any)(...args)).resolves.toEqual(refusal);
    expect(reportAccessRefusal).toHaveBeenCalledWith(
      { user_id: 'user-1' },
      'tenant-1',
      'profitability',
      expect.anything(),
    );
  });

  it('reads no fact when the viewer’s rules refuse the report', async () => {
    resolveProfitabilityFigures.mockResolvedValueOnce('refused');
    seedRawMocks();

    const result = await (getProfitabilitySummary as any)(
      { user_id: 'user-1' }, { tenant: 'tenant-1' }, { startDate: '2026-01-01', endDate: '2026-01-31' },
    );

    expect(result).toMatchObject({ messageKey: 'msp/reports:errors.report.access.notPermitted' });
    expect(rawMock).not.toHaveBeenCalled();
  });

  it('drops agreement lines that only a cost created when cost is hidden', async () => {
    resolveProfitabilityFigures.mockResolvedValueOnce('cost-hidden');
    seedRawMocks({
      salesOrderCogs: [{
        movement_id: 'move-1', client_id: 'client-1', client_name: 'Acme', client_contract_id: 'cc-1',
        contract_id: 'contract-1', contract_name: 'Managed Services', cogs_cents: 4000, currency_mismatch: false,
      }],
    });

    const result = await (getAgreementProfitability as any)(
      { user_id: 'user-1' }, { tenant: 'tenant-1' }, { startDate: '2026-01-01', endDate: '2026-01-31' },
    );

    const agreement = result.find((row: any) => row.clientContractId === 'cc-1');
    expect(agreement).toMatchObject({ materialCost: null, costHidden: true });
    expect(agreement.lines.map((line: any) => line.contractLineId)).toEqual(['line-1']);
  });

  it('returns summary totals with actual-hour EHR and known revenue/cost fixture', async () => {
    seedRawMocks({ revenue: [...revenueRows, materialChargeRow] });
    const summary = await (getProfitabilitySummary as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31' },
    );

    expect(summary).toMatchObject({
      revenue: 13000,
      laborCost: 5000,
      materialCost: 1000,
      margin: 7000,
      marginPct: 53.85,
      totalMinutes: 60,
      effectiveHourlyRate: 13000,
      costRatesConfigured: true,
    });
  });

  it('T036: surfaces project cap write-downs without changing recognized revenue or margin', async () => {
    seedRawMocks({
      writeDowns: [{
        config_id: 'config-1',
        project_id: 'project-1',
        client_id: 'client-1',
        client_name: 'Acme',
        client_contract_id: 'cc-1',
        contract_id: 'contract-1',
        contract_name: 'Managed Services',
        amount_cents: 2500,
      }],
    });

    const args = [
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31', clientId: 'client-1' },
    ];
    const summary = await (getProfitabilitySummary as any)(...args);
    const clients = await (getClientProfitability as any)(...args);
    const agreements = await (getAgreementProfitability as any)(...args);

    expect(summary).toMatchObject({ revenue: 10000, margin: 4000, write_downs: 2500 });
    expect(clients).toEqual([
      expect.objectContaining({ clientId: 'client-1', revenue: 10000, margin: 4000, write_downs: 2500 }),
    ]);
    expect(agreements).toEqual([
      expect.objectContaining({
        clientContractId: 'cc-1',
        revenue: 10000,
        margin: 5000,
        write_downs: 2500,
        lines: expect.arrayContaining([
          expect.objectContaining({ write_downs: 2500 }),
        ]),
      }),
      expect.objectContaining({ rowType: 'unattributed', margin: -1000 }),
    ]);
  });

  it('T036: classifies fixed-price project work out of rated revenue while retaining schedule charges', async () => {
    await (getProfitabilitySummary as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31' },
    );

    const revenueSql = rawMock.mock.calls
      .map(([sql]) => String(sql))
      .find((sql) => sql.includes('WITH charge_classification'));
    expect(revenueSql).toContain("config.billing_model = 'fixed_price'");
    expect(revenueSql).toContain('is_project_schedule_charge');
    expect(revenueSql).toContain('is_fixed_project_time_charge');
    expect(revenueSql).toContain('is_fixed_project_material_charge');
    expect(revenueSql).toContain('ROW_NUMBER() OVER');
    expect(revenueSql).toContain('AND NOT cd.is_project_schedule_charge THEN 0::bigint');
  });

  it('folds sales-order hardware COGS into material cost at summary, client, and agreement grain', async () => {
    const soChargeRow = {
      ...revenueRows[0],
      item_id: 'item-so',
      client_contract_id: null,
      contract_id: null,
      contract_name: null,
      contract_line_id: null,
      contract_line_name: null,
      amount_cents: 20000,
    };
    seedRawMocks({
      revenue: [...revenueRows, soChargeRow],
      salesOrderCogs: [
        {
          movement_id: 'mv-1',
          client_id: 'client-1',
          client_name: 'Acme',
          client_contract_id: null,
          contract_id: null,
          contract_name: null,
          cogs_cents: 12000,
        },
        {
          movement_id: 'mv-2',
          client_id: 'client-1',
          client_name: 'Acme',
          client_contract_id: null,
          contract_id: null,
          contract_name: null,
          cogs_cents: null,
        },
      ],
    });

    const summary = await (getProfitabilitySummary as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31' },
    );
    // materialCost = 1000 (material fact) + 12000 (SO movement); the costless
    // movement surfaces as an uncosted material, not silently as zero cost.
    expect(summary).toMatchObject({
      revenue: 30000,
      laborCost: 5000,
      materialCost: 13000,
      margin: 12000,
      uncostedMaterialCount: 1,
    });

    const clients = await (getClientProfitability as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31' },
    );
    expect(clients).toHaveLength(1);
    expect(clients[0]).toMatchObject({ clientId: 'client-1', materialCost: 13000, uncostedMaterialCount: 1 });

    const agreements = await (getAgreementProfitability as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31' },
    );
    // Contract-less SO cost mirrors its revenue's Ad-hoc bucket, so the
    // hardware sale's margin nets out within one row.
    const adHoc = agreements.find((row: any) => row.rowType === 'ad_hoc');
    expect(adHoc).toMatchObject({ revenue: 20000, materialCost: 12000, uncostedMaterialCount: 1 });
  });

  it('excludes foreign-currency COGS from totals and counts it as a currency mismatch', async () => {
    seedRawMocks({
      salesOrderCogs: [
        {
          movement_id: 'mv-eur',
          client_id: 'client-1',
          client_name: 'Acme',
          client_contract_id: null,
          contract_id: null,
          contract_name: null,
          cogs_cents: 9000,
          currency_mismatch: true,
        },
      ],
      materials: [
        {
          ...materialRows[0],
          material_id: 'mat-eur',
          // SQL already fell back to the catalog estimate for cost_cents; the
          // flag still has to surface in the mismatch counter.
          cost_cents: 1000,
          cogs_currency_mismatch: true,
        },
      ],
    });

    const summary = await (getProfitabilitySummary as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31' },
    );

    // Foreign SO COGS contributes nothing; the material keeps its catalog
    // fallback cost. Both raise the mismatch counter.
    expect(summary).toMatchObject({
      materialCost: 1000,
      materialCurrencyMismatchCount: 2,
      currencyCode: 'USD',
    });
  });

  it('preserves signed material COGS in totals and requests tenant-scoped consumption and return movements', async () => {
    seedRawMocks({ materials: [{ ...materialRows[0], cost_cents: -500 }] });
    const summary = await (getProfitabilitySummary as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31' },
    );
    expect(summary.materialCost).toBe(-500);
    const materialQuery = rawMock.mock.calls.find(([sql]) => sql.includes('WITH material_rows'));
    expect(materialQuery).toBeDefined();
    expect(materialQuery![0]).toContain("WHEN sm.movement_type = 'return_restock' THEN -ABS(sm.cogs_cost)");
    expect(materialQuery![0]).toContain("sm.movement_type IN ('consume', 'return_restock')");
    expect(materialQuery![0]).toContain('sm.tenant = ?');
    expect(materialQuery![1]).toContain('tenant-1');
  });

  it('attributes contract-linked sales-order COGS to the agreement bucket', async () => {
    seedRawMocks({
      salesOrderCogs: [
        {
          movement_id: 'mv-3',
          client_id: 'client-1',
          client_name: 'Acme',
          client_contract_id: 'cc-1',
          contract_id: 'contract-1',
          contract_name: 'Managed Services',
          cogs_cents: 4000,
        },
      ],
    });

    const agreements = await (getAgreementProfitability as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31' },
    );
    const agreement = agreements.find((row: any) => row.rowType === 'agreement' && row.clientContractId === 'cc-1');
    expect(agreement).toMatchObject({ materialCost: 4000 });
    const unassignedLine = agreement.lines.find((line: any) => line.rowType === 'unassigned');
    expect(unassignedLine).toMatchObject({ materialCost: 4000 });
  });

  it('reduces revenue for negative invoice charge facts', async () => {
    seedRawMocks({
      revenue: [
        ...revenueRows,
        {
          ...revenueRows[0],
          item_id: 'discount-1',
          amount_cents: -1000,
        },
      ],
      labor: [],
      materials: [],
    });

    const summary = await (getProfitabilitySummary as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31' },
    );

    expect(summary.revenue).toBe(9000);
    expect(summary.margin).toBe(9000);
  });


  it('groups client profitability by client and reports no-client time separately', async () => {
    seedRawMocks({
      revenue: [...revenueRows, materialChargeRow],
      labor: [
        ...laborRows,
        {
          ...laborRows[0],
          entry_id: 'entry-2',
          work_item_type: 'ad_hoc',
          work_item_id: null,
          client_id: null,
          client_name: null,
          contract_line_id: null,
          client_contract_id: null,
          actual_minutes: 30,
          cost_rate: 4000,
        },
      ],
    });

    const rows = await (getClientProfitability as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31' },
    );

    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ clientId: 'client-1', clientName: 'Acme', revenue: 13000 }),
      expect.objectContaining({ clientId: null, clientName: 'No client', laborCost: 2000, totalMinutes: 30 }),
    ]));
  });

  it('reports uncosted and unattributed labor at summary, client, and agreement levels', async () => {
    seedRawMocks({
      revenue: [],
      materials: [],
      ticketRevenue: [],
      labor: [
        {
          ...laborRows[0],
          entry_id: 'uncosted-unattributed',
          contract_line_id: null,
          contract_line_name: null,
          client_contract_id: null,
          contract_id: null,
          contract_name: null,
          actual_minutes: 45,
          billable_minutes: 0,
          cost_rate: null,
          approval_status: 'SUBMITTED',
        },
      ],
    });

    const args = [
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31', clientId: 'client-1' },
    ];
    const summary = await (getProfitabilitySummary as any)(...args);
    const clients = await (getClientProfitability as any)(...args);
    const agreements = await (getAgreementProfitability as any)(...args);

    expect(summary).toMatchObject({
      totalMinutes: 45,
      laborCost: 0,
      uncostedMinutes: 45,
      unattributedMinutes: 45,
      unapprovedMinutes: 45,
    });
    expect(clients).toEqual([
      expect.objectContaining({
        clientId: 'client-1',
        totalMinutes: 45,
        uncostedMinutes: 45,
        unattributedMinutes: 45,
      }),
    ]);
    expect(agreements).toEqual([
      expect.objectContaining({
        rowType: 'unattributed',
        totalMinutes: 45,
        uncostedMinutes: 45,
        unattributedMinutes: 45,
      }),
    ]);
  });

  it('reconciles agreement rows with ad-hoc material revenue and unattributed material cost', async () => {
    seedRawMocks({ revenue: [...revenueRows, materialChargeRow] });
    const rows = await (getAgreementProfitability as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31', clientId: 'client-1' },
    );

    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        rowType: 'agreement',
        clientContractId: 'cc-1',
        revenue: 10000,
        laborCost: 5000,
      }),
      expect.objectContaining({
        rowType: 'ad_hoc',
        contractName: 'Ad-hoc / manual',
        revenue: 3000,
      }),
      expect.objectContaining({
        rowType: 'unattributed',
        contractName: 'Unattributed',
        materialCost: 1000,
      }),
    ]));

    const totalRevenue = rows.reduce((sum: number, row: any) => sum + row.revenue, 0);
    const totalCost = rows.reduce((sum: number, row: any) => sum + row.laborCost + row.materialCost, 0);
    expect(totalRevenue).toBe(13000);
    expect(totalCost).toBe(6000);
  });

  it('keeps per-contract-line breakdowns reconciled to agreement rows', async () => {
    const rows = await (getAgreementProfitability as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31', clientId: 'client-1' },
    );

    const agreement = rows.find((row: any) => row.rowType === 'agreement');
    expect(agreement.lines).toEqual([
      expect.objectContaining({
        contractLineId: 'line-1',
        contractLineName: 'Support',
        revenue: 10000,
        laborCost: 5000,
        totalMinutes: 60,
      }),
    ]);

    const lineTotals = agreement.lines.reduce((totals: any, line: any) => ({
      revenue: totals.revenue + line.revenue,
      laborCost: totals.laborCost + line.laborCost,
      materialCost: totals.materialCost + line.materialCost,
      totalMinutes: totals.totalMinutes + line.totalMinutes,
    }), { revenue: 0, laborCost: 0, materialCost: 0, totalMinutes: 0 });

    expect(lineTotals).toEqual({
      revenue: agreement.revenue,
      laborCost: agreement.laborCost,
      materialCost: agreement.materialCost,
      totalMinutes: agreement.totalMinutes,
    });
  });

  it('costs actual minutes with per-entry rounding and counts non-billable unapproved zero-duration and uncosted time', async () => {
    seedRawMocks({
      revenue: [],
      materials: [],
      labor: [
        {
          ...laborRows[0],
          entry_id: 'odd-minutes',
          actual_minutes: 17,
          billable_minutes: 0,
          cost_rate: 1000,
          approval_status: 'DRAFT',
        },
        {
          ...laborRows[0],
          entry_id: 'zero-duration',
          actual_minutes: 0,
          billable_minutes: 0,
          cost_rate: 5000,
          approval_status: 'APPROVED',
        },
        {
          ...laborRows[0],
          entry_id: 'uncosted',
          contract_line_id: null,
          client_contract_id: null,
          actual_minutes: 30,
          billable_minutes: 0,
          cost_rate: null,
          approval_status: 'SUBMITTED',
        },
      ],
    });

    const summary = await (getProfitabilitySummary as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31' },
    );

    expect(summary).toMatchObject({
      revenue: 0,
      laborCost: 283,
      totalMinutes: 47,
      uncostedMinutes: 30,
      unattributedMinutes: 30,
      unapprovedMinutes: 47,
      zeroDurationEntryCount: 1,
      effectiveHourlyRate: 0,
    });
  });

  it('keeps EHR null-safe when revenue exists without actual hours', async () => {
    seedRawMocks({ labor: [], materials: [] });

    const summary = await (getProfitabilitySummary as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31' },
    );

    expect(summary.revenue).toBe(10000);
    expect(summary.margin).toBe(10000);
    expect(summary.totalMinutes).toBe(0);
    expect(summary.effectiveHourlyRate).toBeNull();
  });

  it('returns zero-valued summary and empty rows for an empty range', async () => {
    seedRawMocks({
      revenue: [],
      labor: [],
      materials: [],
      ticketRevenue: [],
      allocations: [],
    });
    const args = [
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-02-01', endDate: '2026-01-31' },
    ];

    const summary = await (getProfitabilitySummary as any)(...args);
    const clients = await (getClientProfitability as any)(...args);
    const agreements = await (getAgreementProfitability as any)(...args);
    const tickets = await (getTicketProfitability as any)(...args);

    expect(summary).toMatchObject({
      revenue: 0,
      laborCost: 0,
      materialCost: 0,
      margin: 0,
      marginPct: null,
      totalMinutes: 0,
      effectiveHourlyRate: null,
    });
    expect(clients).toEqual([]);
    expect(agreements).toEqual([]);
    expect(tickets).toEqual([]);
  });

  it('keeps fixed allocation revenue at agreement level when ticket hours are zero', async () => {
    seedRawMocks({
      materials: [],
      ticketRevenue: [],
      revenue: [
        {
          ...revenueRows[0],
          amount_cents: 10001,
        },
      ],
      allocations: [
        {
          item_detail_id: 'detail-zero-hours',
          contract_line_id: 'line-1',
          line_type: 'Fixed',
          amount_cents: 10001,
          unconverted: false,
          window_start: '2026-01-01',
          window_end: '2026-01-31',
          approximate: false,
        },
      ],
      labor: [
        {
          ...laborRows[0],
          actual_minutes: 0,
          billable_minutes: 0,
        },
      ],
    });

    const tickets = await (getTicketProfitability as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31' },
    );
    const agreements = await (getAgreementProfitability as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31', clientId: 'client-1' },
    );

    expect(tickets).toEqual([
      expect.objectContaining({ ticketId: 'ticket-1', revenue: 0, attribution: 'none' }),
    ]);
    expect(agreements).toEqual([
      expect.objectContaining({ rowType: 'agreement', revenue: 10001 }),
    ]);
  });

  it('uses tenant-bound raw queries for multi-tenant report isolation', async () => {
    rawMock.mockImplementation(async (sql: string, bindings: unknown[] = []) => {
      const tenant = bindings.find((binding) => binding === 'tenant-a' || binding === 'tenant-b');
      if (sql.includes('WITH charge_classification')) {
        return {
          rows: tenant === 'tenant-a'
            ? [{ ...revenueRows[0], client_id: 'client-a', client_name: 'Tenant A', amount_cents: 1000 }]
            : [{ ...revenueRows[0], client_id: 'client-b', client_name: 'Tenant B', amount_cents: 2000 }],
        };
      }
      if (sql.includes('WITH ticket_allocation_weights')) return { rows: [] };
      if (sql.includes('FROM time_entries te')) return { rows: [] };
      if (sql.includes('WITH material_rows')) return { rows: [] };
      if (sql.includes('WITH so_cogs_movements')) return { rows: [] };
      if (sql.includes('WITH linked_time')) return { rows: [] };
      if (sql.includes('WITH allocation_charges')) return { rows: [] };
      if (sql.includes('project_billing_cap_deltas')) return { rows: [] };
      throw new Error('Unexpected SQL');
    });

    const tenantA = await (getClientProfitability as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-a' },
      { startDate: '2026-01-01', endDate: '2026-01-31' },
    );
    const tenantB = await (getClientProfitability as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-b' },
      { startDate: '2026-01-01', endDate: '2026-01-31' },
    );

    expect(tenantA).toEqual([expect.objectContaining({ clientId: 'client-a', revenue: 1000 })]);
    expect(tenantB).toEqual([expect.objectContaining({ clientId: 'client-b', revenue: 2000 })]);
    expect(rawMock.mock.calls.every(([, bindings]) => Array.isArray(bindings) && bindings.some((binding) => binding === 'tenant-a' || binding === 'tenant-b'))).toBe(true);
  });

  it('counts unconverted foreign revenue instead of adding it to totals', async () => {
    seedRawMocks({
      revenue: [
        {
          ...revenueRows[0],
          amount_cents: null,
          unconverted: true,
        },
      ],
      labor: [],
      materials: [],
      ticketRevenue: [],
    });

    const summary = await (getProfitabilitySummary as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31' },
    );

    expect(summary.revenue).toBe(0);
    expect(summary.unconvertedRevenueCount).toBe(1);
  });

  it('handles unbilled and uncosted materials according to material timing rules', async () => {
    seedRawMocks({
      revenue: [materialChargeRow],
      labor: [],
      ticketRevenue: [],
      materials: [
        {
          ...materialRows[0],
          material_id: 'unbilled-cost-only',
          billed_invoice_id: null,
          revenue_cents: null,
          cost_cents: 1200,
          uncosted: false,
        },
        {
          ...materialRows[0],
          material_id: 'billed-null-cost',
          revenue_cents: 3000,
          cost_cents: null,
          uncosted: true,
        },
      ],
    });

    const summary = await (getProfitabilitySummary as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31' },
    );

    expect(summary.revenue).toBe(3000);
    expect(summary.materialCost).toBe(1200);
    expect(summary.uncostedMaterialCount).toBe(1);
  });

  it('adds exact item-linked hourly revenue to ticket profitability rows', async () => {
    const rows = await (getTicketProfitability as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31', clientId: 'client-1', clientContractId: 'cc-1' },
    );

    expect(rows).toEqual([
      expect.objectContaining({
        ticketId: 'ticket-1',
        ticketNumber: 'T-100',
        billableMinutes: 30,
        revenue: 10000,
        laborCost: 5000,
        materialCost: 1000,
        attribution: 'exact',
        uncosted: false,
      }),
    ]);
  });

  it('keeps legacy null-item hourly revenue at agreement level only', async () => {
    seedRawMocks({
      materials: [],
      ticketRevenue: [],
      revenue: [
        {
          ...revenueRows[0],
          contract_line_id: null,
          contract_line_name: null,
          amount_cents: 10000,
        },
      ],
    });

    const tickets = await (getTicketProfitability as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31' },
    );
    const agreements = await (getAgreementProfitability as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31', clientId: 'client-1' },
    );

    expect(tickets).toEqual([
      expect.objectContaining({ ticketId: 'ticket-1', revenue: 0, laborCost: 5000 }),
    ]);
    expect(agreements).toEqual([
      expect.objectContaining({
        rowType: 'agreement',
        revenue: 10000,
        lines: expect.arrayContaining([
          expect.objectContaining({ rowType: 'unassigned', revenue: 10000 }),
        ]),
      }),
    ]);
  });

  it('folds contract-line time with no covering client contract into unattributed agreement cost', async () => {
    seedRawMocks({
      revenue: [],
      materials: [],
      ticketRevenue: [],
      labor: [
        {
          ...laborRows[0],
          client_contract_id: null,
          actual_minutes: 60,
          cost_rate: 5000,
        },
      ],
    });

    const rows = await (getAgreementProfitability as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31', clientId: 'client-1' },
    );

    expect(rows).toEqual([
      expect.objectContaining({
        rowType: 'unattributed',
        laborCost: 5000,
        totalMinutes: 60,
      }),
    ]);
  });

  it('attributes interaction and appointment request time to their resolved clients', async () => {
    seedRawMocks({
      revenue: [],
      materials: [],
      ticketRevenue: [],
      labor: [
        {
          ...laborRows[0],
          entry_id: 'interaction-entry',
          work_item_type: 'interaction',
          work_item_id: 'interaction-1',
          client_id: 'client-interaction',
          client_name: 'Interaction Client',
          actual_minutes: 30,
          cost_rate: 6000,
        },
        {
          ...laborRows[0],
          entry_id: 'appointment-entry',
          work_item_type: 'appointment_request',
          work_item_id: 'appointment-1',
          client_id: 'client-appointment',
          client_name: 'Appointment Client',
          actual_minutes: 15,
          cost_rate: 6000,
        },
      ],
    });

    const rows = await (getClientProfitability as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31' },
    );

    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ clientId: 'client-interaction', clientName: 'Interaction Client', laborCost: 3000 }),
      expect.objectContaining({ clientId: 'client-appointment', clientName: 'Appointment Client', laborCost: 1500 }),
    ]));
  });

  it('filters ticket profitability by client and client contract', async () => {
    seedRawMocks({
      ticketRevenue: [],
      materials: [],
      labor: [
        ...laborRows,
        {
          ...laborRows[0],
          entry_id: 'entry-other',
          work_item_id: 'ticket-other',
          ticket_number: 'T-999',
          client_id: 'client-2',
          client_name: 'Other',
          client_contract_id: 'cc-2',
        },
      ],
    });

    const rows = await (getTicketProfitability as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31', clientId: 'client-1', clientContractId: 'cc-1' },
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ ticketId: 'ticket-1', clientId: 'client-1', clientContractId: 'cc-1' });
  });

  it('excludes project-task time from ticket profitability', async () => {
    seedRawMocks({
      revenue: [],
      materials: [],
      ticketRevenue: [],
      labor: [
        {
          ...laborRows[0],
          entry_id: 'project-entry',
          work_item_type: 'project_task',
          work_item_id: 'task-1',
          ticket_number: null,
          ticket_title: null,
        },
      ],
    });

    const rows = await (getTicketProfitability as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31' },
    );

    expect(rows).toEqual([]);
  });


  it('allocates fixed or bucket detail revenue across ticket hours with no rounding leakage', async () => {
    seedRawMocks({
      revenue: [],
      materials: [],
      ticketRevenue: [],
      allocations: [
        {
          item_detail_id: 'detail-1',
          contract_line_id: 'line-1',
          line_type: 'Fixed',
          amount_cents: 10001,
          unconverted: false,
          window_start: '2026-01-01',
          window_end: '2026-01-31',
          approximate: false,
        },
      ],
      labor: [
        {
          ...laborRows[0],
          entry_id: 'entry-1',
          work_item_id: 'ticket-1',
          ticket_number: 'T-100',
          work_date: '2026-01-10',
          actual_minutes: 60,
          billable_minutes: 0,
        },
        {
          ...laborRows[0],
          entry_id: 'entry-2',
          work_item_id: 'ticket-2',
          ticket_number: 'T-200',
          work_date: '2026-01-10',
          actual_minutes: 30,
          billable_minutes: 0,
        },
      ],
      weights: [
        {
          ticket_id: 'ticket-1',
          contract_line_id: 'line-1',
          work_date: '2026-01-10',
          actual_minutes: 60,
          ticket_number: 'T-100',
          ticket_title: 'Fix issue',
          client_id: 'client-1',
          client_name: 'Acme',
        },
        {
          ticket_id: 'ticket-2',
          contract_line_id: 'line-1',
          work_date: '2026-01-10',
          actual_minutes: 30,
          ticket_number: 'T-200',
          ticket_title: 'Fix issue',
          client_id: 'client-1',
          client_name: 'Acme',
        },
      ],
    });

    const rows = await (getTicketProfitability as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31' },
    );

    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ ticketId: 'ticket-1', revenue: 6667, attribution: 'allocated' }),
      expect.objectContaining({ ticketId: 'ticket-2', revenue: 3334, attribution: 'allocated' }),
    ]));
    expect(rows.reduce((sum: number, row: any) => sum + row.revenue, 0)).toBe(10001);
  });

  it('processes a large report fixture within an interactive baseline', async () => {
    const largeLabor = Array.from({ length: 10000 }, (_, index) => ({
      ...laborRows[0],
      entry_id: `entry-${index}`,
      actual_minutes: 15,
      billable_minutes: 0,
      cost_rate: 6000,
    }));
    const largeRevenue = Array.from({ length: 1000 }, (_, index) => ({
      ...revenueRows[0],
      item_id: `item-${index}`,
      amount_cents: 1000,
    }));
    seedRawMocks({
      revenue: largeRevenue,
      labor: largeLabor,
      materials: [],
      ticketRevenue: [],
      allocations: [],
    });

    const started = performance.now();
    const summary = await (getProfitabilitySummary as any)(
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31' },
    );
    const elapsedMs = performance.now() - started;

    expect(summary.revenue).toBe(1000000);
    expect(summary.totalMinutes).toBe(150000);
    expect(elapsedMs).toBeLessThan(1000);
  });

  it('matches a hand-computed profitability fixture across hourly, fixed, materials, and tickets', async () => {
    seedRawMocks({
      revenue: [
        {
          ...revenueRows[0],
          item_id: 'hourly-item',
          client_contract_id: 'cc-hourly',
          contract_id: 'contract-hourly',
          contract_name: 'Hourly Agreement',
          contract_line_id: 'line-hourly',
          contract_line_name: 'Hourly Support',
          amount_cents: 10000,
        },
        {
          ...revenueRows[0],
          item_id: 'fixed-item',
          client_contract_id: 'cc-fixed',
          contract_id: 'contract-fixed',
          contract_name: 'Fixed Agreement',
          contract_line_id: 'line-fixed',
          contract_line_name: 'Fixed Support',
          amount_cents: 6000,
        },
        materialChargeRow,
      ],
      labor: [
        {
          ...laborRows[0],
          entry_id: 'hourly-entry',
          work_item_id: 'ticket-hourly',
          ticket_number: 'T-H',
          ticket_title: 'Hourly ticket',
          contract_line_id: 'line-hourly',
          contract_line_name: 'Hourly Support',
          client_contract_id: 'cc-hourly',
          contract_id: 'contract-hourly',
          contract_name: 'Hourly Agreement',
          actual_minutes: 60,
          billable_minutes: 60,
          cost_rate: 5000,
        },
        {
          ...laborRows[0],
          entry_id: 'fixed-entry',
          work_item_id: 'ticket-fixed',
          ticket_number: 'T-F',
          ticket_title: 'Fixed ticket',
          contract_line_id: 'line-fixed',
          contract_line_name: 'Fixed Support',
          client_contract_id: 'cc-fixed',
          contract_id: 'contract-fixed',
          contract_name: 'Fixed Agreement',
          actual_minutes: 120,
          billable_minutes: 0,
          cost_rate: 4000,
        },
      ],
      materials: [
        {
          ...materialRows[0],
          ticket_id: 'ticket-hourly',
          revenue_cents: 3000,
          cost_cents: 1000,
        },
      ],
      ticketRevenue: [
        {
          ticket_id: 'ticket-hourly',
          amount_cents: 10000,
          unconverted: false,
          attribution: 'exact',
        },
      ],
      allocations: [
        {
          item_detail_id: 'fixed-detail',
          contract_line_id: 'line-fixed',
          line_type: 'Fixed',
          amount_cents: 6000,
          unconverted: false,
          window_start: '2026-01-01',
          window_end: '2026-01-31',
          approximate: false,
        },
      ],
      weights: [
        {
          ticket_id: 'ticket-fixed',
          contract_line_id: 'line-fixed',
          work_date: '2026-01-10',
          actual_minutes: 120,
          ticket_number: 'T-F',
          ticket_title: 'Fixed ticket',
          client_id: 'client-1',
          client_name: 'Acme',
        },
      ],
    });

    const args = [
      { user_id: 'user-1' },
      { tenant: 'tenant-1' },
      { startDate: '2026-01-01', endDate: '2026-01-31', clientId: 'client-1' },
    ];
    const summary = await (getProfitabilitySummary as any)(...args);
    const agreements = await (getAgreementProfitability as any)(...args);
    const tickets = await (getTicketProfitability as any)(...args);

    expect(summary).toMatchObject({
      revenue: 19000,
      laborCost: 13000,
      materialCost: 1000,
      margin: 5000,
      effectiveHourlyRate: 6333,
    });
    expect(agreements).toEqual(expect.arrayContaining([
      expect.objectContaining({ clientContractId: 'cc-hourly', revenue: 10000, laborCost: 5000 }),
      expect.objectContaining({ clientContractId: 'cc-fixed', revenue: 6000, laborCost: 8000 }),
      expect.objectContaining({ rowType: 'ad_hoc', revenue: 3000 }),
      expect.objectContaining({ rowType: 'unattributed', materialCost: 1000 }),
    ]));
    expect(tickets).toEqual(expect.arrayContaining([
      expect.objectContaining({
        ticketId: 'ticket-hourly',
        revenue: 13000,
        laborCost: 5000,
        materialCost: 1000,
        margin: 7000,
        attribution: 'exact',
      }),
      expect.objectContaining({
        ticketId: 'ticket-fixed',
        revenue: 6000,
        laborCost: 8000,
        materialCost: 0,
        margin: -2000,
        attribution: 'allocated',
      }),
    ]));
  });
});
