import { beforeEach, describe, expect, it, vi } from 'vitest';

let currentUser: any;

const createTenantKnexMock = vi.fn();
const withTransactionMock = vi.fn();
const cloneTemplateContractLineAsyncMock = vi.fn();

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => async (...args: any[]) =>
    action(currentUser, { tenant: currentUser.tenant }, ...args),
}));

// The copy authorizes the destination's owning/assigned clients before it reads
// their billing cycle, because the frequency refusal names that cycle. The gate
// itself is covered by packages/billing/tests/contractLineClientScope.test.ts;
// here it is stubbed so this suite can pin that it runs before the write.
const scopeGuard = vi.hoisted(() => ({
  assert: vi.fn(async (..._args: unknown[]): Promise<void> => undefined),
}));
vi.mock('@alga-psa/shared/billingClients/contractClientScope', () => ({
  assertContractClientScope: (...args: unknown[]) => scopeGuard.assert(...args),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: (...args: any[]) => createTenantKnexMock(...args),
  withTransaction: (...args: any[]) => withTransactionMock(...args),
  tenantDb: (conn: any, _tenant: string) => ({
    table: (t: string) => conn(t),
    tenantJoin: (q: any, t: string, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(t) ?? q) : (q.join?.(t) ?? q),
  }),
}));

vi.mock('../lib/billingHelpers', () => ({
  cloneTemplateContractLineAsync: (...args: any[]) => cloneTemplateContractLineAsyncMock(...args),
}));

// addClientContractLine now resolves the template's amounts in the target
// contract's currency before it builds the new line. This test is about the
// recurring fields, not the money, so resolve to an empty base set and leave
// the amount tables out of the fake trx below.
vi.mock('@alga-psa/shared/billingClients/templateAmounts', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  resolveTemplateAmountsForContract: vi.fn(async () => ({
    source: 'base',
    template_currency: 'USD',
    target_currency: 'USD',
    price_set_currencies: [],
    slots: [],
    amountBySlot: new Map(),
  })),
}));

vi.mock('../lib/authHelpers', () => ({
  assertMspPermission: vi.fn(async () => {}),
  hasMspPermission: vi.fn(async () => true),
}));

function buildReadTrx(rows: any[]) {
  const trx = ((table: string) => {
    if (table !== 'contract_lines as cl') {
      throw new Error(`Unexpected read table: ${table}`);
    }

    const builder: any = {};
    builder.join = vi.fn(() => builder);
    builder.leftJoin = vi.fn(() => builder);
    builder.where = vi.fn(() => builder);
    builder.andWhere = vi.fn(() => builder);
    builder.select = vi.fn(() => builder);
    builder.orderBy = vi.fn(() => builder);
    // tenantDb facade keeps `query` as the builder and awaits it directly
    // (`return await query`), so the builder must be thenable like real knex.
    builder.then = (onFulfilled: any, onRejected: any) =>
      Promise.resolve(rows).then(onFulfilled, onRejected);
    return builder;
  }) as any;

  trx.raw = vi.fn((value: string) => value);
  return trx;
}

function buildWriteTrx(params: { templateLine: Record<string, unknown>; insertMock: any }) {
  const { templateLine, insertMock } = params;

  const trx = ((table: string) => {
    if (table === 'client_contracts') {
      return {
        where: vi.fn(() => ({
          first: vi.fn().mockResolvedValue({
            template_contract_id: 'template-contract-1',
            contract_id: 'live-contract-1',
          }),
        })),
      };
    }

    if (table === 'contract_lines') {
      return {
        where: vi.fn((criteria: Record<string, unknown>) => {
          // tenantDb facade scopes by tenant internally, so `tenant` is no
          // longer part of the explicit `.where(...)` criteria here.
          if (
            criteria.contract_line_id === templateLine.contract_line_id &&
            !('contract_id' in criteria)
          ) {
            return {
              first: vi.fn().mockResolvedValue(templateLine),
            };
          }

          if (
            criteria.contract_id === 'live-contract-1' &&
            criteria.is_active === true
          ) {
            return {
              whereRaw: vi.fn(() => ({
                first: vi.fn().mockResolvedValue(null),
              })),
            };
          }

          throw new Error(`Unexpected contract_lines where criteria: ${JSON.stringify(criteria)}`);
        }),
        insert: vi.fn((payload: Record<string, unknown>) => {
          insertMock(payload);
          return {
            returning: vi.fn().mockResolvedValue([{ contract_line_id: 'new-line-1' }]),
          };
        }),
      };
    }

    // The copy rule reads the owning client's billing cycle (contracts joined
    // to clients). This template line is monthly and so is the client, so the
    // copy needs no answer.
    if (table === 'contracts as ct') {
      const builder: any = {};
      builder.join = vi.fn(() => builder);
      builder.leftJoin = vi.fn(() => builder);
      builder.where = vi.fn(() => builder);
      builder.andWhere = vi.fn(() => builder);
      builder.first = vi.fn().mockResolvedValue({ billing_cycle: 'monthly' });
      return builder;
    }

    throw new Error(`Unexpected write table: ${table}`);
  }) as any;

  trx.raw = vi.fn(() => 'generated-contract-line-id');
  trx.fn = {
    now: vi.fn(() => 'NOW'),
  };

  return trx;
}

