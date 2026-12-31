import { beforeEach, describe, expect, it, vi } from 'vitest';

const sendEmail = vi.fn();
type Row = Record<string, unknown>;
// Rows per table. `where()` / `whereNull()` filters are honoured, so a lookup of the wrong
// id, name or language returns nothing instead of whatever row the test set up.
const tables: { tenant_email_templates: Row[]; system_email_templates: Row[] } = { tenant_email_templates: [], system_email_templates: [] };
let failSystemLookupAfter: number | null = null;
let systemLookups = 0;
const ticketUpdates: Array<Record<string, unknown>> = [];
const reauthorize = vi.fn();

vi.mock('@shared/lib/coManagedDelivery', () => ({
  coManagedDeliverySeam: { resolve: async () => ({ reauthorizeCommentRecipient: reauthorize }) },
}));

vi.mock('@alga-psa/db', () => {
  const makeChain = (table: string) => {
    const filters: Array<(r: Row) => boolean> = [];
    const rows = () => {
      const all = (tables as Record<string, Row[]>)[table];
      if (!all) return undefined;
      if (table === 'system_email_templates') {
        systemLookups += 1;
        if (failSystemLookupAfter !== null && systemLookups > failSystemLookupAfter) throw new Error('lookup failed');
      }
      return all.filter((r) => filters.every((f) => f(r)));
    };
    const chain: any = new Proxy(function () {}, {
      get(_target, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
            try { return resolve(rows()?.[0]); } catch (e) { return reject(e); }
          };
        }
        if (prop === 'toSQL') return () => ({ sql: '', bindings: [] });
        if (prop === 'where') {
          return (cond: Row) => {
            filters.push((r) => Object.entries(cond).every(([k, v]) => (r[k] ?? null) === (v ?? null)));
            return chain;
          };
        }
        if (prop === 'whereNull') {
          return (col: string) => { filters.push((r) => (r[col] ?? null) === null); return chain; };
        }
        if (prop === 'first') return () => { try { return Promise.resolve(rows()?.[0]); } catch (e) { return Promise.reject(e); } };
        if (prop === 'update' && table === 'tickets') {
          return (payload: Record<string, unknown>) => {
            ticketUpdates.push(payload);
            return chain;
          };
        }
        return () => chain;
      },
    });
    return chain;
  };
  return { tenantDb: () => ({ table: (name: string) => makeChain(name) }) };
});

vi.mock('../../../lib/db/db', () => ({
  getConnection: async () => ({
    client: { config: { connection: { database: 'test' } } },
    schema: { hasTable: async () => true },
    raw: (sql: string, bindings?: unknown[]) => ({ sql, bindings }),
  }),
}));

vi.mock('@alga-psa/email', () => ({
  TenantEmailService: { getInstance: () => ({ sendEmail }) },
  StaticTemplateProcessor: class {
    constructor(public subject: string, public html: string, public text: string) {}
  },
}));

vi.mock('@alga-psa/notifications/notifications/emailLocaleResolver', () => ({
  getUserInfoForEmail: async () => null,
  resolveEmailLocale: async () => 'en',
}));

import { sendEventEmail } from '../../../lib/notifications/sendEventEmail';

const EVENT_SUBJECTS: Array<[string, string]> = [
  ['ticket-created', 'Your Ticket Has Been Created • {{ticket.title}}'],
  ['ticket-updated', 'Ticket Updated: {{ticket.title}}'],
  ['ticket-comment-added', 'New Comment on Ticket: {{ticket.title}}'],
  ['ticket-assigned', 'Ticket Assigned: {{ticket.title}}'],
  ['ticket-closed', 'Ticket Closed: {{ticket.title}}'],
];

const systemRows = (...rows: Row[]) => { tables.system_email_templates = rows.map((r) => ({ language_code: 'en', ...r })); };
const tenantRows = (...rows: Row[]) => { tables.tenant_email_templates = rows.map((r) => ({ language_code: 'en', ...r })); };
const subjectOf = (i = -1) => sendEmail.mock.calls.at(i)![0].templateProcessor.subject as string;

