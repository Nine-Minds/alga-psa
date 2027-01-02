import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import { ApiInvoiceController } from '../../../lib/api/controllers/ApiInvoiceController';
import { InvoiceService } from '../../../lib/api/services/InvoiceService';
import { invoiceEmailOperation } from '../../../lib/api/services/invoiceEmailDelivery';
import { TenantEmailService, type EmailSendResult } from '@alga-psa/email';
import { PDFGenerationService } from '@alga-psa/billing/services';
import { browserPoolService } from '@alga-psa/billing/services/browserPoolService';
import { ApiFinancialController } from '../../../lib/api/controllers/ApiFinancialController';
import { createTestTenant, type TenantTestData } from '../../e2e/helpers/testSetup';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';
import { runWithApiKeyUser } from '@alga-psa/auth';
import { findUserByIdForApi } from '@alga-psa/users/actions';
import { unfinalizeInvoice } from '@alga-psa/billing/actions/invoiceModification';

type ApiContext = {
  tenant: string;
  userId: string;
  user: { user_id: string; tenant: string; user_type: 'internal' };
  apiKeyId: string;
};

describe('bulk invoice controller lifecycle integration', () => {
  let db: Knex;
  let primary: TenantTestData;
  let other: TenantTestData;
  let controller: ApiFinancialController;
  let invoiceController: ApiInvoiceController;
  let apiContext: ApiContext;
  let roleId: string;
  const permissionIds = new Map<string, string>();

  const tenantTable = (tenant: string, name: string) => tenantDb(db, tenant).table(name);

  beforeAll(async () => {
    wireLocalTestDbEnv();
    // Integration suites share one bootstrapped database. Recreating it here
    // can erase fixtures while other Vitest workers are using the same DB.
    db = await createTestDbConnection({ recreate: false });
    primary = await createTestTenant(db, { companyName: `Bulk invoice actor ${uuidv4().slice(0, 8)}` });
    other = await createTestTenant(db, { companyName: `Bulk invoice other ${uuidv4().slice(0, 8)}` });
    const tenant = primary.tenant.tenantId;
    const userId = primary.adminUser.userId;
    roleId = String((await tenantTable(tenant, 'user_roles').where({ user_id: userId }).first('role_id'))!.role_id);
    apiContext = {
      tenant,
      userId,
      user: { user_id: userId, tenant, user_type: 'internal' },
      apiKeyId: uuidv4(),
    };

    await grant(tenant, 'financial', 'update');
    await grant(tenant, 'invoice', 'update');
    await grant(tenant, 'invoice', 'finalize');
    await grant(tenant, 'invoice', 'void');
    controller = new ApiFinancialController();
    invoiceController = new ApiInvoiceController();
    for (const api of [controller, invoiceController]) {
      (api as any).authenticate = async (request: any) => {
        request.context = apiContext;
        return request;
      };
    }

  }, 240_000);

  afterAll(async () => {
    await browserPoolService.cleanup();
    await db?.destroy();
  });

  async function grant(tenant: string, resource: string, action: string): Promise<string> {
    const existing = await tenantTable(tenant, 'permissions').where({ resource, action }).first('permission_id');
    const permissionId = existing?.permission_id ?? uuidv4();
    if (!existing) {
      await tenantTable(tenant, 'permissions').insert({
        permission_id: permissionId,
        tenant,
        resource,
        action,
        msp: true,
        client: false,
      });
    }
    await tenantTable(tenant, 'role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId })
      .onConflict(['tenant', 'role_id', 'permission_id']).ignore();
    if (tenant === primary?.tenant.tenantId) permissionIds.set(`${resource}:${action}`, permissionId);
    return permissionId;
  }

  async function revoke(resource: string, action: string): Promise<void> {
    const permissionId = permissionIds.get(`${resource}:${action}`);
    if (permissionId) {
      await tenantTable(apiContext.tenant, 'role_permissions')
        .where({ role_id: roleId, permission_id: permissionId }).delete();
    }
  }

  async function seedInvoice(
    tenant: string,
    clientId: string,
    options: { finalized?: boolean; withCharge?: boolean; addPayment?: boolean } = {},
  ): Promise<string> {
    const invoiceId = uuidv4();
    const now = new Date().toISOString();
    await tenantTable(tenant, 'invoices').insert({
      invoice_id: invoiceId,
      tenant,
      client_id: clientId,
      invoice_number: `BULK-${invoiceId.slice(0, 8)}`,
      invoice_date: now,
      due_date: now,
      subtotal: 1500,
      tax: 0,
      total_amount: 1500,
      credit_applied: 0,
      currency_code: 'USD',
      status: options.finalized ? 'sent' : 'draft',
      finalized_at: options.finalized ? now : null,
      tax_source: 'internal',
      invoice_type: 'invoice',
      is_manual: true,
      created_at: now,
      updated_at: now,
    });
    if (options.withCharge !== false) {
      await tenantTable(tenant, 'invoice_charges').insert({
        item_id: uuidv4(),
        tenant,
        invoice_id: invoiceId,
        description: 'Bulk lifecycle test charge',
        quantity: 1,
        unit_price: 1500,
        net_amount: 1500,
        tax_amount: 0,
        total_price: 1500,
        is_manual: true,
        is_discount: false,
        is_taxable: false,
        created_at: now,
      });
    }
    if (options.addPayment) {
      await tenantTable(tenant, 'invoice_payments').insert({
        payment_id: uuidv4(),
        tenant,
        invoice_id: invoiceId,
        amount: 100,
        payment_date: now,
        created_at: now,
      });
    }
    return invoiceId;
  }

  async function post(operation: string, invoiceIds: string[], parameters?: Record<string, unknown>) {
    const request = new NextRequest('http://localhost/api/v1/financial/bulk/invoices', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'test-api-key' },
      body: JSON.stringify({ invoice_ids: invoiceIds, operation, parameters }),
    });
    return controller.bulkInvoiceOperations()(request);
  }

  async function responseBody(response: Response): Promise<any> {
    return response.json();
  }

  it('propagates API-key tenant and actor through the controller into real finalize and void engines', async () => {
    const draftId = await seedInvoice(apiContext.tenant, primary.client!.clientId);
    const finalizedId = await seedInvoice(apiContext.tenant, primary.client!.clientId, { finalized: true });

    const finalizedResponse = await post('finalize', [draftId]);
    expect(finalizedResponse.status).toBe(200);
    expect(await tenantTable(apiContext.tenant, 'invoices').where({ invoice_id: draftId }).first())
      .toMatchObject({ status: 'sent', finalized_at: expect.anything() });

    const voidResponse = await post('cancel', [finalizedId], { reason: 'integration actor propagation' });
    expect(voidResponse.status).toBe(200);
    const voidResult = await responseBody(voidResponse);
    expect(voidResult.data.data).toMatchObject({ successful: 1, failed: 0 });
    expect(await tenantTable(apiContext.tenant, 'invoices').where({ invoice_id: finalizedId }).first('status'))
      .toMatchObject({ status: 'cancelled' });
    expect(await tenantTable(apiContext.tenant, 'transactions').where({ invoice_id: finalizedId, type: 'invoice_cancelled' }).first())
      .toMatchObject({ metadata: expect.objectContaining({ voided_by: apiContext.userId, reason: 'integration actor propagation' }) });
  });

  it('keeps canonical guards mutation-free and rejects a cross-tenant invoice', async () => {
    const draftId = await seedInvoice(apiContext.tenant, primary.client!.clientId);
    const foreignId = await seedInvoice(other.tenant.tenantId, other.client!.clientId, { finalized: true });

    const response = await post('cancel', [draftId, foreignId]);
    const body = await responseBody(response);
    expect(response.status).toBe(200);
    expect(body.data.data).toMatchObject({ successful: 0, failed: 2 });
    expect(body.data.data.results.map((result: any) => result.error)).toEqual([
      expect.stringContaining('Drafts must be deleted'),
      expect.stringContaining('Invoice not found'),
    ]);
    expect(await tenantTable(apiContext.tenant, 'invoices').where({ invoice_id: draftId }).first('status'))
      .toMatchObject({ status: 'draft' });
    expect(await tenantTable(other.tenant.tenantId, 'invoices').where({ invoice_id: foreignId }).first('status'))
      .toMatchObject({ status: 'sent' });
  });

  it('returns mixed per-invoice outcomes while allowing only guarded invoices to remain unchanged', async () => {
    const readyId = await seedInvoice(apiContext.tenant, primary.client!.clientId, { finalized: true });
    const draftId = await seedInvoice(apiContext.tenant, primary.client!.clientId);

    const response = await post('cancel', [readyId, draftId]);
    const body = await responseBody(response);
    expect(body.data.data).toMatchObject({ total_requested: 2, successful: 1, failed: 1 });
    expect(body.data.data.results.map((result: any) => result.success)).toEqual([true, false]);
    expect(await tenantTable(apiContext.tenant, 'invoices').where({ invoice_id: readyId }).first('status'))
      .toMatchObject({ status: 'cancelled' });
    expect(await tenantTable(apiContext.tenant, 'invoices').where({ invoice_id: draftId }).first('status'))
      .toMatchObject({ status: 'draft' });
  });

  it('rechecks permission before each invoice and reports revocation after the first commit', async () => {
    const firstId = await seedInvoice(apiContext.tenant, primary.client!.clientId, { finalized: true });
    const secondId = await seedInvoice(apiContext.tenant, primary.client!.clientId, { finalized: true });
    const service = (controller as any).financialService;
    const original = service.validatePermissions.bind(service);
    let checks = 0;
    vi.spyOn(service, 'validatePermissions').mockImplementation(async (...args: any[]) => {
      checks += 1;
      if (checks === 4) await revoke('invoice', 'void');
      return original(...args);
    });

    try {
      const response = await post('cancel', [firstId, secondId]);
      const body = await responseBody(response);
      expect(body.data.data).toMatchObject({ successful: 1, failed: 1 });
      expect(body.data.data.results[1].error).toMatch(/Permission denied/);
      expect(await tenantTable(apiContext.tenant, 'invoices').where({ invoice_id: firstId }).first('status'))
        .toMatchObject({ status: 'cancelled' });
      expect(await tenantTable(apiContext.tenant, 'invoices').where({ invoice_id: secondId }).first('status'))
        .toMatchObject({ status: 'sent' });
    } finally {
      vi.restoreAllMocks();
      await grant(apiContext.tenant, 'invoice', 'void');
    }
  });

  function invoiceRequest(path: string, body: unknown) {
    return new NextRequest(`http://localhost/api/v1/invoices${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'test-api-key' },
      body: JSON.stringify(body),
    });
  }

  it('T008 requires both create and read at the duplicate and direct read boundaries', async () => {
    const { tenant } = apiContext;
    const clientId = primary.client!.clientId;
    const sourceId = await seedInvoice(tenant, clientId);
    await grant(tenant, 'invoice', 'create');
    await grant(tenant, 'invoice', 'read');
    await revoke('invoice', 'read');
    const count = () => tenantTable(tenant, 'invoices').where({ client_id: clientId }).count('* as count').first();
    const before = await count();
    const denied = await invoiceController.duplicate()(invoiceRequest(`/${sourceId}/duplicate`, {}));
    expect(denied.status).toBe(403);
    expect(await count()).toEqual(before);
    await expect(runWithTenant(tenant, () => new InvoiceService().getById(sourceId, apiContext)))
      .rejects.toMatchObject({ statusCode: 403 });

    await grant(tenant, 'invoice', 'read');
    const allowed = await invoiceController.duplicate()(invoiceRequest(`/${sourceId}/duplicate`, {}));
    expect(allowed.status).toBe(201);
    expect(Number((await count())?.count)).toBe(Number(before?.count) + 1);
  });

  it('T009 rejects owned fields and creates a server-derived draft through the handler', async () => {
    const { tenant } = apiContext;
    await grant(tenant, 'invoice', 'create');
    const body = { client_id: primary.client!.clientId, invoice_date: '2026-01-01' };
    const count = () => tenantTable(tenant, 'invoices').where({ client_id: body.client_id }).count('* as count').first();
    const before = await count();
    for (const fields of [
      { status: 'sent' }, { status: 'paid' }, { status: 'cancelled' },
      { finalized_at: '2026-01-01' }, { credit_applied: 25 }, { amount_paid: 25 }, { total_paid: 25 },
      { subtotal: 25 }, { tax: 25 }, { total_amount: 25 },
    ]) {
      const response = await invoiceController.create()(invoiceRequest('', { ...body, ...fields }));
      expect(response.status, JSON.stringify(fields)).toBe(400);
    }
    expect(await count()).toEqual(before);
    const response = await invoiceController.create()(invoiceRequest('', { ...body, unknown_field: 25 }));
    expect(response.status).toBe(201);
    const { data } = await response.json();
    const row = await tenantTable(tenant, 'invoices').where({ invoice_id: data.invoice_id }).first();
    expect(row).toMatchObject({ status: 'draft', finalized_at: null });
    expect(Number(row?.credit_applied)).toBe(0);
    expect(Number(row?.total_amount)).toBe(0);
    expect(row).not.toHaveProperty('unknown_field');
  });

  it('T010 rejects draft delivery and calls the tenant billing provider only after finalization', async () => {
    const { tenant } = apiContext;
    await grant(tenant, 'invoice', 'send');
    await grant(tenant, 'invoice', 'finalize');
    await revoke('invoice', 'finalize');
    const draftId = await seedInvoice(tenant, primary.client!.clientId);
    const sentId = await seedInvoice(tenant, primary.client!.clientId, { finalized: true });
    const sendEmail = vi.fn(async () => ({ success: true }));
    const provider = vi.spyOn(TenantEmailService, 'getInstance').mockReturnValue({ sendEmail } as never);
    try {
      const body = { email_addresses: ['recipient@example.test'], include_pdf: false };
      const send = (id: string) => invoiceController.send()(invoiceRequest(`/${id}/send`, body));
      expect((await send(draftId)).status).toBe(409);
      expect(sendEmail).not.toHaveBeenCalled();
      expect(await tenantTable(tenant, 'invoice_email_deliveries').where({ invoice_id: draftId })).toEqual([]);
      expect(await tenantTable(tenant, 'invoices').where({ invoice_id: draftId }).first())
        .toMatchObject({ status: 'draft', finalized_at: null });
      const finalized = await tenantTable(tenant, 'invoices').where({ invoice_id: sentId }).first();
      expect((await send(sentId)).status).toBe(200);
      expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ tenantId: tenant, to: body.email_addresses[0] }));
      expect(await tenantTable(tenant, 'invoices').where({ invoice_id: sentId }).first())
        .toMatchObject({ status: 'sent', finalized_at: finalized?.finalized_at });
    } finally {
      provider.mockRestore();
      await grant(tenant, 'invoice', 'finalize');
    }
  });

  it('names the status that can be sent when refusing a draft or another finalized status', async () => {
    const { tenant } = apiContext;
    await grant(tenant, 'invoice', 'send');
    const draftId = await seedInvoice(tenant, primary.client!.clientId);
    const sendEmail = vi.fn(async () => ({ success: true }));
    const provider = vi.spyOn(TenantEmailService, 'getInstance').mockReturnValue({ sendEmail } as never);
    try {
      const body = { email_addresses: ['recipient@example.test'], include_pdf: false };
      const refusal = async (id: string) => {
        const response = await invoiceController.send()(invoiceRequest(`/${id}/send`, body));
        expect(response.status).toBe(409);
        return (await responseBody(response)).error.message;
      };
      expect(await refusal(draftId)).toBe('Only finalized invoices can be sent. Finalize the invoice first.');
      for (const status of ['partially_applied', 'overdue', 'paid']) {
        const id = await seedInvoice(tenant, primary.client!.clientId, { finalized: true });
        await tenantTable(tenant, 'invoices').where({ invoice_id: id }).update({ status });
        expect(await refusal(id)).toBe(
          `Only finalized invoices with status "sent" can be sent. This invoice has status "${status}".`,
        );
      }
      expect(sendEmail).not.toHaveBeenCalled();
    } finally {
      provider.mockRestore();
    }
  });

  it('persists partial delivery and retries only recipients confirmed unsent', async () => {
    const tenant = apiContext.tenant;
    await grant(tenant, 'invoice', 'send');
    const invoiceId = await seedInvoice(tenant, primary.client!.clientId, { finalized: true });
    const recipients = ['first@example.test', 'second@example.test'];
    const deliveryId = uuidv4();
    const body = {
      email_addresses: recipients, include_pdf: false, delivery_id: deliveryId,
      subject: 'Monthly invoice', message: 'Your invoice is ready.',
    };
    const send = () => invoiceController.send()(invoiceRequest(`/${invoiceId}/send`, body));
    const sendEmail = vi.fn()
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: false, metadata: { definitelyNotSent: true } })
      .mockResolvedValue({ success: true });
    const provider = vi.spyOn(TenantEmailService, 'getInstance').mockReturnValue({ sendEmail } as never);
    const operation = () => tenantTable(tenant, 'invoice_email_deliveries')
      .where({ invoice_id: invoiceId, operation_key: deliveryId }).orderBy('recipient');
    const audits = () => tenantTable(tenant, 'audit_logs').where({ record_id: invoiceId })
      .whereRaw("details->>'action' = ?", ['invoice.sent']);

    try {
      const partial = await send();
      expect(sendEmail.mock.calls.map(([mail]) => mail.to)).toEqual(recipients);
      expect(await sendEmail.mock.calls[0][0].templateProcessor.process({})).toMatchObject({
        subject: body.subject, text: body.message,
      });
      expect(await audits()).toHaveLength(0);
      expect(partial.status).toBe(409);
      expect((await partial.json()).error.details).toMatchObject({
        delivery_id: deliveryId,
        delivered: [recipients[0]],
        outstanding: [recipients[1]],
        retryable: [recipients[1]],
      });
      expect(await operation()).toMatchObject([
        { recipient: recipients[0], state: 'sent', attempts: 1 },
        { recipient: recipients[1], state: 'failed', attempts: 1 },
      ]);

      expect((await send()).status).toBe(200);
      expect(await operation()).toMatchObject([
        { recipient: recipients[0], state: 'sent', attempts: 1 },
        { recipient: recipients[1], state: 'sent', attempts: 2 },
      ]);
      expect((await send()).status).toBe(200);
      expect(sendEmail.mock.calls.map(([mail]) => mail.to)).toEqual([recipients[0], recipients[1], recipients[1]]);
      expect(await audits()).toHaveLength(1);

      const changedPayload = await invoiceController.send()(invoiceRequest(`/${invoiceId}/send`, {
        ...body, subject: 'Different subject',
      }));
      expect(changedPayload.status).toBe(409);
      expect(sendEmail).toHaveBeenCalledTimes(3);

      const resendId = uuidv4();
      const resend = await invoiceController.send()(invoiceRequest(`/${invoiceId}/send`, { ...body, delivery_id: resendId }));
      expect(resend.status).toBe(200);
      expect(sendEmail.mock.calls.slice(3).map(([mail]) => mail.to)).toEqual(recipients);
      expect(await audits()).toHaveLength(2);
    } finally {
      provider.mockRestore();
    }
  });

  it('retries a complete rejection and reports an ambiguous acceptance without resending it', async () => {
    const tenant = apiContext.tenant;
    await grant(tenant, 'invoice', 'send');
    const invoiceId = await seedInvoice(tenant, primary.client!.clientId, { finalized: true });
    const recipient = 'recipient@example.test';
    const send = () => invoiceController.send()(invoiceRequest(`/${invoiceId}/send`, {
      email_addresses: [recipient], include_pdf: false,
    }));
    const sendEmail = vi.fn()
      .mockResolvedValueOnce({ success: false, metadata: { definitelyNotSent: true } })
      // Simulate accepted mail followed by a lost acknowledgement.
      .mockRejectedValueOnce(new Error('Transport closed before acknowledgement'));
    const provider = vi.spyOn(TenantEmailService, 'getInstance').mockReturnValue({ sendEmail } as never);
    const delivery = () => tenantTable(tenant, 'invoice_email_deliveries').where({ invoice_id: invoiceId }).first();

    try {
      const failed = await send();
      expect(failed.status).toBe(409);
      expect((await failed.json()).error.details).toMatchObject({
        delivered: [], outstanding: [recipient], retryable: [recipient], unconfirmed: [],
      });
      expect(await delivery()).toMatchObject({ state: 'failed', attempts: 1 });

      const retried = await send();
      expect(retried.status).toBe(409);
      expect((await retried.json()).error.details).toMatchObject({
        delivered: [], outstanding: [recipient], retryable: [], unconfirmed: [recipient],
      });
      expect(await delivery()).toMatchObject({ state: 'sending', attempts: 2, requires_reconciliation: true });
      expect((await send()).status).toBe(409);
      expect(sendEmail).toHaveBeenCalledTimes(2);
    } finally {
      provider.mockRestore();
    }
  });

  it('serializes concurrent retries and releases the invoice lock before calling email transport', async () => {
    const tenant = apiContext.tenant;
    await grant(tenant, 'invoice', 'send');
    const invoiceId = await seedInvoice(tenant, primary.client!.clientId, { finalized: true });
    const body = { email_addresses: ['recipient@example.test'], include_pdf: false };
    const send = () => invoiceController.send()(invoiceRequest(`/${invoiceId}/send`, body));
    let enterProvider!: () => void;
    let releaseProvider!: () => void;
    const providerEntered = new Promise<void>((resolve) => { enterProvider = resolve; });
    const providerPaused = new Promise<void>((resolve) => { releaseProvider = resolve; });
    const sendEmail = vi.fn()
      .mockResolvedValueOnce({ success: false, metadata: { definitelyNotSent: true } })
      .mockImplementationOnce(async () => {
        enterProvider();
        await providerPaused;
        return { success: true };
      });
    const provider = vi.spyOn(TenantEmailService, 'getInstance').mockReturnValue({ sendEmail } as never);
    let firstRetry: Promise<Response> | undefined;
    try {
      expect((await send()).status).toBe(409);
      firstRetry = send();
      await Promise.race([
        providerEntered,
        firstRetry.then(() => { throw new Error('Retry ended before invoking the provider'); }),
      ]);
      await db.transaction(async (trx) => {
        const locked = await tenantDb(trx, tenant).table('invoices').where({ invoice_id: invoiceId })
          .forUpdate().noWait().first();
        expect(locked?.status).toBe('sent');
      });
      const concurrent = await send();
      expect(concurrent.status).toBe(409);
      expect((await concurrent.json()).error.details).toMatchObject({ unconfirmed: body.email_addresses });
      expect(sendEmail).toHaveBeenCalledTimes(2);
    } finally {
      releaseProvider();
      await firstRetry;
      provider.mockRestore();
    }
    expect((await firstRetry)?.status).toBe(200);
    expect(await tenantTable(tenant, 'invoice_email_deliveries').where({ invoice_id: invoiceId }).first())
      .toMatchObject({ state: 'sent', attempts: 2, completed_at: expect.any(Date) });
  });

  it.each(['after partial delivery', 'between recipient claims', 'after complete delivery'] as const)(
    'rejects the old send operation after same-day refinalization %s', async (transition) => {
      const tenant = apiContext.tenant;
      await grant(tenant, 'invoice', 'send');
      await grant(tenant, 'invoice', 'update');
      await grant(tenant, 'invoice', 'finalize');
      const invoiceId = await seedInvoice(tenant, primary.client!.clientId);
      const recipients = ['first@example.test', 'second@example.test'];
      const deliveryId = uuidv4();
      const invoice = () => tenantTable(tenant, 'invoices').where({ invoice_id: invoiceId }).first();
      const operation = (id: string) => tenantTable(tenant, 'invoice_email_deliveries')
        .where({ invoice_id: invoiceId, operation_key: id }).orderBy('recipient');
      const service = new InvoiceService();
      const finalize = () => runWithTenant(tenant, () =>
        service.finalizeInvoice({ invoice_id: invoiceId, finalized_at: '2026-12-28' }, apiContext),
      );
      await finalize();
      const original = await invoice();
      const actor = await findUserByIdForApi(apiContext.userId, tenant);
      if (!actor) throw new Error('Invoice fixture actor not found');
      const revisedDueDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

      const reviseInvoice = async () => {
        expect(await runWithApiKeyUser(actor, () => unfinalizeInvoice(invoiceId))).toEqual({ success: true });
        await runWithTenant(tenant, () => service.update(invoiceId, { due_date: revisedDueDate }, apiContext));
        await finalize();
      };
      const send = (id: string) => invoiceController.send()(invoiceRequest(`/${invoiceId}/send`, {
        email_addresses: recipients, include_pdf: false, delivery_id: id,
      }));

      let transitionError: unknown;
      const sendEmail = vi.fn(async (_mail: { to: string }): Promise<EmailSendResult> => ({ success: true }));
      sendEmail.mockImplementationOnce(async () => {
        if (transition === 'between recipient claims') {
          try {
            await reviseInvoice();
          } catch (error) {
            transitionError = error;
            throw error;
          }
        }
        return { success: true };
      });
      if (transition === 'after partial delivery') {
        sendEmail.mockResolvedValueOnce({ success: false, metadata: { definitelyNotSent: true } });
      }

      const provider = vi.spyOn(TenantEmailService, 'getInstance').mockReturnValue({ sendEmail } as never);
      try {
        const first = await send(deliveryId);
        if (transitionError) throw transitionError;
        if (transition !== 'between recipient claims') await reviseInvoice();
        const revised = await invoice();
        expect(revised).toMatchObject({
          status: 'sent', finalized_at: original.finalized_at, updated_at: original.updated_at,
        });
        expect(revised.due_date).not.toEqual(original.due_date);

        const completed = transition === 'after complete delivery';
        expect(first.status).toBe(completed ? 200 : 409);
        if (!completed) {
          expect((await first.json()).error.details).toMatchObject({
            delivered: [recipients[0]], outstanding: [recipients[1]],
          });
        }
        const oldRows = await operation(deliveryId);
        expect(oldRows).toMatchObject([
          { state: 'sent', attempts: 1 },
          transition === 'between recipient claims'
            ? { state: 'pending', attempts: 0 }
            : { state: completed ? 'sent' : 'failed', attempts: 1 },
        ]);

        const priorAttempts = sendEmail.mock.calls.length;
        expect(priorAttempts).toBe(transition === 'between recipient claims' ? 1 : 2);
        const stale = await send(deliveryId);
        expect(stale.status).toBe(409);
        expect((await stale.json()).error.message).toContain('finalized again');
        expect(sendEmail).toHaveBeenCalledTimes(priorAttempts);
        expect(await operation(deliveryId)).toEqual(oldRows);

        const freshId = uuidv4();
        expect((await send(freshId)).status).toBe(200);
        expect(sendEmail.mock.calls.slice(priorAttempts).map(([mail]) => mail.to)).toEqual(recipients);
        expect(original.finalization_id).toEqual(expect.any(String));
        expect(revised.finalization_id).toEqual(expect.any(String));
        expect(revised.finalization_id).not.toBe(original.finalization_id);
        expect(oldRows.map(({ invoice_finalization_id }) => invoice_finalization_id))
          .toEqual([original.finalization_id, original.finalization_id]);
        expect(await operation(freshId)).toMatchObject(recipients.map(() => ({
          state: 'sent', attempts: 1, invoice_finalization_id: revised.finalization_id,
        })));
      } finally {
        provider.mockRestore();
      }
    },
  );

  it('requires reconciliation for a delivery record created before version tracking', async () => {
    const tenant = apiContext.tenant;
    await grant(tenant, 'invoice', 'send');
    const invoiceId = await seedInvoice(tenant, primary.client!.clientId, { finalized: true });
    const deliveryId = uuidv4();
    const recipients = ['first@example.test', 'second@example.test'];
    const original = await tenantTable(tenant, 'invoices').where({ invoice_id: invoiceId }).first();
    const { fingerprint } = invoiceEmailOperation({
      invoice_id: invoiceId, email_addresses: recipients, include_pdf: false, delivery_id: deliveryId,
    });
    await tenantTable(tenant, 'invoice_email_deliveries').insert(recipients.map((recipient, index) => ({
      tenant, invoice_id: invoiceId, operation_key: deliveryId, recipient,
      request_fingerprint: fingerprint, invoice_finalized_at: original.finalized_at,
      state: index === 0 ? 'sent' : 'failed', attempts: 1,
    })));
    const sendEmail = vi.fn().mockResolvedValue({ success: true });
    const provider = vi.spyOn(TenantEmailService, 'getInstance').mockReturnValue({ sendEmail } as never);
    try {
      const retry = await invoiceController.send()(invoiceRequest(`/${invoiceId}/send`, {
        email_addresses: recipients, include_pdf: false, delivery_id: deliveryId,
      }));
      expect(retry.status).toBe(409);
      expect((await retry.json()).error.message).toContain('predates invoice version tracking');
      expect(sendEmail).not.toHaveBeenCalled();
      expect(await tenantTable(tenant, 'invoice_email_deliveries').where({ invoice_id: invoiceId }).orderBy('recipient'))
        .toMatchObject([{ state: 'sent', attempts: 1 }, { state: 'failed', attempts: 1 }]);
    } finally {
      provider.mockRestore();
    }
  });

  it('attaches the rendered PDF by default and refuses denied or cross-tenant sends', async () => {
    const tenant = apiContext.tenant;
    const invoiceId = await seedInvoice(tenant, primary.client!.clientId, { finalized: true });
    const foreignInvoiceId = await seedInvoice(other.tenant.tenantId, other.client!.clientId, { finalized: true });
    await grant(tenant, 'invoice', 'send');
    await revoke('invoice', 'send');
    const sendEmail = vi.fn(async (_mail: { attachments: { filename: string; contentType: string; content: Buffer }[] }) => ({
      success: true,
    }));
    const provider = vi.spyOn(TenantEmailService, 'getInstance').mockReturnValue({ sendEmail } as never);
    const generatePdf = vi.spyOn(PDFGenerationService.prototype, 'generatePDF');
    if (process.env.INVOICE_REAL_PDF_TEST !== '1') {
      generatePdf.mockResolvedValue(Buffer.from('%PDF-1.7\n% test renderer\n'));
    }
    const send = (id: string) => invoiceController.send()(invoiceRequest(`/${id}/send`, {
      email_addresses: ['recipient@example.test'],
    }));

    try {
      expect((await send(invoiceId)).status).toBe(403);
      expect(await tenantTable(tenant, 'invoice_email_deliveries').where({ invoice_id: invoiceId })).toEqual([]);
      await grant(tenant, 'invoice', 'send');
      expect((await send(foreignInvoiceId)).status).toBe(404);
      expect(sendEmail).not.toHaveBeenCalled();
      expect(generatePdf).not.toHaveBeenCalled();

      expect((await send(invoiceId)).status).toBe(200);
      expect(sendEmail).toHaveBeenCalledOnce();
      expect(generatePdf).toHaveBeenCalledWith({ invoiceId, userId: apiContext.userId });
      const [attachment] = sendEmail.mock.calls[0][0].attachments;
      expect(attachment).toMatchObject({ filename: expect.stringMatching(/^Invoice_BULK-.*\.pdf$/), contentType: 'application/pdf' });
      expect(attachment.content.subarray(0, 5).toString('ascii')).toBe('%PDF-');
      expect(await tenantTable(tenant, 'invoice_email_deliveries').where({ invoice_id: invoiceId }).first())
        .toMatchObject({ state: 'sent', attempts: 1, completed_at: expect.any(Date) });
    } finally {
      generatePdf.mockRestore();
      provider.mockRestore();
      await grant(tenant, 'invoice', 'send');
    }
  }, 30_000);

  it.each(['send', 'apply_credit'])('rejects placeholder operation %s at controller schema validation', async (operation) => {
    const draftId = await seedInvoice(apiContext.tenant, primary.client!.clientId);
    const response = await post(operation, [draftId]);
    expect(response.status).toBe(400);
    expect(await tenantTable(apiContext.tenant, 'invoices').where({ invoice_id: draftId }).first('status'))
      .toMatchObject({ status: 'draft' });
  });
});
