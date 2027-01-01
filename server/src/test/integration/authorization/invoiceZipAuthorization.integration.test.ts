/**
 * Access rules of the invoice ZIP download action: real action, real `withAuth`
 * (the caller is installed with `runWithApiKeyUser`, as API-key requests do),
 * real RBAC, real authorization kernel and real Postgres. Only the job enqueuer
 * is replaced.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { runWithApiKeyUser } from '@alga-psa/auth';
import { registerJobEnqueuer } from '@alga-psa/core';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import { scheduleInvoiceZipAction } from '@alga-psa/billing/actions/invoiceJobActions';
import { authorizeInvoicesForZip } from '@alga-psa/billing/services';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { seedInvoiceZipFixture, type InvoiceZipFixture } from '../../../../test-utils/invoiceZipFixture';

const HOOK_TIMEOUT = 900_000;
const enqueue = vi.fn(async () => ({ jobId: 'job-1', scheduledJobId: 'scheduled-1' }));

describe('invoice ZIP download access (real kernel, real DB)', () => {
  let db: Knex;
  let fx: InvoiceZipFixture;

  beforeAll(async () => {
    db = await createTestDbConnection({ runSeeds: false });
    fx = await seedInvoiceZipFixture(db);
    registerJobEnqueuer(enqueue);
  }, HOOK_TIMEOUT);

  beforeEach(() => enqueue.mockClear());

  afterAll(async () => {
    await db?.destroy();
  });

  const download = async (userId: string, invoiceIds: string[]) => {
    const user = await fx.userFor(userId);
    return runWithApiKeyUser(user, () => scheduleInvoiceZipAction(invoiceIds));
  };
  const queuedIds = () => (enqueue.mock.calls as unknown as Array<[string, { invoiceIds: string[] }]>)[0][1].invoiceIds;
  const expectRefused = async (userId: string, invoiceIds: string[]) => {
    const result = await download(userId, invoiceIds);
    expect(result).toMatchObject({ messageKey: 'msp/invoicing:errors.permissions.invoiceAccess' });
    expect(enqueue).not.toHaveBeenCalled();
    return result;
  };

  it('queues invoices of several clients for staff without narrowing', async () => {
    const ids = [fx.invoices.a1, fx.invoices.b1];
    expect(await download(fx.ids.staff, ids)).toEqual({ jobId: 'job-1' });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(queuedIds()).toEqual(ids);
  });

  it('queues a draft for staff', async () => {
    expect(await download(fx.ids.staff, [fx.invoices.aDraft])).toEqual({ jobId: 'job-1' });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('queues in-scope invoices for narrowed staff', async () => {
    expect(await download(fx.ids.narrowed, [fx.invoices.a1, fx.invoices.a2])).toEqual({ jobId: 'job-1' });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('refuses narrowed staff an out-of-scope invoice, alone or in a mixed list', async () => {
    await expectRefused(fx.ids.narrowed, [fx.invoices.b1]);
    await expectRefused(fx.ids.narrowed, [fx.invoices.a1, fx.invoices.b1]);
  });

  it('refuses portal users before looking at any id', async () => {
    const lists = [
      [fx.invoices.b1],
      [fx.invoices.aDraft],
      [fx.invoices.a1, fx.invoices.b1],
      [fx.invoices.a1],
      ['not-an-id'],
    ];
    for (const ids of lists) {
      const result = await download(fx.ids.portal, ids);
      expect(result).toMatchObject({ messageKey: 'msp/billing:errors.permissions.clientPortalUnavailable' });
    }
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('refuses another tenant\'s invoice, alone or mixed with a valid one', async () => {
    await expectRefused(fx.ids.staff, [fx.invoices.otherTenant]);
    await expectRefused(fx.ids.staff, [fx.invoices.a1, fx.invoices.otherTenant]);
  });

  it('answers every refused request with the same error', async () => {
    const results = [
      await expectRefused(fx.ids.narrowed, [fx.invoices.b1]),
      await expectRefused(fx.ids.narrowed, [fx.invoices.a1, fx.invoices.b1]),
      await expectRefused(fx.ids.narrowed, [fx.invoices.otherTenant]),
      await expectRefused(fx.ids.narrowed, [uuidv4()]),
      await expectRefused(fx.ids.narrowed, ['not-an-id']),
    ];
    for (const result of results) expect(result).toEqual(results[0]);
  });

  it('queues a repeated id once', async () => {
    await download(fx.ids.staff, [fx.invoices.a1, fx.invoices.a1]);
    expect(queuedIds()).toEqual([fx.invoices.a1]);
  });

  it('reports a retryable failure when the narrowing rules cannot be loaded', async () => {
    await db.raw('ALTER TABLE authorization_bundle_assignments RENAME TO authorization_bundle_assignments_away');
    try {
      const result = await download(fx.ids.narrowed, [fx.invoices.a1]);
      expect(result).toMatchObject({ messageKey: 'msp/invoicing:errors.jobs.schedulePdfFailed' });
      expect(enqueue).not.toHaveBeenCalled();
    } finally {
      await db.raw('ALTER TABLE authorization_bundle_assignments_away RENAME TO authorization_bundle_assignments');
    }
  });

  it('keeps the billing read refusal for staff without it', async () => {
    const result = await download(fx.ids.noBilling, [fx.invoices.a1]);
    expect(result).toMatchObject({ messageKey: 'msp/billing:errors.permissions.billingRead' });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('applies the portal, tenant and permission rules in the helper itself', async () => {
    const check = async (userId: string, invoiceIds: string[]) => {
      const user = await fx.userFor(userId);
      return runWithTenant(fx.tenant, () => authorizeInvoicesForZip(db, fx.tenant, user, invoiceIds));
    };
    expect(await check(fx.ids.staff, [fx.invoices.a1, fx.invoices.a1.toUpperCase()])).toBe(true);
    expect(await check(fx.ids.portal, [fx.invoices.a1])).toBe(false);
    expect(await check(fx.ids.noBilling, [fx.invoices.a1])).toBe(false);
    const staff = await fx.userFor(fx.ids.staff);
    expect(await authorizeInvoicesForZip(db, uuidv4(), staff, [fx.invoices.a1])).toBe(false);
  });

  it('checks a selection of 200 invoices for narrowed staff', async () => {
    const scoped = tenantDb(db, fx.tenant);
    const template = await scoped.table('invoices').where({ invoice_id: fx.invoices.a1 }).first();
    const ids = Array.from({ length: 200 }, () => uuidv4());
    await scoped.table('invoices').insert(ids.map((invoiceId, index) => ({
      tenant: fx.tenant,
      invoice_id: invoiceId,
      invoice_number: `ZIP-BULK-${index}`,
      invoice_date: template.invoice_date,
      due_date: template.due_date,
      subtotal: 100,
      tax: 0,
      total_amount: 100,
      status: 'sent',
      client_id: fx.clients.a,
      currency_code: 'USD',
    })));

    const startedAt = Date.now();
    expect(await download(fx.ids.narrowed, ids)).toEqual({ jobId: 'job-1' });
    process.stdout.write(`INVOICE_ZIP_200_MS ${Date.now() - startedAt}\n`);
    expect(queuedIds()).toEqual(ids);

    enqueue.mockClear();
    await expectRefused(fx.ids.narrowed, [...ids, fx.invoices.b1]);
  });
});
