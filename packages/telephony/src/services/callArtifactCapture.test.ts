import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallArtifactPayload } from '../types';

/**
 * Same in-memory tenant database as the ingestion suite: artifact capture is
 * replay-prone (there is no artifact notification, so every call is polled
 * repeatedly), and the property that matters is that a second poll re-links
 * what it already stored instead of duplicating documents.
 */
const hoisted = vi.hoisted(() => {
  const tables: Record<string, any[]> = {};
  let sequence = 0;

  const rowsFor = (expression: string) => {
    const name = expression.split(' ')[0];
    tables[name] ??= [];
    return tables[name];
  };

  const clone = <T,>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)));

  const createQuery = (expression: string) => {
    const predicates: Array<(row: any) => boolean> = [];
    const filtered = () => rowsFor(expression).filter((row) => predicates.every((fn) => fn(row)));
    const column = (name: string) => String(name).split('.').pop()!;

    const query: any = {
      where(conditions: any, operator?: any, value?: any) {
        if (typeof conditions === 'function') {
          const clauses: Array<(row: any) => boolean> = [];
          const sub: any = {
            whereNull(name: string) {
              clauses.push((row) => row[column(name)] == null);
              return sub;
            },
            orWhere(name: string) {
              clauses.push((row) => {
                const raw = row[column(name)];
                return raw != null && new Date(raw).getTime() > Date.now();
              });
              return sub;
            },
          };
          conditions(sub);
          predicates.push((row) => clauses.some((fn) => fn(row)));
        } else if (typeof conditions === 'string') {
          const key = column(conditions);
          const expected = value === undefined ? operator : value;
          predicates.push((row) => row[key] === expected);
        } else {
          predicates.push((row) =>
            Object.entries(conditions).every(([key, expected]) => row[column(key)] === expected));
        }
        return query;
      },
      andWhere(conditions: any, operator?: any, value?: any) {
        return query.where(conditions, operator, value);
      },
      forUpdate() { return query; },
      whereRaw() { return query; },
      whereNull(name: string) {
        predicates.push((row) => row[column(name)] == null);
        return query;
      },
      select() { return query; },
      orderBy() { return query; },
      limit() { return query; },
      async first(..._columns: unknown[]) {
        return clone(filtered()[0]);
      },
      insert(values: Record<string, unknown>) {
        sequence += 1;
        const row = { artifact_id: `artifact-${sequence}`, ...values };
        rowsFor(expression).push(row);
        return {
          returning: async () => [row],
          then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([row]).then(resolve),
        };
      },
      async update(values: Record<string, unknown>) {
        const rows = filtered();
        rows.forEach((row) => Object.assign(row, values));
        return rows.length;
      },
      then(resolve: (rows: unknown[]) => unknown, reject?: (reason: unknown) => unknown) {
        return Promise.resolve(filtered().map((row) => clone(row))).then(resolve, reject);
      },
    };
    return query;
  };

  const knexMock: any = (expression: string) => createQuery(expression);
  knexMock.fn = { now: () => '2026-08-24T12:00:00.000Z' };
  knexMock.raw = (sql: string) => sql;

  // Emulate the row lock for competing transactions on the same test call.
  let tail = Promise.resolve<unknown>(undefined);
  const transaction = (fn: (trx: any) => Promise<unknown>) => {
    const next = tail.then(() => fn(knexMock));
    tail = next.catch(() => undefined);
    return next;
  };
  return { tables, knexMock, rowsFor, transaction };
});

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: hoisted.knexMock }),
  withTransaction: async (_knex: any, fn: (trx: any) => Promise<unknown>) => hoisted.transaction(fn),
  tenantDb: (conn: any, tenant: string) => ({
    table: (expression: string) => conn(expression).where({ tenant }),
    tenantJoin: (builder: any) => builder,
  }),
}));

import { isCallArtifactFetchDue } from '../lib/callArtifactBackoff';
import { captureCallArtifacts, listCallsAwaitingArtifacts } from './captureCallArtifacts';

const TENANT = 'tenant-1';
const NOW = new Date('2026-08-24T12:00:00.000Z');
const VTT = 'WEBVTT\n\n00:00:00.000 --> 00:00:04.000\n<v Caller>My laptop will not boot.';

function table(name: string): any[] {
  return hoisted.rowsFor(name);
}

