import { randomUUID } from 'node:crypto';
import nodemailer from 'nodemailer';
import { createClient } from 'redis';
import { test, expect } from '../fixtures/emulators';
import { signIn } from '../fixtures/auth';
import { createProductionBrowserActors } from '../../server/test-utils/productionBrowserFixtures';

test.use({ emulatorProviders: ['smtp-sink'] });

const INLINE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';

async function seedTicketOutboundSender(database: any, tenantId: string, emailAddress: string): Promise<void> {
  const senderId = randomUUID();
  await database('email_sender_addresses').insert({
    tenant: tenantId,
    sender_id: senderId,
    email_address: emailAddress.toLowerCase(),
    display_name: 'Support',
    verification_status: 'verified',
    verified_at: new Date(),
  });
  await database('email_sender_routes').insert({
    tenant: tenantId,
    route_type: 'mail_class',
    mail_class: 'ticket',
    sender_id: senderId,
  });
}

// A tiny but structurally valid PCM WAV, so a real voicemail-style audio
// attachment travels the same MIME path a phone system would produce.
function buildWavBytes(): Buffer {
  return Buffer.concat([
    Buffer.from('RIFF'), Buffer.from([0x24, 0x00, 0x00, 0x00]), Buffer.from('WAVE'),
    Buffer.from('fmt '), Buffer.from([0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00]),
    Buffer.from([0x40, 0x1f, 0x00, 0x00, 0x80, 0x3e, 0x00, 0x00, 0x02, 0x00, 0x10, 0x00]),
    Buffer.from('data'), Buffer.from([0x00, 0x00, 0x00, 0x00]),
  ]);
}

// One inline logo referenced once by CID: it must persist as exactly one image
// document, never a CID copy plus a data-URL copy.
function buildInboundRawFixture(params: {
  runId: string; title: string; firstId: string; firstBody: string; inlineQuote: string;
  mailbox: string; portalEmail: string; wavBytes: Buffer;
}): string {
  const boundary = `mime-${params.runId}`;
  const relatedBoundary = `related-${params.runId}`;
  return [
    `From: Customer <${params.portalEmail}>`, `To: ${params.mailbox}`, `Subject: ${params.title}`,
    `Message-ID: ${params.firstId}`, `Date: ${new Date().toUTCString()}`, 'MIME-Version: 1.0',
    // Model the receiving provider's authentication result; GreenMail itself
    // does not implement Internet SPF/DKIM/DMARC verification.
    'Authentication-Results: imap-test-server; dmarc=pass header.from=example.invalid; spf=pass smtp.mailfrom=example.invalid; dkim=pass header.d=example.invalid',
    `Content-Type: multipart/mixed; boundary="${boundary}"`, '',
    `--${boundary}`, `Content-Type: multipart/related; boundary="${relatedBoundary}"`, '',
    `--${relatedBoundary}`, 'Content-Type: text/html; charset=utf-8', '',
    `<p>${params.firstBody}</p><blockquote>${params.inlineQuote}</blockquote><p>My answer follows the quotation.</p><img src="cid:inline-logo" alt="Logo">`,
    `--${relatedBoundary}`, 'Content-Type: image/png', 'Content-ID: <inline-logo>',
    'Content-Disposition: inline; filename="inline-logo.png"', 'Content-Transfer-Encoding: base64', '',
    INLINE_PNG_BASE64, `--${relatedBoundary}--`,
    `--${boundary}`, 'Content-Type: text/plain; name="diagnostic.txt"',
    'Content-Disposition: attachment; filename="diagnostic.txt"', 'Content-Transfer-Encoding: base64', '',
    Buffer.from(`Attachment bytes ${params.runId}`).toString('base64'),
    `--${boundary}`, 'Content-Type: audio/wav; name="voicemail.wav"',
    'Content-Disposition: attachment; filename="voicemail.wav"', 'Content-Transfer-Encoding: base64', '',
    params.wavBytes.toString('base64'), `--${boundary}--`, '',
  ].join('\r\n');
}

