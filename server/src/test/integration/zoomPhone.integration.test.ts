import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { tenantDb } from '@alga-psa/db';
import { handleZoomWebhook } from '@alga-psa/ee-zoom-phone';
import { createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule } from '@alga-psa/authorization/bundles/service';
import { authorizeTicketRecordAccess } from '@alga-psa/authorization/ticketRecordAuthorization';
import { TestContext } from '../../../test-utils/testContext';
import { createCloseRulesFixture, insertTicket, type CloseRulesFixture } from './helpers/closeRulesFixture';

vi.hoisted(() => vi.stubEnv('EDITION', 'ee'));
vi.mock('@alga-psa/integrations/lib/telephonyAvailability', () => ({
  getTelephonyProviderAvailability: async () => ({ enabled: true }),
}));
const downloads = vi.hoisted(() => ({ huge: 0 }));
vi.mock('@alga-psa/ee-zoom-phone', async importActual => ({
  ...await importActual<typeof import('@alga-psa/ee-zoom-phone')>(),
  zoomClient: async () => ({ download: async (url: string) => {
    if (url.endsWith('/failed')) throw new Error('Download failed');
    if (url.endsWith('/huge')) {
      downloads.huge++;
      throw new (await importActual<typeof import('@alga-psa/ee-zoom-phone')>()).ZoomError('fileTooLarge');
    }
    if (url.endsWith('/transcript') || url.endsWith('/text')) {
      return Buffer.from(JSON.stringify({ timeline: [{ text: 'Please call back.', ts: '00:00:01.000', userId: '101' }] }));
    }
    return Buffer.from('RIFF');
  } }),
}));
// Exercise StorageService, the durable upload session and its event queue.
// Only the external object provider and workflow delivery are in memory.
const storage = vi.hoisted(() => ({ objects: new Set<string>(), publish: vi.fn() }));
vi.mock('@alga-psa/storage/StorageProviderFactory', () => ({
  generateStoragePath: () => randomUUID(),
  StorageProviderFactory: {
    createProvider: async () => ({
      beginWrite: async (path: string) => ({ path }),
      writePart: async () => ({}),
      completeWrite: async ({ path }: { path: string }) => {
        storage.objects.add(path);
        return { path };
      },
      abortWrite: async () => {},
      delete: async (path: string) => storage.objects.delete(path),
    }),
  },
}));
vi.mock('@alga-psa/event-bus/publishers', async importActual => ({
  ...await importActual<typeof import('@alga-psa/event-bus/publishers')>(),
  publishWorkflowEvent: storage.publish,
}));

// Portal actions open their own connection and session; run them as a portal
// user inside the test transaction.
const portal = vi.hoisted(() => ({ user: null as any }));
vi.mock('@alga-psa/db', async importActual => ({
  ...await importActual<typeof import('@alga-psa/db')>(),
  getConnection: async () => ctx.db,
}));
vi.mock('@alga-psa/auth', async importActual => ({
  ...await importActual<typeof import('@alga-psa/auth')>(),
  withAuth: (action: any) => (...args: any[]) => action(portal.user, { tenant: ctx.tenantId }, ...args),
}));

vi.mock('../../../../shared/workflow/runtime/actions/businessOperations/shared', async importActual => ({
  ...await importActual<typeof import('../../../../shared/workflow/runtime/actions/businessOperations/shared')>(),
  requirePermission: async () => undefined,
  authorizeWorkflowTicket: async () => ({ redactedFields: [] }),
  withTenantTransaction: async (_run: unknown, fn: (tx: any) => unknown) =>
    ctx.db.transaction(trx => fn({ trx, tenantId: ctx.tenantId, actorUserId: ctx.userId })),
}));

const helpers = TestContext.createHelpers();
let ctx: TestContext;
let fixture: CloseRulesFixture;
const table = (name: string) => tenantDb(ctx.db, ctx.tenantId).table(name);
const number = '+12025550100';
const call = { call_id: 'zoom-call', caller_number: number, callee_number: '+12025550111' };

beforeAll(async () => {
  ctx = await helpers.beforeAll({ cleanupTables: [] });
}, 900000);
afterAll(async () => { vi.unstubAllEnvs(); await helpers.afterAll(); }, 900000);
beforeEach(async () => {
  storage.objects.clear();
  storage.publish.mockClear();
  ctx = await helpers.beforeEach();
  const tenant = ctx.tenantId;
  fixture = await createCloseRulesFixture(ctx.db, tenant, ctx.userId);
  // Ticket attachments require both document and ticket read permission.
  const role_id = randomUUID();
  await table('roles').insert({ tenant, role_id, role_name: role_id, msp: true, client: false });
  for (const resource of ['ticket', 'document', 'interaction']) {
    const { permission_id } = await table('permissions').where({ resource, action: 'read', msp: true }).first();
    await table('role_permissions').insert({ tenant, role_id, permission_id });
  }
  await table('user_roles').insert({ tenant, role_id, user_id: ctx.userId });
  if (!await table('statuses').where({ status_type: 'interaction', is_closed: false }).first()) {
    await table('statuses').insert({
      tenant, status_id: randomUUID(), name: 'Logged', status_type: 'interaction',
      order_number: 10, is_closed: false, is_default: false, created_by: ctx.userId,
    });
  }
  await table('contact_phone_numbers').insert({
    tenant, contact_name_id: fixture.contactId, contact_phone_number_id: randomUUID(),
    phone_number: number, canonical_type: 'work', is_default: true, display_order: 0,
  });
  await table('telephony_providers').insert({
    tenant, provider: 'zoom-phone', status: 'active', config: { account_id: 'account', extensions: {} },
  });
}, 900000);
afterEach(async () => { await helpers.afterEach(); }, 900000);

async function send(event: string, object: object) {
  const { processZoomPhoneEvent } = await import('@alga-psa/jobs/handlers/zoomPhoneEventHandler');
  const ts = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ event, payload: { account_id: 'account', object } });
  const request = new Request('https://tenant.test', { method: 'POST', body, headers: {
    'x-zm-request-timestamp': ts,
    'x-zm-signature': 'v0=' + createHmac('sha256', 'secret').update(`v0:${ts}:${body}`).digest('hex'),
  } });
  const response = await handleZoomWebhook(request, 'tenant', {
    resolveTenantSlug: async () => ctx.tenantId, checkRateLimit: async () => ({ allowed: true }),
    activeAccount: async () => 'account', secret: async () => 'secret',
    enqueue: (tenantId, event) => processZoomPhoneEvent({ tenantId, event }),
  });
  expect(response.status).toBe(200);
}

async function portalUsers() {
  const tenant = ctx.tenantId;
  const role_id = randomUUID();
  await table('roles').insert({ tenant, role_id, role_name: role_id, msp: false, client: true });
  for (const resource of ['ticket', 'document']) {
    const { permission_id } = await table('permissions').where({ resource, action: 'read', client: true }).first();
    await table('role_permissions').insert({ tenant, role_id, permission_id });
  }
  return async (contact_id: string) => {
    const user_id = randomUUID();
    const user = {
      tenant, user_id, contact_id, username: user_id, email: `${user_id}@example.com`,
      user_type: 'client', hashed_password: 'not-a-login-password', is_inactive: false,
    };
    await table('users').insert(user);
    await table('user_roles').insert({ tenant, role_id, user_id });
    return user;
  };
}

