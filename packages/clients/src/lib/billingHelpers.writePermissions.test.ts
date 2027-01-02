import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: { user_id: 'user-1', user_type: 'internal' } as { user_id: string; user_type: string },
  productCode: 'psa',
}));
const hasPermission = vi.hoisted(() => vi.fn());
const createTenantKnex = vi.hoisted(() => vi.fn(async () => ({ knex: {} })));
const assertAssignableInvoiceTemplate = vi.hoisted(() => vi.fn());
const writers = vi.hoisted(() => ({
  createService: vi.fn(),
  updateService: vi.fn(),
  setClientTemplate: vi.fn(),
  updateClientTaxSettings: vi.fn(),
  createDefaultTaxSettings: vi.fn(),
  applyClientCadenceChange: vi.fn(),
  createNextBillingCycle: vi.fn(),
  addTaxRate: vi.fn(),
  updateClientTaxExemptStatus: vi.fn(),
}));

// The record gate and the billing lock need a real transaction; the scope rules are covered on PostgreSQL.
const authorizeRecordMutation = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/authorization/recordMutationAuthorization', () => ({ authorizeRecordMutation }));
vi.mock('@alga-psa/shared/billingClients/billingMutationLock', () => ({ lockTenantBilling: vi.fn() }));

vi.mock('@alga-psa/auth', () => {
  const wrap = (action: (...args: any[]) => unknown) => (...args: unknown[]) =>
    action(state.user, { tenant: 'tenant-1' }, ...args);
  return { withAuth: wrap, withAuthCheck: wrap };
});
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission }));
vi.mock('@alga-psa/auth/lib/commercialAccess', () => ({ assertCommercialReadPermission: vi.fn() }));
vi.mock('@alga-psa/auth/lib/catalogCostPolicy', () => ({ catalogCostPolicyForUser: vi.fn() }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex,
  withTransaction: (_knex: unknown, callback: (trx: unknown) => unknown) => callback('trx'),
  tenantDb: () => ({ table: () => ({ first: async () => ({ product_code: state.productCode }) }) }),
}));
vi.mock('@alga-psa/shared/billingClients', () => ({ ...writers, assertAssignableInvoiceTemplate }));
vi.mock('@shared/billingClients/prepaidBalanceAlertSettings', () => ({}));

import * as actions from './billingHelpers';

type Case = {
  name: keyof typeof actions;
  writer: keyof typeof writers;
  args: unknown[];
  grant: [resource: string, action: string];
  key: string;
  mspOnly: boolean;
  /** What the writer receives after the transaction and tenant. */
  writerArgs?: unknown[];
  result?: unknown;
};

const saved = { id: 'saved' };

const cases: Case[] = [
  {
    name: 'createServiceAsync', writer: 'createService', args: [{ service_name: 'Support' }],
    grant: ['service', 'create'], key: 'msp/service-catalog:errors.permissions.createServices', mspOnly: false,
  },
  {
    name: 'updateServiceAsync', writer: 'updateService', args: ['service-1', { default_rate: 100 }],
    grant: ['service', 'update'], key: 'msp/service-catalog:errors.permissions.updateServices', mspOnly: false,
  },
  {
    name: 'setClientTemplateAsync', writer: 'setClientTemplate', args: ['client-1', 'template-1'],
    grant: ['billing', 'update'], key: 'msp/billing:errors.permissions.billingUpdate', mspOnly: true,
    result: undefined,
  },
  {
    name: 'updateClientTaxSettingsAsync', writer: 'updateClientTaxSettings',
    args: ['client-1', { is_reverse_charge_applicable: true }],
    grant: ['billing', 'update'], key: 'msp/billing:errors.permissions.billingUpdate', mspOnly: true,
  },
  {
    name: 'createDefaultTaxSettingsAsync', writer: 'createDefaultTaxSettings', args: ['client-1'],
    grant: ['billing', 'update'], key: 'msp/billing:errors.permissions.billingUpdate', mspOnly: true,
  },
  {
    name: 'updateClientBillingScheduleAsync', writer: 'applyClientCadenceChange',
    args: [{ clientId: 'client-1', billingCycle: 'monthly' }],
    grant: ['billing', 'update'], key: 'msp/billing:errors.permissions.billingUpdate', mspOnly: true,
    result: { success: true },
  },
  {
    name: 'createNextBillingCycleAsync', writer: 'createNextBillingCycle', args: ['client-1', '2027-01-01'],
    grant: ['billing', 'create'], key: 'msp/billing:errors.permissions.billingCreate', mspOnly: true,
  },
  {
    name: 'addTaxRateAsync', writer: 'addTaxRate', args: [{ region_code: 'R1', tax_percentage: 10 }],
    grant: ['billing', 'create'], key: 'msp/billing-settings:errors.permissions.createTaxRates', mspOnly: true,
  },
  {
    name: 'updateClientTaxExemptStatusAsync', writer: 'updateClientTaxExemptStatus',
    args: ['client-1', true, 'CERT-1'],
    grant: ['client', 'update'], key: 'msp/clients:errors.permissions.updateClients', mspOnly: true,
  },
];