describe('clientContractLineActions recurring compatibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUser = {
      user_id: 'user-1',
      tenant: 'tenant-1',
    };
    createTenantKnexMock.mockResolvedValue({ knex: {} });
    cloneTemplateContractLineAsyncMock.mockResolvedValue(undefined);
    scopeGuard.assert.mockImplementation(async () => undefined);
  });

  it('normalizes partially migrated recurring fields when reading and cloning client contract lines', async () => {
    const insertMock = vi.fn();

    withTransactionMock
      .mockImplementationOnce(async (_db: any, callback: (trx: any) => Promise<any>) =>
        callback(
          buildReadTrx([
            {
              tenant: 'tenant-1',
              client_contract_line_id: 'line-1',
              client_id: 'client-1',
              contract_line_id: 'line-1',
              contract_line_name: 'Managed Firewall',
              billing_frequency: 'Monthly',
              billing_timing: null,
              cadence_owner: null,
              start_date: '2026-01-08',
              end_date: null,
              is_active: true,
              client_contract_id: 'client-contract-1',
            },
          ]),
        ),
      )
      .mockImplementationOnce(async (_db: any, callback: (trx: any) => Promise<any>) =>
        callback(
          buildWriteTrx({
            templateLine: {
              contract_line_id: 'template-line-1',
              contract_line_name: 'Managed Firewall',
              description: 'Template line',
              billing_frequency: 'Monthly',
              contract_line_type: 'Fixed',
              service_category: 'service-cat-1',
              billing_timing: null,
              cadence_owner: null,
              custom_rate: 15000,
              display_order: 0,
              enable_proration: false,
              enable_overtime: false,
              overtime_rate: null,
              overtime_threshold: null,
              enable_after_hours_rate: false,
              after_hours_multiplier: null,
            },
            insertMock,
          }),
        ),
      );

    const { addClientContractLine, getClientContractLine } = await import('./clientContractLineActions');

    const readLines = await getClientContractLine('client-1');
    expect(readLines).toHaveLength(1);
    expect(readLines[0]).toMatchObject({
      billing_timing: 'arrears',
      cadence_owner: 'client',
      start_date: '2026-01-08',
      end_date: null,
      template_contract_id: null,
    });

    await addClientContractLine({
      client_id: 'client-1',
      client_contract_id: 'client-contract-1',
      contract_line_id: 'template-line-1',
      start_date: '2026-01-08',
      is_active: true,
    } as any);

    expect(insertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        billing_timing: 'arrears',
        cadence_owner: 'client',
        // Under the client's schedule the line stores the cycle the engine
        // bills on, canonically spelled.
        billing_frequency: 'monthly',
      }),
    );
    expect(cloneTemplateContractLineAsyncMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        templateContractLineId: 'template-line-1',
        contractLineId: 'new-line-1',
      }),
    );
    // The destination contract is authorized before the cycle behind the
    // frequency refusal is read.
    expect(scopeGuard.assert).toHaveBeenCalledWith(
      expect.anything(),
      'tenant-1',
      currentUser,
      'live-contract-1',
    );
  }, 15_000);

  it('refuses a copy onto a contract outside the caller client scope before any write', async () => {
    const insertMock = vi.fn();
    scopeGuard.assert.mockRejectedValue(
      Object.assign(new Error('Permission denied: Contract line is outside your client scope.'), {
        messageKey: 'msp/contracts:errors.contract.lineClientScopeDenied',
      }),
    );
    withTransactionMock.mockImplementationOnce(async (_db: any, callback: (trx: any) => Promise<any>) =>
      callback(
        buildWriteTrx({
          templateLine: {
            contract_line_id: 'template-line-1',
            contract_line_name: 'Managed Firewall',
            billing_frequency: 'quarterly',
            contract_line_type: 'Fixed',
            custom_rate: 90000,
            billing_timing: null,
            cadence_owner: null,
          },
          insertMock,
        }),
      ),
    );

    const { addClientContractLine } = await import('./clientContractLineActions');
    const result = await addClientContractLine({
      client_id: 'client-1',
      client_contract_id: 'client-contract-1',
      contract_line_id: 'template-line-1',
      start_date: '2026-01-08',
      is_active: true,
    } as any);

    // The refusal carries the scope key, never the hidden client's cycle.
    expect(result).toMatchObject({
      permissionError: expect.stringContaining('client scope'),
      messageKey: 'msp/contracts:errors.contract.lineClientScopeDenied',
    });
    expect(JSON.stringify(result)).not.toContain('monthly');
    expect(insertMock).not.toHaveBeenCalled();
    expect(cloneTemplateContractLineAsyncMock).not.toHaveBeenCalled();
  }, 15_000);
});
