import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { v4 as uuidv4 } from 'uuid';

import { BaseService, runWithTenant } from '@alga-psa/db';
import { TestContext } from '../../../../test-utils/testContext';

vi.mock('@/lib/api/middleware/withApiKeyRouteAuth', async () => {
  const { handleApiError } = await import('@/lib/api/middleware/apiMiddleware');
  return {
    withApiKeyRouteAuth: (handler: (req: any, ctx: any) => Promise<Response>) =>
      async (req: any, ctx: any) => {
        try {
          return await handler(req, ctx);
        } catch (error) {
          return handleApiError(error);
        }
      },
  };
});

vi.mock('@/lib/api/middleware/apiContextPermission', () => ({
  hasApiContextPermission: vi.fn(async () => true),
}));

vi.mock('../../../lib/eventBus/publishers', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    publishEvent: vi.fn().mockResolvedValue(undefined),
    publishWorkflowEvent: vi.fn().mockResolvedValue(undefined),
    publishUnregisteredEventType: vi.fn().mockResolvedValue(undefined),
  };
});

const dbState = vi.hoisted(() => ({
  db: null as any,
  tenantId: '' as string,
}));

vi.mock('../../../lib/db/db', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getConnection: vi.fn(async () => dbState.db),
  };
});

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    withTransaction: vi.fn(async (knexOrTrx: any, cb: (trx: any) => Promise<unknown>) => {
      if (typeof knexOrTrx?.isTransaction === 'boolean' && knexOrTrx.isTransaction) {
        return cb(knexOrTrx);
      }
      return knexOrTrx.transaction((trx: any) => cb(trx));
    }),
  };
});

import { fetchDetailedContractLines } from '@alga-psa/billing/repositories/contractLineRepository';
import { updateContractLineInTransaction } from '@alga-psa/billing/lib/billing/contractLineUpdate';
import { GET as listContractTemplates } from '@/app/api/v1/contract-templates/route';
import { GET as getContractTemplate } from '@/app/api/v1/contract-templates/[templateId]/route';
import {
  GET as getContractTemplateLine,
  PUT as putContractTemplateLine,
  PATCH as patchContractTemplateLine,
} from '@/app/api/v1/contract-templates/[templateId]/lines/[templateLineId]/route';
import { GET as listContractLines } from '@/app/api/v1/contract-lines/route';
import {
  GET as getContractLine,
  PUT as putContractLine,
  DELETE as deleteContractLine,
} from '@/app/api/v1/contract-lines/[id]/route';
import {
  GET as getFixedConfig,
  PUT as putFixedConfig,
} from '@/app/api/v1/contract-lines/[id]/fixed-config/route';
import { POST as attachContractLine } from '@/app/api/v1/contracts/[contractId]/contract-lines/route';

const { beforeAll: setupContext, beforeEach: resetContext, afterEach: rollbackContext, afterAll: cleanupContext } =
  TestContext.createHelpers();

