import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
import ts from 'typescript';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiContractLineController } from '@/lib/api/controllers/ApiContractLineController';
import { handleApiError, type ApiContext, type ApiRequest } from '@/lib/api/middleware/apiMiddleware';
import { setRequestContext } from '@/lib/api/utils/requestContext';
import * as bulkDelete from '@/app/api/v1/contract-lines/bulk/delete/route';
import * as bulkRemove from '@/app/api/v1/contract-lines/bulk/remove-services/route';

const { serviceCall, permissionsForUser } = vi.hoisted(() => ({
  serviceCall: vi.fn(),
  permissionsForUser: new Map<string, Set<string>>(),
}));
vi.mock('@/lib/db/db', () => ({ getConnection: vi.fn(async () => ({})) }));
vi.mock('@/lib/auth/rbac', () => ({
  hasPermission: vi.fn(async (user, resource, action) =>
    permissionsForUser.get(user.user_id)?.has(`${resource}:${action}`) ?? false),
}));
vi.mock('@alga-psa/users/actions', () => ({
  findUserByIdForApi: vi.fn(async (user_id: string) => ({ user_id, user_type: 'service' })),
}));
vi.mock('@/lib/api/services/ContractLineService', () => ({
  ContractLineService: class {
    constructor() {
      return new Proxy(this, { get: (_target, name) => (...args: unknown[]) => serviceCall(name, ...args) });
    }
  },
}));
vi.mock('@/lib/api/middleware/apiAuthMiddleware', () => ({
  // Supply the verified key context at the authentication boundary.
  withApiKeyAuth: async (handler: (req: ApiRequest) => Promise<Response>) =>
    (req: ApiRequest) => handler(req).catch(handleApiError),
}));

type OperationCase = readonly [
  permission: 'read' | 'create' | 'update' | 'delete',
  method: string,
  service: string,
  status?: number,
  body?: object,
];

const id = '64f696d9-d864-4a25-b0bd-90d4e35f8aa7';
const contractLine = { contract_line_name: 'Test contract line', billing_frequency: 'monthly', contract_line_type: 'Fixed' };
const service = { service_id: id };

