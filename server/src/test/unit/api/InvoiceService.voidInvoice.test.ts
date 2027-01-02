/**
 * InvoiceService.voidInvoice — thin API wrapper over invoiceVoidCore
 * (alga-2026-0003005). The core's own behavior (hour blocks, credit claw-back)
 * is covered by its suites; here the core is mocked and the wiring is pinned:
 * permission gates, lock order / lockedInvoice hand-off, blocker -> ConflictError,
 * rollback on refusal, audit row, post-commit enqueue gating.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  granted: new Set<string>(),
  invoice: null as any,
  /** Ordered trace of lock / core / audit calls. */
  trace: [] as string[],
  connected: false,
  exportInProgress: false,
  /** Structured refusal from the shared blocker: stable code + human sentence. */
  blocker: null as { code: string; message: string; messageKey?: string } | null,
  voidOutcome: { ok: true } as { ok: true } | { ok: false; error: string },
  mapping: null as any,
  revokeRemoteMutateInTransaction: false,
  principalGrants: new Set<string>(),
  revokePrincipalOnly: false,
}));

const mocks = vi.hoisted(() => ({
  voidCore: vi.fn(),
  enqueue: vi.fn(),
  audit: vi.fn(),
  accountingAudit: vi.fn(async () => undefined),
}));

vi.mock('../../../lib/auth/rbac', () => ({
  hasPermission: async (user: any, resource: string, action: string, conn?: any) => {
    if (conn?.isTrx && state.revokeRemoteMutateInTransaction && action === 'remote_mutate'
      && (!state.revokePrincipalOnly || user.user_id === 'principal')) return false;
    const grants = user.user_id === 'principal' ? state.principalGrants : state.granted;
    return grants.has(`${resource}:${action}`);
  },
}));