function seedCall(overrides: Record<string, unknown> = {}): string {
  const row = {
    tenant: TENANT,
    call_record_id: 'call-record-1',
    provider: 'teams-phone',
    provider_call_id: 'graph-call-1',
    direction: 'inbound',
    caller_number_raw: '+1 (555) 123-4567',
    caller_number_e164: '+15551234567',
    callee_number_raw: null,
    callee_number_e164: null,
    organizer_user_id: 'agent-object-id',
    match_status: 'matched',
    matched_contact_id: 'contact-dorothy',
    matched_client_id: 'client-oz',
    interaction_id: 'interaction-1',
    ticket_id: 'ticket-7',
    artifact_status: 'pending',
    artifact_fetch_attempts: 0,
    last_artifact_fetch_at: null,
    started_at: '2026-08-24T11:00:00.000Z',
    ended_at: '2026-08-24T11:05:00.000Z',
    created_at: '2026-08-24T11:05:00.000Z',
    ...overrides,
  };
  table('telephony_call_records').push(row);
  return row.call_record_id as string;
}

function seedUser(): void {
  table('users').push({
    tenant: TENANT,
    user_id: 'user-system',
    user_type: 'internal',
    is_inactive: false,
    created_at: '2020-01-01T00:00:00Z',
  });
}

const transcript: CallArtifactPayload = {
  artifactType: 'transcript',
  providerArtifactId: 'tr-1',
  contentUrl: 'https://graph.test/transcripts/tr-1/content',
  createdDateTime: '2026-08-24T11:06:00.000Z',
  transcriptContent: VTT,
};

const recording: CallArtifactPayload = {
  artifactType: 'recording',
  providerArtifactId: 'rec-1',
  contentUrl: 'https://graph.test/recordings/rec-1/content',
  createdDateTime: '2026-08-24T11:06:00.000Z',
};