describe('Contract template lines REST API, editor parity, and live contract-line isolation (real Postgres)', () => {
  let context: TestContext;
  let getKnexSpy: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    context = await setupContext({ runSeeds: false });
    getKnexSpy = vi
      .spyOn(BaseService.prototype as any, 'getKnex')
      .mockImplementation(async () => ({ knex: dbState.db, tenant: dbState.tenantId }));
  }, 120000);

  beforeEach(async () => {
    context = await resetContext();
    dbState.db = context.db;
    dbState.tenantId = context.tenantId;
  }, 30000);

  afterEach(async () => {
    await rollbackContext();
  }, 30000);

  afterAll(async () => {
    getKnexSpy?.mockRestore();
    await cleanupContext();
  }, 120000);

  function makeReq(url: string, method: string, body?: unknown) {
    const req = new NextRequest(url, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    (req as any).context = {
      tenant: context.tenantId,
      userId: context.userId,
      user: { user_id: context.userId, user_type: 'internal' },
    };
    return req as any;
  }

  async function seedTemplateWithShadowLine() {
    const templateId = uuidv4();
    const templateLineId = uuidv4();

    await context.db('contract_templates').insert({
      tenant: context.tenantId,
      template_id: templateId,
      template_name: 'Managed IT Standard',
      template_description: 'Standard monthly MSP bundle',
      default_billing_frequency: 'monthly',
      template_status: 'published',
      currency_code: 'EUR',
    });

    await context.db('contract_template_lines').insert({
      tenant: context.tenantId,
      template_line_id: templateLineId,
      template_id: templateId,
      template_line_name: 'Managed Endpoints Fixed',
      billing_frequency: 'monthly',
      line_type: 'Fixed',
      display_order: 0,
      custom_rate: 10000,
      billing_timing: 'arrears',
      cadence_owner: 'client',
      is_active: true,
    });

    await context.db('contract_template_line_fixed_config').insert({
      tenant: context.tenantId,
      template_line_id: templateLineId,
      base_rate: 10000,
      enable_proration: false,
      billing_cycle_alignment: 'start',
    });

    // Legacy twin shadow row created by ContractWizard template authoring
    await context.db('contract_lines').insert({
      tenant: context.tenantId,
      contract_line_id: templateLineId,
      contract_line_name: 'Managed Endpoints Fixed',
      billing_frequency: 'monthly',
      contract_line_type: 'Fixed',
      is_template: true,
      custom_rate: 10000,
      enable_proration: false,
      billing_cycle_alignment: 'start',
      billing_timing: 'arrears',
      cadence_owner: 'client',
      is_active: true,
    });

    return { templateId, templateLineId };
  }

  it('reads and updates canonical template lines via /api/v1/contract-templates* in sync with getDetailedContractLines and the editor write path', async () => {
    const { templateId, templateLineId } = await seedTemplateWithShadowLine();

    // List templates
    const listRes = await listContractTemplates(makeReq('http://localhost/api/v1/contract-templates', 'GET'));
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.data.map((t: any) => t.template_id)).toContain(templateId);

    // Get template with lines
    const detailRes = await getContractTemplate(
      makeReq(`http://localhost/api/v1/contract-templates/${templateId}`, 'GET'),
      { params: Promise.resolve({ templateId }) } as any,
    );
    expect(detailRes.status).toBe(200);
    const detailBody = await detailRes.json();
    expect(detailBody.data.template_id).toBe(templateId);
    expect(detailBody.data.lines).toHaveLength(1);
    expect(detailBody.data.lines[0]).toMatchObject({
      template_line_id: templateLineId,
      enable_proration: false,
      billing_timing: 'arrears',
      base_rate: 10000,
      custom_rate: 10000,
    });

    // PUT canonical template line
    const putRes = await putContractTemplateLine(
      makeReq(
        `http://localhost/api/v1/contract-templates/${templateId}/lines/${templateLineId}`,
        'PUT',
        {
          enable_proration: true,
          billing_timing: 'advance',
          custom_rate: 12500,
          invoice_line_description: 'Managed IT Monthly Retainer',
          invoice_line_subtitle: 'Includes 24/7 monitoring',
        },
      ),
      { params: Promise.resolve({ templateId, templateLineId }) } as any,
    );
    expect(putRes.status).toBe(200);
    const putBody = await putRes.json();
    expect(putBody.data).toMatchObject({
      template_line_id: templateLineId,
      enable_proration: true,
      billing_cycle_alignment: 'prorated',
      billing_timing: 'advance',
      custom_rate: 12500,
      base_rate: 12500,
      invoice_line_description: 'Managed IT Monthly Retainer',
      invoice_line_subtitle: 'Includes 24/7 monitoring',
    });

    // GET single template line agrees
    const getLineRes = await getContractTemplateLine(
      makeReq(`http://localhost/api/v1/contract-templates/${templateId}/lines/${templateLineId}`, 'GET'),
      { params: Promise.resolve({ templateId, templateLineId }) } as any,
    );
    expect(getLineRes.status).toBe(200);
    const getLineBody = await getLineRes.json();
    expect(getLineBody.data).toMatchObject({
      enable_proration: true,
      billing_timing: 'advance',
      base_rate: 12500,
      custom_rate: 12500,
      invoice_line_description: 'Managed IT Monthly Retainer',
      invoice_line_subtitle: 'Includes 24/7 monitoring',
    });

    // Template editor reader (fetchDetailedContractLines) agrees identically
    const detailedLines = await fetchDetailedContractLines(context.db, context.tenantId, templateId);
    expect(detailedLines).toHaveLength(1);
    expect(detailedLines[0]).toMatchObject({
      contract_line_id: templateLineId,
      enable_proration: true,
      billing_cycle_alignment: 'prorated',
      billing_timing: 'advance',
      rate: 12500,
      invoice_line_description: 'Managed IT Monthly Retainer',
      invoice_line_subtitle: 'Includes 24/7 monitoring',
    });

    // Shadow contract_lines row was NOT mutated
    const shadowRow = await context.db('contract_lines')
      .where({ tenant: context.tenantId, contract_line_id: templateLineId })
      .first();
    expect(shadowRow.enable_proration).toBe(false);
    expect(Number(shadowRow.custom_rate)).toBe(10000);

    // Editor write path (updateContractLineInTransaction) writes to the same canonical tables
    const editorOutcome = await runWithTenant(context.tenantId, () =>
      context.db.transaction((trx) => updateContractLineInTransaction(trx, context.tenantId, templateLineId, {
        enable_proration: false,
        custom_rate: 14000,
      }, 'template')),
    );
    expect(editorOutcome.isTemplate).toBe(true);
    expect(editorOutcome.line.enable_proration).toBe(false);
    expect(editorOutcome.line.custom_rate).toBe(14000);

    // PATCH alias also updates canonical storage
    const patchRes = await patchContractTemplateLine(
      makeReq(
        `http://localhost/api/v1/contract-templates/${templateId}/lines/${templateLineId}`,
        'PATCH',
        { enable_proration: true },
      ),
      { params: Promise.resolve({ templateId, templateLineId }) } as any,
    );
    expect(patchRes.status).toBe(200);
    const patchBody = await patchRes.json();
    expect(patchBody.data.enable_proration).toBe(true);
    expect(patchBody.data.base_rate).toBe(14000);
  });

  it('rejects template line IDs on /api/v1/contract-lines* with 409 pointing to /api/v1/contract-templates/{templateId}/lines/{templateLineId} and excludes shadow rows from list', async () => {
    const { templateId, templateLineId } = await seedTemplateWithShadowLine();
    const expectedRedirectPath = `/api/v1/contract-templates/${templateId}/lines/${templateLineId}`;

    // Listing /api/v1/contract-lines excludes shadow template rows
    const listRes = await listContractLines(makeReq('http://localhost/api/v1/contract-lines', 'GET'));
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.data.map((l: any) => l.contract_line_id)).not.toContain(templateLineId);

    // GET /api/v1/contract-lines/{templateLineId} -> 409 pointing to template endpoint
    const getRes = await getContractLine(
      makeReq(`http://localhost/api/v1/contract-lines/${templateLineId}`, 'GET'),
      { params: Promise.resolve({ id: templateLineId }) } as any,
    );
    expect(getRes.status).toBe(409);
    expect(JSON.stringify(await getRes.json())).toContain(expectedRedirectPath);

    // PUT /api/v1/contract-lines/{templateLineId} -> 409 and no mutation
    const putRes = await putContractLine(
      makeReq(`http://localhost/api/v1/contract-lines/${templateLineId}`, 'PUT', {
        contract_line_name: 'Should Not Write',
      }),
      { params: Promise.resolve({ id: templateLineId }) } as any,
    );
    expect(putRes.status).toBe(409);
    expect(JSON.stringify(await putRes.json())).toContain(expectedRedirectPath);

    // DELETE /api/v1/contract-lines/{templateLineId} -> 409 and does not delete shadow row
    const deleteRes = await deleteContractLine(
      makeReq(`http://localhost/api/v1/contract-lines/${templateLineId}`, 'DELETE'),
      { params: Promise.resolve({ id: templateLineId }) } as any,
    );
    expect(deleteRes.status).toBe(409);
    expect(JSON.stringify(await deleteRes.json())).toContain(expectedRedirectPath);

    // GET & PUT /api/v1/contract-lines/{templateLineId}/fixed-config -> 409 and no mutation
    const getFixedRes = await getFixedConfig(
      makeReq(`http://localhost/api/v1/contract-lines/${templateLineId}/fixed-config`, 'GET'),
      { params: Promise.resolve({ id: templateLineId }) } as any,
    );
    expect(getFixedRes.status).toBe(409);
    expect(JSON.stringify(await getFixedRes.json())).toContain(expectedRedirectPath);

    const putFixedRes = await putFixedConfig(
      makeReq(`http://localhost/api/v1/contract-lines/${templateLineId}/fixed-config`, 'PUT', {
        enable_proration: true,
        base_rate: 99999,
      }),
      { params: Promise.resolve({ id: templateLineId }) } as any,
    );
    expect(putFixedRes.status).toBe(409);
    expect(JSON.stringify(await putFixedRes.json())).toContain(expectedRedirectPath);

    // Confirm neither canonical template tables nor shadow row changed
    const tplLine = await context.db('contract_template_lines')
      .where({ tenant: context.tenantId, template_line_id: templateLineId })
      .first();
    const tplFixed = await context.db('contract_template_line_fixed_config')
      .where({ tenant: context.tenantId, template_line_id: templateLineId })
      .first();
    const shadowRow = await context.db('contract_lines')
      .where({ tenant: context.tenantId, contract_line_id: templateLineId })
      .first();

    expect(tplLine.template_line_name).toBe('Managed Endpoints Fixed');
    expect(tplFixed.enable_proration).toBe(false);
    expect(Number(tplFixed.base_rate)).toBe(10000);
    expect(shadowRow.contract_line_name).toBe('Managed Endpoints Fixed');
    expect(shadowRow.enable_proration).toBe(false);
  });

  it('editing a cloned live contract line via /api/v1/contract-lines/{clonedLineId}* leaves the source template line untouched', async () => {
    const { templateId, templateLineId } = await seedTemplateWithShadowLine();

    // Update template line to known state first
    const setupPut = await putContractTemplateLine(
      makeReq(
        `http://localhost/api/v1/contract-templates/${templateId}/lines/${templateLineId}`,
        'PUT',
        { enable_proration: true, billing_timing: 'advance', base_rate: 10000 },
      ),
      { params: Promise.resolve({ templateId, templateLineId }) } as any,
    );
    expect(setupPut.status).toBe(200);

    // Create a client-owned live contract and clone the template line onto it
    const liveContractId = uuidv4();
    await context.db('contracts').insert({
      tenant: context.tenantId,
      contract_id: liveContractId,
      contract_name: 'Acme Live Contract',
      billing_frequency: 'monthly',
      currency_code: 'EUR',
      owner_client_id: context.clientId,
      is_template: false,
      status: 'draft',
      is_active: true,
    });
    await context.db('clients')
      .where({ tenant: context.tenantId, client_id: context.clientId })
      .update({ billing_cycle: 'monthly' });

    const attachRes = await attachContractLine(
      makeReq(
        `http://localhost/api/v1/contracts/${liveContractId}/contract-lines`,
        'POST',
        { contract_line_id: templateLineId },
      ),
      { params: Promise.resolve({ contractId: liveContractId }) } as any,
    );
    expect(attachRes.status).toBe(201);
    const attachBody = await attachRes.json();
    const clonedLineId = attachBody.data.contract_line_id;
    expect(clonedLineId).toBeTruthy();
    expect(clonedLineId).not.toBe(templateLineId);

    // Edit cloned live contract line & its fixed-config via /api/v1/contract-lines/{clonedLineId}*
    const editLineRes = await putContractLine(
      makeReq(`http://localhost/api/v1/contract-lines/${clonedLineId}`, 'PUT', {
        contract_line_name: 'Acme Custom Endpoints',
        billing_timing: 'arrears',
      }),
      { params: Promise.resolve({ id: clonedLineId }) } as any,
    );
    expect(editLineRes.status).toBe(200);

    const editFixedRes = await putFixedConfig(
      makeReq(`http://localhost/api/v1/contract-lines/${clonedLineId}/fixed-config`, 'PUT', {
        enable_proration: false,
        base_rate: 25000,
      }),
      { params: Promise.resolve({ id: clonedLineId }) } as any,
    );
    expect(editFixedRes.status).toBe(200);

    // Live line reflects changes
    const liveRow = await context.db('contract_lines')
      .where({ tenant: context.tenantId, contract_line_id: clonedLineId })
      .first();
    expect(liveRow.contract_line_name).toBe('Acme Custom Endpoints');
    expect(liveRow.billing_timing).toBe('arrears');
    expect(liveRow.enable_proration).toBe(false);
    expect(Number(liveRow.custom_rate)).toBe(25000);

    // Source template line & fixed config remain completely untouched
    const templateGetRes = await getContractTemplateLine(
      makeReq(`http://localhost/api/v1/contract-templates/${templateId}/lines/${templateLineId}`, 'GET'),
      { params: Promise.resolve({ templateId, templateLineId }) } as any,
    );
    expect(templateGetRes.status).toBe(200);
    const templateGetBody = await templateGetRes.json();
    expect(templateGetBody.data).toMatchObject({
      template_line_name: 'Managed Endpoints Fixed',
      billing_timing: 'advance',
      enable_proration: true,
      base_rate: 10000,
      custom_rate: 10000,
    });
  });
});