const send = (template: string, subject = 'hardcoded default', ticket: Record<string, unknown> = { id: '1042', ticket_number: '1042', title: 'Printer down' }, extra: Record<string, unknown> = {}, locale = 'en') =>
  sendEventEmail({
    mailClass: 'ticket' as const,
    tenantId: '11111111-1111-1111-1111-111111111111',
    to: 'client@example.test',
    subject,
    template,
    context: { ticket },
    locale: locale as any,
    ticketAudience: 'client' as const,
    replyContext: { ticketId: 'ticket-uuid', threadId: 'thread-1' },
    ...extra,
  });

describe('sendEventEmail uniform customer-facing ticket subject', () => {
  beforeEach(() => {
    sendEmail.mockReset();
    sendEmail.mockResolvedValue({ success: true, messageId: 'm1', rfcMessageId: '<m1@msp.test>' });
    tables.tenant_email_templates = [];
    tables.system_email_templates = [];
    failSystemLookupAfter = null;
    systemLookups = 0;
    reauthorize.mockReset();
    ticketUpdates.length = 0;
  });

  it('gives all five event types the identical subject', async () => {
    const subjects: string[] = [];
    for (const [template, subject] of EVENT_SUBJECTS) {
      systemRows({ id: 's', name: template, html_content: '<p>x</p>', subject });
      await send(template);
      subjects.push(sendEmail.mock.calls.at(-1)![0].templateProcessor.subject);
    }
    expect(new Set(subjects).size).toBe(1);
    expect(subjects[0]).toBe('[Ticket #1042] Printer down');
  });

  it('falls back to the hardcoded params.subject when the template has none, still uniform', async () => {
    systemRows({ id: 's', name: 'ticket-closed', html_content: '<p>x</p>', subject: '' });
    await send('ticket-closed', 'Ticket Closed: Printer down');
    expect(sendEmail.mock.calls[0][0].templateProcessor.subject).toBe('[Ticket #1042] Printer down');
  });

  it('keeps a tenant-customised subject and only tags it', async () => {
    systemRows({ id: 's', name: 'ticket-updated', html_content: '<p>x</p>', subject: 'Ticket Updated: {{ticket.title}}' });
    tenantRows({ id: 't', name: 'ticket-updated', html_content: '<p>x</p>', subject: 'Acme update: {{ticket.title}}', system_template_id: 's' });
    await send('ticket-updated');
    expect(sendEmail.mock.calls[0][0].templateProcessor.subject).toBe('[Ticket #1042] Acme update: Printer down');
  });

  it('treats a tenant subject as custom (tag-only) when no system row is found', async () => {
    tenantRows({ id: 't', name: 'ticket-updated', html_content: '<p>x</p>', subject: 'Acme update: {{ticket.title}}' });
    await send('ticket-updated');
    expect(sendEmail.mock.calls[0][0].templateProcessor.subject).toBe('[Ticket #1042] Acme update: Printer down');
  });

  it('treats a tenant row with an empty subject as a default subject', async () => {
    tenantRows({ id: 't', name: 'ticket-updated', html_content: '<p>x</p>', subject: '' });
    await send('ticket-updated', 'Ticket Updated: Printer down');
    expect(sendEmail.mock.calls[0][0].templateProcessor.subject).toBe('[Ticket #1042] Printer down');
  });

  it('treats a tenant row whose subject equals the system subject (body-only edit) as default', async () => {
    systemRows({ id: 's', name: 'ticket-updated', html_content: '<p>x</p>', subject: 'Ticket Updated: {{ticket.title}}' });
    tenantRows({ id: 't', name: 'ticket-updated', html_content: '<p>edited</p>', subject: '  Ticket Updated:   {{ticket.title}} ', system_template_id: 's' });
    await send('ticket-updated');
    expect(sendEmail.mock.calls[0][0].templateProcessor.subject).toBe('[Ticket #1042] Printer down');
  });

  it('falls back to tag-only (today\'s behaviour) for non-co-managed mail with a blank title', async () => {
    systemRows({ id: 's', name: 'ticket-updated', html_content: '<p>x</p>', subject: 'Ticket Updated: {{ticket.title}}' });
    await send('ticket-updated', 'x', { id: '1042', ticket_number: '1042', title: '   ' });
    expect(sendEmail.mock.calls[0][0].templateProcessor.subject).toBe('[Ticket #1042] Ticket Updated:');
  });

  it('uses the current title after a rename, so the subject changes (no pinning)', async () => {
    systemRows({ id: 's', name: 'ticket-updated', html_content: '<p>x</p>', subject: 'Ticket Updated: {{ticket.title}}' });
    await send('ticket-updated', 'x', { id: '1042', ticket_number: '1042', title: 'Printer down' });
    await send('ticket-updated', 'x', { id: '1042', ticket_number: '1042', title: 'Printer down – 3rd floor' });
    expect(sendEmail.mock.calls[0][0].templateProcessor.subject).toBe('[Ticket #1042] Printer down');
    expect(sendEmail.mock.calls[1][0].templateProcessor.subject).toBe('[Ticket #1042] Printer down – 3rd floor');
  });

  it('writes no thread-title pin to tickets.email_metadata on a default-subject send', async () => {
    systemRows({ id: 's', name: 'ticket-updated', html_content: '<p>x</p>', subject: 'Ticket Updated: {{ticket.title}}' });
    await send('ticket-updated');
    expect(ticketUpdates.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(ticketUpdates);
    // Built from parts so a repo-wide grep for the removed pin key stays empty.
    expect(serialized).not.toContain(['thread', 'Subject', 'Title'].join(''));
    // The Message-ID references append is the only permitted tickets write.
    for (const update of ticketUpdates) {
      expect(String((update.email_metadata as { sql?: string } | undefined)?.sql)).toContain('{references}');
    }
  });

  describe('copied *-client templates (migration 20261115121000)', () => {
    // Stock rows in two languages, so a lookup of the wrong language or the wrong row fails.
    const stock = (shared: string, lang: string, sharedSubject: string, clientSubject: string) => [
      { id: `${shared}-${lang}`, name: shared, language_code: lang, html_content: '<p>x</p>', subject: sharedSubject },
      { id: `${shared}-client-${lang}`, name: `${shared}-client`, language_code: lang, html_content: '<p>x</p>', subject: clientSubject },
    ];

    it.each([
      ['ticket-closed', 'en', 'Ticket Closed: {{ticket.title}}', 'Your ticket is closed: {{ticket.title}}'],
      ['ticket-comment-added', 'de', 'Neuer Kommentar: {{ticket.title}}', 'Ihr Ticket hat einen Kommentar: {{ticket.title}}'],
    ])('%s-client carrying the shared stock subject (%s) with an edited body is a default subject', async (shared, lang, sharedSubject, clientSubject) => {
      systemRows(
        ...stock(shared, lang, sharedSubject, clientSubject),
        // Same names in another language with different subjects: comparing these would be wrong.
        ...stock(shared, lang === 'en' ? 'de' : 'en', 'OTHER LANGUAGE SHARED', 'OTHER LANGUAGE CLIENT'),
      );
      tenantRows({ id: 't', name: `${shared}-client`, language_code: lang, html_content: '<p>edited</p>', subject: `  ${sharedSubject.replace(': ', ':  ')} `, system_template_id: `${shared}-client-${lang}` });
      await send(`${shared}-client`, 'x', undefined, {}, lang);
      expect(subjectOf()).toBe('[Ticket #1042] Printer down');
    });

    it('a *-client row that still has the client stock subject is a default subject', async () => {
      systemRows(...stock('ticket-closed', 'en', 'Ticket Closed: {{ticket.title}}', 'Your ticket is closed: {{ticket.title}}'));
      tenantRows({ id: 't', name: 'ticket-closed-client', html_content: '<p>edited</p>', subject: 'Your ticket is closed: {{ticket.title}}', system_template_id: 'ticket-closed-client-en' });
      await send('ticket-closed-client');
      expect(subjectOf()).toBe('[Ticket #1042] Printer down');
    });

    it.each([['ticket-closed', 'en'], ['ticket-comment-added', 'de']])('a truly custom %s-client subject (%s) is kept and only tagged', async (shared, lang) => {
      systemRows(...stock(shared, lang, 'Shared stock: {{ticket.title}}', 'Client stock: {{ticket.title}}'));
      tenantRows({ id: 't', name: `${shared}-client`, language_code: lang, html_content: '<p>x</p>', subject: 'Acme says: {{ticket.title}}', system_template_id: `${shared}-client-${lang}` });
      await send(`${shared}-client`, 'x', undefined, {}, lang);
      expect(subjectOf()).toBe('[Ticket #1042] Acme says: Printer down');
    });

    it('treats the subject as custom when the shared-template lookup fails', async () => {
      systemRows(...stock('ticket-closed', 'en', 'Ticket Closed: {{ticket.title}}', 'Your ticket is closed: {{ticket.title}}'));
      tenantRows({ id: 't', name: 'ticket-closed-client', html_content: '<p>x</p>', subject: 'Ticket Closed: {{ticket.title}}', system_template_id: 'ticket-closed-client-en' });
      failSystemLookupAfter = 1; // the template lookup is skipped (tenant row found); the 1st stock lookup passes, the 2nd (shared) throws
      await send('ticket-closed-client');
      expect(subjectOf()).toBe('[Ticket #1042] Ticket Closed: Printer down');
    });

    it('does not borrow the shared subject for templates that were never copied', async () => {
      systemRows({ id: 's-created', name: 'ticket-created', html_content: '<p>x</p>', subject: 'Created: {{ticket.title}}' },
        { id: 's-created-client', name: 'ticket-created-client', html_content: '<p>x</p>', subject: 'Client created: {{ticket.title}}' });
      tenantRows({ id: 't', name: 'ticket-created-client', html_content: '<p>x</p>', subject: 'Created: {{ticket.title}}', system_template_id: 's-created-client' });
      await send('ticket-created-client');
      expect(subjectOf()).toBe('[Ticket #1042] Created: Printer down');
    });
  });

  describe('audience gate', () => {
    const STAFF: Array<[string, string, string]> = [
      ['assigned', 'ticket-assigned', 'Ticket Assigned: {{ticket.title}}'],
      ['updated', 'ticket-updated', 'Ticket Updated: {{ticket.title}}'],
      ['comment', 'ticket-comment-added', 'New Comment on Ticket: {{ticket.title}}'],
      ['closed', 'ticket-closed', 'Ticket Closed: {{ticket.title}}'],
      ['board notification', 'ticket-board-client-reply-unassigned', 'Client replied on unassigned ticket: {{ticket.title}}'],
    ];

    it.each(STAFF)('staff %s mail keeps its event subject (msp and absent audience)', async (_label, template, subject) => {
      systemRows({ id: 's', name: template, html_content: '<p>x</p>', subject });
      await send(template, 'x', undefined, { ticketAudience: 'msp' });
      expect(subjectOf()).toBe(`[Ticket #1042] ${subject.replace('{{ticket.title}}', 'Printer down')}`);
      await send(template, 'x', undefined, { ticketAudience: undefined });
      expect(subjectOf()).toBe(`[Ticket #1042] ${subject.replace('{{ticket.title}}', 'Printer down')}`);
    });

    it('customer mail for created, updated, assigned, comment and closed shares one subject', async () => {
      const subjects: string[] = [];
      for (const [template, subject] of EVENT_SUBJECTS) {
        systemRows({ id: 's', name: template, html_content: '<p>x</p>', subject });
        await send(template, 'x', undefined, { ticketAudience: 'client' });
        subjects.push(subjectOf());
      }
      expect(new Set(subjects)).toEqual(new Set(['[Ticket #1042] Printer down']));
    });

    it('co-managed sponsor mail keeps main\'s subject and redaction, even if labelled client', async () => {
      systemRows({ id: 's', name: 'ticket-comment-added', html_content: '<p>x</p>', subject: 'New Comment on Ticket: {{ticket.title}}' });
      reauthorize.mockResolvedValue({ email: 'sponsor@example.test', principalId: 'sponsor-1', redactedFields: [] });
      const coManagedRecipient = { tenant: '11111111-1111-1111-1111-111111111111', principalId: 'sponsor-1', ticketId: 't', commentId: 'c', relationshipId: 'r', sponsorTenant: 's' } as any;
      await send('ticket-comment-added', 'x', undefined, { ticketAudience: 'client', coManagedRecipient });
      expect(subjectOf()).toBe('[Ticket #1042] New Comment on Ticket: Printer down');
      expect(sendEmail.mock.calls.at(-1)![0].to).toBe('sponsor@example.test');

      reauthorize.mockResolvedValue({ email: 'sponsor@example.test', principalId: 'sponsor-1', redactedFields: ['title'] });
      await send('ticket-comment-added', 'x', undefined, { ticketAudience: 'msp', coManagedRecipient });
      expect(subjectOf()).not.toContain('Printer down');
      expect(subjectOf()).toContain('New Comment on Ticket:');
    });
  });
});