it('T006 journals a matched interaction only once and updates it by call ID', async () => {
  for (const duration of [10, 10, 25]) {
    await send('phone.callee_call_element_completed', {
      call_elements: [{ ...call, call_element_id: String(duration), talk_time: duration, result: 'answered' }],
    });
  }
  const rows = await table('telephony_call_records').where({ provider_call_id: call.call_id });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ duration_seconds: 25, matched_contact_id: fixture.contactId });
  const interactions = await table('interactions').where({ contact_name_id: fixture.contactId });
  expect(interactions).toHaveLength(1);
  expect(interactions[0].interaction_id).toBe(rows[0].interaction_id);
  expect(await table('system_interaction_types').where({ type_id: interactions[0].type_id }).first()).toMatchObject({ type_name: 'Call' });
});

it('T006 completes an unknown party on a later element and tickets it once with elapsed duration', async () => {
  await table('telephony_providers').where({ provider: 'zoom-phone' }).update({ auto_create_tickets: true });
  await send('phone.callee_call_element_completed', { call_id: call.call_id, call_element_id: 'early' });
  for (let i = 0; i < 2; i++) {
    await send('phone.callee_call_element_completed', {
      ...call, call_element_id: 'final', start_time: '2026-12-05T10:00:00Z', end_time: '2026-12-05T10:03:00Z', talk_time: 60,
    });
  }
  const record = await table('telephony_call_records').where({ provider_call_id: call.call_id }).first();
  expect(record).toMatchObject({ duration_seconds: 180, raw: { talkTimeSeconds: 60 }, matched_contact_id: fixture.contactId });
  expect(record.ticket_id).toBeTruthy();
  const interactions = await table('interactions').where({ contact_name_id: fixture.contactId });
  expect(interactions).toMatchObject([{ interaction_id: record.interaction_id, duration: 3, ticket_id: record.ticket_id }]);
  expect(await table('tickets').where({ source: 'telephony', contact_name_id: fixture.contactId })).toHaveLength(1);
});

it('does not journal or ticket an active contact of an archived client', async () => {
  await table('clients').where({ client_id: fixture.clientId }).update({ is_inactive: true });
  await table('telephony_providers').where({ provider: 'zoom-phone' }).update({ auto_create_tickets: true });
  await send('phone.callee_call_element_completed', call);
  expect(await table('telephony_call_records').where({ provider_call_id: call.call_id }).first())
    .toMatchObject({ match_status: 'unmatched', interaction_id: null, ticket_id: null, matched_client_id: null });
});

it('selects due calls across providers before applying the sweep limit', async () => {
  const { listCallsAwaitingArtifacts } = await import('@alga-psa/telephony');
  const now = new Date();
  const base = { tenant: ctx.tenantId, direction: 'inbound', artifact_status: 'pending', match_status: 'unmatched' };
  await table('telephony_call_records').insert([
    ...Array.from({ length: 50 }, () => ({
      ...base, provider: 'zoom-phone', provider_call_id: randomUUID(), ended_at: new Date(now.getTime() - 600000),
      last_artifact_fetch_at: now, artifact_fetch_attempts: 1,
    })),
    ...['3cx', 'teams-phone', 'zoom-phone'].map(provider => ({
      ...base, provider, provider_call_id: provider, ended_at: now,
    })),
  ]);
  const due = await listCallsAwaitingArtifacts({ tenantId: ctx.tenantId, knex: ctx.db, now });
  expect(due.map(row => row.provider_call_id).sort()).toEqual(['3cx', 'teams-phone', 'zoom-phone']);
});

it('persists every batched pointer and captures healthy siblings across calls', async () => {
  await expect(send('phone.recording_completed', { recordings: [
    { ...call, id: 'failed', download_url: 'https://zoom.us/failed' },
    { ...call, id: 'same', download_url: 'https://zoom.us/good' },
    { ...call, call_id: 'other', id: 'other', download_url: 'https://zoom.us/other' },
  ] })).rejects.toThrow('Download failed');
  const rows = await table('telephony_call_artifacts').where({ artifact_type: 'recording' });
  expect(rows).toHaveLength(3);
  expect(rows.filter(row => row.file_id).map(row => row.provider_artifact_id).sort()).toEqual(['other', 'same']);
  expect(await table('telephony_call_records').where({ provider_call_id: call.call_id }).first())
    .toMatchObject({ artifact_status: 'pending' });
});

it('rejects an oversized recording once and keeps its sibling', async () => {
  downloads.huge = 0;
  const { telephonyCallArtifactSweepHandler } = await import('@alga-psa/jobs/handlers/telephonyCallArtifactHandler');
  const huge = { ...call, id: 'huge', download_url: 'https://zoom.us/huge' };
  const rows = async () => Object.fromEntries((await table('telephony_call_artifacts').where({ artifact_type: 'recording' }))
    .map(row => [row.provider_artifact_id, row]));
  const status = async () => (await table('telephony_call_records').where({ provider_call_id: call.call_id }).first()).artifact_status;

  await send('phone.recording_completed', huge);
  expect(await status()).toBe('none');
  await send('phone.recording_completed', { recordings: [huge, { ...call, id: 'good', download_url: 'https://zoom.us/good' }] });
  expect(await status()).toBe('ready');
  await table('telephony_call_records').update({ last_artifact_fetch_at: null });
  await telephonyCallArtifactSweepHandler({ tenantId: ctx.tenantId });
  expect(downloads.huge).toBe(1);
  let stored = await rows();
  expect(stored.huge).toMatchObject({ file_id: null, failure_reason: expect.stringContaining('200 MB') });
  expect(stored.good).toMatchObject({ file_id: expect.any(String), failure_reason: null });

  // A replacement URL is a new file.
  await send('phone.recording_completed', { ...huge, download_url: 'https://zoom.us/smaller' });
  stored = await rows();
  expect(stored.huge).toMatchObject({ file_id: expect.any(String), failure_reason: null });
});

it('deletes media whose call leg never completes after seven days', async () => {
  const { telephonyCallArtifactSweepHandler } = await import('@alga-psa/jobs/handlers/telephonyCallArtifactHandler');
  const ageInDays = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const media = (call_id: string) => ({
    tenant: ctx.tenantId, account_id: 'account', call_id, element_id: 'leg',
    event: 'phone.recording_completed', media_id: call_id, element: {},
  });
  await table('zoom_phone_pending_media').insert([
    { ...media('expired'), created_at: ageInDays(7.1) }, { ...media('waiting'), created_at: ageInDays(6.9) }, media('new'),
  ]);
  await telephonyCallArtifactSweepHandler({ tenantId: ctx.tenantId });
  expect((await table('zoom_phone_pending_media').select('call_id')).map(row => row.call_id).sort()).toEqual(['new', 'waiting']);
});

