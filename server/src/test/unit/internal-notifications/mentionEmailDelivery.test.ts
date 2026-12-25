import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import Handlebars from 'handlebars';
import { EmailProviderError } from '@alga-psa/types';

const state = vi.hoisted(() => ({
  sendEventEmail: vi.fn(async () => undefined),
  queueReady: true,
  enqueue: vi.fn(async (_params: unknown, _options: { retryAfterMs?: number }) => undefined),
  settings: { is_enabled: true } as { is_enabled: boolean } | undefined,
  subtype: { id: 42, category_id: 7 } as { id: number; category_id: number } | undefined,
  subtypeSetting: undefined as { is_enabled: boolean } | undefined,
  categorySetting: undefined as { is_enabled: boolean } | undefined,
  preference: undefined as { is_enabled: boolean } | undefined,
  user: { email: 'mentioned@example.test', user_type: 'internal' } as { email: string; user_type: string } | undefined,
  recipient: { seat: false } as Record<string, unknown>,
  admitted: true,
  rendering: 'msp' as 'msp' | 'client',
  queries: {} as Record<string, number>,
  rewriteTicketImagesToCid: vi.fn(async ({ html }: { html: string }) => {
    const attachments: Array<{ filename: string; content: Buffer; cid: string }> = [];
    return { html, attachments, outcomes: [] };
  }),
}));

vi.mock('@alga-psa/shared/lib/notificationAudience', () => ({
  resolveTicketNotificationRecipients: vi.fn(async (_knex: unknown, _tenantId: string, _context: unknown, users: unknown[]) =>
    users.map(() => state.recipient)),
  selectAudienceContent: vi.fn(async () => ({ admitted: state.admitted })),
  recipientRendering: vi.fn(() => state.rendering),
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: (knex: Knex, tenantId: string) => {
    void tenantId;
    return { table: (name: string) => knex(name) };
  },
}));

vi.mock('@alga-psa/notifications/notifications/emailLocaleResolver', () => ({
  resolveInternalUserEmailLocales: async (_knex: unknown, _tenantId: string, userIds: string[]) =>
    new Map(userIds.map(userId => [userId, 'en'])),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../../lib/notifications/sendEventEmail', () => ({
  sendEventEmail: state.sendEventEmail,
}));

vi.mock('../../../lib/notifications/EventEmailRetryQueue', () => ({
  EventEmailRetryQueue: { getInstance: () => ({ isReady: () => state.queueReady, enqueue: state.enqueue }) },
}));

vi.mock('../../../lib/eventBus/subscribers/ticketCommentInlineImageEmail', () => ({
  rewriteTicketImagesToCid: state.rewriteTicketImagesToCid,
}));

const LONG_COMMENT =
  'Can you help? The printer on the second floor keeps dropping off the network every afternoon, '
  + 'and the front desk needs it back before the client visit tomorrow morning.';

function fakeDb() {
  type FakeQueryBuilder = {
    where: (criteria?: unknown) => FakeQueryBuilder;
    whereIn: (column: string, values: unknown[]) => FakeQueryBuilder;
    first: () => Promise<unknown>;
    select: () => Promise<unknown[]>;
  };

  const table = (name: string) => {
    const chain: FakeQueryBuilder = {
      where: () => chain,
      whereIn: () => chain,
      select: async () => {
        state.queries[name] = (state.queries[name] ?? 0) + 1;
        if (name === 'users') return state.user ? [{ user_id: 'user-1', ...state.user }] : [];
        if (name === 'user_notification_preferences') {
          return state.preference ? [{ user_id: 'user-1', is_enabled: state.preference.is_enabled }] : [];
        }
        return [];
      },
      first: async () => {
        state.queries[name] = (state.queries[name] ?? 0) + 1;
        if (name === 'notification_settings') return state.settings;
        if (name === 'notification_subtypes') return state.subtype;
        if (name === 'tenant_notification_subtype_settings') return state.subtypeSetting;
        if (name === 'tenant_notification_category_settings') return state.categorySetting;
        return undefined;
      },
    };
    return chain;
  };
  return ((name: string) => table(name)) as unknown as Knex;
}

import {
  deliverUserMentionEmail,
  prefetchMentionRecipients,
  type MentionEmailContext,
} from '../../../lib/notifications/mentionEmailDelivery';
import logger from '@alga-psa/core/logger';

async function deliver(input: MentionEmailContext) {
  const db = fakeDb();
  return deliverUserMentionEmail(db, 'tenant-1', 'user-1', input, await prefetchMentionRecipients(db, 'tenant-1', ['user-1']));
}

