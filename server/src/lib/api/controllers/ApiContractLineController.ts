/**
 * Contract Line API Controller V2
 * Handles HTTP requests for contract line-related operations
 */

import { NextRequest, NextResponse } from 'next/server';
import { ContractLineService, ContractLineServiceOptions } from '../services/ContractLineService';
import { 
  // Core schemas
  createContractLineSchema,
  updateContractLineSchema,
  contractLineListQuerySchema,
  createFixedPlanConfigSchema,
  updateFixedPlanConfigSchema,
  
  // Service management schemas
  addServiceToPlanSchema,
  updatePlanServiceSchema,
  
  // Contract management schemas
  createContractSchema,
  updateContractSchema,
  createContractAssignmentSchema,
  updateContractAssignmentSchema,
  contractListQuerySchema,
  contractBillingTraceQuerySchema,
  addContractLineSchema,
  updateContractAssociationSchema,
  
  // Client assignment schemas
  createClientContractLineSchema,
  updateClientContractLineSchema,
  clientContractLineListQuerySchema,
  createClientContractSchema,
  updateClientContractSchema,
  
  // Template and copying schemas
  copyContractLineSchema,
  unassignContractLineQuerySchema,
  createPlanTemplateSchema,
  createPlanFromTemplateSchema,
  usageMetricsQuerySchema,
  contractTemplateListQuerySchema,
  updateContractTemplateLineSchema,
  
  // Activation schemas
  planActivationSchema,
  clientPlanActivationSchema,
  
  // Bulk operation schemas
  bulkCreateContractLinesSchema,
  bulkUpdateContractLinesSchema,
  bulkDeleteContractLinesSchema,
  bulkAddServicesToPlanSchema,
  bulkRemoveServicesFromPlanSchema,
  bulkAssignPlansToClientSchema,
  bulkUnassignPlansFromClientSchema,
  
  // Type exports
  CreateContractLineData,
  UpdateContractLineData,
  ContractLineResponse,
  CreateFixedPlanConfigData,
  UpdateFixedPlanConfigData,
  AddServiceToPlanData,
  UpdatePlanServiceData,
  CreateContractData,
  UpdateContractData,
  AddContractLineData,
  UpdateContractAssociationData,
  CreateClientContractLineData,
  UpdateClientContractLineData,
  CreateClientContractData,
  UpdateClientContractData,
  CopyContractLineData,
  CreatePlanTemplateData,
  CreatePlanFromTemplateData,
  PlanActivationData,
  ClientPlanActivationData,
  BulkCreateContractLinesData,
  BulkUpdateContractLinesData,
  BulkDeleteContractLinesData,
  BulkAddServicesToPlanData,
  BulkRemoveServicesFromPlanData,
  BulkAssignPlansToClientData,
  BulkUnassignPlansFromClientData
} from '../schemas/contractLineSchemas';
import { uuidSchema } from '../schemas/common';
import { z } from 'zod';
import { createApiResponse, createErrorResponse, createPaginatedResponse } from '../utils/response';
import { getHateoasLinks } from '../utils/hateoas';
import { requireRequestContext } from '../utils/requestContext';
import { hasPermission } from '../../auth/rbac';
import { hasApiContextPermission } from '../middleware/apiContextPermission';
import { getConnection } from '../../db/db';
import { ForbiddenError, NotFoundError, UnauthorizedError } from '../middleware/apiMiddleware';

/** Reads a repeatable, comma-separated id list from the query string. */
function idListParam(params: URLSearchParams, name: string): string[] | null {
  const values = params
    .getAll(name)
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter(Boolean);
  return values.length > 0 ? values : null;
}

const invalidContractLineId = () =>
  createErrorResponse('Contract line id must be a UUID', 400, 'VALIDATION_ERROR');

export class ApiContractLineController {
  private contractLineService: ContractLineService;

  constructor() {
    this.contractLineService = new ContractLineService();
  }

  getPermissionRequirements(): Array<{ resource: string; action: string }> {
    return ['read', 'create', 'update', 'delete'].map((action) => ({ resource: 'billing', action }));
  }

