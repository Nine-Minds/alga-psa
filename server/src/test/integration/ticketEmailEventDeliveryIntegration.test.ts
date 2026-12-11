import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { tenantDb } from '@alga-psa/db';
import { EmailProviderError } from '@alga-psa/types';
import { COMMENT_EMAIL_LEDGER } from '@shared/lib/deliveryLedger';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { sendEventEmail, type SendEmailParams } from '../../lib/notifications/sendEventEmail';

const state = vi.hoisted(() => ({
  db: null as Knex | null,
  send: vi.fn(),
}));

vi.mock('../../lib/db/db', () => ({
  getConnection: async () => {
    if (!state.db) throw new Error('Ticket email integration database has not been initialized.');
    return state.db;
  },
}));
vi.mock('@alga-psa/email', () => ({
  TenantEmailService: { getInstance: () => ({ sendEmail: state.send }) },
  StaticTemplateProcessor: class {
    constructor(public subject: string, public html: string, public text: string) {}
  },
}));
vi.mock('@alga-psa/notifications/notifications/emailLocaleResolver', () => ({
  getUserInfoForEmail: async () => null,
  resolveEmailLocale: async () => 'en',
}));
vi.mock('../../lib/notifications/emailTemplateLookup', () => ({
  lookupEmailTemplate: async () => ({
    source: 'system',
    template: { id: 'template', name: 'ticket-closed', subject: 'Ticket closed', html_content: '<p>Resolution</p>' },
  }),
}));