describe('captureCallArtifacts', () => {
  beforeEach(() => {
    for (const name of Object.keys(hoisted.tables)) {
      hoisted.tables[name].length = 0;
    }
    seedUser();
  });

  it.each([true, false])('stores one private voicemail under concurrent capture (interaction moved=%s)', async moved => {
    const callRecordId = seedCall({ provider: 'zoom-phone' });
    table('interactions').push({ tenant: TENANT, interaction_id: 'interaction-1', client_id: moved ? 'other' : 'client-oz' });
    table('telephony_call_artifacts').push({
      tenant: TENANT, artifact_id: 'pending', call_record_id: callRecordId, artifact_type: 'voicemail',
      provider_artifact_id: recording.providerArtifactId, content_url: recording.contentUrl,
    });
    table('external_files').push({
      tenant: TENANT, file_id: 'file', original_name: 'voicemail.wav', mime_type: 'audio/wav',
      storage_path: 'audio', file_size: 100,
    });
    const downloadRecording = vi.fn(async () => 'file');
    const retained: string[] = [];
    const capture = () => captureCallArtifacts({ tenantId: TENANT, callRecordId }, {
      providerUploadTransactions: {
        'zoom-phone': async (_knex, _tenant, run) => hoisted.transaction(async trx => {
          const { value, fileIds } = await run(trx);
          retained.push(...fileIds);
          return value;
        }) as any,
      },
      fetchArtifacts: async () => [{ ...recording, artifactType: 'voicemail' }],
      loadSettings: async () => ({ downloadRecordings: true, exposeRecordingsInPortal: false }),
      downloadRecording,
      now: () => NOW,
    });
    await Promise.all([capture(), capture()]);
    expect(downloadRecording).toHaveBeenCalledTimes(1);
    expect(retained).toEqual(['file']);
    expect(table('documents')).toHaveLength(1);
    expect(table('document_associations')).toHaveLength(moved ? 0 : 1);
    const [document] = table('documents');
    expect(document).toMatchObject({ file_id: 'file', is_client_visible: false, mime_type: 'audio/wav' });
    expect(table('telephony_call_artifacts')[0]).toMatchObject({
      artifact_type: 'voicemail', file_id: 'file', document_id: document.document_id,
    });
    if (!moved) expect(table('document_associations')[0]).toMatchObject({ entity_type: 'interaction', entity_id: 'interaction-1' });
  });

  it('commits healthy Zoom pointers independently and never invokes Teams annotation', async () => {
    const callRecordId = seedCall({ provider: 'zoom-phone', updated_at: NOW.toISOString() });
    for (const id of ['bad', 'good']) {
      table('telephony_call_artifacts').push({
        tenant: TENANT, artifact_id: id, call_record_id: callRecordId, artifact_type: 'transcript',
        provider_artifact_id: id, content_url: 'https://zoom.us/' + id,
      });
    }
    const annotate = vi.fn();
    const commits: string[] = [];
    await expect(captureCallArtifacts({ tenantId: TENANT, callRecordId }, {
      providerUploadTransactions: {
        'zoom-phone': async (_knex, _tenant, run) => {
          const { value } = await run(hoisted.knexMock);
          commits.push('committed');
          return value;
        },
      },
      providerFetchers: {
        'zoom-phone': async ({ pointer }) => {
          if (pointer?.artifact_id === 'bad') throw new Error('unavailable');
          return { status: 'fetched', artifacts: [{ ...transcript, providerArtifactId: pointer!.provider_artifact_id }] };
        },
      },
      createTranscriptDocument: async () => 'document',
      annotateTicketFromTranscript: annotate,
      now: () => NOW,
    })).rejects.toThrow('unavailable');
    expect(commits).toHaveLength(1);
    expect(table('telephony_call_artifacts')[1].document_id).toBe('document');
    expect(table('telephony_call_records')[0]).toMatchObject({ artifact_status: 'pending', artifact_fetch_attempts: 1 });
    expect(annotate).not.toHaveBeenCalled();
  });

  it.each([
    ['bad', 'worse'], ['worse', 'bad'],
  ])('rejects a permanent failure without hiding a temporary one (%s first)', async (...ids) => {
    const callRecordId = seedCall({ provider: 'zoom-phone', updated_at: NOW.toISOString() });
    for (const id of ids) {
      table('telephony_call_artifacts').push({
        tenant: TENANT, artifact_id: id, call_record_id: callRecordId, artifact_type: 'transcript',
        provider_artifact_id: id, content_url: 'https://zoom.us/' + id,
      });
    }
    const fetcher = vi.fn(async ({ pointer }: any) => { throw new Error(pointer.artifact_id); });
    const capture = () => captureCallArtifacts({ tenantId: TENANT, callRecordId }, {
      providerUploadTransactions: { 'zoom-phone': async (_knex, _tenant, run) => (await run(hoisted.knexMock)).value },
      providerFetchers: { 'zoom-phone': fetcher },
      permanentFailure: error => (error as Error).message === 'worse' ? 'Too large' : null,
      now: () => NOW,
    });
    await expect(capture()).rejects.toThrow('bad');
    const rows = Object.fromEntries(table('telephony_call_artifacts').map(row => [row.artifact_id, row]));
    expect(rows.worse.failure_reason).toBe('Too large');
    expect(rows.bad.failure_reason).toBeUndefined();
    expect(table('telephony_call_records')[0]).toMatchObject({ artifact_status: 'pending', artifact_fetch_attempts: 1 });

    table('telephony_call_records')[0].last_artifact_fetch_at = null;
    fetcher.mockClear();
    await expect(capture()).rejects.toThrow('bad');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('settles expired Zoom failures after rollback (stored sibling=%s)', async stored => {
    const callRecordId = seedCall({ provider: 'zoom-phone', ended_at: '2026-08-24T05:00:00Z' });
    table('telephony_call_artifacts').push({
      tenant: TENANT, artifact_id: 'bad', call_record_id: callRecordId, content_url: recording.contentUrl,
    });
    if (stored) table('telephony_call_artifacts').push({
      tenant: TENANT, artifact_id: 'good', call_record_id: callRecordId, file_id: 'audio',
    });
    await expect(captureCallArtifacts({ tenantId: TENANT, callRecordId }, {
      providerUploadTransactions: { 'zoom-phone': async () => { throw new Error('unavailable'); } },
      now: () => NOW,
    })).rejects.toThrow('unavailable');
    expect(table('telephony_call_records')[0]).toMatchObject({
      artifact_status: stored ? 'ready' : 'none', artifact_fetch_attempts: 1,
    });
  });

  it.each(['teams-phone', '3cx'])('never summarizes a %s transcript onto a ticket or interaction that moved to another client', async provider => {
    seedCall({ provider });
    table('interactions').push({ tenant: TENANT, interaction_id: 'interaction-1', client_id: 'client-other', notes: '' });
    table('tickets').push({ tenant: TENANT, ticket_id: 'ticket-7', client_id: 'client-other' });
    const annotate = vi.fn();
    const artifacts = [{ ...transcript, summary: 'Private summary' }];
    await captureCallArtifacts({ tenantId: TENANT, callRecordId: 'call-record-1' }, {
      fetchArtifacts: async () => artifacts,
      providerFetchers: { '3cx': async () => ({ status: 'fetched', artifacts }) },
      annotateTicketFromTranscript: annotate,
      now: () => NOW,
    });
    expect(table('documents')).toHaveLength(1);
    expect(table('document_associations').map(row => row.entity_type)).toEqual(['client']);
    expect(table('interactions')[0].notes).toBe('');
    expect(annotate).not.toHaveBeenCalled();
  });

  it('T075: files a transcript as a document and summarizes it onto the call ticket', async () => {
    seedCall();
    table('interactions').push({ tenant: TENANT, interaction_id: 'interaction-1', client_id: 'client-oz', notes: '' });
    table('contacts').push({ tenant: TENANT, contact_name_id: 'contact-dorothy', client_id: 'client-oz' });
    table('tickets').push({ tenant: TENANT, ticket_id: 'ticket-7', client_id: 'client-oz' });
    const annotate = vi.fn(async () => table('telephony_call_artifacts')[0]?.document_id);

    const outcome = await captureCallArtifacts(
      { tenantId: TENANT, callRecordId: 'call-record-1' },
      { fetchArtifacts: async () => [transcript], annotateTicketFromTranscript: annotate, now: () => NOW },
    );

    expect(outcome).toEqual({ status: 'captured', artifactStatus: 'ready', captured: 1 });

    const [document] = table('documents');
    expect(document.document_name).toBe('Call transcript - Inbound call from +1 (555) 123-4567');
    expect(document.is_client_visible).toBe(false);
    expect(table('document_block_content')).toHaveLength(1);
    expect(table('document_associations').map((row) => row.entity_type).sort()).toEqual(['client', 'contact', 'interaction']);

    const [artifact] = table('telephony_call_artifacts');
    expect(artifact).toMatchObject({
      call_record_id: 'call-record-1',
      artifact_type: 'transcript',
      provider_artifact_id: 'tr-1',
      document_id: document.document_id,
      file_id: null,
    });

    expect(await annotate.mock.results[0].value).toBe(document.document_id);
    expect(annotate).toHaveBeenCalledWith(expect.objectContaining({
      source: 'call',
      callRecordId: 'call-record-1',
      ticketId: 'ticket-7',
      subject: 'Inbound call from +1 (555) 123-4567',
      transcriptVtt: VTT,
    }));

    const [call] = table('telephony_call_records');
    expect(call.artifact_status).toBe('ready');
    expect(call.artifact_fetch_attempts).toBe(1);
  });

  it('T075: a replayed poll re-links the stored artifact instead of duplicating it', async () => {
    seedCall();
    table('telephony_call_artifacts').push({
      tenant: TENANT,
      artifact_id: 'artifact-existing',
      call_record_id: 'call-record-1',
      artifact_type: 'transcript',
      provider_artifact_id: 'tr-1',
      content_url: 'https://graph.test/transcripts/tr-1/content',
      document_id: 'document-existing',
      file_id: null,
      created_date_time: '2026-08-24T11:06:00.000Z',
    });
    const annotate = vi.fn(async () => undefined);

    const outcome = await captureCallArtifacts(
      { tenantId: TENANT, callRecordId: 'call-record-1' },
      { fetchArtifacts: async () => [transcript], annotateTicketFromTranscript: annotate, now: () => NOW },
    );

    expect(outcome).toEqual({ status: 'captured', artifactStatus: 'ready', captured: 0 });
    expect(table('telephony_call_artifacts')).toHaveLength(1);
    expect(table('documents')).toHaveLength(0);
    expect(annotate).not.toHaveBeenCalled();
  });

  it('T075: stores the recording blob only when the tenant opted into downloads', async () => {
    seedCall();
    const download = vi.fn(async () => 'file-1');

    const withoutDownloads = await captureCallArtifacts(
      { tenantId: TENANT, callRecordId: 'call-record-1' },
      { fetchArtifacts: async () => [recording], downloadRecording: download, now: () => NOW },
    );
    expect(withoutDownloads).toMatchObject({ status: 'captured' });
    expect(download).not.toHaveBeenCalled();
    expect(table('telephony_call_artifacts')[0].file_id).toBeNull();

    table('telephony_call_records')[0].artifact_status = 'pending';
    table('telephony_call_records')[0].last_artifact_fetch_at = null;

    await captureCallArtifacts(
      { tenantId: TENANT, callRecordId: 'call-record-1' },
      {
        fetchArtifacts: async () => [recording],
        downloadRecording: download,
        loadSettings: async () => ({ downloadRecordings: true, exposeRecordingsInPortal: true }),
        now: () => NOW,
      },
    );

    expect(download).toHaveBeenCalledTimes(1);
    expect(table('telephony_call_artifacts')).toHaveLength(1);
    expect(table('telephony_call_artifacts')[0].file_id).toBe('file-1');
  });

  it('T075: an empty poll stays pending inside the window and settles to none after it', async () => {
    seedCall();

    const pending = await captureCallArtifacts(
      { tenantId: TENANT, callRecordId: 'call-record-1' },
      { fetchArtifacts: async () => [], now: () => NOW },
    );
    expect(pending).toEqual({ status: 'captured', artifactStatus: 'pending', captured: 0 });

    table('telephony_call_records')[0].last_artifact_fetch_at = null;
    const settled = await captureCallArtifacts(
      { tenantId: TENANT, callRecordId: 'call-record-1' },
      { fetchArtifacts: async () => [], now: () => new Date('2026-08-24T20:00:00.000Z') },
    );
    expect(settled).toEqual({ status: 'captured', artifactStatus: 'none', captured: 0 });
  });

  it('T075: a call with no Entra organizer can never yield artifacts and stops being polled', async () => {
    seedCall({ organizer_user_id: null });
    const fetchArtifacts = vi.fn(async () => [transcript]);

    const outcome = await captureCallArtifacts(
      { tenantId: TENANT, callRecordId: 'call-record-1' },
      { fetchArtifacts, now: () => NOW },
    );

    expect(outcome).toEqual({ status: 'skipped', reason: 'no_organizer' });
    expect(fetchArtifacts).not.toHaveBeenCalled();
    expect(table('telephony_call_records')[0].artifact_status).toBe('none');
  });

  it('T075: settled and not-yet-due calls are left alone', async () => {
    seedCall({ artifact_status: 'ready' });
    const fetchArtifacts = vi.fn(async () => [transcript]);

    expect(await captureCallArtifacts(
      { tenantId: TENANT, callRecordId: 'call-record-1' },
      { fetchArtifacts, now: () => NOW },
    )).toEqual({ status: 'skipped', reason: 'settled' });

    table('telephony_call_records')[0].artifact_status = 'pending';
    table('telephony_call_records')[0].last_artifact_fetch_at = '2026-08-24T11:59:00.000Z';

    expect(await captureCallArtifacts(
      { tenantId: TENANT, callRecordId: 'call-record-1' },
      { fetchArtifacts, now: () => NOW },
    )).toEqual({ status: 'skipped', reason: 'not_due' });

    expect(fetchArtifacts).not.toHaveBeenCalled();
  });

  it('T075: a Graph failure records the attempt before propagating, so retries back off', async () => {
    seedCall();

    await expect(captureCallArtifacts(
      { tenantId: TENANT, callRecordId: 'call-record-1' },
      { fetchArtifacts: async () => { throw new Error('Graph 503'); }, now: () => NOW },
    )).rejects.toThrow('Graph 503');

    const [call] = table('telephony_call_records');
    expect(call.artifact_fetch_attempts).toBe(1);
    expect(call.last_artifact_fetch_at).toEqual(NOW);
    expect(call.artifact_status).toBe('pending');
  });

  it('stores the recording and keeps polling for a refused transcript until the window closes', async () => {
    seedCall();
    const fetchArtifacts = async () => ({ artifacts: [recording], complete: false });

    expect(await captureCallArtifacts(
      { tenantId: TENANT, callRecordId: 'call-record-1' },
      { fetchArtifacts, now: () => NOW },
    )).toEqual({ status: 'captured', artifactStatus: 'pending', captured: 1 });
    expect(table('telephony_call_artifacts')).toHaveLength(1);
    expect(table('telephony_call_records')[0].artifact_fetch_attempts).toBe(1);

    expect(await captureCallArtifacts(
      { tenantId: TENANT, callRecordId: 'call-record-1' },
      { fetchArtifacts, now: () => new Date('2026-08-24T20:00:00.000Z') },
    )).toEqual({ status: 'captured', artifactStatus: 'ready', captured: 0 });
  });

  it('T166: a provider fetcher reporting unsupported settles the call to none at once', async () => {
    seedCall({ provider: '3cx', organizer_user_id: null });
    const teamsFetch = vi.fn(async () => [transcript]);

    const outcome = await captureCallArtifacts(
      { tenantId: TENANT, callRecordId: 'call-record-1' },
      {
        fetchArtifacts: teamsFetch,
        providerFetchers: { '3cx': async () => ({ status: 'unsupported' }) },
        now: () => NOW,
      },
    );

    expect(outcome).toEqual({ status: 'skipped', reason: 'unsupported' });
    expect(teamsFetch).not.toHaveBeenCalled();
    expect(table('telephony_call_records')[0]).toMatchObject({ artifact_status: 'none', artifact_fetch_attempts: 1 });
  });

  it('T168/F103: a provider transcript is filed on the interaction and its summary appended to the notes', async () => {
    seedCall({ provider: '3cx', organizer_user_id: null });
    seedUser();
    table('interactions').push({ tenant: TENANT, interaction_id: 'interaction-1', client_id: 'client-oz', notes: 'Provider: 3cx' });
    table('contacts').push({ tenant: TENANT, contact_name_id: 'contact-dorothy', client_id: 'client-oz' });
    table('tickets').push({ tenant: TENANT, ticket_id: 'ticket-7', client_id: 'client-oz' });
    const fetcher = vi.fn(async () => ({
      status: 'fetched' as const,
      artifacts: [{ ...transcript, providerArtifactId: '42', summary: 'Laptop will not boot; replacement arranged.' }],
      complete: true,
    }));

    const annotate = vi.fn();
    const dependencies = { providerFetchers: { '3cx': fetcher }, annotateTicketFromTranscript: annotate, now: () => NOW };
    const outcome = await captureCallArtifacts(
      { tenantId: TENANT, callRecordId: 'call-record-1' },
      dependencies,
    );

    expect(fetcher).toHaveBeenCalledWith({ tenantId: TENANT, call: expect.objectContaining({ call_record_id: 'call-record-1' }) });
    expect(outcome).toEqual({ status: 'captured', artifactStatus: 'ready', captured: 1 });
    expect(table('telephony_call_artifacts')[0]).toMatchObject({ artifact_type: 'transcript', provider_artifact_id: '42' });
    expect(table('document_associations').map((row) => row.entity_type).sort()).toEqual(['client', 'contact', 'interaction']);
    expect(table('interactions')[0].notes).toBe('Provider: 3cx\n\nSummary: Laptop will not boot; replacement arranged.');

    // A re-poll never appends the summary twice.
    table('telephony_call_records')[0].artifact_status = 'pending';
    table('telephony_call_records')[0].last_artifact_fetch_at = null;
    await captureCallArtifacts({ tenantId: TENANT, callRecordId: 'call-record-1' }, dependencies);
    expect(table('interactions')[0].notes).toBe('Provider: 3cx\n\nSummary: Laptop will not boot; replacement arranged.');
    expect(table('documents')).toHaveLength(1);
    expect(annotate).toHaveBeenCalledTimes(1);
    expect(annotate).toHaveBeenCalledWith(expect.objectContaining({
      ticketId: 'ticket-7', transcriptVtt: VTT, providerArtifactId: '42',
    }));
  });

  it('T169/T170: an untranscribed recording is stored but keeps the call pending inside the window', async () => {
    seedCall({ provider: '3cx', organizer_user_id: null });
    seedUser();
    const download = vi.fn(async () => 'file-wav-1');

    const outcome = await captureCallArtifacts(
      { tenantId: TENANT, callRecordId: 'call-record-1' },
      {
        providerFetchers: {
          '3cx': async () => ({ status: 'fetched', artifacts: [{ ...recording, providerArtifactId: '42' }], complete: false }),
        },
        downloadRecording: download,
        loadSettings: async (_tenant, provider) => ({ downloadRecordings: provider === '3cx', exposeRecordingsInPortal: false }),
        now: () => NOW,
      },
    );

    expect(outcome).toEqual({ status: 'captured', artifactStatus: 'pending', captured: 1 });
    expect(download).toHaveBeenCalledWith(expect.objectContaining({ actorUserId: 'user-system' }));
    expect(table('telephony_call_artifacts')[0]).toMatchObject({ artifact_type: 'recording', provider_artifact_id: '42', file_id: 'file-wav-1' });
    expect(table('telephony_call_records')[0]).toMatchObject({ artifact_status: 'pending', artifact_fetch_attempts: 1 });
  });

  // A PBX provider names its recording on the call event, so the blob download
  // — not the fetcher — is the first network hop. An unreachable PBX therefore
  // fails here, and must still move the backoff on.
  function unreachablePbxDeps(now: Date) {
    return {
      providerFetchers: {
        yeastar: async () => ({
          status: 'fetched' as const,
          artifacts: [{ ...recording, providerArtifactId: 'rec.wav', contentUrl: 'rec.wav' }],
        }),
      },
      downloadRecording: vi.fn(async () => {
        throw new Error('Could not reach the PBX: ETIMEDOUT');
      }),
      loadSettings: async () => ({ downloadRecordings: true, exposeRecordingsInPortal: false }),
      now: () => now,
    };
  }

  it('T007: a failed recording download records the attempt so the sweep backs off', async () => {
    seedCall({ provider: 'yeastar', provider_call_id: 'call-1700', organizer_user_id: null });
    seedUser();

    await expect(captureCallArtifacts(
      { tenantId: TENANT, callRecordId: 'call-record-1' },
      unreachablePbxDeps(NOW),
    )).rejects.toThrow(/Could not reach the PBX/);

    const [call] = table('telephony_call_records');
    // The call itself is untouched: only the artifact poll failed.
    expect(call).toMatchObject({
      artifact_status: 'pending',
      artifact_fetch_attempts: 1,
      interaction_id: 'interaction-1',
      matched_contact_id: 'contact-dorothy',
    });
    expect(call.last_artifact_fetch_at).toEqual(NOW);
    expect(isCallArtifactFetchDue(call, NOW)).toBe(false);
    expect(table('telephony_call_artifacts')).toHaveLength(0);
  });

  it('T007: a recording the PBX never served settles to none once the window closes', async () => {
    seedCall({ provider: 'yeastar', provider_call_id: 'call-1700', organizer_user_id: null });
    seedUser();
    const deps = unreachablePbxDeps(new Date('2026-08-24T18:00:00.000Z'));

    const outcome = await captureCallArtifacts({ tenantId: TENANT, callRecordId: 'call-record-1' }, deps);

    expect(outcome).toEqual({ status: 'captured', artifactStatus: 'none', captured: 0 });
    expect(deps.downloadRecording).toHaveBeenCalledTimes(1);
    expect(table('telephony_call_artifacts')).toHaveLength(0);
    expect(table('telephony_call_records')[0]).toMatchObject({
      artifact_status: 'none',
      interaction_id: 'interaction-1',
    });
  });

  it('T171: a provider call with nothing after the window settles to none', async () => {
    seedCall({ provider: '3cx', organizer_user_id: null });

    const outcome = await captureCallArtifacts(
      { tenantId: TENANT, callRecordId: 'call-record-1' },
      {
        providerFetchers: { '3cx': async () => ({ status: 'fetched', artifacts: [] }) },
        now: () => new Date('2026-08-24T18:00:00.000Z'),
      },
    );

    expect(outcome).toEqual({ status: 'captured', artifactStatus: 'none', captured: 0 });
  });

  it('T075: the sweep work list is the calls still waiting on artifacts', async () => {
    seedCall();
    seedCall({ call_record_id: 'call-record-2', artifact_status: 'ready' });

    const pending = await listCallsAwaitingArtifacts({ tenantId: TENANT });

    expect(pending.map((call) => call.call_record_id)).toEqual(['call-record-1']);
  });
});