const DOCUMENT_MENTION: MentionEmailContext = {
  authorName: 'Alice Author', entityType: 'document', entityName: 'Runbook',
  url: '/msp/documents/doc-1', mailClass: 'general',
};
const providerError = (isRetryable: boolean) =>
  new EmailProviderError('Provider failure', 'test', 'test', isRetryable, 'TEST', { retryAfterMs: 1200 });

describe('deliverUserMentionEmail', () => {
  beforeEach(() => {
    state.sendEventEmail.mockReset().mockResolvedValue(undefined);
    state.enqueue.mockReset().mockResolvedValue(undefined);
    state.queueReady = true;
    vi.mocked(logger.warn).mockClear();
    vi.mocked(logger.error).mockClear();
    state.settings = { is_enabled: true };
    state.subtype = { id: 42, category_id: 7 };
    state.subtypeSetting = undefined;
    state.categorySetting = undefined;
    state.preference = undefined;
    state.user = { email: 'mentioned@example.test', user_type: 'internal' };
    state.recipient = { seat: false };
    state.admitted = true;
    state.rendering = 'msp';
    state.queries = {};
    state.rewriteTicketImagesToCid.mockReset();
    state.rewriteTicketImagesToCid.mockImplementation(async ({ html }) => ({ html, attachments: [], outcomes: [] }));
  });

  it.each(['client', 'service'])('never sends mention email to a %s user', async userType => {
    state.user = { email: 'mentioned@example.test', user_type: userType };

    await expect(deliver({
      authorName: 'Alice Author', entityType: 'ticket', entityName: '#T-42',
      url: '/msp/tickets/ticket-1', mailClass: 'ticket',
      ticketAudience: { ticketId: 'ticket-1', audience: 'organization_private' },
    })).resolves.toBe('skipped');
    expect(state.sendEventEmail).not.toHaveBeenCalled();
  });

  it.each([
    ['outside the comment audience', false, 'msp'],
    ['an external party on the ticket', true, 'client'],
  ] as const)('does not mail a seat technician %s', async (_label, admitted, rendering) => {
    state.recipient = { seat: true, userId: 'user-1', reader: { kind: 'requester', tenant: 'tenant-1' } };
    state.admitted = admitted;
    state.rendering = rendering;

    const delivered = await deliver({
      authorName: 'Alice Author',
      entityType: 'ticket',
      entityName: '#T-42',
      url: '/msp/tickets/ticket-1',
      mailClass: 'ticket',
      ticketAudience: { ticketId: 'ticket-1', audience: 'organization_private' },
    });

    expect(delivered).toBe('skipped');
    expect(state.sendEventEmail).not.toHaveBeenCalled();
  });

  it('sends through sendEventEmail with a ticket subtype and the full comment', async () => {
    const delivered = await deliver({
      authorName: 'Alice Author',
      entityType: 'ticket',
      entityName: '#T-42',
      contextName: 'Printer offline',
      commentContent: [{ type: 'paragraph', content: [{ type: 'text', text: LONG_COMMENT, styles: { bold: true } }] }],
      url: '/msp/tickets/ticket-1',
      mailClass: 'ticket',
      entityId: 'ticket-1',
      boardId: 'board-1',
    });

    expect(delivered).toBe('sent');
    expect(state.sendEventEmail).toHaveBeenCalledWith(expect.objectContaining({
      mailClass: 'ticket',
      boardId: 'board-1',
      tenantId: 'tenant-1',
      to: 'mentioned@example.test',
      template: 'user-mentioned',
      recipientUserId: 'user-1',
      notificationSubtypeId: 42,
      context: {
        mention: expect.objectContaining({
          author: 'Alice Author',
          entityName: '#T-42',
          contextName: 'Printer offline',
          isTicket: true,
          isTask: false,
          isDocument: false,
          url: '/msp/tickets/ticket-1',
        }),
        comment: expect.any(Object),
      },
    }));
    const { mention, comment } = (state.sendEventEmail.mock.calls[0] as unknown as [{ context: { mention: Record<string, string>; comment: { content: string; contentHtml: string } } }])[0].context;
    expect(LONG_COMMENT.length).toBeGreaterThan(100);
    expect(comment.contentHtml).toContain(`<strong>${LONG_COMMENT}</strong>`);
    expect(comment.content).toBe(comment.contentHtml);
    expect(mention.commentText).toContain(LONG_COMMENT);
  });

  it('honors the tenant notification master switch', async () => {
    state.settings = { is_enabled: false };

    const delivered = await deliver({
      authorName: 'Alice Author',
      entityType: 'document',
      entityName: 'Runbook',
      url: '/msp/documents/doc-1',
      mailClass: 'general',
    });

    expect(delivered).toBe('skipped');
    expect(state.sendEventEmail).not.toHaveBeenCalled();
  });

  it('honors the recipient personal preference', async () => {
    state.preference = { is_enabled: false };

    const delivered = await deliver({
      authorName: 'Alice Author',
      entityType: 'task comment',
      entityName: 'Replace printer',
      url: '/msp/projects/project-1/tasks/task-1',
      mailClass: 'project',
    });

    expect(delivered).toBe('skipped');
    expect(state.sendEventEmail).not.toHaveBeenCalled();
  });

  it('does not send, or resolve preferences, when the mentioned user has no email', async () => {
    state.user = undefined;

    const delivered = await deliver({
      authorName: 'Alice Author',
      entityType: 'document',
      entityName: 'Runbook',
      url: '/msp/documents/doc-1',
      mailClass: 'general',
    });

    expect(delivered).toBe('skipped');
    expect(state.sendEventEmail).not.toHaveBeenCalled();
    expect(state.queries.notification_subtypes).toBeUndefined();
  });

  it.each([
    ['subtype', () => { state.subtypeSetting = { is_enabled: false }; }],
    ['category', () => { state.categorySetting = { is_enabled: false }; }],
  ])('honors the tenant %s switch', async (_label, disable) => {
    disable();
    await expect(deliver(DOCUMENT_MENTION)).resolves.toBe('skipped');
    expect(state.sendEventEmail).not.toHaveBeenCalled();
  });

  it('reads the settings and the personal preferences once for the recipient set', async () => {
    await prefetchMentionRecipients(fakeDb(), 'tenant-1', ['user-1', 'user-2', 'user-3']);
    expect(state.queries.users).toBe(1);
    expect(state.queries.notification_subtypes).toBe(1);
    expect(state.queries.user_notification_preferences).toBe(1);
  });

  it('skips and warns when the subtype is missing', async () => {
    state.subtype = undefined;
    await expect(deliver(DOCUMENT_MENTION)).resolves.toBe('skipped');
    expect(state.sendEventEmail).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledOnce();
  });

  it('logs an ordinary delivery failure and reports it instead of throwing', async () => {
    state.sendEventEmail.mockRejectedValueOnce(new Error('mail transport failed'));
    await expect(deliver(DOCUMENT_MENTION)).resolves.toBe('failed');
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledOnce();
  });

  it('logs a non-retryable provider error without queueing it', async () => {
    state.sendEventEmail.mockRejectedValueOnce(providerError(false));
    await expect(deliver(DOCUMENT_MENTION)).resolves.toBe('failed');
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledOnce();
  });

  it('queues a retryable provider error with the delay the provider asked for', async () => {
    state.sendEventEmail.mockRejectedValueOnce(providerError(true));
    await expect(deliver(DOCUMENT_MENTION)).resolves.toBe('queued');
    expect(state.enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ to: 'mentioned@example.test', template: 'user-mentioned', recipientUserId: 'user-1' }),
      { retryAfterMs: 1200 },
    );
  });

  it.each([
    ['the queue is not ready', () => { state.queueReady = false; }],
    ['queueing fails', () => { state.enqueue.mockRejectedValueOnce(new Error('redis down')); }],
  ])('logs a retryable provider error when %s', async (_label, breakQueue) => {
    breakQueue();
    state.sendEventEmail.mockRejectedValueOnce(providerError(true));
    await expect(deliver(DOCUMENT_MENTION)).resolves.toBe('failed');
    expect(logger.error).toHaveBeenCalledOnce();
  });

  it('rewrites ticket images and forwards their attachments', async () => {
    const attachment = { filename: 'image.png', content: Buffer.from('image'), cid: 'image-1' };
    state.rewriteTicketImagesToCid.mockResolvedValueOnce({
      html: '<p><img src="cid:image-1"></p>', attachments: [attachment], outcomes: [],
    });
    await deliver({
      authorName: 'Alice Author', entityType: 'ticket', entityName: '#T-42',
      commentContent: 'A comment', url: '/msp/tickets/ticket-1', mailClass: 'ticket',
      ticketAudience: { ticketId: 'ticket-1', audience: 'organization_private' },
    });
    expect(state.rewriteTicketImagesToCid).toHaveBeenCalledOnce();
    expect(state.sendEventEmail).toHaveBeenCalledWith(expect.objectContaining({
      attachments: [attachment],
      context: expect.objectContaining({ comment: { content: '<p><img src="cid:image-1"></p>', contentHtml: '<p><img src="cid:image-1"></p>' } }),
    }));
  });

  it('sends the original comment if inline-image rewriting fails', async () => {
    state.rewriteTicketImagesToCid.mockRejectedValueOnce(new Error('image unavailable'));
    await deliver({
      authorName: 'Alice Author', entityType: 'ticket', entityName: '#T-42',
      commentContent: 'A comment', url: '/msp/tickets/ticket-1', mailClass: 'ticket',
      ticketAudience: { ticketId: 'ticket-1', audience: 'organization_private' },
    });
    expect(state.sendEventEmail).toHaveBeenCalledWith(expect.objectContaining({
      attachments: [],
      context: expect.objectContaining({ comment: expect.objectContaining({ contentHtml: expect.stringContaining('A comment') }) }),
    }));
  });

  it('escapes user-authored HTML and rejects unsafe link schemes', async () => {
    await deliver({
      authorName: 'Alice Author', entityType: 'task comment', entityName: 'Task',
      commentContent: [{ type: 'paragraph', content: [
        { type: 'text', text: '<script>alert(1)</script>' },
        { type: 'link', href: 'javascript:alert(1)', content: [{ type: 'text', text: 'link' }] },
      ] }],
      url: '/msp/projects/project-1', mailClass: 'project',
    });
    expect(state.sendEventEmail).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.objectContaining({ comment: expect.objectContaining({ contentHtml: expect.stringContaining('&lt;script&gt;') }) }),
    }));
    const { comment } = (state.sendEventEmail.mock.calls[0] as unknown as [{ context: { comment: { contentHtml: string } } }])[0].context;
    expect(comment.contentHtml).not.toContain('javascript:');
  });
});