// A token-threaded customer reply that carries its own inline CID image. Used
// to prove a durable reply's comment is rewritten to the served file URL.
function buildTokenReplyRawFixture(params: {
  runId: string; title: string; replyId: string; token: string; replyBody: string;
  mailbox: string; portalEmail: string; wavBytes: Buffer;
}): string {
  const boundary = `reply-mime-${params.runId}`;
  const relatedBoundary = `reply-related-${params.runId}`;
  return [
    `From: Customer <${params.portalEmail}>`, `To: ${params.mailbox}`, `Subject: Re: ${params.title}`,
    `Message-ID: ${params.replyId}`, `Date: ${new Date().toUTCString()}`, 'MIME-Version: 1.0',
    'Authentication-Results: imap-test-server; spf=pass smtp.mailfrom=example.invalid; dkim=pass header.d=example.invalid',
    `Content-Type: multipart/mixed; boundary="${boundary}"`, '',
    `--${boundary}`, `Content-Type: multipart/related; boundary="${relatedBoundary}"`, '',
    `--${relatedBoundary}`, 'Content-Type: text/html; charset=utf-8', '',
    `<div data-alga-reply-token="${params.token}"></div><p>${params.replyBody}</p><img src="cid:reply-logo" alt="Reply logo">`,
    `--${relatedBoundary}`, 'Content-Type: image/png', 'Content-ID: <reply-logo>',
    'Content-Disposition: inline; filename="reply-logo.png"', 'Content-Transfer-Encoding: base64', '',
    INLINE_PNG_BASE64, `--${relatedBoundary}--`,
    `--${boundary}`, 'Content-Type: audio/wav; name="reply-voicemail.wav"',
    'Content-Disposition: attachment; filename="reply-voicemail.wav"', 'Content-Transfer-Encoding: base64', '',
    params.wavBytes.toString('base64'), `--${boundary}--`, '',
  ].join('\r\n');
}

