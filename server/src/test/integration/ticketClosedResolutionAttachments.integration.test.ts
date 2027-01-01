import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import * as dbModule from '@alga-psa/db';
import { StorageService } from '@alga-psa/storage/StorageService';
import nodemailer from 'nodemailer';
import { simpleParser } from 'mailparser';

const routeSession = vi.hoisted(() => ({ user: null as any, permitted: true }));
vi.mock('@alga-psa/auth', async importOriginal => ({ ...await importOriginal<typeof import('@alga-psa/auth')>(),
  hasPermission: async () => routeSession.permitted,
  checkMultiplePermissions: async (_user: unknown, checks: { resource: string; action: string }[]) =>
    checks.map(check => ({ ...check, granted: routeSession.permitted })),
}));
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: async () => routeSession.permitted,
  checkMultiplePermissions: async (_user: unknown, checks: { resource: string; action: string }[]) =>
    checks.map(check => ({ ...check, granted: routeSession.permitted })),
}));
vi.mock('@alga-psa/authorization/rbac', async () => import('@alga-psa/auth/rbac'));
vi.mock('@/lib/auth/rbac', () => ({ hasPermission: async () => routeSession.permitted }));

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { reconcileCommentAttachments } from '@shared/lib/ticketCommentAttachments';
import { claimCommentEmailDelivery, finishCommentEmailDelivery } from '@/lib/notifications/ticketCommentAttachmentEmail';

/**
 * alga-2026-0003565: a client-visible resolution's files must arrive with the Ticket Closed email.
 * The resolution that closes a ticket has its own comment email suppressed, so this is the only
 * message that can carry them — for the requester, everyone copied on it, the watch list, the
 * agents and every bundle child requester.
 */