describe('user-mentioned template', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { getTemplate } = require('../../../../migrations/utils/templates/email/system/userMentioned.cjs');
  const en = getTemplate().translations.find((t: { language: string }) => t.language === 'en');
  const render = (source: string, mention: Record<string, unknown>, comment?: { contentHtml: string }) =>
    Handlebars.compile(source)({ mention: { author: 'Alice Author', url: '/x', ...mention }, comment });

  it.each([
    [{ isTicket: true, entityName: '#T-42', contextName: 'Printer offline' }, 'comment on ticket', 'Title', 'View Ticket'],
    [{ isTask: true, entityName: 'Migrate DNS', contextName: 'Office move' }, 'comment on task', 'Project', 'View Task'],
    [{ isDocument: true, entityName: 'Runbook' }, 'in document', 'Document', 'View Document'],
  ])('describes the mentioned item for %o', (mention, intro, label, button) => {
    const html = render(en.htmlContent, mention);
    expect(html).toContain(intro);
    expect(html).toContain(label);
    expect(html).toContain(button);
    expect(render(en.textContent, mention)).toContain(intro);
  });

  it('quotes the full comment: formatted HTML and the complete text part', () => {
    const mention = { isTicket: true, entityName: '#T-42', commentText: LONG_COMMENT };
    expect(render(en.htmlContent, mention, { contentHtml: `<p><strong>${LONG_COMMENT}</strong></p>` })).toContain(`<p><strong>${LONG_COMMENT}</strong></p>`);
    expect(render(en.textContent, mention)).toContain(LONG_COMMENT);
  });

  it('ships the stock layout footer that branding recognizes', () => {
    expect(en.htmlContent).toContain('Powered by AlgaPSA &middot; Keeping teams aligned');
    expect(en.htmlContent).not.toMatch(/\{\{mention(Footer|Intro|HeaderLabel)\}\}/);
  });

  it.each([
    ['af', 'Aangedryf deur AlgaPSA'],
    ['de', 'Powered by AlgaPSA'],
    ['es', 'Powered by AlgaPSA'],
    ['fr', 'Powered by AlgaPSA'],
    ['it', 'Powered by AlgaPSA'],
    ['nl', 'Powered by AlgaPSA'],
    ['pl', 'Powered by AlgaPSA'],
    ['pt', 'Powered by AlgaPSA'],
    ['sv', 'Drivs av AlgaPSA'],
  ])('ships the attribution and a tagline for %s', (language, attribution) => {
    const translation = getTemplate().translations.find((t: { language: string }) => t.language === language);
    expect(translation?.htmlContent).toMatch(new RegExp(`${attribution} &middot; [^<]+`));
  });
});