it('stores both a recording and its independently delivered transcript', async () => {
  for (const call_element_id of ['first', 'second']) {
    await send('phone.callee_call_element_completed', { call_elements: [{ ...call, call_element_id, result: 'answered' }] });
  }
  const recording = { ...call, call_element_id: 'first', id: 'recording' };
  await send('phone.recording_completed', { recordings: [{ ...recording, download_url: 'https://zoom.us/audio' }] });
  await send('phone.recording_transcript_completed', {
    recordings: [{ id: recording.id, transcript_download_url: 'https://zoom.us/transcript' }],
  });
  const rows = await table('telephony_call_artifacts').where({ provider_artifact_id: recording.id });
  expect(rows).toHaveLength(2);
  expect(rows.find(row => row.artifact_type === 'recording')?.file_id).toBeTruthy();
  const { document_id } = rows.find(row => row.artifact_type === 'transcript');
  const { block_data } = await table('document_block_content').where({ document_id }).first();
  const [block] = typeof block_data === 'string' ? JSON.parse(block_data) : block_data;
  expect(block.content[0].text).toBe('[00:00:01] 101: Please call back.');
});

it.each(['voicemail', 'recording'])('retains early %s until the second same-caller leg completes', async kind => {
  await table('telephony_providers').where({ provider: 'zoom-phone' }).update({ voicemail_create_tickets: true });
  await send('phone.callee_call_element_completed', { ...call, call_element_id: 'first' });
  const next = { ...call, call_element_id: 'second' };
  const message = { ...next, id: 'early', download_url: 'https://zoom.us/audio' };
  for (let i = 0; i < 2; i++) {
    if (kind === 'voicemail') {
      await send('phone.voicemail_transcript_completed', { ...message, transcription: { content: 'Early message' } });
      await send('phone.voicemail_received', message);
    } else {
      await send('phone.recording_completed', message);
    }
  }
  expect(await table('zoom_phone_pending_media')).toHaveLength(kind === 'voicemail' ? 2 : 1);
  expect(await table('telephony_call_artifacts')).toHaveLength(0);
  expect(storage.objects.size).toBe(0);
  for (let i = 0; i < 2; i++) await send('phone.callee_call_element_completed', next);
  expect(await table('zoom_phone_pending_media')).toHaveLength(0);
  expect(storage.objects.size).toBe(1);
  expect(await table('telephony_call_artifacts').where({ artifact_type: kind }).whereNotNull('file_id')).toHaveLength(1);
  expect(await table('tickets').where({ source: 'telephony' })).toHaveLength(kind === 'voicemail' ? 1 : 0);
  if (kind === 'voicemail') expect(await table('comments').where({ is_internal: true }).whereRaw("metadata->>'source' = 'voicemail'")).toHaveLength(1);
});

it('never logs a call between colleagues or its media', async () => {
  await table('telephony_providers').where({ provider: 'zoom-phone' })
    .update({ auto_create_tickets: true, voicemail_create_tickets: true });
  const internal = { call_id: 'internal', call_element_id: 'leg', caller_ext_number: '101', callee_ext_number: '102' };
  const media = { ...internal, id: 'media', caller_number: '101', caller_number_type: 1, callee_number: '102', callee_number_type: 1 };
  const completions = async () => {
    for (const side of ['callee', 'caller']) {
      await send(`phone.${side}_call_element_completed`, { call_elements: [{ ...internal, connect_type: 'internal', result: 'answered' }] });
    }
  };
  await completions();
  await send('phone.voicemail_received', { ...media, download_url: 'https://zoom.us/audio' });
  await send('phone.voicemail_transcript_completed', { ...media, transcription: { content: 'Lunch?' } });
  await send('phone.recording_completed', { recordings: [{ ...media, download_url: 'https://zoom.us/audio' }] });
  // Without a call ID this would otherwise fail and retry for a missing recording.
  await send('phone.recording_transcript_completed', {
    recordings: [{ ...media, call_id: undefined, call_element_id: undefined, transcript_download_url: 'https://zoom.us/text' }],
  });
  await completions();
  for (const name of ['telephony_call_records', 'telephony_call_artifacts', 'zoom_phone_pending_media']) {
    expect(await table(name)).toHaveLength(0);
  }
  expect(await table('tickets').where({ source: 'telephony' })).toHaveLength(0);
  expect(storage.objects.size).toBe(0);
});

it('keeps a transferred customer call intact around an internal leg', async () => {
  const completed = (element: object) => send('phone.callee_call_element_completed', { call_elements: [element] });
  const internal = {
    call_id: call.call_id, call_element_id: 'consult', connect_type: 'internal', caller_ext_number: '101', callee_ext_number: '102',
  };
  // These carry the customer's number, so only the completed leg rules them out.
  const held = { ...call, call_element_id: 'consult', download_url: 'https://zoom.us/audio' };
  await completed({ ...call, call_element_id: 'first', connect_type: 'external', result: 'answered' });
  await send('phone.recording_completed', { recordings: [{ ...held, id: 'early' }] });
  expect(await table('zoom_phone_pending_media')).toHaveLength(1);
  for (let i = 0; i < 2; i++) await completed(internal);
  await send('phone.recording_completed', { recordings: [{ ...held, id: 'late' }] });
  expect(await table('zoom_phone_pending_media')).toHaveLength(0);
  expect(await table('telephony_call_artifacts')).toHaveLength(0);

  await completed({ ...call, call_element_id: 'second', connect_type: 'external', result: 'answered' });
  for (const leg of ['first', 'second']) {
    await send('phone.recording_completed', { recordings: [
      { ...call, call_element_id: leg, id: leg, caller_number_type: 2, callee_number_type: 1, download_url: 'https://zoom.us/audio' },
    ] });
  }
  const rows = await table('telephony_call_records');
  expect(rows).toMatchObject([{
    caller_number_e164: number, matched_client_id: fixture.clientId, match_status: 'matched',
    raw: { callElementId: 'second', previousElementIds: ['consult', 'first'], samePartyElementIds: ['first', 'second'] },
  }]);
  expect(await table('interactions').where({ contact_name_id: fixture.contactId })).toHaveLength(1);
  expect((await table('telephony_call_artifacts')).map(row => row.provider_artifact_id).sort()).toEqual(['first', 'second']);
});

