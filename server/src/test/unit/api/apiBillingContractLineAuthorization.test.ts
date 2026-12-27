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

const operations = {
  addContractLine: 'create',
  addServiceToContractLine: 'create',
  addServiceToPlan: 'create',
  assignContractLineToClient: 'create',
  assignPlanToClient: 'create',
  bulkAddServicesToContractLine: 'create',
  bulkAddServicesToPlan: 'create',
  bulkCreateContractLines: 'create',
  bulkCreatePlans: 'create',
  bulkDeleteContractLines: 'delete',
  bulkDeletePlans: 'delete',
  bulkRemoveServicesFromContractLine: 'update',
  bulkRemoveServicesFromPlan: 'update',
  bulkUpdateContractLines: 'update',
  bulkUpdatePlans: 'update',
  copyContractLine: 'create',
  copyPlan: 'create',
  create: 'create',
  createContract: 'create',
  createContractAssignment: 'create',
  createFromTemplate: 'create',
  createTemplate: 'create',
  delete: 'delete',
  deleteContract: 'delete',
  deleteContractAssignment: 'delete',
  getBillingOverviewAnalytics: 'read',
  getById: 'read',
  getCombinedFixedPlanConfig: 'read',
  getContract: 'read',
  getContractAssignment: 'read',
  getContractLineAnalytics: 'read',
  getContractLineServices: 'read',
  getContractTemplate: 'read',
  getContractTemplateLine: 'read',
  getFixedContractLineConfig: 'read',
  getFixedPlanConfig: 'read',
  getPlanAnalytics: 'read',
  getPlanServices: 'read',
  getUsageMetrics: 'read',
  list: 'read',
  listClientContractLines: 'read',
  listContractAssignments: 'read',
  listContractTemplates: 'read',
  listContracts: 'read',
  removeContractLine: 'delete',
  removeServiceFromContractLine: 'delete',
  removeServiceFromPlan: 'delete',
  setContractLineActivation: 'update',
  setPlanActivation: 'update',
  unassignContractLineFromClient: 'update',
  unassignPlanFromClient: 'update',
  update: 'update',
  updateContract: 'update',
  updateContractAssignment: 'update',
  updateContractLineService: 'update',
  updateContractTemplateLine: 'update',
  updatePlanService: 'update',
  upsertFixedContractLineConfig: 'create',
  upsertFixedPlanConfig: 'create',
} as const;

const context = {
  tenant: 'tenant-1',
  userId: 'effective',
  user: { user_id: 'effective', user_type: 'internal' },
} as ApiContext;
const id = '64f696d9-d864-4a25-b0bd-90d4e35f8aa7';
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

beforeEach(() => {
  serviceCall.mockReset();
  permissionsForUser.clear();
});

describe('contract-line REST authorization', () => {
  it.each(Object.entries(operations))('%s checks billing:%s before reading input or calling the service', async (operation, action) => {
    const handler = new ApiContractLineController()[operation as keyof typeof operations]();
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

  it.each([undefined, 'service'])('allows an authorized contract reader via %s', async (via) => {
    permissionsForUser.set('effective', new Set(['billing:read']));
    permissionsForUser.set('service', new Set(['billing:read']));
    serviceCall.mockResolvedValue({ data: [{ contract_id: id }], total: 1 });
    const response = await new ApiContractLineController().listContracts()(request('GET', via));
    expect(response.status).toBe(200);
    expect(serviceCall).toHaveBeenCalledWith('listContracts', expect.anything(), expect.objectContaining({ userId: 'effective' }));
  });

  it.each([
    ['getContract', 'GET', {}, 200],
    ['updateContract', 'PUT', { contract_name: 'Updated contract' }, 200],
    ['deleteContract', 'DELETE', {}, 204],
    ['listContractAssignments', 'GET', {}, 200],
    ['getContractAssignment', 'GET', {}, 200],
    ['createContractAssignment', 'POST', { start_date: '2026-11-12' }, 201],
    ['updateContractAssignment', 'PUT', { is_active: false }, 200],
    ['deleteContractAssignment', 'DELETE', {}, 204],
  ] as const)('%s remains available when both identities have the precise permission', async (operation, method, body, expected) => {
    const permission = `billing:${operations[operation]}`;
    permissionsForUser.set('effective', new Set([permission]));
    permissionsForUser.set('service', new Set([permission]));
    serviceCall.mockImplementation(async (name) => name === 'listContractAssignments'
      ? [{ client_contract_id: id }]
      : { contract_id: id, client_contract_id: id });
    const response = await new ApiContractLineController()[operation]()(
      request(method, 'service', JSON.stringify(body)), routeContext,
    );
    expect(response.status).toBe(expected);
    expect(serviceCall).toHaveBeenCalledOnce();
  });

  it.each(Object.entries(routes))('refuses every HTTP alias in %s for a restricted key', async (path, load) => {
    const exports = await load();
    const methods = Object.keys(exports).filter((name) => /^(GET|POST|PUT|PATCH|DELETE)$/.test(name));
    expect(methods.length, path).toBeGreaterThan(0);
    for (const method of methods) {
      const handler = exports[method] as (req: NextRequest, context: typeof routeContext) => Promise<Response>;
      const req = request(method);
      const json = vi.spyOn(req, 'json');
      const text = vi.spyOn(req, 'text');
      expect((await handler(req, routeContext)).status, method).toBe(403);
      expect(json).not.toHaveBeenCalled();
      expect(text).not.toHaveBeenCalled();
    }
    expect(serviceCall).not.toHaveBeenCalled();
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

    const app = join(root, 'app/api');
    const families = /^(v1\/)(contract-lines|contracts|contract-templates|contract-line-templates|client-contract-lines|company-contract-lines)\//;
    for (const file of readdirSync(app, { recursive: true }).map(String).filter((file) => file.endsWith('/route.ts'))) {
      const route = readFileSync(join(app, file), 'utf8');
      if (!families.test(file) && !route.includes('ApiContractLineController')) continue;
      expect(route, file).toMatch(/withApiKey(?:Route)?Auth[<(]/);
      const calls = [...route.matchAll(/\bcontroller\.(\w+)\(\)/g)].map((match) => match[1]);
      expect(calls.length, file).toBeGreaterThan(0);
      for (const operation of calls) expect(operations, file).toHaveProperty(operation);
    }
  });
});