  /**
   * Reads a bulk-operation body without letting a missing one become a 500:
   * `req.json()` throws a SyntaxError on an empty body, and plenty of clients
   * (our own agent tooling included) never send a body on DELETE. A bodyless
   * DELETE may instead carry the ids in the query string.
   */
  private async readBulkBody(
    req: NextRequest,
    expectedBody: string,
    fromQuery: (params: URLSearchParams) => Record<string, unknown> | null
  ): Promise<{ data: unknown } | { error: NextResponse }> {
    let raw = '';
    try {
      raw = await req.text();
    } catch {
      raw = '';
    }

    if (raw.trim() !== '') {
      try {
        return { data: JSON.parse(raw) };
      } catch {
        return { error: createErrorResponse('Request body must be valid JSON', 400, 'VALIDATION_ERROR') };
      }
    }

    if (req.method === 'DELETE') {
      const fromQueryString = fromQuery(new URL(req.url).searchParams);
      if (fromQueryString) {
        return { data: fromQueryString };
      }
    }

    return {
      error: createErrorResponse(
        `Request body is required: ${expectedBody}`,
        400,
        'VALIDATION_ERROR'
      )
    };
  }

  /**
   * GET /api/v2/contract-lines - List contract lines
   */
  list() {
    return async (req: NextRequest): Promise<NextResponse> => {
      const context = requireRequestContext(req);
      await this.requireBillingPermission(context, 'read');
      const query = Object.fromEntries(new URL(req.url).searchParams.entries());
      
      // Validate query parameters
      const validation = contractLineListQuerySchema.safeParse(query);
      if (!validation.success) {
        return createErrorResponse('Invalid query parameters', 400, 'VALIDATION_ERROR', validation.error.issues);
      }

      const { page, limit, sort, order, ...filters } = validation.data;

      // Extract service options
      const includeServices = query.include_services === 'true';
      const includeUsage = query.include_usage === 'true';
      const includeClients = query.include_clients === 'true';

      const serviceOptions: ContractLineServiceOptions = {
        includeServices,
        includeUsage,
        includeClients
      };

      const listOptions = { 
        page: page || 1, 
        limit: limit || 25, 
        sort: sort || 'contract_line_name', 
        order: (order || 'asc') as 'asc' | 'desc',
        filters
      };
      
      const result = await this.contractLineService.listWithOptions(listOptions, context, serviceOptions);
      
      // Add HATEOAS links to each plan
      const plansWithLinks = result.data.map(plan => ({
        ...plan,
        _links: getHateoasLinks('contract-line', plan.contract_line_id!)
      }));

      return createPaginatedResponse(plansWithLinks, {
        page: listOptions.page,
        limit: listOptions.limit,
        total: result.total
      });
    };
  }