it('waits for the originating leg before filing numberless voicemail', async () => {
  await table('telephony_providers').where({ provider: 'zoom-phone' }).update({ voicemail_create_tickets: true });
  const message = { call_id: call.call_id, call_element_id: 'origin', id: 'message' };
  await send('phone.voicemail_transcript_completed', { ...message, transcription: { content: 'Private message' } });
  await send('phone.voicemail_received', { ...message, download_url: 'https://zoom.us/audio' });
  await send('phone.callee_call_element_completed', { ...call, call_element_id: 'transfer' });
  const record = await table('telephony_call_records').where({ provider_call_id: call.call_id }).first();
  expect(record).toMatchObject({ matched_client_id: null, interaction_id: null, ticket_id: null,
    raw: { callElementId: 'origin', provisional: true } });
  const media = await table('telephony_call_artifacts').where({ call_record_id: record.call_record_id });
  expect(media).toHaveLength(2);
  expect(await table('document_associations').whereIn('document_id', media.map(item => item.document_id))).toHaveLength(0);

  await send('phone.callee_call_element_completed', { ...call, call_element_id: 'origin' });
  const tickets = await table('tickets').where({ source: 'telephony' });
  expect(tickets).toMatchObject([{ client_id: fixture.clientId }]);
  const other = await createCloseRulesFixture(ctx.db, ctx.tenantId, ctx.userId);
  const ticket_id = tickets[0].ticket_id;
  const { default: Comment } = await import('../../../../packages/tickets/src/models/comment');
  const { TicketService } = await import('../../lib/api/services/TicketService');
  const service = new TicketService();
  const tenant = ctx.tenantId;
  const actorUserId = ctx.userId;
  const context = { tenant, userId: actorUserId, user: ctx.user } as any;
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: ctx.db, tenant });
  const [comment] = await Comment.getAllbyTicketId(ctx.db, tenant, ticket_id, actorUserId);
  expect(comment.note).toContain('Private message');
  expect(await service.getTicketDocuments(ticket_id, context)).toHaveLength(2);
  expect(JSON.stringify(await service.getTicketComments(ticket_id, context))).toContain('Private message');
  // A workflow can email every file this lookup returns.
  const { registerTicketActions } = await import('../../../../shared/workflow/runtime/actions/businessOperations/tickets');
  const { getActionRegistryV2 } = await import('../../../../shared/workflow/runtime/registries/actionRegistry');
  registerTicketActions();
  const find = getActionRegistryV2().get('tickets.find', 1)!;
  const workflowLookup = () => find.handler(find.inputSchema.parse({ ticket_id, include: { attachments: true } }),
    { runId: randomUUID(), tenantId: tenant } as any) as Promise<any>;
  const beforeMove = await workflowLookup();
  expect(beforeMove.attachments.map((row: any) => row.document_id).sort())
    .toEqual(media.map(row => row.document_id).sort());

  const bundle = await createAuthorizationBundle(ctx.db, { tenant, actorUserId, name: randomUUID() });
  const revision = { tenant, actorUserId, bundleId: bundle.bundleId, revisionId: bundle.revisionId };
  await upsertBundleRule(ctx.db, {
    ...revision, resourceType: 'ticket', action: 'read', templateKey: 'selected_clients',
    config: { selectedClientIds: [other.clientId] },
  });
  await publishBundleRevision(ctx.db as any, revision);
  await createBundleAssignment(ctx.db, { tenant, actorUserId, bundleId: bundle.bundleId, targetType: 'user', targetId: actorUserId });
  const read = () => authorizeTicketRecordAccess({ trx: ctx.db, tenant, user: ctx.user, ticketId: ticket_id, action: 'read' });
  await expect(read()).rejects.toThrow();
  await table('tickets').where({ ticket_id }).update({ client_id: other.clientId, contact_name_id: other.contactId });
  await expect(read()).resolves.toMatchObject({ client_id: other.clientId });
  expect(await service.getTicketDocuments(ticket_id, context)).toEqual([]);
  expect(await workflowLookup()).toMatchObject({ attachments: [], attachments_meta: { total_count: 0 } });
  const audio = media.find(row => row.artifact_type === 'voicemail');
  const { getAuthorizedDocumentById } = await import('@alga-psa/shared/lib/documentAccess');
  const originalClientTicket = await insertTicket(ctx.db, fixture);
  for (const artifact of media) {
    const readDocument = () => ctx.db.transaction(trx => getAuthorizedDocumentById(trx, tenant, ctx.user, artifact.document_id,
      async () => { throw new Error('Unexpected meeting document'); }));
    expect(await readDocument()).toBeNull();
    // The principal must be able to read the same ticket that matches the origin.
    await table('document_associations').insert({
      tenant, association_id: randomUUID(), document_id: artifact.document_id,
      entity_type: 'ticket', entity_id: originalClientTicket, created_at: new Date(),
    });
    expect(await readDocument()).toBeNull();
  }
  await expect(service.downloadTicketDocument(ticket_id, audio.document_id, context)).rejects.toThrow('Document not found');
  await expect(service.downloadTicketDocumentVariant(ticket_id, audio.document_id, 'preview', context)).rejects.toThrow('Document not found');
  expect(await service.getTicketComments(ticket_id, context)).toEqual([]);
  expect(await Comment.getAllbyTicketId(ctx.db, tenant, ticket_id, actorUserId)).toEqual([]);
  expect(await Comment.get(ctx.db, tenant, comment.comment_id!, actorUserId)).toBeUndefined();
  expect(JSON.stringify(await table('tickets').where({ ticket_id }).first())).not.toContain('Private message');
  expect(JSON.stringify(await table('comments').where({ ticket_id, is_internal: false }))).not.toContain('Private message');
  expect(JSON.stringify(await table('comments').where({ ticket_id, is_internal: true }))).not.toContain('Private message');
});

it('keeps voicemail on the original interaction after its ticket moves to another client', async () => {
  const { readableCallArtifacts } = await import('@alga-psa/clients/lib/callArtifactAccess');
  const { getAuthorizedDocumentById } = await import('@alga-psa/shared/lib/documentAccess');
  const { TicketService } = await import('../../lib/api/services/TicketService');
  const tenant = ctx.tenantId;
  const actorUserId = ctx.userId;
  await table('telephony_providers').where({ provider: 'zoom-phone' }).update({ voicemail_create_tickets: true });
  const message = { ...call, id: 'message', download_url: 'https://zoom.us/audio' };
  await send('phone.voicemail_received', message);
  await send('phone.voicemail_transcript_completed', { ...message, transcription: { content: 'Private message' } });
  await send('phone.callee_call_element_completed', call);
  const { interaction_id: interactionId, ticket_id } = await table('telephony_call_records').where({ provider_call_id: call.call_id }).first();
  const other = await createCloseRulesFixture(ctx.db, tenant, actorUserId);
  const service = new TicketService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: ctx.db, tenant });
  const onTicket = () => service.getTicketDocuments(ticket_id, { tenant, userId: actorUserId, user: ctx.user } as any);
  const read = (filter: Parameters<typeof readableCallArtifacts>[3]) =>
    ctx.db.transaction(trx => readableCallArtifacts(trx, tenant, ctx.user, filter));
  const types = async () => (await read({ interactionId })).map(row => row.artifact_type).sort();
  const restrict = async (resourceType: string, clientId: string) => {
    const bundle = await createAuthorizationBundle(ctx.db, { tenant, actorUserId, name: randomUUID() });
    const revision = { tenant, actorUserId, bundleId: bundle.bundleId, revisionId: bundle.revisionId };
    await upsertBundleRule(ctx.db, {
      ...revision, resourceType, action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientId] },
    });
    await publishBundleRevision(ctx.db as any, revision);
    await createBundleAssignment(ctx.db, { tenant, actorUserId, bundleId: bundle.bundleId, targetType: 'user', targetId: actorUserId });
    return () => table('authorization_bundle_assignments').where({ bundle_id: bundle.bundleId }).delete();
  };
  expect(await types()).toEqual(['transcript', 'voicemail']);
  expect(await onTicket()).toHaveLength(2);

  await table('tickets').where({ ticket_id }).update({ client_id: other.clientId, contact_name_id: other.contactId });
  expect(await types()).toEqual(['transcript', 'voicemail']);
  const media = await read({ interactionId });
  const audio = media.find(row => row.artifact_type === 'voicemail')!;
  const transcript = media.find(row => row.artifact_type === 'transcript')!;
  expect(await read({ artifactId: audio.artifact_id })).toHaveLength(1);
  expect(await read({ transcriptId: transcript.document_id! })).toHaveLength(1);
  // The moved ticket, and a bare document link, still lead nowhere.
  expect(await onTicket()).toEqual([]);
  for (const { document_id } of media) {
    expect(await ctx.db.transaction(trx => getAuthorizedDocumentById(trx, tenant, ctx.user, document_id!,
      async () => { throw new Error('Unexpected meeting document'); }))).toBeNull();
  }

  // Readers limited to the original client keep both files; readers limited to the new one get neither.
  for (const resource of ['ticket', 'document', 'interaction']) {
    const lift = await restrict(resource, fixture.clientId);
    expect(await types(), `${resource} limited to the original client`).toEqual(['transcript', 'voicemail']);
    await lift();
  }
  for (const resource of ['document', 'interaction']) {
    const lift = await restrict(resource, other.clientId);
    expect(await types(), `${resource} limited to the new client`).toEqual([]);
    await lift();
  }

  await table('interactions').where({ interaction_id: interactionId }).update({ ticket_id: null });
  expect(await types()).toEqual(['transcript', 'voicemail']);
});