describe('ticket closed resolution attachments (migrated PostgreSQL)', () => {
  let conn: Knex;
  let trx: Knex.Transaction;
  let tenant: string, actor: string, assignee: string, agent: string, client: string, board: string, ticket: string;
  let requesterContact: string, childTicket: string, resolutionComment: string;
  const table = (name: string) => tenantDb(trx, tenant).table(name);
  const requester = 'closed-requester@example.test';
  const watcher = 'closed-watcher@example.test';
  const copied = 'closed-copied@example.test';
  const blind = 'closed-blind@example.test';
  const childRequester = 'closed-child@example.test';
  const assigneeEmail = 'closed-assignee@example.test';
  const agentEmail = 'closed-agent@example.test';
  const resolutionText = 'Replaced the fuser unit and tested twenty pages.';
  const pdfBytes = Buffer.from('%PDF-resolution-scan');
  const pngBytes = Buffer.from('PNG-resolution-photo');
  let messages: any[] = [];
  let restore: Array<() => void> = [];

  beforeAll(async () => { conn = await createTestDbConnection(); });
  afterAll(async () => { await conn?.destroy(); });

  beforeEach(async () => {
    trx = await conn.transaction();
    tenant = randomUUID(); actor = randomUUID(); assignee = randomUUID(); agent = randomUUID();
    client = randomUUID(); board = randomUUID(); ticket = randomUUID(); childTicket = randomUUID();
    requesterContact = randomUUID();
    messages = []; restore = [];
    await tenantDb(trx, tenant).unscoped('tenants', 'create isolated close-email tenant')
      .insert({ tenant, client_name: 'Close email tests', email: 'tenant@example.test', product_code: 'psa' });
    await table('clients').insert({ tenant, client_id: client, client_name: 'Acme' });
    await table('boards').insert({ tenant, board_id: board, board_name: 'Support', is_inactive: false });
    await table('contacts').insert([
      { tenant, contact_name_id: requesterContact, client_id: client, full_name: 'Rosa Klein', email: requester },
      { tenant, contact_name_id: randomUUID(), client_id: client, full_name: 'Child requester', email: childRequester },
    ]);
    await table('users').insert([
      { tenant, user_id: actor, username: actor, email: 'closed-tech@example.test', hashed_password: 'unused', user_type: 'internal', is_inactive: false },
      { tenant, user_id: assignee, username: assignee, email: assigneeEmail, hashed_password: 'unused', user_type: 'internal', is_inactive: false },
      { tenant, user_id: agent, username: agent, email: agentEmail, hashed_password: 'unused', user_type: 'internal', is_inactive: false },
    ]);
    await table('tickets').insert({ tenant, ticket_id: ticket, ticket_number: 'CLOSE-1', client_id: client, board_id: board,
      contact_name_id: requesterContact, assigned_to: assignee, title: 'Printer is down', entered_by: actor,
      attributes: JSON.stringify({ watch_list: [{ email: watcher, active: true }] }) });
    await table('ticket_resources').insert({ tenant, ticket_id: ticket, assigned_to: assignee, additional_user_id: agent });
    const childContact = await table('contacts').where({ email: childRequester }).first();
    await table('tickets').insert({ tenant, ticket_id: childTicket, ticket_number: 'CLOSE-CHILD', client_id: client, board_id: board,
      contact_name_id: childContact.contact_name_id, title: 'Printer is down (child)', entered_by: actor, master_ticket_id: ticket });
    resolutionComment = await makeResolution();
  });

  afterEach(async () => {
    for (const undo of restore.reverse()) undo();
    vi.unstubAllEnvs();
    await trx?.rollback();
  });

  /** The resolution that closed the ticket, with its one-off Cc/Bcc, as the UI stores it. */
  async function makeResolution(overrides: Record<string, unknown> = {}) {
    const id = randomUUID(), thread = randomUUID();
    await table('comment_threads').insert({ tenant, thread_id: thread, ticket_id: ticket, root_comment_id: id, is_internal: false, created_by: actor });
    await table('comments').insert({ tenant, comment_id: id, thread_id: thread, ticket_id: ticket, user_id: actor,
      author_type: 'internal', note: JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: resolutionText }] }]),
      is_internal: false, is_resolution: true,
      metadata: JSON.stringify({ closes_ticket: true, email_recipients: { cc: [{ email: copied }], bcc: [{ email: blind }] } }),
      ...overrides });
    return id;
  }

  async function upload(name: string, mime: string, size = 12, owner = actor) {
    const document = randomUUID(), file = randomUUID();
    await table('external_files').insert({ tenant, file_id: file, file_name: name, original_name: name, mime_type: mime,
      file_size: size, storage_path: `/test/${file}`, uploaded_by_id: owner });
    await table('documents').insert({ tenant, document_id: document, file_id: file, document_name: name, mime_type: mime,
      file_size: size, user_id: owner, created_by: owner, is_client_visible: true });
    await table('document_associations').insert({ tenant, document_id: document, entity_type: 'ticket', entity_id: ticket });
    return { document, file };
  }

  /** A PDF and an image on the resolution; `tracked` mirrors a modern upload, otherwise a legacy inline image. */
  async function attachResolutionFiles(commentId = resolutionComment, tracked = true) {
    const pdf = await upload('resolution.pdf', 'application/pdf');
    const img = await upload('resolution.png', 'image/png');
    if (tracked) {
      for (const uploaded of [pdf, img]) {
        await table('ticket_comment_attachments').insert({ tenant, document_id: uploaded.document, ticket_id: ticket,
          created_by: actor, expires_at: new Date(Date.now() + 86400000) });
      }
    }
    await table('comments').where({ comment_id: commentId }).update({ note: JSON.stringify([
      { type: 'paragraph', content: [{ type: 'text', text: resolutionText }] },
      { type: 'file', props: { url: `/api/documents/download/${pdf.file}`, name: 'resolution.pdf' } },
      { type: 'image', props: { url: `/api/documents/view/${img.file}`, name: 'resolution.png' } },
    ]) });
    if (tracked) await reconcileCommentAttachments(trx, tenant, commentId, actor);
    return { pdf, img };
  }

  /** Real templates, real provider, stream transport: the delivered MIME is what is asserted. */
  async function wireEmail(files: Record<string, { bytes: Buffer; mime: string }>) {
    const { TenantEmailService } = await import('@alga-psa/email');
    const { SMTPEmailProvider } = await import('@alga-psa/email/providers/SMTPEmailProvider');
    for (const name of ['ticket-closed', 'ticket-closed-client']) {
      await table('tenant_email_templates').insert({ tenant, name, language_code: 'en', subject: 'Ticket Closed',
        html_content: 'RESOLUTION[{{{ticket.resolution}}}]', text_content: 'RESOLUTION[{{ticket.resolution}}]' });
    }
    vi.stubEnv('NEXTAUTH_URL', 'http://localhost:3653');
    const stream = nodemailer.createTransport({ streamTransport: true, buffer: true });
    const provider = new SMTPEmailProvider('close-resolution-test');
    (provider as any).initialized = true; (provider as any).config = { from: 'agent@example.test' };
    (provider as any).transporter = { sendMail: async (mail: any) => {
      const sent = await stream.sendMail(mail);
      // `keepCidLinks` keeps `src="cid:…"` in the parsed HTML; the default parse rewrites every
      // reference that matches a part into a base64 data URL, which hides what was asserted here.
      messages.push(await simpleParser(sent.message as Buffer, { keepCidLinks: true }));
      return sent;
    } };
    const service = TenantEmailService.getInstance(tenant);
    const spies = [
      vi.spyOn(service as any, 'refreshProviderState').mockResolvedValue({ emailProvider: provider, providerInitError: null, fromAddress: 'agent@example.test' }),
      vi.spyOn(dbModule, 'getConnection').mockResolvedValue(trx),
      vi.spyOn(dbModule, 'createTenantKnex').mockResolvedValue({ knex: trx, tenant } as any),
      vi.spyOn(StorageService, 'downloadFile').mockImplementation(async (fileId: string) => {
        const found = files[fileId] ?? { bytes: Buffer.from('unknown'), mime: 'application/octet-stream' };
        return { buffer: found.bytes, metadata: { mime_type: found.mime } } as any;
      }),
    ];
    restore.push(() => { for (const spy of spies) spy.mockRestore(); stream.close(); });
    return service;
  }

  /**
   * A close event as the writers publish it: `closingCommentIds` names the comments this close
   * wrote, which is what makes their files, images and one-off Cc/Bcc its own to carry. `id` is
   * the close's delivery identity, so a replay reuses it and a later close brings a new one.
   */
  const closeEvent = (payload: Record<string, unknown> = {}, eventId = randomUUID()) => ({
    id: eventId, eventType: 'TICKET_CLOSED',
    payload: {
      tenantId: tenant, ticketId: ticket, closedByUserId: actor, changes: {},
      closingCommentIds: [resolutionComment], ...payload,
    },
  }) as any;

  const closeTicket = async (payload?: Record<string, unknown>, eventId?: string) => {
    const { ticketEmailSubscriberTestHarness } = await import('@/lib/eventBus/subscribers/ticketEmailSubscriber');
    await ticketEmailSubscriberTestHarness.handleTicketClosed(closeEvent(payload, eventId));
  };

  const mailFor = (address: string) => messages.find(mail =>
    [...(mail.to?.value ?? []), ...(mail.cc?.value ?? [])].some((entry: any) => entry.address === address));
  const attachmentsOf = (mail: any) => (mail?.attachments ?? []).map((attachment: any) => attachment.content.toString()).sort();

  it('delivers the resolution PDF and image to every recipient of the close email', async () => {
    const { pdf, img } = await attachResolutionFiles();
    await wireEmail({ [pdf.file]: { bytes: pdfBytes, mime: 'application/pdf' }, [img.file]: { bytes: pngBytes, mime: 'image/png' } });

    await closeTicket();

    for (const address of [requester, watcher, assigneeEmail, agentEmail, childRequester]) {
      const mail = mailFor(address);
      expect(mail, address).toBeTruthy();
      expect(attachmentsOf(mail), address).toEqual([pdfBytes.toString(), pngBytes.toString()].sort());
      expect(mail.text, address).toContain(resolutionText);
      // The image is an inline part the body points at, never an authenticated URL.
      expect(mail.html, address).toContain('cid:comment-');
      expect(mail.html, address).not.toContain('/api/documents/view/');
    }
    // The copied addresses ride on the requester's message, so the same parts reach them.
    const requesterMail = mailFor(requester);
    expect(requesterMail.cc.value.map((entry: any) => entry.address)).toEqual([copied]);
    expect(mailFor(childRequester).to.value[0].address).toBe(childRequester);
  });

  // A resolution typed as nothing but an attached file renders to no text at all, so a quote keyed
  // on the rendered body prepares no files for the client side while staff get both — an empty
  // Resolution box for the customer and the file only for the agents. alga-2026-0003565 itself.
  it('delivers a resolution whose only content is an attached file', async () => {
    const pdf = await upload('resolution.pdf', 'application/pdf');
    await table('ticket_comment_attachments').insert({ tenant, document_id: pdf.document, ticket_id: ticket,
      created_by: actor, expires_at: new Date(Date.now() + 86400000) });
    await table('comments').where({ comment_id: resolutionComment }).update({ note: JSON.stringify([
      { type: 'paragraph', content: [] },
      { type: 'file', props: { url: `/api/documents/download/${pdf.file}`, name: 'resolution.pdf' } },
    ]) });
    await reconcileCommentAttachments(trx, tenant, resolutionComment, actor);
    await wireEmail({ [pdf.file]: { bytes: pdfBytes, mime: 'application/pdf' } });

    await closeTicket();

    for (const address of [requester, watcher, childRequester, assigneeEmail, agentEmail]) {
      const mail = mailFor(address);
      expect(mail, address).toBeTruthy();
      expect(attachmentsOf(mail), address).toEqual([pdfBytes.toString()]);
      expect(mail.html, address).toContain('resolution.pdf');
    }
  });

  it('inlines a resolution image that no attachment row tracks', async () => {
    const { pdf, img } = await attachResolutionFiles(resolutionComment, false);
    await wireEmail({ [pdf.file]: { bytes: pdfBytes, mime: 'application/pdf' }, [img.file]: { bytes: pngBytes, mime: 'image/png' } });

    await closeTicket();

    const mail = mailFor(requester);
    expect(attachmentsOf(mail)).toEqual([pngBytes.toString()]);
    expect(mail.html).toContain('cid:ticket-comment-');
  });

  it('sends the close email with its files to a Bcc-only fallback when no requester address exists', async () => {
    const { pdf, img } = await attachResolutionFiles();
    await table('tickets').where({ ticket_id: ticket }).update({ contact_name_id: null, attributes: JSON.stringify({ watch_list: [] }) });
    await table('comments').where({ comment_id: resolutionComment })
      .update({ metadata: JSON.stringify({ closes_ticket: true, email_recipients: { bcc: [{ email: blind }] } }) });
    await wireEmail({ [pdf.file]: { bytes: pdfBytes, mime: 'application/pdf' }, [img.file]: { bytes: pngBytes, mime: 'image/png' } });

    await closeTicket();

    const mail = messages.find(message => message.to.value[0].address === blind);
    expect(mail).toBeTruthy();
    expect(attachmentsOf(mail)).toEqual([pdfBytes.toString(), pngBytes.toString()].sort());
  });

  // The ledger keys a comment email on (comment, recipient). The close email must not claim it, or
  // a resolution emailed before the close — or a second close after a reopen — would be dropped.
  // The reopened ticket's second close names nothing and writes nothing, yet it quotes the same
  // standing resolution: the resolution the customer reads in that message is the one whose files
  // ride with it. Repeating a close repeats them; replaying one close does not (that is the close
  // ledger's job, asserted below).
  it('sends the close email even when that resolution was already emailed, and again after a reopen', async () => {
    const { pdf, img } = await attachResolutionFiles();
    await wireEmail({ [pdf.file]: { bytes: pdfBytes, mime: 'application/pdf' }, [img.file]: { bytes: pngBytes, mime: 'image/png' } });
    expect(await claimCommentEmailDelivery(trx, tenant, resolutionComment, requester)).toBe(true);
    await finishCommentEmailDelivery(trx, tenant, resolutionComment, requester, 'sent');

    await closeTicket();
    expect(messages.filter(mail => mail.to.value[0].address === requester)).toHaveLength(1);

    // Reopened and closed again, this time without writing anything.
    await closeTicket({ closingCommentIds: undefined });
    const requesterMails = messages.filter(mail => mail.to.value[0].address === requester);
    expect(requesterMails).toHaveLength(2);
    expect(requesterMails[1].text).toContain(resolutionText);
    expect(attachmentsOf(requesterMails[1])).toEqual([pdfBytes.toString(), pngBytes.toString()].sort());
    expect(requesterMails[1].html).not.toContain('/api/documents/view/');
  });

  // A resolution flagged as closing the ticket has its own comment email suppressed, so a close
  // email is the only message that ever carries its files, inline images and one-off Cc/Bcc. Rows
  // like this outlive the close they were written for — the pre-change flow stored the resolution
  // before the status, so a refused or abandoned close left one behind — and a later close names
  // nothing. It still carries them: alga-2026-0003565 on data written before this change.
  it('carries a resolution written to close the ticket that this close did not name', async () => {
    const { pdf, img } = await attachResolutionFiles();
    await wireEmail({ [pdf.file]: { bytes: pdfBytes, mime: 'application/pdf' }, [img.file]: { bytes: pngBytes, mime: 'image/png' } });

    await closeTicket({ closingCommentIds: undefined });

    for (const address of [requester, watcher, assigneeEmail, agentEmail, childRequester]) {
      const mail = mailFor(address);
      expect(mail, address).toBeTruthy();
      expect(attachmentsOf(mail), address).toEqual([pdfBytes.toString(), pngBytes.toString()].sort());
      expect(mail.text, address).toContain(resolutionText);
      expect(mail.html, address).toContain('cid:comment-');
    }
    // The agent typed those copied addresses on the resolution; nothing else will ever mail them.
    expect(mailFor(requester).cc.value.map((entry: any) => entry.address)).toEqual([copied]);
    const roles = new Map((await table('ticket_close_email_deliveries'))
      .map((row: any) => [row.recipient, row.recipient_role]));
    expect(roles.get(copied)).toBe('cc');
    expect(roles.get(blind)).toBe('bcc');
  });

  // A resolution posted days before the close, NOT written to close the ticket, already had its
  // own comment email, with its files and its copied recipients. The close is a notification in
  // its own right: safe text, nothing resent, and no image left pointing at an authenticated URL.
  it('sends a delayed close without the earlier resolution files, links or copied recipients', async () => {
    const { pdf, img } = await attachResolutionFiles();
    await table('comments').where({ comment_id: resolutionComment })
      .update({ metadata: JSON.stringify({ email_recipients: { cc: [{ email: copied }], bcc: [{ email: blind }] } }) });
    await wireEmail({ [pdf.file]: { bytes: pdfBytes, mime: 'application/pdf' }, [img.file]: { bytes: pngBytes, mime: 'image/png' } });

    await closeTicket({ closingCommentIds: undefined });

    for (const address of [requester, watcher, assigneeEmail, agentEmail, childRequester]) {
      const mail = mailFor(address);
      expect(mail, address).toBeTruthy();
      expect(attachmentsOf(mail), address).toEqual([]);
      expect(mail.text, address).toContain(resolutionText);
      expect(mail.html, address).not.toContain('/api/documents/view/');
      expect(mail.html, address).not.toContain('<img');
      expect(mail.text, address).not.toContain('/api/ticket-comment-attachments/download');
    }
    expect(messages.some(mail => (mail.cc?.value ?? []).some((entry: any) => entry.address === copied))).toBe(false);
    expect(messages.some(mail => mail.to.value[0].address === blind)).toBe(false);
    // Nothing managed rides on it, so this close claims no delivery row: an unknown provider
    // outcome stays retryable rather than parking a plain notification nobody can resend.
    expect(await table('ticket_close_email_deliveries')).toEqual([]);
  });

  // The overwhelming majority of closes carry no files at all. Those keep the retry behaviour
  // every other ticket email has — the ledger exists for the ones whose attachments or download
  // links must not be delivered twice.
  it('leaves a close that carries no files unledgered', async () => {
    await wireEmail({});

    await closeTicket();

    expect(mailFor(requester)).toBeTruthy();
    expect(await table('ticket_close_email_deliveries')).toEqual([]);
  });

  // Reopened, resolved again, closed again: the audience is sent the new resolution's files and
  // never the first one's.
  it('carries only the new resolution files when a reopened ticket is closed again', async () => {
    const first = await attachResolutionFiles();
    const second = await makeResolution();
    const laterPdf = await upload('second-visit.pdf', 'application/pdf');
    await table('ticket_comment_attachments').insert({ tenant, document_id: laterPdf.document, ticket_id: ticket,
      created_by: actor, expires_at: new Date(Date.now() + 86400000) });
    const secondText = 'Swapped the drum unit as well.';
    await table('comments').where({ comment_id: second }).update({
      created_at: new Date(Date.now() + 1000),
      note: JSON.stringify([
        { type: 'paragraph', content: [{ type: 'text', text: secondText }] },
        { type: 'file', props: { url: `/api/documents/download/${laterPdf.file}`, name: 'second-visit.pdf' } },
      ]),
    });
    await reconcileCommentAttachments(trx, tenant, second, actor);
    const laterBytes = Buffer.from('%PDF-second-visit');
    await wireEmail({
      [first.pdf.file]: { bytes: pdfBytes, mime: 'application/pdf' },
      [first.img.file]: { bytes: pngBytes, mime: 'image/png' },
      [laterPdf.file]: { bytes: laterBytes, mime: 'application/pdf' },
    });

    await closeTicket({ closingCommentIds: [second] });

    const mail = mailFor(requester);
    expect(attachmentsOf(mail)).toEqual([laterBytes.toString()]);
    expect(mail.text).toContain(secondText);
    expect(mail.text).not.toContain(resolutionText);
  });

  // A redelivery of the same close event finds its own `sent` rows: every recipient of that
  // message, the copied ones included, is recorded against the close's identity.
  it('mails nobody twice when the same close event is replayed', async () => {
    const { pdf, img } = await attachResolutionFiles();
    await wireEmail({ [pdf.file]: { bytes: pdfBytes, mime: 'application/pdf' }, [img.file]: { bytes: pngBytes, mime: 'image/png' } });
    const eventId = randomUUID();

    await closeTicket(undefined, eventId);
    const firstRound = messages.length;
    expect(firstRound).toBeGreaterThan(0);

    await closeTicket(undefined, eventId);

    expect(messages).toHaveLength(firstRound);
    const deliveries = await table('ticket_close_email_deliveries').where({ close_event_id: eventId });
    const byRecipient = new Map(deliveries.map((row: any) => [row.recipient, row]));
    expect(byRecipient.get(requester)).toMatchObject({ state: 'sent', recipient_role: 'to' });
    expect(byRecipient.get(copied)).toMatchObject({ state: 'sent', recipient_role: 'cc' });
    expect(byRecipient.get(blind)).toMatchObject({ state: 'sent', recipient_role: 'bcc' });
    expect(byRecipient.get(watcher)).toMatchObject({ state: 'sent', recipient_role: 'to' });
    // One attempt each: the replay re-claimed nothing.
    expect(deliveries.every((row: any) => Number(row.attempts) === 1)).toBe(true);
  });

  it('keeps an internal resolution and its files away from every external recipient', async () => {
    const { pdf, img } = await attachResolutionFiles();
    await table('comments').where({ comment_id: resolutionComment }).update({ is_internal: true });
    await wireEmail({ [pdf.file]: { bytes: pdfBytes, mime: 'application/pdf' }, [img.file]: { bytes: pngBytes, mime: 'image/png' } });

    await closeTicket();

    for (const address of [requester, watcher, childRequester]) {
      const mail = mailFor(address);
      expect(mail, address).toBeTruthy();
      expect(mail.text, address).not.toContain(resolutionText);
      expect(attachmentsOf(mail), address).toEqual([]);
    }
    // Staff who are sent the internal resolution are sent its files.
    for (const address of [assigneeEmail, agentEmail]) {
      const mail = mailFor(address);
      expect(mail.text, address).toContain(resolutionText);
      expect(attachmentsOf(mail), address).toEqual([pdfBytes.toString(), pngBytes.toString()].sort());
    }
  });

  // Automated closes, in the two shapes their writers really publish: the auto-close handler names
  // the note it wrote, while a close published without one (the inbound/workflow publisher) names
  // nothing and leans on the flag the note carries. Neither names a closing user — the handler
  // closes as the system, the publisher as the workflow.
  it.each([
    ['auto_close', { closedByUserId: undefined }],
    ['workflow', { closedByUserId: undefined, actorUserId: undefined, closingCommentIds: undefined }],
  ] as const)('delivers the files for a %s close', async (source, payload) => {
    const { pdf, img } = await attachResolutionFiles();
    await table('comments').where({ comment_id: resolutionComment })
      .update({ metadata: JSON.stringify({ closes_ticket: true, source }) });
    await wireEmail({ [pdf.file]: { bytes: pdfBytes, mime: 'application/pdf' }, [img.file]: { bytes: pngBytes, mime: 'image/png' } });

    await closeTicket(payload);

    const mail = mailFor(requester);
    expect(attachmentsOf(mail)).toEqual([pdfBytes.toString(), pngBytes.toString()].sort());
    expect(mail.text).toContain(resolutionText);
  });

  // A close can write both notes at once. Each audience reads the note it may read, with that
  // note's own files: the internal note never reaches the customer, and the public note's files
  // are not withheld from the staff who were sent the internal one.
  it('matches each audience to its own note when a close writes a public and an internal one', async () => {
    const publicFiles = await attachResolutionFiles();
    const internalNote = await makeResolution({ is_internal: true, metadata: JSON.stringify({ closes_ticket: true, source: 'workflow' }) });
    const internalPdf = await upload('internal-findings.pdf', 'application/pdf');
    await table('ticket_comment_attachments').insert({ tenant, document_id: internalPdf.document, ticket_id: ticket,
      created_by: actor, expires_at: new Date(Date.now() + 86400000) });
    const internalText = 'Root cause: the client never replaced the maintenance kit.';
    await table('comments').where({ comment_id: internalNote }).update({
      created_at: new Date(Date.now() + 1000),
      note: JSON.stringify([
        { type: 'paragraph', content: [{ type: 'text', text: internalText }] },
        { type: 'file', props: { url: `/api/documents/download/${internalPdf.file}`, name: 'internal-findings.pdf' } },
      ]),
    });
    await reconcileCommentAttachments(trx, tenant, internalNote, actor);
    const internalBytes = Buffer.from('%PDF-internal-findings');
    await wireEmail({
      [publicFiles.pdf.file]: { bytes: pdfBytes, mime: 'application/pdf' },
      [publicFiles.img.file]: { bytes: pngBytes, mime: 'image/png' },
      [internalPdf.file]: { bytes: internalBytes, mime: 'application/pdf' },
    });

    await closeTicket({ closedByUserId: undefined, actorUserId: undefined, closingCommentIds: [resolutionComment, internalNote] });

    for (const address of [requester, watcher, childRequester]) {
      const mail = mailFor(address);
      expect(mail.text, address).toContain(resolutionText);
      expect(mail.text, address).not.toContain(internalText);
      expect(attachmentsOf(mail), address).toEqual([pdfBytes.toString(), pngBytes.toString()].sort());
    }
    for (const address of [assigneeEmail, agentEmail]) {
      const mail = mailFor(address);
      expect(mail.text, address).toContain(internalText);
      expect(attachmentsOf(mail), address).toEqual([internalBytes.toString()]);
    }
  });

  // An internal-only close must never reach back to the public resolution of an earlier close:
  // its text is safe to keep, its files are not this close's to send.
  it('never pulls an earlier public resolution files into an internal-only close', async () => {
    const { pdf, img } = await attachResolutionFiles();
    const internalNote = await makeResolution({ is_internal: true, metadata: JSON.stringify({ closes_ticket: true }) });
    const internalText = 'Closed after an internal review.';
    await table('comments').where({ comment_id: internalNote }).update({
      created_at: new Date(Date.now() + 1000),
      note: JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: internalText }] }]),
    });
    await wireEmail({ [pdf.file]: { bytes: pdfBytes, mime: 'application/pdf' }, [img.file]: { bytes: pngBytes, mime: 'image/png' } });

    await closeTicket({ closingCommentIds: [internalNote] });

    for (const address of [requester, watcher, childRequester]) {
      const mail = mailFor(address);
      expect(mail.text, address).not.toContain(internalText);
      expect(attachmentsOf(mail), address).toEqual([]);
      expect(mail.html, address).not.toContain('/api/documents/view/');
    }
    const staff = mailFor(assigneeEmail);
    expect(staff.text).toContain(internalText);
    expect(attachmentsOf(staff)).toEqual([]);
  });
});