/** The actions that write the clients row, so also need update on that client. */
const clientScoped = ['setClientTemplateAsync', 'updateClientBillingScheduleAsync', 'updateClientTaxExemptStatusAsync'];

const call = (testCase: Case) =>
  (actions[testCase.name] as unknown as (...args: unknown[]) => Promise<unknown>)(...testCase.args);

describe('billing helper write permissions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.user = { user_id: 'user-1', user_type: 'internal' };
    state.productCode = 'psa';
    for (const writer of Object.values(writers)) writer.mockResolvedValue(saved);
    writers.setClientTemplate.mockResolvedValue(undefined);
    assertAssignableInvoiceTemplate.mockResolvedValue(undefined);
  });

  it.each(cases)('$name returns a permission error and writes nothing without the grant', async (testCase) => {
    const [resource, action] = testCase.grant;
    // Every other grant is held, so only the exact one decides.
    hasPermission.mockImplementation(async (_user, r, a) => r !== resource || a !== action);

    await expect(call(testCase)).resolves.toMatchObject({
      permissionError: expect.any(String),
      messageKey: testCase.key,
    });

    expect(writers[testCase.writer]).not.toHaveBeenCalled();
    expect(authorizeRecordMutation).not.toHaveBeenCalled();
    if (testCase.name === 'createDefaultTaxSettingsAsync') {
      // This action reads the tenant's product first, so it checks inside the
      // transaction and must reuse that connection.
      expect(hasPermission).toHaveBeenCalledWith(state.user, resource, action, 'trx');
    } else {
      expect(hasPermission).toHaveBeenCalledWith(state.user, resource, action);
      expect(createTenantKnex).not.toHaveBeenCalled();
    }
  });

  it.each(cases)('$name writes once with the grant', async (testCase) => {
    const [resource, action] = testCase.grant;
    hasPermission.mockImplementation(async (_user, r, a) => r === resource && a === action);

    const result = await call(testCase);

    expect(result).toEqual('result' in testCase ? testCase.result : saved);
    expect(writers[testCase.writer]).toHaveBeenCalledTimes(1);
    const passed = writers[testCase.writer].mock.calls[0];
    expect(passed[1]).toBe('tenant-1');
    expect(passed.slice(2, 2 + testCase.args.length)).toEqual(testCase.args);
    if (clientScoped.includes(testCase.name as string)) {
      expect(authorizeRecordMutation).toHaveBeenCalledWith('trx', {
        tenant: 'tenant-1', user: state.user, resourceType: 'client', action: 'update', recordId: 'client-1',
      });
    } else {
      expect(authorizeRecordMutation).not.toHaveBeenCalled();
    }
  });

  it.each(cases.filter((testCase) => testCase.mspOnly))('$name refuses a client user', async (testCase) => {
    state.user = { user_id: 'user-2', user_type: 'client' };
    hasPermission.mockResolvedValue(true);

    await expect(call(testCase)).resolves.toMatchObject({ messageKey: testCase.key });

    expect(writers[testCase.writer]).not.toHaveBeenCalled();
  });

  it('setClientTemplateAsync writes nothing for a client or layout it cannot use', async () => {
    hasPermission.mockResolvedValue(true);

    authorizeRecordMutation.mockRejectedValueOnce(new Error('Client not found'));
    await expect(actions.setClientTemplateAsync('client-1', 'template-1')).rejects.toThrow('Client not found');
    expect(assertAssignableInvoiceTemplate).not.toHaveBeenCalled();

    assertAssignableInvoiceTemplate.mockRejectedValue(new Error('unusable layout'));
    await expect(actions.setClientTemplateAsync('client-1', 'template-1')).rejects.toThrow('unusable layout');

    expect(writers.setClientTemplate).not.toHaveBeenCalled();
  });

  it('createDefaultTaxSettingsAsync still returns null for AlgaDesk without a billing grant', async () => {
    state.productCode = 'algadesk';
    hasPermission.mockResolvedValue(false);

    await expect(actions.createDefaultTaxSettingsAsync('client-1')).resolves.toBeNull();

    expect(writers.createDefaultTaxSettings).not.toHaveBeenCalled();
  });
});