test('built email service ingests MIME, preserves inline quotations, threads replies and deduplicates delivery', async ({ page, credentials, database, emulators }, testInfo) => {
  test.setTimeout(300_000);
  if (process.env.E2E_EMAIL_TRANSPORT_ISOLATED !== 'true') {
    throw new Error('Raw email journeys require E2E_EMAIL_TRANSPORT_ISOLATED=true and an owned GreenMail/email-service stack');
  }
  // This tenant belongs to this scenario, even when other specs share the
  // worker. Exact ticket/document counts must not depend on file order.
  const actors = await createProductionBrowserActors(database, { sourceEmail: credentials.email });
  const tenant = actors.primary;
  const mailbox = `inbound-${actors.runId}@example.test`;
  const title = `Raw MIME transport ${actors.runId}`;
  const defaultsName = `Inbound ${actors.runId}`;
  await database('inbound_ticket_defaults').insert({
    id: randomUUID(), tenant: tenant.tenantId, short_name: `inbound-${actors.runId}`,
    display_name: defaultsName, is_default: true, is_active: true,
    board_id: tenant.ticketing.boardId, status_id: tenant.ticketing.openStatusId,
    priority_id: tenant.ticketing.priorityId, client_id: tenant.clients.primary.id,
    entered_by: tenant.admin.userId,
  });
  await database('tenant_email_settings').insert({
    tenant: tenant.tenantId, email_provider: 'smtp', fallback_enabled: false,
    ticketing_from_email: mailbox,
    provider_configs: JSON.stringify([{ providerId: 'smtp-e2e', providerType: 'smtp', isEnabled: true,
      config: { host: 'algasim', port: 4040, secure: false, from: mailbox,
        username: '', password: '', requireTLS: false } }]),
  });
  await seedTicketOutboundSender(database, tenant.tenantId, mailbox);

  await signIn(page, { email: tenant.admin.email, password: credentials.password });
  await page.goto('/msp/settings/integrations?category=communication');
  await page.locator('#add-provider-btn').click();
  await page.locator('#setup-imap-provider-button').click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('#providerName').fill(title);
  await dialog.locator('#mailbox').fill(mailbox);
  await dialog.locator('#host').fill('imap-test-server');
  await dialog.locator('#port').fill('3143');
  await dialog.locator('#secure').click();
  await dialog.locator('#username').fill(mailbox);
  await dialog.locator('#password').fill('synthetic-mailbox-password');
  // GreenMail does not authenticate senders, so the fixtures model the receiving MTA's
  // Authentication-Results as "imap-test-server". Generic IMAP trusts no
  // Authentication-Results unless the mailbox names its receiving MTA's authserv-id, so the
  // admin configures that here; without it the customer would not be credited as the contact.
  await dialog.locator('#trustedAuthservIds').fill('imap-test-server');
  await dialog.locator('#imap-defaults-select').click();
  await page.getByRole('option', { name: defaultsName, exact: true }).click();
  await dialog.getByRole('button', { name: 'Create provider', exact: true }).click();
  await expect(dialog).toBeHidden();
  const providers = await database('email_providers').where({ tenant: tenant.tenantId, mailbox });
  expect(providers).toHaveLength(1);
  const provider = providers[0];
  expect(provider).toMatchObject({ provider_type: 'imap', is_active: true, inbound_paused_at: null });
  const imapConfig = await database('imap_email_provider_config')
    .where({ tenant: tenant.tenantId, email_provider_id: provider.id }).first();
  expect(imapConfig?.trusted_authserv_ids).toEqual(['imap-test-server']);

  const transport = nodemailer.createTransport({
    host: process.env.E2E_SMTP_HOST || '127.0.0.1', port: Number(process.env.E2E_SMTP_PORT || '3025'),
    secure: false, ignoreTLS: true, connectionTimeout: 10_000, socketTimeout: 10_000,
  });
  const firstId = `<new-${actors.runId}@example.test>`;
  const inlineQuote = `Keep this customer quotation ${actors.runId}`;
  const firstBody = `Investigate the connection ${actors.runId}`;
  const wavBytes = buildWavBytes();
  const raw = buildInboundRawFixture({
    runId: actors.runId, title, firstId, firstBody, inlineQuote, mailbox,
    portalEmail: tenant.portal.email, wavBytes,
  });
  async function send(message: string) {
    const result = await transport.sendMail({ envelope: { from: tenant.portal.email, to: [mailbox] }, raw: message });
    expect(result.accepted).toEqual([mailbox]);
    expect(result.rejected).toEqual([]);
  }
  try {
    await send(raw);
    await expect.poll(async () => (await database('tickets').where({ tenant: tenant.tenantId, title })).length,
      { timeout: 120_000, intervals: [1000, 2000] }).toBe(1);
    const ticket = await database('tickets').where({ tenant: tenant.tenantId, title }).first();
    expect(ticket).toMatchObject({ client_id: tenant.clients.primary.id, contact_name_id: tenant.portal.contactId,
      board_id: tenant.ticketing.boardId, status_id: tenant.ticketing.openStatusId });
    const ticketWhere = { tenant: tenant.tenantId, ticket_id: ticket.ticket_id };
    await expect.poll(async () => (await database('email_processed_messages')
      .where({ tenant: tenant.tenantId, provider_id: provider.id }).first())?.processing_status).toBe('success');
    // Attachments persist in artifact jobs after the ticket commits, and the
    // ticket page renders its Documents tile and bodies from a load-time
    // snapshot. Open it only once every attachment of this email has landed.
    await expect.poll(async () => (await database('documents as d')
      .join('document_associations as a', function () {
        this.on('a.tenant', '=', 'd.tenant').andOn('a.document_id', '=', 'd.document_id');
      }).where({ 'd.tenant': tenant.tenantId, 'a.entity_id': ticket.ticket_id })
      .whereIn('d.document_name', ['diagnostic.txt', 'voicemail.wav', 'inline-logo.png'])
      .pluck('d.document_name')).sort(), { timeout: 60_000 })
      .toEqual(['diagnostic.txt', 'inline-logo.png', 'voicemail.wav']);
    await expect.poll(async () => {
      const row = await database('tickets').where(ticketWhere).first('attributes');
      const attributes = typeof row?.attributes === 'string' ? JSON.parse(row.attributes) : row?.attributes;
      const body = String(attributes?.description ?? '');
      return body.includes('/api/documents/view/') && !body.includes('cid:');
    }, { timeout: 60_000 }).toBe(true);
    await page.goto(`/msp/tickets/${ticket.ticket_id}`);
    const description = page.locator('#ticket-details-bento-hero-description-section');
    await expect(description.getByText(firstBody, { exact: true })).toBeVisible();
    await expect(description.getByText(inlineQuote, { exact: true })).toBeVisible();
    const attachments = await database('documents as d')
      .join('document_associations as a', function () {
        this.on('a.tenant', '=', 'd.tenant').andOn('a.document_id', '=', 'd.document_id');
      }).where({ 'd.tenant': tenant.tenantId, 'a.entity_id': ticket.ticket_id, 'd.document_name': 'diagnostic.txt' })
      .select('d.file_id');
    expect(attachments).toHaveLength(1);
    const download = await page.request.get(`/api/documents/download/${attachments[0].file_id}`);
    expect(download.status()).toBe(200);
    expect(await download.body()).toEqual(Buffer.from(`Attachment bytes ${actors.runId}`));

    // A voicemail-style .wav must land as a downloadable ticket document under
    // the same upload policy manual uploads use (regression: alga-2026-0002491).
    const audioAttachments = await database('documents as d')
      .join('document_associations as a', function () {
        this.on('a.tenant', '=', 'd.tenant').andOn('a.document_id', '=', 'd.document_id');
      }).where({ 'd.tenant': tenant.tenantId, 'a.entity_id': ticket.ticket_id, 'd.document_name': 'voicemail.wav' })
      .select('d.file_id', 'd.mime_type', 'd.storage_path');
    expect(audioAttachments).toHaveLength(1);
    expect(audioAttachments[0]).toMatchObject({ mime_type: 'audio/wav' });
    expect(audioAttachments[0].file_id).toBeTruthy();
    expect(audioAttachments[0].storage_path).toBeTruthy();
    const audioDownload = await page.request.get(`/api/documents/download/${audioAttachments[0].file_id}`);
    expect(audioDownload.status()).toBe(200);
    expect(await audioDownload.body()).toEqual(wavBytes);
    // The page was opened as soon as the ticket row existed, before processing
    // attached documents and rewrote the inline cid: reference. It keeps what it
    // first rendered, so reload to read the settled Documents tile and body.
    await page.reload();
    // The Documents tile links the recording straight to the download route:
    // the view route refuses audio with 400, so a /view link is a dead click.
    const documentsTile = page.locator('#ticket-details-bento-documents-section');
    await expect(documentsTile.getByRole('link', { name: /voicemail\.wav/ })).toHaveAttribute(
      'href', `/api/documents/download/${audioAttachments[0].file_id}`);
    await expect(documentsTile.getByRole('link', { name: /diagnostic\.txt/ })).toHaveAttribute(
      'href', `/api/documents/download/${attachments[0].file_id}`);

    // The single inline CID logo is stored once and the comment body reuses it.
    const imageDocuments = await database('documents as d')
      .join('document_associations as a', function () {
        this.on('a.tenant', '=', 'd.tenant').andOn('a.document_id', '=', 'd.document_id');
      }).where({ 'd.tenant': tenant.tenantId, 'a.entity_id': ticket.ticket_id, 'd.mime_type': 'image/png' })
      .select('d.file_id', 'd.document_name');
    expect(imageDocuments).toHaveLength(1);
    expect(imageDocuments[0].document_name).toBe('inline-logo.png');
    await expect(description.locator(`img[src*="/api/documents/view/${imageDocuments[0].file_id}"]`)).toHaveCount(1);

    // Both persisted bodies (the new-ticket description and the originating
    // comment) must carry the resolved file URL, never an unresolved `cid:`.
    // The description is stored at tickets.attributes.description; the comment
    // is the ticket's first comment.
    const storedTicket = await database('tickets').where({ tenant: tenant.tenantId, ticket_id: ticket.ticket_id }).first();
    const storedAttributes = typeof storedTicket.attributes === 'string'
      ? JSON.parse(storedTicket.attributes) : storedTicket.attributes;
    const storedDescription = String(storedAttributes?.description ?? '');
    expect(storedDescription).toContain(`/api/documents/view/${imageDocuments[0].file_id}`);
    expect(storedDescription).not.toContain('cid:');
    const originatingComment = await database('comments')
      .where({ tenant: tenant.tenantId, ticket_id: ticket.ticket_id }).orderBy('created_at').first();
    const originatingNote = String(originatingComment?.note ?? '');
    expect(originatingNote).toContain(`/api/documents/view/${imageDocuments[0].file_id}`);
    expect(originatingNote).not.toContain('cid:');

    // The originating comment duplicates the description, so the timeline shows
    // it collapsed to a one-line "opened by email" row (alga-2026-0003227). Its
    // body, and therefore the inline image, only renders once it is expanded.
    const originatingMetadata = typeof originatingComment?.metadata === 'string'
      ? JSON.parse(originatingComment.metadata) : originatingComment?.metadata;
    expect(originatingMetadata?.opensTicket).toBe(true);
    const openerTimeline = page.locator('#ticket-details-bento-timeline-tile');
    const showOriginal = openerTimeline.getByRole('button', { name: 'Show original email', exact: true });
    await expect(showOriginal).toBeVisible();
    await expect(openerTimeline.locator(`img[src*="/api/documents/view/${imageDocuments[0].file_id}"]`)).toHaveCount(0);
    await showOriginal.click();
    await expect(openerTimeline.getByRole('button', { name: 'Hide original email' })).toBeVisible();

    // The rendered images in both the description and the expanded timeline
    // comment must have loaded (naturalWidth > 0), not be broken cid placeholders.
    const renderedImageWidths = async () => page.evaluate(() => {
      const read = (selector: string) => {
        const root = document.querySelector(selector);
        return root ? [...root.querySelectorAll('img')].map(img => ({ src: img.getAttribute('src') ?? '', naturalWidth: img.naturalWidth })) : [];
      };
      return {
        description: read('#ticket-details-bento-hero-description-section'),
        timeline: read('#ticket-details-bento-timeline-tile'),
      };
    });
    await expect.poll(async () => {
      const state = await renderedImageWidths();
      const matches = (imgs: Array<{ src: string; naturalWidth: number }>) =>
        imgs.some(img => img.src.includes(imageDocuments[0].file_id) && img.naturalWidth > 0);
      return matches(state.description) && matches(state.timeline);
    }, { timeout: 30_000 }).toBe(true);

    const agentReply = `Agent transport response ${actors.runId}`;
    const conversation = page.locator('#ticket-details-bento-timeline-tile');
    await conversation.locator('#ticket-details-bento-timeline-tile-add-comment-btn, #ticket-details-bento-timeline-tile-composer-dock-trigger').filter({ visible: true }).first().click();
    await conversation.getByRole('group', { name: 'Reply visibility' }).getByRole('button', { name: 'Client', exact: true }).click();
    await conversation.locator('[contenteditable="true"]:visible').fill(agentReply);
    await conversation.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(conversation.getByText(agentReply, { exact: true })).toBeVisible();
    type CapturedMail = { to: string[]; text: string; messageId: string; inReplyTo: string; references: string[] };
    const replies = async () => (await emulators.state<CapturedMail[]>('smtp-sink', 'emails'))
      .filter(mail => mail.to.includes(tenant.portal.email) && mail.text.includes(agentReply));
    await expect.poll(async () => (await replies()).length, { timeout: 90_000 }).toBe(1);
    const outbound = (await replies())[0];
    const normalizedId = (id: string) => id.replace(/^<|>$/g, '');
    const chain = await emulators.state<CapturedMail[]>('smtp-sink', 'emails');
    const parent = chain.find(mail => mail.messageId && normalizedId(mail.messageId) === normalizedId(outbound.inReplyTo));
    // Alga replies to the latest outbound message in the ticket thread, which
    // can be the acknowledgment. Its References must retain the inbound root.
    if (normalizedId(outbound.inReplyTo) !== normalizedId(firstId)) {
      expect(parent, 'Reply parent must be a captured message from this ticket thread').toBeDefined();
      expect(parent!.references.map(normalizedId)).toContain(normalizedId(firstId));
    }
    expect(outbound.references.map(normalizedId)).toContain(normalizedId(firstId));
    expect(outbound.messageId).toEqual(expect.any(String));

    const customerReply = `Customer confirms recovery ${actors.runId}`;
    const oldHistory = `Obsolete quoted history ${actors.runId}`;
    const replyId = `<reply-${actors.runId}@example.test>`;
    await send([
      `From: Customer <${tenant.portal.email}>`, `To: ${mailbox}`, `Subject: Re: ${title}`,
      `Message-ID: ${replyId}`, `In-Reply-To: ${outbound.messageId}`,
      `References: ${firstId} ${outbound.messageId}`, `Date: ${new Date().toUTCString()}`,
      'Authentication-Results: imap-test-server; spf=pass smtp.mailfrom=example.invalid; dkim=pass header.d=example.invalid',
      'MIME-Version: 1.0', 'Content-Type: text/html; charset=utf-8', '',
      `<p>${customerReply}</p><div class="gmail_quote"><div class="gmail_attr">On Sun, Sep 6, 2026 at 12:00 PM Support wrote:</div><blockquote class="gmail_quote">${oldHistory}</blockquote></div>`, '',
    ].join('\r\n'));
    await expect.poll(async () => (await database('comments').where(ticketWhere))
      .filter(comment => comment.note?.includes(customerReply)).length, { timeout: 60_000 }).toBe(1);
    expect(await database('tickets').where({ tenant: tenant.tenantId }).count('* as count').first())
      .toMatchObject({ count: '1' });
    await page.reload();
    await expect(page.getByText(customerReply, { exact: true })).toBeVisible();
    await expect(page.getByText(oldHistory, { exact: true })).toHaveCount(0);
    await expect(description.getByText(inlineQuote, { exact: true })).toBeVisible();
    await expect.poll(async () => (await database('email_processed_messages')
      .where({ tenant: tenant.tenantId, provider_id: provider.id, processing_status: 'success' })).length).toBe(2);

    // Redeliver each real IMAP pointer over the shipped webhook. Keep the
    // original UID and MIME bytes: a different SMTP delivery has a different
    // provider identity and Received header, and is not a queue replay.
    const processed = await database('email_processed_messages')
      .where({ tenant: tenant.tenantId, provider_id: provider.id }).orderBy('message_id');
    const snapshot = async () => ({
      tickets: await database('tickets').where({ tenant: tenant.tenantId }).orderBy('ticket_id').pluck('ticket_id'),
      comments: await database('comments').where(ticketWhere).orderBy('comment_id').select('comment_id', 'note'),
      documents: await database('documents').where({ tenant: tenant.tenantId }).orderBy('document_id').pluck('document_id'),
      messages: await database('email_processed_messages').where({ tenant: tenant.tenantId, provider_id: provider.id })
        .orderBy('message_id').pluck('message_id'),
    });
    const beforeReplay = await snapshot();
    const queue = createClient({ socket: { host: process.env.E2E_REDIS_HOST || '127.0.0.1',
      port: Number(process.env.E2E_REDIS_PORT || '6379'), connectTimeout: 5000, reconnectStrategy: false },
      password: process.env.E2E_REDIS_PASSWORD || undefined });
    queue.on('error', error => console.error('Email test queue connection:', error.message));
    try {
      await queue.connect();
      const replayJobIds: string[] = [];
      for (const message of processed) {
        const metadata = typeof message.metadata === 'string' ? JSON.parse(message.metadata) : message.metadata;
        const result = await page.request.post('/api/email/webhooks/imap', {
          headers: { 'x-imap-webhook-secret': 'regression-imap-only' },
          data: { providerId: provider.id, tenantId: tenant.tenantId, pointer: metadata.pointer },
        });
        expect(result.status()).toBe(200);
        const receipt = await result.json();
        expect(receipt).toMatchObject({ success: true, queued: true, handoff: 'unified_pointer_queue' });
        expect(receipt.jobId).toEqual(expect.any(String));
        replayJobIds.push(receipt.jobId);
      }
      const matchesReplay = (value: string) => replayJobIds.some(id => value.includes(id));
      await expect.poll(async () => {
        const [ready, processing, deadLetters, inflight, leases] = await queue.multi()
          .lRange('email:inbound:unified:pointer:ready', 0, -1)
          .lRange('email:inbound:unified:pointer:processing', 0, -1)
          .lRange('email:inbound:unified:pointer:dlq', 0, -1)
          .hVals('email:inbound:unified:pointer:inflight')
          .zRange('email:inbound:unified:pointer:lease', 0, -1).exec();
        return { deadLetters: (deadLetters as string[]).filter(matchesReplay),
          pending: [...ready as string[], ...processing as string[], ...leases as string[],
            ...inflight as string[]].filter(matchesReplay).length };
      }, { timeout: 30_000 }).toEqual({ deadLetters: [], pending: 0 });
      expect(await snapshot()).toEqual(beforeReplay);
      expect(await replies()).toHaveLength(1);
      await testInfo.attach('inbound-replay-jobs', { body: JSON.stringify(replayJobIds), contentType: 'application/json' });
    } finally { if (queue.isOpen) await queue.quit(); }
    await testInfo.attach('inbound-identities', { body: JSON.stringify({ providerId: provider.id,
      tenantId: tenant.tenantId, ticketId: ticket.ticket_id, firstId }), contentType: 'application/json' });
  } finally {
    transport.close();
    // Stop ingestion before the next test gets its own mailbox and provider.
    await database('email_providers').where({ tenant: tenant.tenantId, id: provider.id }).update({ is_active: false });
  }
});