it('hides client-visible voicemail from the portal after its ticket moves to another client', async () => {
  const { getClientTicketDetails, getClientTicketDocuments } =
    await import('@alga-psa/client-portal/actions/client-portal-actions/client-tickets');
  const { downloadClientDocument, getClientDocuments } =
    await import('@alga-psa/client-portal/actions/client-portal-actions/client-documents');
  const tenant = ctx.tenantId;
  await table('telephony_providers').where({ provider: 'zoom-phone' }).update({ voicemail_create_tickets: true });
  const message = { ...call, id: 'message', download_url: 'https://zoom.us/audio' };
  await send('phone.voicemail_received', message);
  await send('phone.voicemail_transcript_completed', { ...message, transcription: { content: 'Private message' } });
  await send('phone.callee_call_element_completed', call);
  const { ticket_id } = await table('telephony_call_records').where({ provider_call_id: call.call_id }).first();
  const voicemail = (await table('document_associations').where({ entity_type: 'ticket', entity_id: ticket_id }))
    .map(row => row.document_id).sort();
  expect(voicemail).toHaveLength(2);

  // An ordinary document must keep following the ticket.
  const handoff = randomUUID();
  await table('documents').insert({
    tenant, document_id: handoff, document_name: 'Handoff', user_id: ctx.userId, created_by: ctx.userId,
    order_number: 0, is_client_visible: true,
  });
  await table('document_associations').insert({
    tenant, association_id: randomUUID(), document_id: handoff, entity_type: 'ticket', entity_id: ticket_id, created_at: new Date(),
  });

  const portalUser = await portalUsers();
  const other = await createCloseRulesFixture(ctx.db, tenant, ctx.userId);
  const original = await portalUser(fixture.contactId);
  const next = await portalUser(other.contactId);
  const listed = async (user: object) => {
    portal.user = user;
    const documents: any = await getClientTicketDocuments(ticket_id);
    const details: any = await getClientTicketDetails(ticket_id);
    const hub: any = await getClientDocuments();
    return [documents, details.documents, hub.documents].map(rows => rows.map((row: any) => row.document_id).sort());
  };

  expect(await listed(original)).toEqual([[handoff], [handoff], [handoff]]);
  await table('documents').whereIn('document_id', voicemail).update({ is_client_visible: true });
  const all = [...voicemail, handoff].sort();
  expect(await listed(original)).toEqual([all, all, all]);

  await table('tickets').where({ ticket_id }).update({ client_id: other.clientId, contact_name_id: other.contactId });
  expect(await listed(next)).toEqual([[handoff], [handoff], [handoff]]);
  for (const document_id of voicemail) {
    await expect(downloadClientDocument(document_id)).resolves.toEqual({
      actionError: 'Document not found or access denied',
    });
  }
});

it('allows a historical recording only at the verified end of a client merge chain', async () => {
  const { readableCallArtifacts } = await import('@alga-psa/clients/lib/callArtifactAccess');
  await send('phone.recording_completed', { recordings: [{ ...call, id: 'old', download_url: 'https://zoom.us/audio' }] });
  const record = await table('telephony_call_records').where({ provider_call_id: call.call_id }).first();
  const middle = await createCloseRulesFixture(ctx.db, ctx.tenantId, ctx.userId);
  const target = await createCloseRulesFixture(ctx.db, ctx.tenantId, ctx.userId);
  const interactionId = record.interaction_id;
  await table('interactions').where({ interaction_id: interactionId })
    .update({ client_id: target.clientId, contact_name_id: target.contactId });
  const read = () => ctx.db.transaction(trx => readableCallArtifacts(trx, ctx.tenantId, ctx.user, { interactionId }));
  expect(await read()).toEqual([]);
  const merge = (source: string, destination: string) => table('clients').where({ client_id: source })
    .update({ is_inactive: true, merged_into_client_id: destination, merged_at: new Date() });
  await merge(fixture.clientId, middle.clientId);
  expect(await read()).toEqual([]);
  await merge(middle.clientId, target.clientId);
  const [recording] = await read();
  expect(recording.file_id).toBeTruthy();
  expect(await ctx.db.transaction(trx => readableCallArtifacts(trx, ctx.tenantId, ctx.user, { artifactId: recording.artifact_id })))
    .toHaveLength(1);
  await merge(middle.clientId, fixture.clientId);
  expect(await read()).toEqual([]);
});