const primaryOperations = {
  addContractLine: ['create', 'POST', 'addContractLine', 201, { contract_line_id: id }],
  addServiceToPlan: ['create', 'POST', 'addServiceToPlan', 201, service],
  assignPlanToClient: ['create', 'POST', 'assignPlanToClient', 201, {
    client_id: id, contract_line_id: id, start_date: '2026-11-12T00:00:00Z',
  }],
  bulkAddServicesToPlan: ['create', 'POST', 'addServiceToPlan', 200, { contract_line_id: id, services: [service] }],
  bulkCreatePlans: ['create', 'POST', 'bulkCreateContractLines', 201, { plans: [contractLine] }],
  bulkDeletePlans: ['delete', 'DELETE', 'bulkDeleteContractLines', 200, { contract_line_ids: [id] }],
  bulkRemoveServicesFromPlan: ['update', 'DELETE', 'removeServiceFromPlan', 200, { contract_line_id: id, service_ids: [id] }],
  bulkUpdatePlans: ['update', 'PUT', 'bulkUpdateContractLines', 200, {
    plans: [{ contract_line_id: id, data: { contract_line_name: 'Renamed line' } }],
  }],
  copyPlan: ['create', 'POST', 'copyPlan', 201, { source_contract_line_id: id, new_contract_line_name: 'Copied line' }],
  create: ['create', 'POST', 'create', 201, contractLine],
  createContract: ['create', 'POST', 'createContract', 201, {
    client_id: id, contract_name: 'Test contract', billing_frequency: 'monthly', start_date: '2026-11-12',
  }],
  createContractAssignment: ['create', 'POST', 'createContractAssignment', 201, { start_date: '2026-11-12' }],
  createFromTemplate: ['create', 'POST', 'createFromTemplate', 201, { template_id: id, contract_id: id, contract_line_name: 'Template copy' }],
  createTemplate: ['create', 'POST', 'createTemplate', 201, {
    template_name: 'Test template', contract_line_type: 'Fixed', billing_frequency: 'monthly',
  }],
  delete: ['delete', 'DELETE', 'delete', 204],
  deleteContract: ['delete', 'DELETE', 'deleteContract', 204],
  deleteContractAssignment: ['delete', 'DELETE', 'deleteContractAssignment', 204],
  getBillingOverviewAnalytics: ['read', 'GET', 'getBillingOverviewAnalytics'],
  getById: ['read', 'GET', 'getByIdWithOptions'],
  getCombinedFixedPlanConfig: ['read', 'GET', 'getCombinedFixedPlanConfig'],
  getContract: ['read', 'GET', 'getContract'],
  getContractBillingTrace: ['read', 'GET', 'getContractBillingTrace'],
  getContractAssignment: ['read', 'GET', 'listContractAssignments'],
  getContractTemplate: ['read', 'GET', 'getContractTemplate'],
  getContractTemplateLine: ['read', 'GET', 'getContractTemplateLine'],
  getFixedPlanConfig: ['read', 'GET', 'getFixedPlanConfig'],
  getPlanAnalytics: ['read', 'GET', 'getPlanAnalytics'],
  getPlanServices: ['read', 'GET', 'getPlanServices'],
  getUsageMetrics: ['read', 'GET', 'getUsageMetrics'],
  list: ['read', 'GET', 'listWithOptions'],
  listClientContractLines: ['read', 'GET', 'listClientContractLines'],
  listContractAssignments: ['read', 'GET', 'listContractAssignments'],
  listContractTemplates: ['read', 'GET', 'listContractTemplates'],
  listContracts: ['read', 'GET', 'listContracts'],
  removeContractLine: ['delete', 'DELETE', 'removeContractLine', 204],
  removeServiceFromPlan: ['delete', 'DELETE', 'removeServiceFromPlan', 204],
  setPlanActivation: ['update', 'PUT', 'setPlanActivation', 200, { is_active: false }],
  unassignPlanFromClient: ['update', 'DELETE', 'unassignPlanFromClient', 204],
  update: ['update', 'PUT', 'update', 200, { contract_line_name: 'Renamed line' }],
  updateContract: ['update', 'PUT', 'updateContract', 200, { contract_name: 'Updated contract' }],
  updateContractAssignment: ['update', 'PUT', 'updateContractAssignment', 200, { is_active: false }],
  updateContractTemplateLine: ['update', 'PUT', 'updateContractTemplateLine', 200, { custom_rate: 1500 }],
  updatePlanService: ['update', 'PUT', 'updatePlanService', 200, { custom_rate: 1500 }],
  upsertFixedPlanConfig: ['update', 'PUT', 'upsertFixedPlanConfig', 200, { base_rate: 1500 }],
} as const satisfies Record<string, OperationCase>;

const operations = {
  ...primaryOperations,
  addServiceToContractLine: primaryOperations.addServiceToPlan,
  assignContractLineToClient: primaryOperations.assignPlanToClient,
  bulkAddServicesToContractLine: primaryOperations.bulkAddServicesToPlan,
  bulkCreateContractLines: primaryOperations.bulkCreatePlans,
  bulkDeleteContractLines: primaryOperations.bulkDeletePlans,
  bulkRemoveServicesFromContractLine: primaryOperations.bulkRemoveServicesFromPlan,
  bulkUpdateContractLines: primaryOperations.bulkUpdatePlans,
  copyContractLine: primaryOperations.copyPlan,
  getContractLineAnalytics: primaryOperations.getPlanAnalytics,
  getContractLineServices: primaryOperations.getPlanServices,
  getFixedContractLineConfig: primaryOperations.getFixedPlanConfig,
  removeServiceFromContractLine: primaryOperations.removeServiceFromPlan,
  setContractLineActivation: primaryOperations.setPlanActivation,
  unassignContractLineFromClient: primaryOperations.unassignPlanFromClient,
  updateContractLineService: primaryOperations.updatePlanService,
  upsertFixedContractLineConfig: primaryOperations.upsertFixedPlanConfig,
};

type Operation = keyof typeof operations;
const operationEntries = Object.entries<OperationCase>(operations).map(
  ([name, fixture]) => [name as Operation, fixture] as const,
);

const context = {
  tenant: 'tenant-1',
  userId: 'effective',
  user: { user_id: 'effective', user_type: 'internal' },
} as ApiContext;
const routeContext = { params: Promise.resolve({
  id, contractId: id, clientContractId: id, contractLineId: id, serviceId: id, templateId: id, templateLineId: id,
}) };

