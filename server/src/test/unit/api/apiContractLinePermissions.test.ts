/**
 * Every contract-line API handler asks for the billing permission of its action before it
 * reaches the service. Thirty of them used to answer any API key of the workspace (alga-2026-0003741).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({ asked: [] as string[], serviceCalls: [] as string[] }));

vi.mock('@/lib/api/services/ContractLineService', () => ({
  ContractLineService: class {
    constructor() {
      return new Proxy(this, {
        get: (_target, method) => () => {
          state.serviceCalls.push(String(method));
        },
      });
    }
  },
}));
vi.mock('@/lib/api/middleware/apiContextPermission', () => ({
  hasApiContextPermission: async (_context: unknown, resource: string, action: string) => {
    state.asked.push(`${resource}:${action}`);
    return false;
  },
}));
vi.mock('@/lib/db/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/db')>()),
  getConnection: async () => ({}),
}));

const { ApiContractLineController } = await import('@/lib/api/controllers/ApiContractLineController');

const HANDLERS = {
  read: [
    'list', 'getById', 'getPlanServices', 'getFixedPlanConfig', 'getCombinedFixedPlanConfig', 'getPlanAnalytics',
    'getUsageMetrics', 'listContracts', 'listClientContractLines', 'getBillingOverviewAnalytics',
    'listContractTemplates', 'getContractTemplate', 'getContractTemplateLine', 'getContract',
    'getContractBillingTrace', 'listContractAssignments', 'getContractAssignment',
  ],
  create: [
    'create', 'addServiceToPlan', 'bulkAddServicesToPlan', 'copyPlan', 'addContractLine', 'assignPlanToClient', 'createTemplate', 'createFromTemplate',
    'bulkCreatePlans', 'createContract', 'createContractAssignment',
  ],
  update: [
    'update', 'updatePlanService', 'unassignPlanFromClient', 'upsertFixedPlanConfig',
    'setPlanActivation', 'bulkUpdatePlans', 'bulkRemoveServicesFromPlan',
    'updateContractTemplateLine', 'updateContract', 'updateContractAssignment',
  ],
  delete: [
    'delete', 'removeServiceFromPlan', 'removeContractLine', 'bulkDeletePlans', 'deleteContract',
    'deleteContractAssignment',
  ],
} as const;

// Names of the v1 routes, each a plain delegate to a handler above.
const ALIASES = [
  'assignContractLineToClient', 'unassignContractLineFromClient', 'setContractLineActivation',
  'getContractLineAnalytics', 'copyContractLine', 'getFixedContractLineConfig', 'upsertFixedContractLineConfig',
  'getContractLineServices', 'addServiceToContractLine', 'updateContractLineService', 'removeServiceFromContractLine',
  'bulkAddServicesToContractLine', 'bulkRemoveServicesFromContractLine', 'bulkCreateContractLines',
  'bulkUpdateContractLines', 'bulkDeleteContractLines',
];
const NOT_HANDLERS = ['constructor', 'getPermissionRequirements', 'readBulkBody', 'guarded', 'requireBillingPermission'];

const cases = Object.entries(HANDLERS).flatMap(([action, names]) => names.map((name) => [name, action] as const));

async function call(name: string) {
  const request = new NextRequest('http://localhost/api/v1/contract-lines', { method: 'POST', body: '{}' });
  (request as any).context = { tenant: 'tenant-1', userId: 'user-1', user: { user_id: 'user-1' } };
  return (new ApiContractLineController() as any)[name]()(request, { params: Promise.resolve({}) });
}

describe('contract line API permissions', () => {
  beforeEach(() => {
    state.asked = [];
    state.serviceCalls = [];
  });

  it.each(cases)('%s is refused without billing:%s', async (name, action) => {
    await expect(call(name)).rejects.toMatchObject({ statusCode: 403 });
    expect(state.asked).toEqual([`billing:${action}`]);
    expect(state.serviceCalls).toEqual([]);
  });

  it('covers every handler of the controller', () => {
    const known = [...cases.map(([name]) => name), ...ALIASES, ...NOT_HANDLERS];
    expect(Object.getOwnPropertyNames(ApiContractLineController.prototype).filter((name) => !known.includes(name))).toEqual([]);
  });
});