it.each(['teams-phone', '3cx', 'yeastar', 'zoom-phone'])('keeps %s media with its client when the ticket or interaction moves', async provider => {
  const { attachProvidedTranscript, ingestCanonicalCall } = await import('@alga-psa/telephony');
  const { readableCallArtifacts } = await import('@alga-psa/clients/lib/callArtifactAccess');
  const { getAuthorizedDocumentById } = await import('@alga-psa/shared/lib/documentAccess');
  const { getTicketInteractions } = await import('../../../../packages/tickets/src/actions/ticketBentoActions');
  const { getClientTicketDetails, getClientTicketDocuments } =
    await import('@alga-psa/client-portal/actions/client-portal-actions/client-tickets');
  const { downloadClientDocument, getClientDocuments } =
    await import('@alga-psa/client-portal/actions/client-portal-actions/client-documents');
  const { TicketService } = await import('../../lib/api/services/TicketService');
  const tenant = ctx.tenantId;

  const now = new Date().toISOString();
  const outcome = await ingestCanonicalCall({ tenantId: tenant, knex: ctx.db, call: {
    provider, providerCallId: randomUUID(), direction: 'inbound', callerNumber: { raw: number, e164: number },
    startedAt: now, endedAt: now, durationSeconds: 60,
  } });
  if (outcome.status !== 'ingested' || !outcome.interactionId) throw new Error('Expected a journaled call');
  const { callRecordId, interactionId } = outcome;
  const filed = await attachProvidedTranscript({ tenantId: tenant, knex: ctx.db, callRecordId, transcription: 'Private call' });
  if (filed.status !== 'attached') throw new Error('Expected a transcript');
  const document_id = filed.documentId;
  await table('telephony_call_artifacts').insert({
    tenant, call_record_id: callRecordId, artifact_type: 'recording', provider_artifact_id: 'audio', file_id: randomUUID(),
  });

  // A technician shares the transcript on the call's ticket.
  const ticket_id = await insertTicket(ctx.db, fixture);
  await table('telephony_call_records').where({ call_record_id: callRecordId }).update({ ticket_id });
  await table('interactions').where({ interaction_id: interactionId }).update({ ticket_id });
  await table('document_associations').insert({
    tenant, association_id: randomUUID(), document_id, entity_type: 'ticket', entity_id: ticket_id, created_at: new Date(),
  });
  await table('documents').where({ document_id }).update({ is_client_visible: true });
  const note = randomUUID();
  const { interaction_id: _id, ...callInteraction } = await table('interactions').where({ interaction_id: interactionId }).first();
  await table('interactions').insert({ ...callInteraction, interaction_id: note, title: 'Ordinary note' });

  const service = new TicketService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: ctx.db, tenant });
  const ids = (rows: any[]) => rows.map(row => row.document_id);
  const staff = async () => {
    portal.user = ctx.user;
    const tile: any = await getTicketInteractions(ticket_id);
    return {
      tile: tile.map((row: any) => row.interactionId).sort(),
      ticket: ids(await service.getTicketDocuments(ticket_id, { tenant, userId: ctx.userId, user: ctx.user } as any)),
      direct: Boolean(await ctx.db.transaction(trx => getAuthorizedDocumentById(trx, tenant, ctx.user, document_id,
        async () => { throw new Error('Unexpected meeting document'); }))),
    };
  };
  const portalUser = await portalUsers();
  const client = async (contactId: string) => {
    portal.user = await portalUser(contactId);
    const documents: any = await getClientTicketDocuments(ticket_id);
    const details: any = await getClientTicketDetails(ticket_id);
    const hub: any = await getClientDocuments();
    return [documents, details.documents, hub.documents].map(ids);
  };
  const media = async () => (await ctx.db.transaction(trx => readableCallArtifacts(trx, tenant, ctx.user, { interactionId })))
    .map(row => row.artifact_type).sort();

  expect(await staff()).toEqual({ tile: [interactionId, note].sort(), ticket: [document_id], direct: true });
  expect(await client(fixture.contactId)).toEqual([[document_id], [document_id], [document_id]]);
  expect(await media()).toEqual(['recording', 'transcript']);

  // Older calls filed by contact have no client on the ledger.
  await table('telephony_call_records').where({ call_record_id: callRecordId }).update({ matched_client_id: null });
  expect(await staff()).toEqual({ tile: [interactionId, note].sort(), ticket: [document_id], direct: true });
  expect(await client(fixture.contactId)).toEqual([[document_id], [document_id], [document_id]]);
  expect(await media()).toEqual(['recording', 'transcript']);

  // Merges before November 10 left the merged client there.
  const before = await createCloseRulesFixture(ctx.db, tenant, ctx.userId);
  const chain = await createCloseRulesFixture(ctx.db, tenant, ctx.userId);
  const merged = { is_inactive: true, merged_at: new Date() };
  await table('clients').where({ client_id: before.clientId }).update({ ...merged, merged_into_client_id: chain.clientId });
  await table('clients').where({ client_id: chain.clientId }).update({ ...merged, merged_into_client_id: fixture.clientId });
  await table('telephony_call_records').where({ call_record_id: callRecordId }).update({ matched_client_id: before.clientId });
  expect(await staff()).toEqual({ tile: [interactionId, note].sort(), ticket: [document_id], direct: true });
  expect(await client(fixture.contactId)).toEqual([[document_id], [document_id], [document_id]]);
  expect(await media()).toEqual(['recording', 'transcript']);
  // A reader limited to the surviving client takes the SQL document scope.
  const { resolveDocumentReadScope } = await import('@alga-psa/shared/lib/documentAuthorization');
  const bundle = await createAuthorizationBundle(ctx.db, { tenant, actorUserId: ctx.userId, name: randomUUID() });
  const revision = { tenant, actorUserId: ctx.userId, bundleId: bundle.bundleId, revisionId: bundle.revisionId };
  await upsertBundleRule(ctx.db, {
    ...revision, resourceType: 'document', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [fixture.clientId] },
  });
  await publishBundleRevision(ctx.db as any, revision);
  await createBundleAssignment(ctx.db, { tenant, actorUserId: ctx.userId, bundleId: bundle.bundleId, targetType: 'user', targetId: ctx.userId });
  const scoped = async () => {
    const scope = await resolveDocumentReadScope(ctx.db, tenant, ctx.user);
    const query = table('documents as d').where('d.document_id', document_id);
    scope!.apply(query, 'd');
    return ids(await query.select('d.document_id'));
  };
  expect(await scoped()).toEqual([document_id]);
  await table('clients').where({ client_id: chain.clientId }).update({ merged_into_client_id: null });
  expect(await scoped()).toEqual([]);
  await table('authorization_bundle_assignments').where({ bundle_id: bundle.bundleId }).delete();
  await table('telephony_call_records').where({ call_record_id: callRecordId }).update({ matched_client_id: fixture.clientId });

  const other = await createCloseRulesFixture(ctx.db, tenant, ctx.userId);
  await table('tickets').where({ ticket_id }).update({ client_id: other.clientId, contact_name_id: other.contactId });
  // Only the call leaves the tile. The original interaction still plays it.
  expect(await staff()).toEqual({ tile: [note], ticket: [], direct: false });
  expect(await client(other.contactId)).toEqual([[], [], []]);
  await expect(downloadClientDocument(document_id)).resolves.toEqual({
    actionError: 'Document not found or access denied',
  });
  expect(await media()).toEqual(['recording', 'transcript']);

  await table('interactions').where({ interaction_id: interactionId })
    .update({ client_id: other.clientId, contact_name_id: other.contactId });
  expect(await media()).toEqual([]);
  // The drawer says why, and setting the client back restores both files.
  const { getInteractionCallArtifacts } = await import('../../../../packages/clients/src/actions/interactionCallArtifactActions');
  portal.user = ctx.user;
  expect(await getInteractionCallArtifacts(interactionId)).toEqual({ artifacts: [], withheld: true });
  await table('interactions').where({ interaction_id: interactionId }).update({ client_id: fixture.clientId });
  expect(await getInteractionCallArtifacts(interactionId)).toMatchObject({ artifacts: [{}, {}], withheld: false });
});