function request(method = 'POST', viaPrincipalUserId?: string, body = '{') {
  const req = new NextRequest('http://localhost/api/v1/contract-lines', {
    method,
    body: method === 'GET' ? undefined : body,
  });
  setRequestContext(req, { ...context, viaPrincipalUserId });
  return req;
}

const routes = import.meta.glob<Record<string, unknown>>([
  '../../../app/api/v1/billing-analytics/overview/route.ts',
  '../../../app/api/v1/client-contract-lines/**/route.ts',
  '../../../app/api/v1/company-contract-lines/**/route.ts',
  '../../../app/api/v1/contract-line-templates/**/route.ts',
  '../../../app/api/v1/contract-lines/**/route.ts',
  '../../../app/api/v1/contract-templates/**/route.ts',
  '../../../app/api/v1/contracts/**/route.ts',
]);

const routeOperations: Record<string, Partial<Record<string, Operation>>> = {
  'billing-analytics/overview': { GET: 'getBillingOverviewAnalytics' },
  'client-contract-lines': { GET: 'listClientContractLines', POST: 'assignContractLineToClient' },
  'client-contract-lines/[id]': { DELETE: 'unassignContractLineFromClient' },
  'company-contract-lines': { GET: 'listClientContractLines', POST: 'assignContractLineToClient' },
  'company-contract-lines/[id]': { DELETE: 'unassignContractLineFromClient' },
  'contract-line-templates': { POST: 'createTemplate' },
  'contract-line-templates/[id]/create-contract-line': { POST: 'createFromTemplate' },
  'contract-lines': { GET: 'list', POST: 'create' },
  'contract-lines/[id]': { GET: 'getById', PUT: 'update', DELETE: 'delete' },
  'contract-lines/[id]/activation': { PUT: 'setContractLineActivation' },
  'contract-lines/[id]/analytics': { GET: 'getContractLineAnalytics' },
  'contract-lines/[id]/copy': { POST: 'copyContractLine' },
  'contract-lines/[id]/fixed-config': { GET: 'getFixedContractLineConfig', PUT: 'upsertFixedContractLineConfig' },
  'contract-lines/[id]/services': { GET: 'getContractLineServices', POST: 'addServiceToContractLine' },
  'contract-lines/[id]/services/[serviceId]': {
    GET: 'getContractLineServices', PUT: 'updateContractLineService', DELETE: 'removeServiceFromContractLine',
  },
  'contract-lines/[id]/usage-metrics': { GET: 'getUsageMetrics' },
  'contract-lines/bulk': { POST: 'bulkCreateContractLines', PUT: 'bulkUpdateContractLines', DELETE: 'bulkDeleteContractLines' },
  'contract-lines/bulk/add-services': { POST: 'bulkAddServicesToContractLine' },
  'contract-lines/bulk/create': { POST: 'bulkCreateContractLines' },
  'contract-lines/bulk/delete': { DELETE: 'bulkDeleteContractLines', POST: 'bulkDeleteContractLines' },
  'contract-lines/bulk/remove-services': { DELETE: 'bulkRemoveServicesFromContractLine', POST: 'bulkRemoveServicesFromContractLine' },
  'contract-lines/bulk/update': { PUT: 'bulkUpdateContractLines' },
  'contract-templates': { GET: 'listContractTemplates' },
  'contract-templates/[templateId]': { GET: 'getContractTemplate' },
  'contract-templates/[templateId]/lines/[templateLineId]': {
    GET: 'getContractTemplateLine', PUT: 'updateContractTemplateLine', PATCH: 'updateContractTemplateLine',
  },
  'contracts': { GET: 'listContracts', POST: 'createContract' },
  'contracts/[contractId]': { GET: 'getContract', PUT: 'updateContract', PATCH: 'updateContract', DELETE: 'deleteContract' },
  'contracts/[contractId]/billing-trace': { GET: 'getContractBillingTrace' },
  'contracts/[contractId]/assignments': { GET: 'listContractAssignments', POST: 'createContractAssignment' },
  'contracts/[contractId]/assignments/[clientContractId]': {
    GET: 'getContractAssignment', PUT: 'updateContractAssignment', PATCH: 'updateContractAssignment', DELETE: 'deleteContractAssignment',
  },
  'contracts/[contractId]/contract-lines': { POST: 'addContractLine' },
  'contracts/[contractId]/contract-lines/[contractLineId]': { DELETE: 'removeContractLine' },
};