describe('ticket event email delivery claims', () => {
  let db: Knex;
  let params: SendEmailParams;
  const deliveries = () => tenantDb(db, params.tenantId).table('ticket_email_event_deliveries');

  beforeAll(async () => {
    db = await createTestDbConnection({ runSeeds: false });
    state.db = db;
  });

  afterAll(async () => {
    state.db = null;
    await db?.destroy();
  });

  beforeEach(() => {
    params = {
      tenantId: randomUUID(),
      ticketEmailEventId: randomUUID(),
      mailClass: 'ticket',
      to: 'assigned@example.com',
      cc: [{ email: 'copied@example.com' }],
      bcc: [{ email: 'blind@example.com' }],
      template: 'ticket-closed',
      subject: 'Ticket closed',
      context: {},
      locale: 'en',
    };
    state.send.mockReset().mockResolvedValue({ success: true });
  });

  it('claims the combined To/Cc/Bcc envelope and never sends it twice on replay', async () => {
    const expected = [params.to, 'copied@example.com', 'blind@example.com'];
    await expect(sendEventEmail(params)).resolves.toEqual(expected);
    await expect(sendEventEmail(params)).resolves.toEqual(expect.arrayContaining(expected));
    expect(state.send).toHaveBeenCalledTimes(1);
    expect(state.send).toHaveBeenCalledWith(expect.objectContaining({
      to: params.to, cc: params.cc, bcc: params.bcc, revalidateCommentOnRetry: true,
    }));
    expect(await deliveries().select('state', 'attempts')).toEqual([
      { state: 'sent', attempts: 1 }, { state: 'sent', attempts: 1 }, { state: 'sent', attempts: 1 },
    ]);
  });

  it('retries a definitely-not-sent failure through the same claims', async () => {
    state.send.mockRejectedValueOnce(new EmailProviderError('Rate limited', 'test', 'test', true, 'RATE_LIMITED', {
      definitelyNotSent: true, retryAfterMs: 1200,
    }));
    await expect(sendEventEmail(params)).rejects.toMatchObject({ isRetryable: true });
    expect(await deliveries().select('state')).toEqual([{ state: 'failed' }, { state: 'failed' }, { state: 'failed' }]);
    await sendEventEmail(params);
    expect(state.send).toHaveBeenCalledTimes(2);
    expect(await deliveries().select('state', 'attempts')).toEqual([
      { state: 'sent', attempts: 2 }, { state: 'sent', attempts: 2 }, { state: 'sent', attempts: 2 },
    ]);
  });

  it('does not resend an unknown provider outcome, even when the provider labels it retryable', async () => {
    state.send.mockRejectedValueOnce(new EmailProviderError('Connection lost', 'test', 'test', true, 'TIMEOUT'));
    await expect(sendEventEmail(params)).rejects.toMatchObject({ isRetryable: false, metadata: { requiresReconciliation: true } });
    await expect(sendEventEmail(params)).rejects.toMatchObject({ isRetryable: false, errorCode: 'TICKET_EMAIL_RECONCILIATION_REQUIRED' });
    expect(state.send).toHaveBeenCalledTimes(1);
    expect(await deliveries().select('state', 'requires_reconciliation')).toEqual([
      { state: 'sending', requires_reconciliation: true },
      { state: 'sending', requires_reconciliation: true },
      { state: 'sending', requires_reconciliation: true },
    ]);
  });

  it('rolls back fresh envelope claims when a copied recipient has an unresolved reservation', async () => {
    params.bcc = [{ email: 'z-unknown@example.com' }];
    await deliveries().insert({
      tenant: params.tenantId, event_id: params.ticketEmailEventId, recipient: 'z-unknown@example.com', state: 'sending',
    });
    await expect(sendEventEmail(params)).rejects.toMatchObject({ errorCode: 'TICKET_EMAIL_RECONCILIATION_REQUIRED' });
    expect(state.send).not.toHaveBeenCalled();
    expect(await deliveries().select('recipient', 'state', 'requires_reconciliation')).toEqual([
      { recipient: 'z-unknown@example.com', state: 'sending', requires_reconciliation: true },
    ]);
  });

  it('omits previously delivered copies from a different envelope without exposing Bcc', async () => {
    await sendEventEmail({ ...params, to: ' COPIED@Example.com ', cc: undefined, bcc: undefined });
    await sendEventEmail(params);
    expect(state.send.mock.calls[1][0]).toMatchObject({ to: params.to, bcc: params.bcc });
    expect(state.send.mock.calls[1][0].cc).toBeUndefined();
    expect(await deliveries().where({ recipient: 'copied@example.com' }).first()).toMatchObject({ state: 'sent', attempts: 1 });
  });

  it('does not silently resend the To recipient or expose new Bcc when a replay changes its envelope', async () => {
    await sendEventEmail({ ...params, cc: undefined, bcc: undefined });
    await expect(sendEventEmail(params)).rejects.toMatchObject({ errorCode: 'TICKET_EMAIL_ENVELOPE_CHANGED' });
    expect(state.send).toHaveBeenCalledTimes(1);
    expect(await deliveries().orderBy('recipient').select('recipient', 'state', 'requires_reconciliation', 'error_code')).toEqual([
      { recipient: params.to, state: 'sent', requires_reconciliation: false, error_code: null },
      { recipient: 'blind@example.com', state: 'sending', requires_reconciliation: true, error_code: 'TICKET_EMAIL_ENVELOPE_CHANGED' },
      { recipient: 'copied@example.com', state: 'sending', requires_reconciliation: true, error_code: 'TICKET_EMAIL_ENVELOPE_CHANGED' },
    ]);
    await expect(sendEventEmail(params)).rejects.toMatchObject({ errorCode: 'TICKET_EMAIL_RECONCILIATION_REQUIRED' });
    expect(state.send).toHaveBeenCalledTimes(1);
  });

  it('does not suppress a later event or another tenant using the same address', async () => {
    await sendEventEmail(params);
    await sendEventEmail({ ...params, ticketEmailEventId: randomUUID() });
    await sendEventEmail({ ...params, tenantId: randomUUID() });
    expect(state.send).toHaveBeenCalledTimes(3);
  });

  it.each(['sent', 'sending'] as const)('retains the existing attachment/co-managed delivery guard (%s)', async existingState => {
    params.cc = undefined;
    params.bcc = undefined;
    const commentId = randomUUID();
    params.delivery = { ledger: COMMENT_EMAIL_LEDGER, key: { comment_id: commentId, recipient: params.to } };
    await tenantDb(db, params.tenantId).table(COMMENT_EMAIL_LEDGER.table).insert({
      tenant: params.tenantId, comment_id: commentId, recipient: params.to, state: existingState,
    });
    if (existingState === 'sent') {
      await expect(sendEventEmail(params)).resolves.toEqual([params.to]);
    } else {
      await expect(sendEventEmail(params)).rejects.toMatchObject({ errorCode: 'COMMENT_DELIVERY_RECONCILIATION_REQUIRED' });
    }
    expect(state.send).not.toHaveBeenCalled();
    expect(await deliveries().select('state', 'requires_reconciliation')).toEqual([
      { state: existingState, requires_reconciliation: existingState === 'sending' },
    ]);
  });

  it('confirms only the To copy from an existing sent comment delivery and flags fresh Cc/Bcc claims', async () => {
    const commentId = randomUUID();
    params.delivery = { ledger: COMMENT_EMAIL_LEDGER, key: { comment_id: commentId, recipient: params.to } };
    await tenantDb(db, params.tenantId).table(COMMENT_EMAIL_LEDGER.table).insert({
      tenant: params.tenantId, comment_id: commentId, recipient: params.to, state: 'sent',
    });
    await expect(sendEventEmail(params)).resolves.toEqual([params.to]);
    expect(state.send).not.toHaveBeenCalled();
    expect(await deliveries().orderBy('recipient').select('recipient', 'state', 'requires_reconciliation')).toEqual([
      { recipient: params.to, state: 'sent', requires_reconciliation: false },
      { recipient: 'blind@example.com', state: 'sending', requires_reconciliation: true },
      { recipient: 'copied@example.com', state: 'sending', requires_reconciliation: true },
    ]);
  });

  it('does not send concurrently while the original envelope is in flight', async () => {
    let release!: () => void;
    let started!: () => void;
    const providerStarted = new Promise<void>(resolve => { started = resolve; });
    const providerReady = new Promise<void>(resolve => { release = resolve; });
    state.send.mockImplementationOnce(async () => {
      started();
      await providerReady;
      return { success: true };
    });
    const first = sendEventEmail(params);
    try {
      await providerStarted;
      await expect(sendEventEmail(params)).rejects.toMatchObject({ errorCode: 'TICKET_EMAIL_RECONCILIATION_REQUIRED' });
    } finally {
      release();
      await first;
    }
    expect(state.send).toHaveBeenCalledTimes(1);
    expect(await deliveries().select('state', 'requires_reconciliation')).toEqual([
      { state: 'sent', requires_reconciliation: false },
      { state: 'sent', requires_reconciliation: false },
      { state: 'sent', requires_reconciliation: false },
    ]);
  });

});