  /**
   * GET /api/v2/contract-lines/{id} - Get contract line details
   */
  getById() {
    return async (req: NextRequest, context: { params: Promise<{ id: string }> }): Promise<NextResponse> => {
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'read');
      const params = await context.params;
      const url = new URL(req.url);
      
      // Parse service options from query parameters
      const serviceOptions: ContractLineServiceOptions = {
        includeServices: url.searchParams.get('include_services') === 'true',
        includeUsage: url.searchParams.get('include_usage') === 'true',
        includeClients: url.searchParams.get('include_clients') === 'true'
      };
      
      const plan = await this.contractLineService.getByIdWithOptions(params.id, requestContext, serviceOptions);
      
      if (!plan) {
        return createErrorResponse('Contract Line not found', 404);
      }

      return createApiResponse({
        ...plan,
        _links: getHateoasLinks('contract-line', plan.contract_line_id!)
      });
    };
  }

  /**
   * POST /api/v2/contract-lines - Create new contract line
   */
  create() {
    return async (req: NextRequest): Promise<NextResponse> => {
      const context = requireRequestContext(req);
      await this.requireBillingPermission(context, 'create');
      const data = await req.json();
      
      // Validate request body
      const validation = createContractLineSchema.safeParse(data);
      if (!validation.success) {
        return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
      }

      const plan = await this.contractLineService.create(validation.data, context);
      
      return createApiResponse({
        ...plan,
        _links: getHateoasLinks('contract-line', plan.contract_line_id!)
      }, 201);
    };
  }

  /**
   * PUT /api/v2/contract-lines/{id} - Update contract line
   */
  update() {
    return async (req: NextRequest, context: { params: Promise<{ id: string }> }): Promise<NextResponse> => {
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'update');
      const params = await context.params;
      const data = await req.json();
      
      // Validate request body
      const validation = updateContractLineSchema.safeParse(data);
      if (!validation.success) {
        return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
      }

      const plan = await this.contractLineService.update(params.id, validation.data, requestContext);
      
      return createApiResponse({
        ...plan,
        _links: getHateoasLinks('contract-line', plan.contract_line_id!)
      });
    };
  }

  /**
   * DELETE /api/v2/contract-lines/{id} - Delete contract line
   */
  delete() {
    return async (req: NextRequest, context: { params: Promise<{ id: string }> }): Promise<NextResponse> => {
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'delete');
      const params = await context.params;
      
      await this.contractLineService.delete(params.id, requestContext);
      
      return new NextResponse(null, { status: 204 });
    };
  }

  /**
   * GET /api/v2/contract-lines/{id}/services - Get plan services
   */
  getPlanServices() {
    return async (req: NextRequest, context: { params: Promise<{ id: string }> }): Promise<NextResponse> => {
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'read');
      const params = await context.params;
      
      const services = await this.contractLineService.getPlanServices(params.id, requestContext);
      
      return createApiResponse(services);
    };
  }

  /**
   * POST /api/v2/contract-lines/{id}/services - Add service to plan
   */
  addServiceToPlan() {
    return async (req: NextRequest, context: { params: Promise<{ id: string }> }): Promise<NextResponse> => {
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'update');
      const params = await context.params;
      const data = await req.json();
      
      // Validate request body
      const validation = addServiceToPlanSchema.safeParse(data);
      if (!validation.success) {
        return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
      }

      const serviceConfig = await this.contractLineService.addServiceToPlan(params.id, validation.data, requestContext);
      
      return createApiResponse(serviceConfig, 201);
    };
  }

  /**
   * PUT /api/v2/contract-lines/{contractLineId}/services/{serviceId} - Update service in plan
   */
  updatePlanService() {
    return async (req: NextRequest, context: { params: Promise<{ contractLineId: string; serviceId: string }> }): Promise<NextResponse> => {
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'update');
      const params = await context.params;
      const data = await req.json();
      
      // Validate request body
      const validation = updatePlanServiceSchema.safeParse(data);
      if (!validation.success) {
        return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
      }

      const serviceConfig = await this.contractLineService.updatePlanService(params.contractLineId, params.serviceId, validation.data, requestContext);
      
      return createApiResponse(serviceConfig);
    };
  }

  /**
   * DELETE /api/v2/contract-lines/{contractLineId}/services/{serviceId} - Remove service from plan
   */
  removeServiceFromPlan() {
    return async (req: NextRequest, context: { params: Promise<{ contractLineId: string; serviceId: string }> }): Promise<NextResponse> => {
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'update');
      const params = await context.params;
      
      await this.contractLineService.removeServiceFromPlan(params.contractLineId, params.serviceId, requestContext);
      
      return new NextResponse(null, { status: 204 });
    };
  }

  /**
   * GET /api/v2/contract-lines/{id}/fixed-config - Get fixed plan configuration
   */
  getFixedPlanConfig() {
    return async (req: NextRequest, context: { params: Promise<{ id: string }> }): Promise<NextResponse> => {
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'read');
      const params = await context.params;
      
      const config = await this.contractLineService.getFixedPlanConfig(params.id, requestContext);
      
      if (!config) {
        return createErrorResponse('Fixed plan configuration not found', 404);
      }

      return createApiResponse(config);
    };
  }

  /**
   * PUT /api/v2/contract-lines/{id}/fixed-config - Update fixed plan configuration
   */
  upsertFixedPlanConfig() {
    return async (req: NextRequest, context: { params: Promise<{ id: string }> }): Promise<NextResponse> => {
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'update');
      const params = await context.params;
      const data = await req.json();
      
      // Validate request body
      const validation = createFixedPlanConfigSchema.safeParse(data);
      if (!validation.success) {
        return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
      }

      const config = await this.contractLineService.upsertFixedPlanConfig(params.id, validation.data, requestContext);
      
      return createApiResponse(config);
    };
  }

  /**
   * GET /api/v2/contract-lines/{contractLineId}/services/{serviceId}/config - Get combined configuration
   */
  getCombinedFixedPlanConfig() {
    return async (req: NextRequest, context: { params: Promise<{ contractLineId: string; serviceId: string }> }): Promise<NextResponse> => {
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'read');
      const params = await context.params;
      
      const config = await this.contractLineService.getCombinedFixedPlanConfig(params.contractLineId, params.serviceId, requestContext);
      
      return createApiResponse(config);
    };
  }

  /**
   * PUT /api/v2/contract-lines/{id}/activation - Activate/deactivate plan
   */
  setPlanActivation() {
    return async (req: NextRequest, context: { params: Promise<{ id: string }> }): Promise<NextResponse> => {
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'update');
      const params = await context.params;
      const data = await req.json();
      
      // Validate request body
      const validation = planActivationSchema.safeParse(data);
      if (!validation.success) {
        return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
      }

      const plan = await this.contractLineService.setPlanActivation(params.id, validation.data, requestContext);
      
      return createApiResponse(plan);
    };
  }

  /**
   * POST /api/v2/contract-lines/{id}/copy - Copy existing plan
   */
  copyPlan() {
    return async (req: NextRequest, context: { params: Promise<{ id: string }> }): Promise<NextResponse> => {
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'create');
      const params = await context.params;
      const data = await req.json();
      
      // Validate request body
      const validation = copyContractLineSchema.safeParse(data);
      if (!validation.success) {
        return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
      }

      const newPlan = await this.contractLineService.copyPlan(validation.data, requestContext);
      
      return createApiResponse({
        ...newPlan,
        _links: getHateoasLinks('contract-line', newPlan.contract_line_id!)
      }, 201);
    };
  }

  /**
   * GET /api/v2/contract-lines/{id}/analytics - Get plan analytics
   */
  getPlanAnalytics() {
    return async (req: NextRequest, context: { params: Promise<{ id: string }> }): Promise<NextResponse> => {
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'read');
      const params = await context.params;
      
      const analytics = await this.contractLineService.getPlanAnalytics(params.id, requestContext);
      
      return createApiResponse(analytics);
    };
  }

  /**
   * GET /api/v2/contract-lines/{id}/usage-metrics - Get usage metrics
   */
  getUsageMetrics() {
    return async (req: NextRequest, context: { params: Promise<{ id: string }> }): Promise<NextResponse> => {
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'read');
      const params = await context.params;
      if (!uuidSchema.safeParse(params.id).success) return invalidContractLineId();

      const query = Object.fromEntries(new URL(req.url).searchParams.entries());
      const validation = usageMetricsQuerySchema.safeParse(query);
      if (!validation.success) {
        return createErrorResponse('Invalid query parameters', 400, 'VALIDATION_ERROR', validation.error.issues);
      }

      const { start, end } = validation.data;
      const metrics = await this.contractLineService.getUsageMetrics(params.id, start, end, requestContext);
      
      return createApiResponse(metrics);
    };
  }

  /**
   * GET /api/v2/contracts - List client-owned contract headers
   */
  listContracts() {
    return async (req: NextRequest): Promise<NextResponse> => {
      const context = requireRequestContext(req);
      await this.requireBillingPermission(context, 'read');
      const query = Object.fromEntries(new URL(req.url).searchParams.entries());
      
      // Validate query parameters
      const validation = contractListQuerySchema.safeParse(query);
      if (!validation.success) {
        return createErrorResponse('Invalid query parameters', 400, 'VALIDATION_ERROR', validation.error.issues);
      }

      const { page, limit, sort, order, ...filters } = validation.data;
      const listOptions = { 
        page: page || 1, 
        limit: limit || 25, 
        sort, 
        order: order as 'asc' | 'desc' | undefined,
        filters
      };
      const result = await this.contractLineService.listContracts(listOptions, context);
      
      return createPaginatedResponse(result.data, {
        page: listOptions.page,
        limit: listOptions.limit,
        total: result.total
      });
    };
  }

  /**
   * POST /api/v2/contracts - Create a client-owned contract header
   */
  createContract() {
    return async (req: NextRequest): Promise<NextResponse> => {
      const data = await req.json();
      const context = requireRequestContext(req);
      await this.requireBillingPermission(context, 'create');
      
      // Validate request body
      const validation = createContractSchema.safeParse(data);
      if (!validation.success) {
        return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
      }

      const contract = await this.contractLineService.createContract(validation.data, context);
      
      return createApiResponse(contract, 201);
    };
  }

  /**
   * POST /api/v2/contracts/{contractId}/contract-lines - Add contract line
   */
  addContractLine() {
    return async (req: NextRequest, context: { params: Promise<{ contractId: string }> }): Promise<NextResponse> => {
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'create');
      const params = await context.params;
      const data = await req.json();
      
      // Validate request body
      const validation = addContractLineSchema.safeParse(data);
      if (!validation.success) {
        return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
      }

      const contractLineMapping = await this.contractLineService.addContractLine(
        params.contractId,
        validation.data.contract_line_id,
        validation.data.custom_rate,
        requestContext,
        validation.data.divergent_frequency_resolution,
        validation.data.billing_profile_id
      );
      
      return createApiResponse(contractLineMapping, 201);
    };
  }

  /**
   * DELETE /api/v2/contracts/{contractId}/contract-lines/{contractLineId} - Remove contract line
   */
  removeContractLine() {
    return async (req: NextRequest, context: { params: Promise<{ contractId: string; contractLineId: string }> }): Promise<NextResponse> => {
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'delete');
      const params = await context.params;
      
      await this.contractLineService.removeContractLine(params.contractId, params.contractLineId, requestContext);
      
      return new NextResponse(null, { status: 204 });
    };
  }

  /**
   * Every handler enforces the same `billing` permission as the UI contract actions.
   */
  private async requireBillingPermission(
    context: ReturnType<typeof requireRequestContext>,
    action: 'read' | 'create' | 'update' | 'delete'
  ): Promise<void> {
    if (!context.user) {
      throw new UnauthorizedError('User context required');
    }
    const knex = await getConnection(context.tenant);
    if (!(await hasApiContextPermission(context, 'billing', action, knex))) {
      throw new ForbiddenError(`Permission denied: Cannot ${action} billing`);
    }
  }

  /**
   * GET /api/v1/contract-templates
   */
  listContractTemplates() {
    return async (req: NextRequest): Promise<NextResponse> => {
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'read');

      const query = Object.fromEntries(new URL(req.url).searchParams.entries());
      const validation = contractTemplateListQuerySchema.safeParse(query);
      if (!validation.success) {
        return createErrorResponse('Invalid query parameters', 400, 'VALIDATION_ERROR', validation.error.issues);
      }

      const result = await this.contractLineService.listContractTemplates(validation.data, requestContext);
      return createPaginatedResponse(result.data, {
        page: validation.data.page,
        limit: validation.data.limit,
        total: result.total,
      });
    };
  }

  /**
   * GET /api/v1/contract-templates/{templateId}
   */
  getContractTemplate() {
    return async (
      req: NextRequest,
      context: { params: Promise<{ templateId: string }> },
    ): Promise<NextResponse> => {
      const params = await context.params;
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'read');

      const template = await this.contractLineService.getContractTemplate(params.templateId, requestContext);
      return createApiResponse(template);
    };
  }

  /**
   * GET /api/v1/contract-templates/{templateId}/lines/{templateLineId}
   */
  getContractTemplateLine() {
    return async (
      req: NextRequest,
      context: { params: Promise<{ templateId: string; templateLineId: string }> },
    ): Promise<NextResponse> => {
      const params = await context.params;
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'read');

      const line = await this.contractLineService.getContractTemplateLine(
        params.templateId,
        params.templateLineId,
        requestContext,
      );
      return createApiResponse(line);
    };
  }

  /**
   * PUT|PATCH /api/v1/contract-templates/{templateId}/lines/{templateLineId}
   */
  updateContractTemplateLine() {
    return async (
      req: NextRequest,
      context: { params: Promise<{ templateId: string; templateLineId: string }> },
    ): Promise<NextResponse> => {
      const params = await context.params;
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'update');

      const validation = updateContractTemplateLineSchema.safeParse(await req.json());
      if (!validation.success) {
        return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
      }

      const line = await this.contractLineService.updateContractTemplateLine(
        params.templateId,
        params.templateLineId,
        validation.data,
        requestContext,
      );
      return createApiResponse(line);
    };
  }

  /**
   * GET /api/v1/contracts/{contractId}
   */
  getContract() {
    return async (req: NextRequest, context: { params: Promise<{ contractId: string }> }): Promise<NextResponse> => {
      const params = await context.params;
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'read');
      const contract = await this.contractLineService.getContract(params.contractId, requestContext);
      return createApiResponse(contract);
    };
  }

  /**
   * GET /api/v1/contracts/{contractId}/billing-trace
   */
  getContractBillingTrace() {
    return async (req: NextRequest, context: { params: Promise<{ contractId: string }> }): Promise<NextResponse> => {
      const params = await context.params;
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'read');
      const validation = contractBillingTraceQuerySchema.safeParse(Object.fromEntries(new URL(req.url).searchParams));
      if (!validation.success) {
        return createErrorResponse('Invalid query parameters', 400, 'VALIDATION_ERROR', validation.error.issues);
      }
      return createApiResponse(await this.contractLineService.getContractBillingTrace(params.contractId, validation.data, requestContext));
    };
  }

  /**
   * PUT|PATCH /api/v1/contracts/{contractId}
   */
  updateContract() {
    return async (req: NextRequest, context: { params: Promise<{ contractId: string }> }): Promise<NextResponse> => {
      const params = await context.params;
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'update');
      const validation = updateContractSchema.safeParse(await req.json());
      if (!validation.success) {
        return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
      }
      const contract = await this.contractLineService.updateContract(params.contractId, validation.data, requestContext);
      return createApiResponse(contract);
    };
  }

  /**
   * DELETE /api/v1/contracts/{contractId}
   */
  deleteContract() {
    return async (req: NextRequest, context: { params: Promise<{ contractId: string }> }): Promise<NextResponse> => {
      const params = await context.params;
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'delete');
      await this.contractLineService.deleteContract(params.contractId, requestContext);
      return new NextResponse(null, { status: 204 });
    };
  }

  /**
   * GET /api/v1/contracts/{contractId}/assignments
   */
  listContractAssignments() {
    return async (req: NextRequest, context: { params: Promise<{ contractId: string }> }): Promise<NextResponse> => {
      const params = await context.params;
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'read');
      const assignments = await this.contractLineService.listContractAssignments(params.contractId, requestContext);
      return createApiResponse(assignments);
    };
  }

  /**
   * POST /api/v1/contracts/{contractId}/assignments
   */
  createContractAssignment() {
    return async (req: NextRequest, context: { params: Promise<{ contractId: string }> }): Promise<NextResponse> => {
      const params = await context.params;
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'create');
      const validation = createContractAssignmentSchema.safeParse(await req.json());
      if (!validation.success) {
        return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
      }
      const assignment = await this.contractLineService.createContractAssignment(
        params.contractId,
        validation.data,
        requestContext
      );
      return createApiResponse(assignment, 201);
    };
  }

  /**
   * GET /api/v1/contracts/{contractId}/assignments/{clientContractId}
   */
  getContractAssignment() {
    return async (
      req: NextRequest,
      context: { params: Promise<{ contractId: string; clientContractId: string }> }
    ): Promise<NextResponse> => {
      const params = await context.params;
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'read');
      const assignments = await this.contractLineService.listContractAssignments(params.contractId, requestContext);
      const assignment = assignments.find((a) => a.client_contract_id === params.clientContractId);
      if (!assignment) {
        throw new NotFoundError('Client contract assignment not found');
      }
      return createApiResponse(assignment);
    };
  }

  /**
   * PUT|PATCH /api/v1/contracts/{contractId}/assignments/{clientContractId}
   */
  updateContractAssignment() {
    return async (
      req: NextRequest,
      context: { params: Promise<{ contractId: string; clientContractId: string }> }
    ): Promise<NextResponse> => {
      const params = await context.params;
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'update');
      const validation = updateContractAssignmentSchema.safeParse(await req.json());
      if (!validation.success) {
        return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
      }
      const assignment = await this.contractLineService.updateContractAssignment(
        params.contractId,
        params.clientContractId,
        validation.data,
        requestContext
      );
      return createApiResponse(assignment);
    };
  }

  /**
   * DELETE /api/v1/contracts/{contractId}/assignments/{clientContractId}
   */
  deleteContractAssignment() {
    return async (
      req: NextRequest,
      context: { params: Promise<{ contractId: string; clientContractId: string }> }
    ): Promise<NextResponse> => {
      const params = await context.params;
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'delete');
      await this.contractLineService.deleteContractAssignment(params.contractId, params.clientContractId, requestContext);
      return new NextResponse(null, { status: 204 });
    };
  }

  /**
   * GET /api/v2/client-contract-lines - List client contract line assignments
   */
  listClientContractLines() {
    return async (req: NextRequest): Promise<NextResponse> => {
      const context = requireRequestContext(req);
      await this.requireBillingPermission(context, 'read');
      const query = Object.fromEntries(new URL(req.url).searchParams.entries());
      
      // Validate query parameters
      const validation = clientContractLineListQuerySchema.safeParse(query);
      if (!validation.success) {
        return createErrorResponse('Invalid query parameters', 400, 'VALIDATION_ERROR', validation.error.issues);
      }

      const { page, limit, sort, order, ...filters } = validation.data;
      const listOptions = { 
        page: page || 1, 
        limit: limit || 25, 
        sort, 
        order: order as 'asc' | 'desc' | undefined,
        filters
      };
      
      const result = await this.contractLineService.listClientContractLines(listOptions, context);

      return createPaginatedResponse(result.data, {
        page: listOptions.page,
        limit: listOptions.limit,
        total: result.total
      });
    };
  }

  /**
   * POST /api/v2/client-contract-lines - Assign plan to client
   */
  assignPlanToClient() {
    return async (req: NextRequest): Promise<NextResponse> => {
      const context = requireRequestContext(req);
      await this.requireBillingPermission(context, 'create');
      const data = await req.json();
      
      // Validate request body
      const validation = createClientContractLineSchema.safeParse(data);
      if (!validation.success) {
        return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
      }

      const assignment = await this.contractLineService.assignPlanToClient(validation.data, context);
      
      return createApiResponse(assignment, 201);
    };
  }

  /**
   * DELETE /api/v2/client-contract-lines/{id} - Unassign plan from client
   */
  unassignPlanFromClient() {
    return async (req: NextRequest, context: { params: Promise<{ id: string }> }): Promise<NextResponse> => {
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'delete');
      const params = await context.params;
      if (!uuidSchema.safeParse(params.id).success) return invalidContractLineId();
      const query = unassignContractLineQuerySchema.safeParse(Object.fromEntries(new URL(req.url).searchParams));
      if (!query.success) {
        return createErrorResponse('Invalid query parameters', 400, 'VALIDATION_ERROR', query.error.issues);
      }

      await this.contractLineService.unassignPlanFromClient(params.id, requestContext, {
        discardUnbilledPeriods: query.data.discard_unbilled_periods,
      });
      
      return new NextResponse(null, { status: 204 });
    };
  }

  /**
   * POST /api/v2/plan-templates - Create plan template
   */
  createTemplate() {
    return async (req: NextRequest): Promise<NextResponse> => {
      const context = requireRequestContext(req);
      await this.requireBillingPermission(context, 'create');
      const data = await req.json();
      
      // Validate request body
      const validation = createPlanTemplateSchema.safeParse(data);
      if (!validation.success) {
        return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
      }

      const template = await this.contractLineService.createTemplate(validation.data, context);
      
      return createApiResponse(template, 201);
    };
  }

  /**
   * POST /api/v2/plan-templates/{id}/create-plan - Create plan from template
   */
  createFromTemplate() {
    return async (req: NextRequest): Promise<NextResponse> => {
      const requestContext = requireRequestContext(req);
      await this.requireBillingPermission(requestContext, 'create');
      // The template id comes from the {id} path param (set by the route auth
      // wrapper) and takes precedence over any template_id in the body.
      const templateId = (req as any).params?.id as string | undefined;
      const data = await req.json();

      const validation = createPlanFromTemplateSchema.safeParse({
        ...data,
        template_id: templateId ?? data?.template_id
      });
      if (!validation.success) {
        return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
      }
      const { template_id } = validation.data;
      if (!template_id) {
        return createErrorResponse('Template id is required in the path', 400, 'VALIDATION_ERROR');
      }

      const plan = await this.contractLineService.createFromTemplate({ ...validation.data, template_id }, requestContext);

      return createApiResponse({
        ...plan,
        _links: getHateoasLinks('contract-line', plan.contract_line_id!)
      }, 201);
    };
  }

  /**
   * GET /api/v2/billing-analytics/overview - Get billing overview analytics
   */
  getBillingOverviewAnalytics() {
    return async (req: NextRequest): Promise<NextResponse> => {
      const context = requireRequestContext(req);
      await this.requireBillingPermission(context, 'read');
      
      const analytics = await this.contractLineService.getBillingOverviewAnalytics(context);
      
      return createApiResponse(analytics);
    };
  }

  /**
   * POST /api/v2/contract-lines/bulk/create - Bulk create plans
   */
  bulkCreatePlans() {
    return async (req: NextRequest): Promise<NextResponse> => {
      const context = requireRequestContext(req);
      await this.requireBillingPermission(context, 'create');
      const data = await req.json();
      
      // Validate request body
      const validation = bulkCreateContractLinesSchema.safeParse(data);
      if (!validation.success) {
        return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
      }

      const plans = await this.contractLineService.bulkCreateContractLines(validation.data, context);
      
      return createApiResponse(plans, 201, { count: plans.length });
    };
  }

  /**
   * PUT /api/v2/contract-lines/bulk/update - Bulk update plans
   */
  bulkUpdatePlans() {
    return async (req: NextRequest): Promise<NextResponse> => {
      const context = requireRequestContext(req);
      await this.requireBillingPermission(context, 'update');
      const data = await req.json();
      
      // Validate request body
      const validation = bulkUpdateContractLinesSchema.safeParse(data);
      if (!validation.success) {
        return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
      }

      const plans = await this.contractLineService.bulkUpdateContractLines(validation.data, context);
      
      return createApiResponse(plans, 200, { count: plans.length });
    };
  }

  /**
   * DELETE|POST /api/v2/contract-lines/bulk/delete - Bulk delete plans
   */
  bulkDeletePlans() {
    return async (req: NextRequest): Promise<NextResponse> => {
      const context = requireRequestContext(req);
      await this.requireBillingPermission(context, 'delete');
      const body = await this.readBulkBody(
        req,
        '{ "contract_line_ids": ["<uuid>", ...] } (a DELETE may instead pass ?contract_line_ids=<uuid>,<uuid>)',
        (params) => {
          const ids = idListParam(params, 'contract_line_ids') ?? idListParam(params, 'contract_line_id');
          return ids ? { contract_line_ids: ids } : null;
        }
      );
      if ('error' in body) {
        return body.error;
      }

      // Validate request body
      const validation = bulkDeleteContractLinesSchema.safeParse(body.data);
      if (!validation.success) {
        return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
      }

      await this.contractLineService.bulkDeleteContractLines(validation.data, context);
      
      return createApiResponse(null, 200, {
        message: 'Plans deleted successfully',
        count: validation.data.contract_line_ids.length
      });
    };
  }

  /**
   * POST /api/v2/contract-lines/bulk/add-services - Bulk add services to plan
   */
  bulkAddServicesToPlan() {
    return async (req: NextRequest): Promise<NextResponse> => {
      const context = requireRequestContext(req);
      await this.requireBillingPermission(context, 'update');
      const data = await req.json();
      
      // Validate request body
      const validation = bulkAddServicesToPlanSchema.safeParse(data);
      if (!validation.success) {
        return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
      }

      const results: { success: boolean; service_id: string; config?: any; error?: string }[] = [];
      for (const serviceData of validation.data.services) {
        try {
          const serviceConfig = await this.contractLineService.addServiceToPlan(validation.data.contract_line_id, serviceData, context);
          results.push({ success: true, service_id: serviceData.service_id, config: serviceConfig });
        } catch (error: any) {
          results.push({ success: false, service_id: serviceData.service_id, error: error.message });
        }
      }
      
      return createApiResponse(results, 200, { total: results.length });
    };
  }

  /**
   * DELETE|POST /api/v2/contract-lines/bulk/remove-services - Bulk remove services from plan
   */
  bulkRemoveServicesFromPlan() {
    return async (req: NextRequest): Promise<NextResponse> => {
      const context = requireRequestContext(req);
      await this.requireBillingPermission(context, 'update');
      const body = await this.readBulkBody(
        req,
        '{ "contract_line_id": "<uuid>", "service_ids": ["<uuid>", ...] } (a DELETE may instead pass ?contract_line_id=<uuid>&service_ids=<uuid>,<uuid>)',
        (params) => {
          const contractLineId = params.get('contract_line_id')?.trim();
          const serviceIds = idListParam(params, 'service_ids') ?? idListParam(params, 'service_id');
          return contractLineId && serviceIds
            ? { contract_line_id: contractLineId, service_ids: serviceIds }
            : null;
        }
      );
      if ('error' in body) {
        return body.error;
      }

      // Validate request body
      const validation = bulkRemoveServicesFromPlanSchema.safeParse(body.data);
      if (!validation.success) {
        return createErrorResponse('Invalid request data', 400, 'VALIDATION_ERROR', validation.error.issues);
      }

      const results: { success: boolean; service_id: string; error?: string }[] = [];
      for (const serviceId of validation.data.service_ids) {
        try {
          await this.contractLineService.removeServiceFromPlan(validation.data.contract_line_id, serviceId, context);
          results.push({ success: true, service_id: serviceId });
        } catch (error: any) {
          results.push({ success: false, service_id: serviceId, error: error.message });
        }
      }
      
      return createApiResponse(results, 200, { total: results.length });
    };
  }

  // ---------------------------------------------------------------------------
  // Legacy compatibility aliases (v1 route naming)
  // ---------------------------------------------------------------------------

  assignContractLineToClient() {
    return this.assignPlanToClient();
  }

  unassignContractLineFromClient() {
    return this.unassignPlanFromClient();
  }

  setContractLineActivation() {
    return this.setPlanActivation();
  }

  getContractLineAnalytics() {
    return this.getPlanAnalytics();
  }

  copyContractLine() {
    return this.copyPlan();
  }

  getFixedContractLineConfig() {
    return this.getFixedPlanConfig();
  }

  upsertFixedContractLineConfig() {
    return this.upsertFixedPlanConfig();
  }

  getContractLineServices() {
    return this.getPlanServices();
  }

  addServiceToContractLine() {
    return this.addServiceToPlan();
  }

  updateContractLineService() {
    return this.updatePlanService();
  }

  removeServiceFromContractLine() {
    return this.removeServiceFromPlan();
  }

  bulkAddServicesToContractLine() {
    return this.bulkAddServicesToPlan();
  }

  bulkRemoveServicesFromContractLine() {
    return this.bulkRemoveServicesFromPlan();
  }

  bulkCreateContractLines() {
    return this.bulkCreatePlans();
  }

  bulkUpdateContractLines() {
    return this.bulkUpdatePlans();
  }

  bulkDeleteContractLines() {
    return this.bulkDeletePlans();
  }
}