type Handler = (req: NextRequest, context: typeof routeContext) => Promise<Response>;

async function expectAuthorized(
  handler: Handler,
  fixture: OperationCase,
  via: 'service' | undefined,
  method = fixture[1],
) {
  const [action, , expectedService, status = 200, body] = fixture;
  permissionsForUser.set('effective', new Set([`billing:${action}`]));
  permissionsForUser.set('service', new Set(via ? [`billing:${action}`] : []));

  const row = { contract_line_id: id, contract_id: id, client_contract_id: id };
  const paginatedServices = ['listWithOptions', 'listClientContractLines', 'listContractTemplates', 'listContracts'];
  const arrayServices = ['listContractAssignments', 'getPlanServices', 'bulkCreateContractLines', 'bulkUpdateContractLines'];
  const result = paginatedServices.includes(expectedService) ? { data: [row], total: 1 }
    : arrayServices.includes(expectedService) ? [row] : row;
  serviceCall.mockClear().mockResolvedValue(result);

  const response = await handler(request(method, via, JSON.stringify(body ?? {})), routeContext).catch(handleApiError);
  expect(response.status, `${method} ${expectedService}`).toBe(status);
  expect(serviceCall).toHaveBeenCalledOnce();
  expect(serviceCall.mock.calls[0][0]).toBe(expectedService);
  expect(serviceCall.mock.calls[0]).toContainEqual(expect.objectContaining({
    tenant: context.tenant,
    userId: context.userId,
    viaPrincipalUserId: via,
  }));
  if (body && ('services' in body || 'service_ids' in body)) {
    expect(await response.json()).toMatchObject({ data: [{ success: true, service_id: id }] });
  }
}

beforeEach(() => {
  serviceCall.mockReset();
  permissionsForUser.clear();
});

