/** S27: the server actions in front of the email engine. The engine itself is covered in
 * emailConversationStorage.integration.test.ts. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as engine from '@alga-psa/ee-email-conversations';
import * as actions from '../../lib/emailConversations/actions';

const session = vi.hoisted(() => ({ apiKey: false, db: { connection: true } }));
vi.mock('@alga-psa/auth', () => ({
  getApiKeyUserOverride: () => (session.apiKey ? { user_id: 'api-user' } : null),
  withAuth: (action: (...args: unknown[]) => unknown) => (...args: unknown[]) =>
    action({ user_id: 'session-user' }, { tenant: 'session-tenant' }, ...args),
}));
vi.mock('@alga-psa/db', () => ({ getConnection: vi.fn(async () => session.db) }));
vi.mock('@alga-psa/core/logger', () => ({ default: { error: vi.fn() } }));
vi.mock('@alga-psa/conversations/files/storage', () => ({
  createConversationFileStorage: vi.fn((tenant: string) => ({ tenant })),
}));
vi.mock('@alga-psa/tickets/lib/conversations/registerTicketConversationAccess', () => ({}));
vi.mock('@alga-psa/ee-email-conversations', () => ({
  closeEmailConversationSend: vi.fn(), confirmEmailConversationSend: vi.fn(), createTicketEmailConversation: vi.fn(),
  deliverEmailConversationSend: vi.fn(), prepareEmailConversationSend: vi.fn(), readEmailConversationComposer: vi.fn(),
  readEmailConversationCreation: vi.fn(), readEmailConversationSendStates: vi.fn(), reconcileEmailConversationSends: vi.fn(),
  retryEmailConversationSend: vi.fn(),
}));

const mocked = vi.mocked(engine);
const actor = { tenant: 'session-tenant', userId: 'session-user' };
const storage = { tenant: 'session-tenant' };
const review = { operationId: 'operation', envelopeHash: 'hash', revision: 2 };

const calls: [string, () => Promise<unknown>, keyof typeof engine][] = [
  ['creation options', () => actions.getEmailConversationCreation('ticket'), 'readEmailConversationCreation'],
  ['creation', () => actions.createEmailConversation('ticket', {
    name: 'Vendor', audience: 'organization_private', creationOperationId: 'c', mailboxId: 'm', subject: 's',
  }), 'createTicketEmailConversation'],
  ['composer context', () => actions.getEmailConversationComposer('conversation'), 'readEmailConversationComposer'],
  ['review', () => actions.prepareEmailSend('conversation', 2), 'prepareEmailConversationSend'],
  ['send', () => actions.sendReviewedEmail(review), 'confirmEmailConversationSend'],
  ['send states', () => actions.getEmailSendStates('ticket', 'conversation'), 'readEmailConversationSendStates'],
  ['retry', () => actions.retryEmailSend('operation', true), 'retryEmailConversationSend'],
  ['close', () => actions.closeEmailSend('operation'), 'closeEmailConversationSend'],
];

beforeEach(() => {
  vi.clearAllMocks();
  session.apiKey = false;
  mocked.confirmEmailConversationSend.mockResolvedValue({ status: 'confirmed', commentId: 'c', threadId: 't' });
  mocked.retryEmailConversationSend.mockResolvedValue({ operationId: 'next' });
  mocked.deliverEmailConversationSend.mockResolvedValue({ status: 'sent' });
  mocked.reconcileEmailConversationSends.mockResolvedValue();
});

describe('email conversation actions', () => {
  it.each(calls)('refuses an API key for %s', async (_label, call, name) => {
    session.apiKey = true;
    expect(await call()).toEqual({ ok: false, code: 'CONVERSATION_FORBIDDEN' });
    expect(mocked[name]).not.toHaveBeenCalled();
    expect(mocked.deliverEmailConversationSend).not.toHaveBeenCalled();
  });

  it.each(calls)('takes tenant and user from the session for %s', async (_label, call, name) => {
    await call();
    const [db, who] = vi.mocked(mocked[name] as (...args: unknown[]) => unknown).mock.calls[0];
    expect(db).toBe(session.db);
    expect(who).toEqual(actor);
  });

  it('ignores a tenant or author smuggled into a request', async () => {
    const smuggled = { tenant: 'other', userId: 'other' };
    await actions.createEmailConversation('ticket', {
      name: 'Vendor', audience: 'organization_private', creationOperationId: 'c', mailboxId: 'm', subject: 's',
      ...smuggled,
    });
    await actions.sendReviewedEmail({ ...review, ...smuggled });
    expect(mocked.createTicketEmailConversation).toHaveBeenCalledWith(session.db, actor, 'ticket',
      { name: 'Vendor', audience: 'organization_private', creationOperationId: 'c', mailboxId: 'm', subject: 's' });
    expect(mocked.confirmEmailConversationSend).toHaveBeenCalledWith(session.db, actor, review, storage);
  });

  it.each(['ConversationError', 'ConversationFileError', 'EmailConversationError'])(
    'returns the code of a %s, whichever copy of the class threw it', async (name) => {
      mocked.prepareEmailConversationSend.mockRejectedValue(Object.assign(new Error('refused'), { name, code: 'A_CODE' }));
      expect(await actions.prepareEmailSend('conversation', 2)).toEqual({ ok: false, code: 'A_CODE' });
    });

  it.each([
    new Error('database is down'),
    Object.assign(new Error('unique violation'), { code: '23505' }),
  ])('rethrows an unexpected error: %s', async (failure) => {
    mocked.prepareEmailConversationSend.mockRejectedValue(failure);
    await expect(actions.prepareEmailSend('conversation', 2)).rejects.toBe(failure);
  });

  it('starts delivery only for a confirmed review', async () => {
    expect(await actions.sendReviewedEmail(review)).toEqual({ ok: true, result: { status: 'confirmed' } });
    expect(mocked.deliverEmailConversationSend).toHaveBeenCalledWith(session.db, 'session-tenant', 'operation', storage);

    mocked.deliverEmailConversationSend.mockClear();
    mocked.confirmEmailConversationSend.mockResolvedValue({ status: 'new_review_required' });
    expect(await actions.sendReviewedEmail(review)).toEqual({ ok: true, result: { status: 'new_review_required' } });
    expect(mocked.deliverEmailConversationSend).not.toHaveBeenCalled();
  });

  it('does not fail or wait for a send whose delivery fails', async () => {
    mocked.deliverEmailConversationSend.mockRejectedValue(new Error('transport'));
    expect(await actions.sendReviewedEmail(review)).toEqual({ ok: true, result: { status: 'confirmed' } });
    mocked.deliverEmailConversationSend.mockReturnValue(new Promise(() => {}));
    expect(await actions.sendReviewedEmail(review)).toEqual({ ok: true, result: { status: 'confirmed' } });
  });

  it('delivers the new attempt after a retry', async () => {
    expect(await actions.retryEmailSend('operation', true)).toEqual({ ok: true, result: null });
    expect(mocked.retryEmailConversationSend).toHaveBeenCalledWith(session.db, actor,
      { operationId: 'operation', acceptDuplicate: true });
    expect(mocked.deliverEmailConversationSend).toHaveBeenCalledWith(session.db, 'session-tenant', 'next', storage);
  });

  it('starts recovery after closing an unknown send, and not when closing is refused', async () => {
    mocked.reconcileEmailConversationSends.mockRejectedValue(new Error('later'));
    expect(await actions.closeEmailSend('operation')).toEqual({ ok: true, result: null });
    expect(mocked.reconcileEmailConversationSends).toHaveBeenCalledWith(session.db, expect.any(Function), 'session-tenant');

    mocked.reconcileEmailConversationSends.mockClear();
    mocked.closeEmailConversationSend.mockRejectedValue(
      Object.assign(new Error('no'), { name: 'EmailConversationError', code: 'EMAIL_SEND_NOT_RETRYABLE' }));
    expect(await actions.closeEmailSend('operation')).toEqual({ ok: false, code: 'EMAIL_SEND_NOT_RETRYABLE' });
    expect(mocked.reconcileEmailConversationSends).not.toHaveBeenCalled();
  });
});