vi.mock('@alga-psa/users/actions', async (importOriginal) => ({
  ...await importOriginal<object>(),
  findUserByIdForApi: async () => ({ user_id: 'principal', tenant: 'tenant-1', user_type: 'service' }),
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual: any = await importOriginal();
  const table = (name: string) => {
    const b: any = {
      where: () => b,
      forUpdate: () => {
        state.trace.push(`lock:${name}`);
        return b;
      },
      first: async () => {
        if (name === 'invoices') return state.invoice ? { ...state.invoice } : undefined;
        if (name === 'tenant_external_entity_mappings') return state.mapping;
        return undefined;
      },
    };
    return b;
  };
  return {
    ...actual,
    withTransaction: async (_knex: unknown, cb: (trx: unknown) => unknown) => {
      state.trace.push('tx:begin');
      try {
        const result = await cb({ isTrx: true });
        state.trace.push('tx:commit');
        return result;
      } catch (error) {
        state.trace.push('tx:rollback');
        throw error;
      }
    },
    tenantDb: () => ({ table }),
    writeAccountingAudit: (...args: any[]) => mocks.accountingAudit(...args),
  };
});

vi.mock('../../../lib/logging/auditLog', () => ({
  auditLog: async (_trx: unknown, params: any) => {
    state.trace.push('audit');
    mocks.audit(params);
  },
}));
vi.mock('../../../lib/eventBus/publishers', () => ({
  publishEvent: vi.fn(),
  publishUnregisteredEventType: vi.fn(),
  publishWorkflowEvent: vi.fn(),
}));
vi.mock('@alga-psa/billing/lib/invoiceVoidCore', () => ({
  findLocalVoidBlocker: vi.fn(async () => state.blocker),
  voidInvoiceLocally: async (...args: any[]) => {
    state.trace.push('core');
    return mocks.voidCore(...args);
  },
}));
vi.mock('@alga-psa/billing/services/accountingSync/invoiceExportGuards', () => ({
  assertInvoiceNotExported: vi.fn(),
  findInvoiceVoidStateRefusal: vi.fn(async (_knex, _tenant, _invoiceId, invoice) => {
    if (invoice.status === 'cancelled') return 'Invoice is already voided.';
    if (state.exportInProgress) {
      return 'An accounting export is being prepared for this invoice. Wait for it to finish before voiding it.';
    }
    return invoice.finalized_at ? null : 'Drafts must be deleted, not voided.';
  }),
}));
vi.mock('@alga-psa/billing/services/accountingSync/accountingSyncSettings', () => ({
  hasConnectedQboRealm: vi.fn(async () => state.connected),
}));
vi.mock('@alga-psa/billing/services/accountingSync/syncProducers', () => ({
  enqueueInvoiceVoid: (...args: any[]) => mocks.enqueue(...args),
}));
vi.mock('@alga-psa/billing/services/autopayBridge', () => ({
  signalAutopayInvoiceSettled: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/billing/services', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  notifyInvoiceTerminalStatus: vi.fn(async () => undefined),
}));

import { InvoiceService } from '../../../lib/api/services/InvoiceService';

const VOID_REMOTE_MUTATE_DENIAL =
  'Permission denied: voiding invoices while the accounting integration is connected requires the accounting remote-mutate permission.';

const context = (overrides: Record<string, unknown> = {}) =>
  ({ tenant: 'tenant-1', userId: 'user-1', user: { user_id: 'user-1', user_type: 'internal' }, ...overrides }) as any;

describe('InvoiceService.voidInvoice', () => {
  let service: InvoiceService;

  beforeEach(() => {
    vi.clearAllMocks();
    state.granted = new Set(['invoice:void', 'accounting_integrations:remote_mutate']);
    state.principalGrants = new Set(state.granted);
    state.invoice = {
      invoice_id: 'inv-1',
      client_id: 'client-1',
      status: 'sent',
      finalized_at: '2026-01-01',
      total_amount: 100,
      credit_applied: 5,
    };
    state.trace = [];
    state.connected = false;
    state.exportInProgress = false;
    state.blocker = null;
    state.voidOutcome = { ok: true };
    state.mapping = null;
    state.revokeRemoteMutateInTransaction = false;
    state.revokePrincipalOnly = false;
    mocks.voidCore.mockImplementation(async () => state.voidOutcome);

    service = new InvoiceService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: {} });
    vi.spyOn(service as any, 'getInvoiceRecurringProvenance').mockResolvedValue(null);
    vi.spyOn(service as any, 'loadInvoice').mockResolvedValue({ invoice_id: 'inv-1', status: 'cancelled' } as any);
  });

  it('locks the row FIRST, hands the re-read row to the core as lockedInvoice, audits, and returns the invoice', async () => {
    const result = await service.voidInvoice('inv-1', context(), { reason: '  duplicate  ' });

    expect(result).toMatchObject({ invoice_id: 'inv-1', status: 'cancelled' });
    // Lock order contract: invoice row lock precedes the core (which locks credit rows).
    expect(state.trace).toEqual(['tx:begin', 'lock:invoices', 'core', 'audit', 'tx:commit']);
    const params = mocks.voidCore.mock.calls[0][2];
    expect(params).toMatchObject({
      reason: 'duplicate',
      actorUserId: 'user-1',
      invoice: expect.objectContaining({ invoice_id: 'inv-1', total_amount: 100, status: 'sent', credit_applied: 5 }),
    });
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        recordId: 'inv-1',
        tableName: 'invoices',
        details: expect.objectContaining({ action: 'invoice.voided', reason: 'duplicate', previous_status: 'sent' }),
      })
    );
  });

  it('enqueues the remote void only with the actor remote-mutate capability', async () => {
    await service.voidInvoice('inv-1', context());
    expect(mocks.enqueue).toHaveBeenCalledWith(expect.anything(), 'tenant-1', 'inv-1', {
      actorUserId: 'user-1',
      allowRemoteMutate: true,
    });

    mocks.enqueue.mockClear();
    state.granted = new Set(['invoice:void']);
    await service.voidInvoice('inv-1', context());
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it('audits the remote-affecting branch in the same transaction when a mapping exists and the actor may mutate remotely', async () => {
    state.mapping = { id: 'm1', external_entity_id: 'qbo-9' };
    await service.voidInvoice('inv-1', context());
    expect(mocks.accountingAudit).toHaveBeenCalledWith(
      expect.anything(),
      'tenant-1',
      'accounting_remote_void',
      expect.objectContaining({ recordId: 'qbo-9' })
    );
  });

  it.each(['fast check', 'locked recheck'])('denies delegated remote mutation at the %s', async (point) => {
    state.connected = true;
    if (point === 'fast check') state.principalGrants.delete('accounting_integrations:remote_mutate');
    else {
      state.revokeRemoteMutateInTransaction = true;
      state.revokePrincipalOnly = true;
    }

    await expect(service.voidInvoice('inv-1', context({ viaPrincipalUserId: 'principal' })))
      .rejects.toMatchObject({ statusCode: 403, message: VOID_REMOTE_MUTATE_DENIAL });
    expect(state.trace.includes('lock:invoices')).toBe(point === 'locked recheck');
    expect(mocks.voidCore).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it('enqueues a delegated void when both actors hold both grants', async () => {
    state.connected = true;
    await service.voidInvoice('inv-1', context({ viaPrincipalUserId: 'principal' }));
    expect(mocks.enqueue).toHaveBeenCalledWith(expect.anything(), 'tenant-1', 'inv-1', {
      actorUserId: 'user-1', allowRemoteMutate: true,
    });
  });

  it.each([
    [true, false], [false, true],
  ])('requires both delegated read grants (effective %s, principal %s)', async (effective, principal) => {
    if (effective) state.granted.add('invoice:read');
    if (principal) state.principalGrants.add('invoice:read');
    await expect(service.getById('inv-1', context({ viaPrincipalUserId: 'principal' })))
      .rejects.toMatchObject({ statusCode: 403 });
    expect((service as any).loadInvoice).not.toHaveBeenCalled();
  });

  it('accepts a delegated read only when both actors hold invoice:read', async () => {
    state.granted.add('invoice:read');
    state.principalGrants.add('invoice:read');
    await expect(service.getById('inv-1', context({ viaPrincipalUserId: 'principal' })))
      .resolves.toMatchObject({ invoice_id: 'inv-1' });
  });

  it('rejects a bare internal user ID with an explicit authorization error', async () => {
    await expect(service.getById('inv-1', context({ user: undefined }))).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringContaining('authenticated user context'),
    });
    expect((service as any).loadInvoice).not.toHaveBeenCalled();
  });

  describe('guards', () => {
    it('requires invoice:void even when the actor has invoice:update', async () => {
      state.granted = new Set(['invoice:update']);
      await expect(service.voidInvoice('inv-1', context())).rejects.toMatchObject({ statusCode: 403 });
      expect(mocks.voidCore).not.toHaveBeenCalled();
    });

    it('refuses client-portal principals', async () => {
      await expect(
        service.voidInvoice('inv-1', context({ user: { user_id: 'u', user_type: 'client' } }))
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('404s a missing invoice', async () => {
      state.invoice = null;
      await expect(service.voidInvoice('inv-1', context())).rejects.toMatchObject({ statusCode: 404 });
    });

    it('409s a draft and an already-voided invoice', async () => {
      state.invoice = { ...state.invoice, finalized_at: null, status: 'draft' };
      await expect(service.voidInvoice('inv-1', context())).rejects.toMatchObject({
        statusCode: 409,
        message: 'Drafts must be deleted, not voided.',
      });

      state.invoice = { ...state.invoice, finalized_at: '2026-01-01', status: 'cancelled' };
      await expect(service.voidInvoice('inv-1', context())).rejects.toMatchObject({
        statusCode: 409,
        message: 'Invoice is already voided.',
      });
      expect(mocks.voidCore).not.toHaveBeenCalled();
    });

    // The sentence names WHERE the payments came from, so the caller knows
    // whether to reverse them here or fix them in the accounting system
    // (alga-2026-0003364: 'Unwind payments before voiding.' was unactionable).
    it('refuses a paid invoice (recorded payments) with the canonical blocker as a 409', async () => {
      state.blocker = {
        code: 'payments_recorded',
        message: 'This invoice has payments from your accounting system (QuickBooks payment 3547). Delete or edit them there and the next sync will reverse them here, or reverse them in AlgaPSA only.',
        messageKey: 'msp/invoicing:errors.void.paymentsRecordedIntegration',
      };
      await expect(service.voidInvoice('inv-1', context())).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringContaining('QuickBooks payment 3547'),
      });
      expect(state.trace).toEqual([]); // fast-fail: no transaction opened
      expect(mocks.voidCore).not.toHaveBeenCalled();
    });

    it('refuses a credit note with applied credit', async () => {
      state.blocker = {
        code: 'credit_note_credit_applied',
        message: 'This credit note has applied credit. Unapply the credit before voiding.',
      };
      await expect(service.voidInvoice('inv-1', context())).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringContaining('applied credit'),
      });
    });

    it('turns a core refusal (used hour block) into a 409 and rolls back without auditing', async () => {
      state.voidOutcome = { ok: false, error: 'An hour block from this invoice has been used and cannot be voided.' };
      await expect(service.voidInvoice('inv-1', context())).rejects.toMatchObject({
        statusCode: 409,
        message: 'An hour block from this invoice has been used and cannot be voided.',
      });
      expect(state.trace).toEqual(['tx:begin', 'lock:invoices', 'core', 'tx:rollback']);
      expect(mocks.audit).not.toHaveBeenCalled();
      expect(mocks.enqueue).not.toHaveBeenCalled();
    });

    it('refuses while an accounting export is being prepared', async () => {
      state.exportInProgress = true;
      await expect(service.voidInvoice('inv-1', context())).rejects.toMatchObject({ statusCode: 409 });
      expect(mocks.voidCore).not.toHaveBeenCalled();
    });

    it('denies without accounting_integrations:remote_mutate when an integration is connected (fast-fail, identical text to the action)', async () => {
      state.granted = new Set(['invoice:void']);
      state.connected = true;
      await expect(service.voidInvoice('inv-1', context())).rejects.toMatchObject({
        statusCode: 403,
        message: VOID_REMOTE_MUTATE_DENIAL,
      });
      expect(state.trace).toEqual([]);
    });

    it('re-checks remote-mutate under the lock (capability revoked / connection added mid-flight)', async () => {
      state.connected = false;
      // The actor holds remote_mutate at the fast-fail, so the fast-fail never consults the connection
      // (short-circuit). Under the lock the capability is revoked AND a connection has appeared: the
      // first hasConnectedQboRealm call is the in-transaction one.
      const settings = await import('@alga-psa/billing/services/accountingSync/accountingSyncSettings');
      vi.mocked(settings.hasConnectedQboRealm).mockResolvedValueOnce(true);
      state.revokeRemoteMutateInTransaction = true;

      await expect(service.voidInvoice('inv-1', context())).rejects.toMatchObject({
        statusCode: 403,
        message: VOID_REMOTE_MUTATE_DENIAL,
      });
      expect(state.trace).toEqual(['tx:begin', 'lock:invoices', 'tx:rollback']);
      expect(mocks.voidCore).not.toHaveBeenCalled();
    });

    it('allows invoice:update alone on an unconnected tenant', async () => {
      state.granted = new Set(['invoice:void']);
      await expect(service.voidInvoice('inv-1', context())).resolves.toBeDefined();
    });
  });
});