describe('contract-line REST authorization', () => {
  it.each(operationEntries)('%s denies before reading input or calling the service', async (operation, [action]) => {
    const handler = new ApiContractLineController()[operation]();
    for (const via of [undefined, 'service']) {
      permissionsForUser.set('effective', new Set(via ? [`billing:${action}`] : []));
      const req = request('POST', via);
      const json = vi.spyOn(req, 'json');
      const text = vi.spyOn(req, 'text');
      const res = await handler(req, routeContext).catch(handleApiError);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: { message: `Permission denied: Cannot ${action} billing` } });
      expect(json).not.toHaveBeenCalled();
      expect(text).not.toHaveBeenCalled();
      expect(serviceCall).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['bulk delete DELETE', bulkDelete.DELETE, 'DELETE', 'delete'],
    ['bulk delete POST', bulkDelete.POST, 'POST', 'delete'],
    ['bulk remove DELETE', bulkRemove.DELETE, 'DELETE', 'update'],
    ['bulk remove POST', bulkRemove.POST, 'POST', 'update'],
  ] as const)('%s returns a top-level 403 before processing the body', async (_, endpoint, method, action) => {
    const req = request(method);
    const text = vi.spyOn(req, 'text');
    const response = await endpoint(req, routeContext);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { message: `Permission denied: Cannot ${action} billing` } });
    expect(text).not.toHaveBeenCalled();
    expect(serviceCall).not.toHaveBeenCalled();
  });

  it.each(operationEntries)('%s succeeds with the mapped grant for each required identity', async (operation, fixture) => {
    const handler = new ApiContractLineController()[operation]();
    await expectAuthorized(handler, fixture, undefined);
    await expectAuthorized(handler, fixture, 'service');
  });

  describe.each(['client-contract-lines', 'company-contract-lines'])('unassign with discard through %s', (alias) => {
    const load = routes[`../../../app/api/v1/${alias}/[id]/route.ts`];
    const both = ['billing:update', 'billing:delete'];

    async function discard(effective: string[], principal?: string[]) {
      const handler = (await load()).DELETE as Handler;
      permissionsForUser.set('effective', new Set(effective));
      permissionsForUser.set('service', new Set(principal ?? []));
      serviceCall.mockClear().mockResolvedValue(undefined);
      const req = new NextRequest(`http://localhost/api/v1/${alias}/${id}?discard_unbilled_periods=true`, { method: 'DELETE' });
      setRequestContext(req, { ...context, viaPrincipalUserId: principal ? 'service' : undefined });
      return handler(req, routeContext);
    }

    it.each([
      ['an owner with update only', ['billing:update'], undefined, 'delete'],
      ['an owner with delete only', ['billing:delete'], undefined, 'update'],
      ['a delegated call whose user lacks delete', ['billing:update'], both, 'delete'],
      ['a delegated call whose principal lacks delete', both, ['billing:update'], 'delete'],
    ])('refuses %s', async (_name, effective, principal, missing) => {
      const response = await discard(effective, principal);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { message: `Permission denied: Cannot ${missing} billing` } });
      expect(serviceCall).not.toHaveBeenCalled();
    });

    it.each([undefined, both])('passes the discard through when every identity holds both grants', async (principal) => {
      expect((await discard(both, principal)).status).toBe(204);
      expect(serviceCall).toHaveBeenCalledExactlyOnceWith(
        'unassignPlanFromClient', id, expect.anything(), { discardUnbilledPeriods: true },
      );
    });
  });

  it.each(Object.entries(routes))('enforces the declared permission on all HTTP methods in %s', async (path, load) => {
    const exports = await load();
    const methods = Object.keys(exports).filter((name) => /^(GET|POST|PUT|PATCH|DELETE)$/.test(name));
    const route = path.slice('../../../app/api/v1/'.length, -'/route.ts'.length);
    const mapping = routeOperations[route];
    expect(mapping, route).toBeDefined();
    expect(methods.sort(), route).toEqual(Object.keys(mapping).sort());

    for (const method of methods) {
      const operation = mapping[method]!;
      const fixture: OperationCase = operations[operation];
      const handler = exports[method] as Handler;
      permissionsForUser.clear();
      serviceCall.mockClear();
      const req = request(method);
      const json = vi.spyOn(req, 'json');
      const text = vi.spyOn(req, 'text');
      const response = await handler(req, routeContext);
      expect(response.status, method).toBe(403);
      expect(await response.json()).toMatchObject({ error: { message: `Permission denied: Cannot ${fixture[0]} billing` } });
      expect(json).not.toHaveBeenCalled();
      expect(text).not.toHaveBeenCalled();
      expect(serviceCall).not.toHaveBeenCalled();

      await expectAuthorized(handler, fixture, 'service', method);
    }
  });

  it('covers every controller factory and every route that references the controller', () => {
    const root = join(import.meta.dirname, '../../..');
    const source = readFileSync(join(root, 'lib/api/controllers/ApiContractLineController.ts'), 'utf8');
    const file = ts.createSourceFile('controller.ts', source, ts.ScriptTarget.Latest, true);
    const controller = file.statements.find((statement) =>
      ts.isClassDeclaration(statement) && statement.name?.text === 'ApiContractLineController',
    ) as ts.ClassDeclaration;
    const factories = controller.members.filter(ts.isMethodDeclaration)
      .filter((method) => !method.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.PrivateKeyword))
      .map((method) => method.name.getText(file))
      .filter((name) => name !== 'getPermissionRequirements');
    expect(factories.sort()).toEqual(Object.keys(operations).sort());

    expect(Object.keys(routeOperations).sort()).toEqual(Object.keys(routes).map(
      (path) => path.slice('../../../app/api/v1/'.length, -'/route.ts'.length),
    ).sort());

    const app = join(root, 'app/api');
    const families = /^(v1\/)(contract-lines|contracts|contract-templates|contract-line-templates|client-contract-lines|company-contract-lines)\//;
    for (const file of readdirSync(app, { recursive: true }).map(String).filter((file) => file.endsWith('/route.ts'))) {
      const route = readFileSync(join(app, file), 'utf8');
      if (!families.test(file) && !route.includes('ApiContractLineController')) continue;
      expect(routes, file).toHaveProperty([`../../../app/api/${file}`]);
      expect(route, file).toMatch(/withApiKey(?:Route)?Auth[<(]/);
      const calls = [...route.matchAll(/\bcontroller\.(\w+)\(\)/g)].map((match) => match[1]);
      expect(calls.length, file).toBeGreaterThan(0);
      for (const operation of calls) expect(operations, file).toHaveProperty(operation);
    }
  });
});