it('withholds voicemail after its interaction is moved to another client', async () => {
  const other = await createCloseRulesFixture(ctx.db, ctx.tenantId, ctx.userId);
  const message = { ...call, id: 'message', download_url: 'https://zoom.us/audio' };
  await send('phone.voicemail_received', message);
  const record = await table('telephony_call_records').where({ provider_call_id: call.call_id }).first();
  await table('interactions').where({ interaction_id: record.interaction_id })
    .update({ client_id: other.clientId, contact_name_id: other.contactId });
  await table('telephony_providers').where({ provider: 'zoom-phone' }).update({ voicemail_create_tickets: true });
  await send('phone.voicemail_transcript_completed', { ...message, transcription: { content: 'Private message' } });
  await send('phone.callee_call_element_completed', call);
  expect(await table('telephony_call_records').where({ call_record_id: record.call_record_id }).first())
    .toMatchObject({ matched_client_id: fixture.clientId, ticket_id: null });
  expect(await table('telephony_call_artifacts').where({ call_record_id: record.call_record_id }))
    .toMatchObject([{ artifact_type: 'voicemail' }]);
  const { readableCallArtifacts } = await import('@alga-psa/clients/lib/callArtifactAccess');
  expect(await ctx.db.transaction(trx =>
    readableCallArtifacts(trx, ctx.tenantId, ctx.user, { interactionId: record.interaction_id }))).toEqual([]);
});

it('retains an unknown voicemail caller across sparse legs and rejects another client’s transcript', async () => {
  await table('telephony_providers').where({ provider: 'zoom-phone' }).update({ voicemail_create_tickets: true });
  const sparse = { call_id: call.call_id };
  await send('phone.callee_call_element_completed', { ...sparse, call_element_id: 'first' });
  await send('phone.voicemail_received', {
    ...sparse, id: 'vm', caller_number: '+12025550199', download_url: 'https://zoom.us/audio',
  });
  await send('phone.callee_call_element_completed', { ...sparse, call_element_id: 'second' });
  await send('phone.voicemail_transcript_completed', { ...call, id: 'vm', transcription: { content: 'Private message' } });
  const record = await table('telephony_call_records').where({ provider_call_id: call.call_id }).first();
  expect(record).toMatchObject({ caller_number_e164: '+12025550199', matched_client_id: null, ticket_id: null });
  expect(await table('telephony_call_artifacts').where({ call_record_id: record.call_record_id }))
    .toMatchObject([{ artifact_type: 'voicemail' }]);
});

it.each([true, false])('checks current ticket ownership before filing an outbound call (moved=%s)', async moved => {
  const tenant = ctx.tenantId;
  const ticket_id = await insertTicket(ctx.db, fixture);
  const start = new Date();
  await table('telephony_providers').where({ provider: 'zoom-phone' }).update({
    config: { account_id: 'account', extensions: { 101: ctx.userId } },
  });
  await table('telephony_call_intents').insert({
    tenant, ticket_id, provider: 'zoom-phone', user_id: ctx.userId, provider_user_id: ctx.userId,
    client_id: fixture.clientId, contact_id: fixture.contactId, phone_number_raw: number, phone_number_e164: number,
    created_at: start, expires_at: new Date(start.getTime() + 600000),
  });
  if (moved) {
    const other = await createCloseRulesFixture(ctx.db, tenant, ctx.userId);
    await table('tickets').where({ ticket_id }).update({ client_id: other.clientId, contact_name_id: other.contactId });
  }
  await send('phone.caller_call_element_completed', {
    call_id: call.call_id, callee_number: number, caller_ext_number: '101', start_time: start.toISOString(),
  });
  const record = await table('telephony_call_records').where({ provider_call_id: call.call_id }).first();
  expect(record).toMatchObject({ matched_client_id: fixture.clientId, ticket_id: moved ? null : ticket_id });
  expect(await table('interactions').where({ interaction_id: record.interaction_id }).first())
    .toMatchObject({ client_id: fixture.clientId, ticket_id: moved ? null : ticket_id });
  expect(await table('telephony_call_intents').where({ ticket_id }).first())
    .toMatchObject({ status: moved ? 'pending' : 'matched', call_record_id: moved ? null : record.call_record_id });
});

it('rejects both voicemail deliveries for another caller sharing a completed call ID', async () => {
  await table('telephony_providers').where({ provider: 'zoom-phone' }).update({ voicemail_create_tickets: true });
  await send('phone.callee_call_element_completed', call);
  const other = { ...call, caller_number: '+12025550199', id: 'other' };
  await send('phone.voicemail_transcript_completed', { ...other, transcription: { content: 'Private message' } });
  await send('phone.voicemail_received', { ...other, download_url: 'https://zoom.us/audio' });
  const record = await table('telephony_call_records').where({ provider_call_id: call.call_id }).first();
  expect(record).toMatchObject({ matched_contact_id: fixture.contactId, ticket_id: null });
  expect(await table('telephony_call_artifacts').where({ call_record_id: record.call_record_id })).toHaveLength(0);
  expect(storage.objects.size).toBe(0);
});

it.each([true, false])('T007/T008 stores voicemail and respects voicemail_create_tickets=%s', async enabled => {
  if (enabled) await table('telephony_providers').where({ provider: 'zoom-phone' }).update({ voicemail_create_tickets: true });
  const voicemail = { ...call, id: 'vm', download_url: 'https://zoom.us/audio' };
  await send('phone.voicemail_received', voicemail);
  const audio = await table('telephony_call_artifacts').where({ artifact_type: 'voicemail' }).first();
  expect(await table('documents').where({ document_id: audio.document_id }).first()).toMatchObject({ file_id: audio.file_id });
  const row = await table('telephony_call_records').where({ call_record_id: audio.call_record_id }).first();
  const { readableCallArtifacts } = await import('@alga-psa/clients/lib/callArtifactAccess');
  const readable = await ctx.db.transaction(trx =>
    readableCallArtifacts(trx, ctx.tenantId, ctx.user, { artifactId: audio.artifact_id }));
  expect(readable).toMatchObject([{ file_id: audio.file_id, document_id: audio.document_id }]);
  if (!enabled) {
    expect(row.ticket_id).toBeNull();
    return;
  }
  expect(row.ticket_id).toBeTruthy();
  expect(await table('document_associations').where({
    document_id: audio.document_id, entity_type: 'ticket', entity_id: row.ticket_id,
  })).toHaveLength(1);
  await send('phone.voicemail_transcript_completed', { ...voicemail, transcription: { content: 'Please call back' } });
  const comment = await table('comments').where({ ticket_id: row.ticket_id, is_internal: true }).first();
  expect(JSON.stringify(comment)).not.toContain('Please call back');
  const { default: Comment } = await import('../../../../packages/tickets/src/models/comment');
  expect((await Comment.get(ctx.db, ctx.tenantId, comment.comment_id, ctx.userId))?.note).toBe('Please call back');
  const links = () => table('document_associations').where({ entity_type: 'ticket', entity_id: row.ticket_id });
  expect(await links()).toHaveLength(2);
  await links().delete();
  await send('phone.callee_call_element_completed', call);
  await send('phone.voicemail_transcript_completed', { ...voicemail, transcription: { content: 'Please call back' } });
  expect(await links()).toHaveLength(0);
  expect(await table('comments').where({ ticket_id: row.ticket_id, is_internal: true })).toHaveLength(1);
});