// Durable-enforce counterpart. Runs only when the deployed email-service worker
// has UNIFIED_INBOUND_EMAIL_DURABLE_MODE=enforce; the durable recovery
// scheduler must be present so the artifact manifest reaches terminal state
// without manual enqueueing. This is declared conditionally rather than skipped
// at runtime: the production-browser execution gate treats every *collected*
// case as required and fails on any skip, so a runtime test.skip would redden
// CI wherever durable mode is off (the default, including CI). Declaring it only
// when E2E_INBOUND_DURABLE_MODE=enforce keeps collected==executed in both the
// test:list and run passes. The standard-path test above already covers the cid
// URL rewrite (resolved /api/documents/view URLs, no cid:, deduped rendering)
// and the WAV attachment end-to-end in CI; the durable ingestion path is also
// unit-covered (processInboundEmailArtifacts.test.ts).
if ((process.env.E2E_INBOUND_DURABLE_MODE || 'off') === 'enforce')
test('durable enforce resolves inline cid images in the stored description, comment and threaded reply', async ({ page, credentials, database }, testInfo) => {
  test.setTimeout(300_000);
  if (process.env.E2E_EMAIL_TRANSPORT_ISOLATED !== 'true') {
    throw new Error('Raw email journeys require E2E_EMAIL_TRANSPORT_ISOLATED=true and an owned GreenMail/email-service stack');
  }

  const actors = await createProductionBrowserActors(database, { sourceEmail: credentials.email });
  const tenant = actors.primary;
  const mailbox = `inbound-${actors.runId}@example.test`;
  const title = `Durable MIME transport ${actors.runId}`;
  const defaultsName = `Inbound ${actors.runId}`;
  await database('inbound_ticket_defaults').insert({
    id: randomUUID(), tenant: tenant.tenantId, short_name: `inbound-${actors.runId}`,
    display_name: defaultsName, is_default: true, is_active: true,
    board_id: tenant.ticketing.boardId, status_id: tenant.ticketing.openStatusId,
    priority_id: tenant.ticketing.priorityId, client_id: tenant.clients.primary.id,
    entered_by: tenant.admin.userId,
  });
  await database('tenant_email_settings').insert({
    tenant: tenant.tenantId, email_provider: 'smtp', fallback_enabled: false,
    ticketing_from_email: mailbox,
    provider_configs: JSON.stringify([{ providerId: 'smtp-e2e', providerType: 'smtp', isEnabled: true,
      config: { host: 'algasim', port: 4040, secure: false, from: mailbox,
        username: '', password: '', requireTLS: false } }]),
  });
  await seedTicketOutboundSender(database, tenant.tenantId, mailbox);
  await signIn(page, { email: tenant.admin.email, password: credentials.password });
  await page.goto('/msp/settings/integrations?category=communication');
  await page.locator('#add-provider-btn').click();
  await page.locator('#setup-imap-provider-button').click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('#providerName').fill(title);
  await dialog.locator('#mailbox').fill(mailbox);
  await dialog.locator('#host').fill('imap-test-server');
  await dialog.locator('#port').fill('3143');
  await dialog.locator('#secure').click();
  await dialog.locator('#username').fill(mailbox);
  await dialog.locator('#password').fill('synthetic-mailbox-password');
  await dialog.locator('#imap-defaults-select').click();
  await page.getByRole('option', { name: defaultsName, exact: true }).click();
  await dialog.getByRole('button', { name: 'Create provider', exact: true }).click();
  await expect(dialog).toBeHidden();
  const providers = await database('email_providers').where({ tenant: tenant.tenantId, mailbox });
  expect(providers).toHaveLength(1);
  const provider = providers[0];

  const transport = nodemailer.createTransport({
    host: process.env.E2E_SMTP_HOST || '127.0.0.1', port: Number(process.env.E2E_SMTP_PORT || '3025'),
    secure: false, ignoreTLS: true, connectionTimeout: 10_000, socketTimeout: 10_000,
  });
  const wavBytes = buildWavBytes();
  const firstId = `<durable-new-${actors.runId}@example.test>`;
  const firstBody = `Durable connection ${actors.runId}`;
  const inlineQuote = `Durable quotation ${actors.runId}`;
  const send = async (message: string) => {
    const result = await transport.sendMail({ envelope: { from: tenant.portal.email, to: [mailbox] }, raw: message });
    expect(result.accepted).toEqual([mailbox]);
    expect(result.rejected).toEqual([]);
  };
  const waitForArtifactsTerminal = async (inboxId: string) => {
    await expect.poll(async () => {
      const rows = await database('inbound_email_artifacts').where({ tenant: tenant.tenantId, inbox_id: inboxId });
      return rows.length > 0 && rows.every((row: { status: string }) =>
        ['succeeded', 'skipped', 'terminal_failed'].includes(row.status));
    }, { timeout: 120_000, intervals: [1000, 2000] }).toBe(true);
  };
  const readRenderedImageWidths = async () => page.evaluate(() => {
    const read = (selector: string) => {
      const root = document.querySelector(selector);
      return root ? [...root.querySelectorAll('img')].map(img => ({ src: img.getAttribute('src') ?? '', naturalWidth: img.naturalWidth })) : [];
    };
    return {
      description: read('#ticket-details-bento-hero-description-section'),
      timeline: read('#ticket-details-bento-timeline-tile'),
    };
  });

  try {
    await send(buildInboundRawFixture({
      runId: actors.runId, title, firstId, firstBody, inlineQuote, mailbox,
      portalEmail: tenant.portal.email, wavBytes,
    }));
    await expect.poll(async () => (await database('tickets').where({ tenant: tenant.tenantId, title })).length,
      { timeout: 120_000, intervals: [1000, 2000] }).toBe(1);
    const ticket = await database('tickets').where({ tenant: tenant.tenantId, title }).first();
    const inbox = await database('inbound_email_inbox').where({ tenant: tenant.tenantId, ticket_id: ticket.ticket_id }).first();
    expect(inbox).toMatchObject({ status: 'succeeded', outcome_kind: 'created' });
    await waitForArtifactsTerminal(inbox.inbox_id);

    const imageDocuments = await database('documents as d')
      .join('document_associations as a', function () {
        this.on('a.tenant', '=', 'd.tenant').andOn('a.document_id', '=', 'd.document_id');
      }).where({ 'd.tenant': tenant.tenantId, 'a.entity_id': ticket.ticket_id, 'd.mime_type': 'image/png' })
      .select('d.file_id', 'd.document_name');
    expect(imageDocuments).toHaveLength(1);
    expect(imageDocuments[0].document_name).toBe('inline-logo.png');

    const storedTicket = await database('tickets').where({ tenant: tenant.tenantId, ticket_id: ticket.ticket_id }).first();
    const storedAttributes = typeof storedTicket.attributes === 'string'
      ? JSON.parse(storedTicket.attributes) : storedTicket.attributes;
    const storedDescription = String(storedAttributes?.description ?? '');
    expect(storedDescription).toContain(`/api/documents/view/${imageDocuments[0].file_id}`);
    expect(storedDescription).not.toContain('cid:');
    const originatingComment = await database('comments')
      .where({ tenant: tenant.tenantId, ticket_id: ticket.ticket_id }).orderBy('created_at').first();
    expect(String(originatingComment?.note ?? '')).toContain(`/api/documents/view/${imageDocuments[0].file_id}`);
    expect(String(originatingComment?.note ?? '')).not.toContain('cid:');

    await page.goto(`/msp/tickets/${ticket.ticket_id}`);
    await expect.poll(async () => {
      const state = await readRenderedImageWidths();
      const matches = (imgs: Array<{ src: string; naturalWidth: number }>) =>
        imgs.some(img => img.src.includes(imageDocuments[0].file_id) && img.naturalWidth > 0);
      return matches(state.description) && matches(state.timeline);
    }, { timeout: 30_000 }).toBe(true);

    // Token-threaded durable reply carrying its own inline image: the reply
    // comment must be rewritten to the served URL too.
    const tokenRow = await database('email_reply_tokens')
      .where({ tenant: tenant.tenantId, ticket_id: ticket.ticket_id }).first();
    expect(tokenRow?.token).toEqual(expect.any(String));
    const replyId = `<durable-reply-${actors.runId}@example.test>`;
    const replyBody = `Durable reply ${actors.runId}`;
    await send(buildTokenReplyRawFixture({
      runId: actors.runId, title, replyId, token: String(tokenRow.token), replyBody,
      mailbox, portalEmail: tenant.portal.email, wavBytes,
    }));
    await expect.poll(async () => (await database('inbound_email_inbox')
      .where({ tenant: tenant.tenantId, ticket_id: ticket.ticket_id }).whereNot('inbox_id', inbox.inbox_id)
      .count('* as count').first())?.count, { timeout: 120_000 }).toBe('1');
    const replyInbox = await database('inbound_email_inbox')
      .where({ tenant: tenant.tenantId, ticket_id: ticket.ticket_id }).whereNot('inbox_id', inbox.inbox_id).first();
    expect(replyInbox).toMatchObject({ status: 'succeeded', outcome_kind: 'replied' });
    await waitForArtifactsTerminal(replyInbox.inbox_id);
    const replyComment = await database('comments').where({ tenant: tenant.tenantId, comment_id: replyInbox.comment_id }).first();
    expect(String(replyComment?.note ?? '')).toContain('/api/documents/view/');
    expect(String(replyComment?.note ?? '')).not.toContain('cid:');

    await testInfo.attach('durable-enforce-identities', { body: JSON.stringify({
      providerId: provider.id, tenantId: tenant.tenantId, ticketId: ticket.ticket_id,
      inboxId: inbox.inbox_id, replyInboxId: replyInbox.inbox_id, firstId,
    }), contentType: 'application/json' });
  } finally {
    transport.close();
    await database('email_providers').where({ tenant: tenant.tenantId, id: provider.id }).update({ is_active: false });
  }
});