it('retries a failed sweep ticket without re-downloading settled voicemail', async () => {
  const { telephonyCallArtifactSweepHandler } = await import('@alga-psa/jobs/handlers/telephonyCallArtifactHandler');
  const { TicketModel } = await import('@alga-psa/shared/models/ticketModel');
  await table('telephony_providers').where({ provider: 'zoom-phone' }).update({ voicemail_create_tickets: true });
  await expect(send('phone.voicemail_received', { ...call, id: 'vm', download_url: 'https://zoom.us/failed' }))
    .rejects.toThrow('Download failed');
  const records = () => table('telephony_call_records').where({ provider_call_id: call.call_id });
  await records().update({ last_artifact_fetch_at: null });
  await table('telephony_call_artifacts').where({ provider_artifact_id: 'voicemail:vm' })
    .update({ content_url: 'https://zoom.us/audio' });
  const create = vi.spyOn(TicketModel, 'createTicketWithRetry').mockRejectedValueOnce(new Error('Temporary ticket failure'));
  const sweep = () => telephonyCallArtifactSweepHandler({ tenantId: ctx.tenantId });
  try {
    await sweep();
    expect(create).toHaveBeenCalledOnce();
    expect(await records().first()).toMatchObject({
      artifact_status: 'ready', ticket_id: null, voicemail_ticket_due_at: expect.anything(),
    });
    await sweep();
    await sweep();
    const record = await records().first();
    expect(record.ticket_id).toBeTruthy();
    expect(record.voicemail_ticket_due_at).toBeNull();
    expect(await table('document_associations').where({ entity_type: 'ticket', entity_id: record.ticket_id })).toHaveLength(1);
    expect(create).toHaveBeenCalledTimes(2);
    expect(storage.objects.size).toBe(1);
  } finally {
    create.mockRestore();
  }
});

it('recovers failed voicemail uploads without publishing or leaking a file, then retries', async () => {
  // The recovery registry must commit on a separate connection. A test
  // savepoint would roll it back together with the document insert.
  await ctx.finishTestTransaction();
  await table('telephony_providers').insert({
    tenant: ctx.tenantId, provider: 'zoom-phone', status: 'active', config: { account_id: 'account', extensions: {} },
  });
  const voicemail = { call_id: randomUUID(), id: 'rollback', download_url: 'https://zoom.us/audio' };
  const documents = await import('@alga-psa/telephony/services/voicemail');
  const insert = vi.spyOn(documents, 'createVoicemailDocument').mockRejectedValueOnce(new Error('document failure'));
  try {
    await expect(send('phone.voicemail_received', voicemail)).rejects.toThrow('document failure');
    expect(storage.objects.size).toBe(0);
    expect(await table('external_files').where('original_name', 'like', 'voicemail-%')).toHaveLength(0);
    expect(storage.publish).not.toHaveBeenCalledWith(expect.objectContaining({ eventType: 'FILE_UPLOADED' }));
    expect(storage.publish).not.toHaveBeenCalledWith(expect.objectContaining({ eventType: 'DOCUMENT_UPLOADED' }));
    // Competing retries must lock on independent transactions.
    await Promise.all([send('phone.voicemail_received', voicemail), send('phone.voicemail_received', voicemail)]);
    expect(storage.objects.size).toBe(1);
    expect(await table('external_files').where('original_name', 'like', 'voicemail-%')).toHaveLength(1);
    expect(storage.publish.mock.calls.filter(([event]) => event.eventType === 'FILE_UPLOADED')).toHaveLength(1);
  } finally {
    insert.mockRestore();
    const row = await table('telephony_call_records').where({ provider_call_id: voicemail.call_id }).first();
    if (row) {
      const audio = await table('telephony_call_artifacts').where({ call_record_id: row.call_record_id }).first();
      await table('telephony_call_artifacts').where({ call_record_id: row.call_record_id }).delete();
      if (audio?.document_id) await table('documents').where({ document_id: audio.document_id }).delete();
      if (audio?.file_id) await table('external_files').where({ file_id: audio.file_id }).delete();
      await table('telephony_call_records').where({ call_record_id: row.call_record_id }).delete();
    }
    await table('telephony_providers').where({ provider: 'zoom-phone' }).delete();
  }
});

it('keeps a call unlinked when voicemail and completion retries follow the first ticket', async () => {
  await table('telephony_providers').where({ provider: 'zoom-phone' })
    .update({ auto_create_tickets: true, voicemail_create_tickets: true });
  await send('phone.callee_call_element_completed', call);
  const key = { provider_call_id: call.call_id };
  const record = await table('telephony_call_records').where(key).first();
  expect(record.ticket_id).toBeTruthy();
  await table('interactions').where({ interaction_id: record.interaction_id }).update({ ticket_id: null });
  const message = { ...call, id: 'late', download_url: 'https://zoom.us/audio' };
  await send('phone.voicemail_received', message);
  await send('phone.voicemail_transcript_completed', { ...message, transcription: { content: 'Private message' } });
  await send('phone.callee_call_element_completed', call);
  expect(await table('telephony_call_records').where(key).first()).toMatchObject({ ticket_id: null, ticket_unlinked: true });
  expect(await table('tickets').where({ source: 'telephony' })).toMatchObject([{ ticket_id: record.ticket_id }]);
  expect(await table('document_associations').where({ entity_type: 'ticket', entity_id: record.ticket_id })).toHaveLength(0);
  expect(await table('comments').where({ ticket_id: record.ticket_id })).toHaveLength(0);
});

it('deduplicates matched voicemail and tickets the completed call once', async () => {
  await table('telephony_providers').where({ provider: 'zoom-phone' }).update({ auto_create_tickets: true });
  const voicemail = { ...call, duration: 4, id: 'duplicate', download_url: 'https://zoom.us/audio' };
  // This fixture uses a single shared transaction. Independent workers
  // exercise the row lock in the recovery test above.
  await send('phone.voicemail_received', voicemail);
  await send('phone.voicemail_received', voicemail);
  const [audio] = await table('telephony_call_artifacts').where({ artifact_type: 'voicemail' });
  expect(await table('external_files').where('original_name', 'like', 'voicemail-%')).toHaveLength(1);
  expect(await table('document_associations').where({ document_id: audio.document_id, entity_type: 'interaction' })).toHaveLength(1);
  for (let i = 0; i < 2; i++) {
    await send('phone.callee_call_element_completed', { ...call, talk_time: 72, result: 'answered' });
  }
  const row = await table('telephony_call_records').where({ provider_call_id: call.call_id }).first();
  expect(row.ticket_id).toBeTruthy();
  const interactions = await table('interactions').where({ contact_name_id: fixture.contactId });
  expect(interactions).toHaveLength(1);
  expect(interactions[0].ticket_id).toBe(row.ticket_id);
  expect(interactions[0].notes).toContain('1m 12s');
});
