import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The Yeastar journaling path end to end, from the bytes the PBX delivers to
 * the rows that are left behind: a 30012 Call End event is parsed and mapped by
 * the real EE adapter, ingested by the real telephony core against an in-memory
 * tenant database, and then polled for its recording.
 *
 * The in-memory database is the same device the telephony ingestion suite uses
 * (packages/telephony/src/services/callIngestion.test.ts): replay safety and
 * ticket attribution are properties of the rows, so they are asserted against
 * rows rather than against mocked calls.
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

  // The ledger's `raw` / `match_candidates` columns are jsonb: callers write
  // a JSON string and Postgres reads back a parsed value, so the fake has to
  // do the same or the artifact fetcher never sees the recording name.
  const JSONB_COLUMNS = ['raw', 'match_candidates'];
  const coerceJsonb = (values: Record<string, unknown>): Record<string, unknown> => {
    const copy = { ...values };
    for (const key of JSONB_COLUMNS) {
      if (typeof copy[key] === 'string') {
        try {
          copy[key] = JSON.parse(copy[key] as string);
        } catch {
          // Not JSON after all; leave it as delivered.
        }
      }
    }
    return copy;
  };

  const idColumnFor = (name: string): string => {
    if (name === 'telephony_call_records') return 'call_record_id';
    if (name === 'telephony_call_artifacts') return 'artifact_id';
    if (name === 'telephony_call_intents') return 'intent_id';
    return 'row_id';
  };

  const createQuery = (expression: string) => {
    const predicates: Array<(row: any) => boolean> = [];
    const filtered = () => rowsFor(expression).filter((row) => predicates.every((fn) => fn(row)));
    const column = (name: string) => String(name).split('.').pop()!;

    const query: any = {
      where(conditions: any, operator?: any, value?: any) {
        if (typeof conditions === 'function') {
          // Sub-builder: the add-on expiry predicate (null OR in the future).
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
      whereIn(name: string, values: any[]) {
        const isDigits = String(name).includes('regexp_replace');
        predicates.push((row) => values.includes(
          isDigits ? String(row.phone ?? '').replace(/\D+/g, '') : row[column(name)],
        ));
        return query;
      },
      // Raw SQL predicates, matched on their text so a production predicate
      // the fake does not model fails loudly instead of widening the result
      // set. Joins are flattened here, so the match filters read the contact /
      // location flags and their parent's off the one row.
      whereRaw(sql: any, bindings: any[] = []) {
        const text = String(sql?.sql ?? sql).replace(/\s+/g, ' ').trim();
        if (/\bis_inactive IS NOT TRUE\b/.test(text) || /\bis_active IS NOT FALSE\b/.test(text)) {
          predicates.push((row) => row.is_inactive !== true && row.is_active !== false);
          return query;
        }
        if (text.startsWith('(ended_at IS NULL OR ended_at <= ?)')) {
          // The artifact poll's exponential backoff window.
          const [endedBy, maxDelayMs, baseDelayMs, dueAt] = bindings;
          predicates.push((row) => {
            if (row.ended_at != null && new Date(row.ended_at).getTime() > new Date(endedBy).getTime()) return false;
            if (row.last_artifact_fetch_at == null) return true;
            const attempts = Math.max(0, Math.min(Number(row.artifact_fetch_attempts ?? 0), 20));
            const delay = Math.min(Number(maxDelayMs), Number(baseDelayMs) * 2 ** attempts);
            return new Date(row.last_artifact_fetch_at).getTime() + delay <= new Date(dueAt).getTime();
          });
          return query;
        }
        throw new Error(`in-memory db: unmodelled whereRaw predicate "${text}"`);
      },
      whereNull(name: string) {
        predicates.push((row: any) => row[column(name)] == null);
        return query;
      },
      // The claim lookup and the auto-ticket tail lock the call row.
      forUpdate() { return query; },
      whereNotNull(name: string) {
        predicates.push((row) => row[column(name)] != null);
        return query;
      },
      distinct() { return query; },
      select() { return query; },
      orderBy() { return query; },
      limit() { return query; },
      offset() { return query; },
      async first(..._columns: unknown[]) {
        return clone(filtered()[0]);
      },
      insert(values: Record<string, unknown>) {
        sequence += 1;
        const name = expression.split(' ')[0];
        const idColumn = idColumnFor(name);
        const row = { [idColumn]: `${idColumn}-${sequence}`, ...coerceJsonb(values) };
        rowsFor(expression).push(row);
        return {
          returning: async () => [row],
          then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([row]).then(resolve),
        };
      },
      async update(values: Record<string, unknown>) {
        const rows = filtered();
        const next = coerceJsonb(values);
        rows.forEach((row) => Object.assign(row, next));
        return rows.length;
      },
      then(resolve: (rows: unknown[]) => unknown, reject?: (reason: unknown) => unknown) {
        return Promise.resolve(filtered().map((row) => clone(row))).then(resolve, reject);
      },
    };
    return query;
  };

  const knexMock: any = (expression: string) => createQuery(expression);
  knexMock.fn = { now: () => '2026-12-05T14:10:00.000Z' };
  knexMock.raw = (sql: string) => sql;

  const interactionCreate = vi.fn(async ({ tenant, interactionData }: any) => {
    sequence += 1;
    const row = { tenant, interaction_id: `interaction-${sequence}`, ...interactionData };
    rowsFor('interactions').push(row);
    return row;
  });

  return {
    tables,
    knexMock,
    rowsFor,
    interactionCreate,
    interactionCreated: vi.fn(async () => undefined),
    interactionSync: vi.fn(async () => undefined),
    interactionPublish: vi.fn(async () => undefined),
    tenantScopes: [] as string[],
    createTicket: vi.fn(async (payload: any) => ({ ticket_id: 'ticket-created-1', ticket_number: '2001', ...payload })),
    yeastarState: vi.fn(async () => ({ autoCreateTickets: false })),
    threecxState: vi.fn(async () => ({ autoCreateTickets: true })),
    downloadRecording: vi.fn(async () => new Uint8Array([7, 8, 9])),
    uploadFile: vi.fn(async () => ({ file_id: 'file-rec-1' })),
  };
});

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({
    getAppSecret: async () => undefined,
    getTenantSecret: async () => undefined,
    setTenantSecret: async () => undefined,
    deleteTenantSecret: async () => undefined,
  }),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: hoisted.knexMock }),
  withTransaction: async (_knex: any, fn: (trx: any) => Promise<unknown>) => fn(hoisted.knexMock),
  runWithTenant: async (tenantId: string, fn: () => Promise<unknown>) => {
    hoisted.tenantScopes.push(tenantId);
    return fn();
  },
  tenantDb: (conn: any, tenant: string) => ({
    // `countries` is global in tenantTableMetadata, so the real tenantDb
    // returns it unscoped; scoping it here would hide that.
    table: (expression: string) => (
      expression.split(' ')[0] === 'countries'
        ? conn(expression)
        : conn(expression).where({ tenant })
    ),
    tenantJoin: (builder: any) => builder,
  }),
}));

vi.mock('@alga-psa/clients/actions/interactionCreateHelper', () => ({
  createInteractionRecord: hoisted.interactionCreate,
  publishInteractionCreatedSideEffects: hoisted.interactionCreated,
  syncInteractionScheduleEntries: hoisted.interactionSync,
  publishInteractionSearchEvent: hoisted.interactionPublish,
}));

vi.mock('@alga-psa/shared/models/ticketModel', () => ({
  TicketModel: { createTicketWithRetry: hoisted.createTicket },
}));

vi.mock('@alga-psa/ee-microsoft-teams/lib', () => ({
  getTeamsTicketCreationDefaults: async () => ({ boardId: 'board-1', statusId: 'status-open' }),
  resolveDefaultPriorityIdForBoard: async () => 'priority-normal',
  fetchTeamsCallArtifacts: async () => [],
  downloadTeamsCallArtifactContent: async () => null,
  annotateLinkedTicketFromTranscript: undefined,
}));

vi.mock('@alga-psa/ee-threecx/lib', () => ({
  getThreecxProviderState: hoisted.threecxState,
  findThreecxRecordingForCall: async () => ({ status: 'unsupported' }),
  downloadThreecxRecording: async () => new Uint8Array(),
  threecxRecordingToCallArtifacts: () => [],
  isThreecxRecordingComplete: () => true,
  threecxRecordingMimeType: () => 'audio/wav',
  threecxRecordingFileExtension: () => 'wav',
}));

// Everything but the provider row read and the PBX download is the real
// adapter: the mappers, the recording-artifact shape and the extension map are
// exactly what runs in production.
vi.mock('@alga-psa/ee-yeastar/lib', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getYeastarProviderState: hoisted.yeastarState,
  downloadYeastarRecording: hoisted.downloadRecording,
}));

vi.mock('@alga-psa/storage/StorageService', () => ({
  StorageService: { uploadFile: hoisted.uploadFile },
}));

import { mapYeastarCallEnd, parseYeastarEnvelope } from '@alga-psa/ee-yeastar/lib/events';
import { applyYeastarDialedNumber, rememberYeastarDial } from '@alga-psa/ee-yeastar/lib/dialMemory';
import type { YeastarTokenStore } from '@alga-psa/ee-yeastar/lib/pbx/token';

let canonical: typeof import('./telephonyCanonicalCallHandler');
let artifacts: typeof import('./telephonyCallArtifactHandler');

const TENANT = 'tenant-1';
const EXTENSION_MAP = {
  extensions: [{ extension: '1000', userId: 'user-ada', pbxDisplayName: 'Ada', pbxEmail: 'ada@msp.test', mappedBy: 'auto' as const }],
};

function table(name: string): any[] {
  return hoisted.rowsFor(name);
}

/** A Webhook Event Push delivery, with `msg` as the JSON string the PBX sends. */
function delivery(msg: Record<string, unknown>): string {
  return JSON.stringify({ type: 30012, sn: '3631A2F21234', msg: JSON.stringify(msg) });
}

function mapDelivery(msg: Record<string, unknown>, defaultCountryCode = 'US') {
  const envelope = parseYeastarEnvelope(delivery(msg));
  expect(envelope).not.toBeNull();
  const record = mapYeastarCallEnd(envelope!.msg, { config: EXTENSION_MAP, defaultCountryCode });
  expect(record).not.toBeNull();
  return record!;
}

/** The shared key/value store the dial memory writes to, in memory. */
function dialStore(): YeastarTokenStore {
  const values = new Map<string, string>();
  return {
    get: async (key) => values.get(key) ?? null,
    setWithTtl: async (key, value) => {
      values.set(key, value);
    },
    del: async (key) => {
      values.delete(key);
    },
    acquireLock: async () => true,
    releaseLock: async () => undefined,
  };
}

const inboundMsg = {
  call_id: 'call-1700',
  type: 'Inbound',
  call_from: '+1 (555) 123-4567',
  call_to: '1000',
  time_start: '2026-12-05 14:03:21',
  call_duration: 210,
  talk_duration: 180,
  status: 'ANSWERED',
  recording: '20261205140321-1000-call.wav',
};

/** The same call placed from a German tenant: bare international digits. */
const germanOutboundMsg = {
  call_id: 'call-1900',
  type: 'Outbound',
  call_from: '1000',
  call_to: '15552468135',
  time_start: '2026-12-05 15:00:00',
  call_duration: 95,
  talk_duration: 80,
  status: 'ANSWERED',
};

const outboundMsg = {
  call_id: 'call-1800',
  type: 'Outbound',
  call_from: '1000',
  call_to: '+1 (555) 123-4567',
  time_start: '2026-12-05 15:00:00',
  call_duration: 95,
  talk_duration: 80,
  status: 'ANSWERED',
};

function seedTenant(): void {
  // Attribution is only granted to a live client and a contact that still
  // belongs to it, so the parties behind the phone book are seeded too.
  for (const client_id of ['client-oz', 'client-kansas', 'client-munich']) {
    table('clients').push({ tenant: TENANT, client_id, is_inactive: false });
  }
  table('contacts').push({
    tenant: TENANT,
    contact_name_id: 'contact-dorothy',
    client_id: 'client-oz',
    is_inactive: false,
  });
  table('system_interaction_types').push({ tenant: TENANT, type_id: 'type-call', type_name: 'Call' });
  table('users').push({
    tenant: TENANT,
    user_id: 'user-system',
    user_type: 'internal',
    is_inactive: false,
    created_at: '2020-01-01T00:00:00Z',
  });
  table('contact_phone_numbers').push({
    tenant: TENANT,
    contact_name_id: 'contact-dorothy',
    full_name: 'Dorothy Gale',
    client_id: 'client-oz',
    normalized_phone_number: '15551234567',
    phone_number: '+1 (555) 123-4567',
  });
}

function seedPendingIntent(): void {
  // The click is only honoured while the ticket still carries the same party.
  table('tickets').push({
    tenant: TENANT,
    ticket_id: 'ticket-7',
    client_id: 'client-oz',
    contact_name_id: 'contact-dorothy',
  });
  table('telephony_call_intents').push({
    tenant: TENANT,
    intent_id: 'intent-1',
    provider: 'yeastar',
    user_id: 'user-ada',
    // The Alga user id: what placeYeastarCall stores and what the 30012 mapper
    // resolves from the dialing extension.
    provider_user_id: 'user-ada',
    ticket_id: 'ticket-7',
    client_id: 'client-oz',
    contact_id: 'contact-dorothy',
    phone_number_raw: '(555) 123-4567',
    phone_number_e164: '+15551234567',
    status: 'pending',
    created_at: '2026-12-05T14:59:00.000Z',
    expires_at: '2026-12-05T16:59:00.000Z',
  });
}

/**
 * A German tenant calling the US: the contact that was dialled, the German
 * contact whose own number is what the tenant's numbering plan reads those
 * digits as, and the intent from the ticket the call was placed from.
 */
function seedGermanTenantDial(): void {
  table('contacts').push({
    tenant: TENANT,
    contact_name_id: 'contact-sam',
    client_id: 'client-kansas',
    is_inactive: false,
  });
  table('contacts').push({
    tenant: TENANT,
    contact_name_id: 'contact-heidi',
    client_id: 'client-munich',
    is_inactive: false,
  });
  table('tickets').push({
    tenant: TENANT,
    ticket_id: 'ticket-9',
    client_id: 'client-kansas',
    contact_name_id: 'contact-sam',
  });
  table('contact_phone_numbers').push({
    tenant: TENANT,
    contact_name_id: 'contact-sam',
    full_name: 'Sam Kansas',
    client_id: 'client-kansas',
    normalized_phone_number: '15552468135',
    phone_number: '+1 (555) 246-8135',
  });
  table('contact_phone_numbers').push({
    tenant: TENANT,
    contact_name_id: 'contact-heidi',
    full_name: 'Heidi Munich',
    client_id: 'client-munich',
    normalized_phone_number: '4915552468135',
    phone_number: '+49 155 5246 8135',
  });
  table('telephony_call_intents').push({
    tenant: TENANT,
    intent_id: 'intent-9',
    provider: 'yeastar',
    user_id: 'user-ada',
    provider_user_id: 'user-ada',
    ticket_id: 'ticket-9',
    client_id: 'client-kansas',
    contact_id: 'contact-sam',
    phone_number_raw: '+1 (555) 246-8135',
    phone_number_e164: '+15552468135',
    status: 'pending',
    created_at: '2026-12-05T14:59:00.000Z',
    expires_at: '2026-12-05T16:59:00.000Z',
  });
}

beforeAll(async () => {
  process.env.EDITION = 'ee';
  canonical = await import('./telephonyCanonicalCallHandler');
  artifacts = await import('./telephonyCallArtifactHandler');
});

beforeEach(() => {
  vi.clearAllMocks();
  for (const name of Object.keys(hoisted.tables)) {
    hoisted.tables[name].length = 0;
  }
  hoisted.tenantScopes.length = 0;
  hoisted.yeastarState.mockResolvedValue({ autoCreateTickets: false });
  hoisted.threecxState.mockResolvedValue({ autoCreateTickets: true });
  hoisted.downloadRecording.mockResolvedValue(new Uint8Array([7, 8, 9]));
  hoisted.uploadFile.mockResolvedValue({ file_id: 'file-rec-1' });
  seedTenant();
});

describe('yeastar call journaling', () => {
  it('T006: a 30012 delivery becomes one call record and one matched Call interaction', async () => {
    const record = mapDelivery(inboundMsg);

    await canonical.processTelephonyCanonicalCall({ tenantId: TENANT, record });

    expect(hoisted.tenantScopes).toEqual([TENANT]);
    expect(table('telephony_call_records')).toHaveLength(1);
    const [call] = table('telephony_call_records');
    expect(call).toMatchObject({
      tenant: TENANT,
      provider: 'yeastar',
      provider_call_id: 'call-1700',
      direction: 'inbound',
      caller_number_raw: '+1 (555) 123-4567',
      caller_number_e164: '+15551234567',
      callee_number_raw: '1000',
      organizer_user_id: null,
      duration_seconds: 180,
      match_status: 'matched',
      matched_contact_id: 'contact-dorothy',
      matched_client_id: 'client-oz',
      ticket_id: null,
    });
    expect(new Date(call.started_at).toISOString()).toBe('2026-12-05T14:03:21.000Z');
    expect(new Date(call.ended_at).toISOString()).toBe('2026-12-05T14:06:51.000Z');
    // The recording the PBX named travels on the payload for the artifact poll.
    expect(call.raw.recording).toBe('20261205140321-1000-call.wav');

    const [interaction] = table('interactions');
    expect(interaction).toMatchObject({
      type_id: 'type-call',
      client_id: 'client-oz',
      contact_name_id: 'contact-dorothy',
      title: 'Inbound call from +1 (555) 123-4567',
      ticket_id: null,
    });
    expect(call.interaction_id).toBe(interaction.interaction_id);
  });

  it('T006: a redelivery refreshes the payload and mints no second record or interaction', async () => {
    await canonical.processTelephonyCanonicalCall({ tenantId: TENANT, record: mapDelivery(inboundMsg) });
    // The PBX retries the same event; its later copy carries the final durations.
    await canonical.processTelephonyCanonicalCall({
      tenantId: TENANT,
      record: mapDelivery({ ...inboundMsg, call_duration: 240, talk_duration: 215 }),
    });

    expect(table('telephony_call_records')).toHaveLength(1);
    expect(table('interactions')).toHaveLength(1);
    expect(hoisted.interactionCreate).toHaveBeenCalledTimes(1);
    expect(table('telephony_call_records')[0].duration_seconds).toBe(215);
  });

  it('T009: an outbound call lands on the ticket the user dialed from', async () => {
    seedPendingIntent();

    const record = mapDelivery(outboundMsg);
    expect(record.organizerUserId).toBe('user-ada');

    await canonical.processTelephonyCanonicalCall({ tenantId: TENANT, record });

    expect(table('telephony_call_records')[0]).toMatchObject({
      direction: 'outbound',
      organizer_user_id: 'user-ada',
      ticket_id: 'ticket-7',
      match_status: 'matched',
      matched_client_id: 'client-oz',
      matched_contact_id: 'contact-dorothy',
    });
    expect(table('interactions')[0]).toMatchObject({
      ticket_id: 'ticket-7',
      user_id: 'user-ada',
      title: 'Outbound call to +1 (555) 123-4567',
    });
    // The intent is consumed, so a later call to the same number is not stolen.
    expect(table('telephony_call_intents')[0]).toMatchObject({
      status: 'matched',
      call_record_id: table('telephony_call_records')[0].call_record_id,
    });
  });

  it('T009: a German tenant s call to +15552468135 is filed on the number dialled', async () => {
    seedGermanTenantDial();

    // The dial AlgaPSA placed: the full international digits, minus the plus.
    const store = dialStore();
    await rememberYeastarDial(TENANT, { userId: 'user-ada', e164: '+15552468135' }, store);
    const record = await applyYeastarDialedNumber(TENANT, mapDelivery(germanOutboundMsg, 'DE'), store);
    expect(record.calleeNumber?.e164).toBe('+15552468135');

    await canonical.processTelephonyCanonicalCall({ tenantId: TENANT, record });

    expect(table('telephony_call_records')[0]).toMatchObject({
      direction: 'outbound',
      callee_number_raw: '15552468135',
      callee_number_e164: '+15552468135',
      ticket_id: 'ticket-9',
      match_status: 'matched',
      matched_contact_id: 'contact-sam',
      matched_client_id: 'client-kansas',
    });
    expect(table('interactions')[0]).toMatchObject({ ticket_id: 'ticket-9', user_id: 'user-ada' });
  });

  it('T009: without that dial the same digits read as a German number and nothing is filed', async () => {
    seedGermanTenantDial();

    // The trap: libphonenumber reads the digits as a possible German mobile,
    // which is a real contact here, so the call would be filed on the wrong
    // person — or, with both contacts in reach, on nobody at all.
    const record = mapDelivery(germanOutboundMsg, 'DE');
    expect(record.calleeNumber?.e164).toBe('+4915552468135');

    await canonical.processTelephonyCanonicalCall({ tenantId: TENANT, record });

    expect(table('telephony_call_records')[0]).toMatchObject({
      callee_number_e164: '+4915552468135',
      ticket_id: null,
      match_status: 'ambiguous',
    });
    expect(table('interactions')).toHaveLength(0);
  });

  it('T009: a number dialled on the phone itself keeps the tenant-country reading', async () => {
    seedGermanTenantDial();
    table('contacts').push({ tenant: TENANT, contact_name_id: 'contact-gretel', client_id: 'client-berlin' });
    table('contact_phone_numbers').push({
      tenant: TENANT,
      contact_name_id: 'contact-gretel',
      full_name: 'Gretel Berlin',
      client_id: 'client-berlin',
      normalized_phone_number: '493012345678',
      phone_number: '+49 30 1234 5678',
    });

    const store = dialStore();
    const record = await applyYeastarDialedNumber(
      TENANT,
      mapDelivery({ ...germanOutboundMsg, call_to: '03012345678' }, 'DE'),
      store,
    );

    await canonical.processTelephonyCanonicalCall({ tenantId: TENANT, record });

    expect(table('telephony_call_records')[0]).toMatchObject({
      callee_number_raw: '03012345678',
      callee_number_e164: '+493012345678',
      match_status: 'matched',
      matched_contact_id: 'contact-gretel',
    });
  });

  it('F012: the auto-ticket policy comes from the yeastar row, not the 3CX one', async () => {
    hoisted.yeastarState.mockResolvedValue({ autoCreateTickets: true });

    await canonical.processTelephonyCanonicalCall({ tenantId: TENANT, record: mapDelivery(inboundMsg) });

    expect(hoisted.yeastarState).toHaveBeenCalledWith(TENANT);
    expect(hoisted.threecxState).not.toHaveBeenCalled();
    expect(hoisted.createTicket).toHaveBeenCalledTimes(1);
  });

  it('F012: auto-ticket stays off when the yeastar row says so, even though 3CX asks for it', async () => {
    await canonical.processTelephonyCanonicalCall({ tenantId: TENANT, record: mapDelivery(inboundMsg) });

    expect(hoisted.threecxState).not.toHaveBeenCalled();
    expect(hoisted.createTicket).not.toHaveBeenCalled();
  });
});

describe('yeastar recording capture', () => {
  // The poll is paced off the call's end time, so the clock is pinned inside
  // the artifact window: ten minutes after this call ended.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-05T14:10:00.000Z') });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function ingest(): Promise<string> {
    await canonical.processTelephonyCanonicalCall({ tenantId: TENANT, record: mapDelivery(inboundMsg) });
    const [call] = table('telephony_call_records');
    // The ingest leaves the call awaiting its recording.
    Object.assign(call, { artifact_status: 'pending', artifact_fetch_attempts: 0, last_artifact_fetch_at: null });
    return call.call_record_id as string;
  }

  it('T007: the named recording is downloaded from the PBX and stored on the call', async () => {
    const callRecordId = await ingest();

    await artifacts.captureTelephonyCallArtifacts({ tenantId: TENANT, callRecordId });

    expect(hoisted.downloadRecording).toHaveBeenCalledWith(TENANT, '20261205140321-1000-call.wav');
    expect(hoisted.uploadFile).toHaveBeenCalledWith(
      TENANT,
      Buffer.from([7, 8, 9]),
      'call-call-1700-20261205140321-1000-call.wav',
      expect.objectContaining({ mime_type: 'audio/wav', origin: 'system-artifact' }),
    );
    expect(table('telephony_call_artifacts')).toHaveLength(1);
    expect(table('telephony_call_artifacts')[0]).toMatchObject({
      call_record_id: callRecordId,
      artifact_type: 'recording',
      provider_artifact_id: '20261205140321-1000-call.wav',
      file_id: 'file-rec-1',
    });
    expect(table('telephony_call_records')[0].artifact_status).toBe('ready');
  });

  it('T007: a second poll re-links the stored recording instead of downloading it again', async () => {
    const callRecordId = await ingest();

    await artifacts.captureTelephonyCallArtifacts({ tenantId: TENANT, callRecordId });
    Object.assign(table('telephony_call_records')[0], { artifact_status: 'pending', last_artifact_fetch_at: null });
    await artifacts.captureTelephonyCallArtifacts({ tenantId: TENANT, callRecordId });

    expect(table('telephony_call_artifacts')).toHaveLength(1);
    expect(hoisted.downloadRecording).toHaveBeenCalledTimes(1);
  });

  it('T007: an unreachable PBX leaves the call intact and backs the artifact poll off', async () => {
    const callRecordId = await ingest();
    hoisted.downloadRecording.mockRejectedValue(
      Object.assign(new Error('Could not reach the PBX: ETIMEDOUT'), { name: 'YeastarPbxError', status: 0 }),
    );

    // The sweep isolates the failure per call; capturing directly shows it.
    await expect(artifacts.captureTelephonyCallArtifacts({ tenantId: TENANT, callRecordId }))
      .rejects.toThrow(/Could not reach the PBX/);

    const [call] = table('telephony_call_records');
    expect(call).toMatchObject({
      artifact_status: 'pending',
      artifact_fetch_attempts: 1,
      match_status: 'matched',
    });
    expect(call.last_artifact_fetch_at).toBeTruthy();
    expect(call.interaction_id).toBe(table('interactions')[0].interaction_id);
    expect(table('telephony_call_artifacts')).toHaveLength(0);
    expect(hoisted.uploadFile).not.toHaveBeenCalled();
  });

  it('T007: the sweep swallows that failure so one unreachable call never stops the rest', async () => {
    const callRecordId = await ingest();
    hoisted.downloadRecording.mockRejectedValue(new Error('Could not reach the PBX: ETIMEDOUT'));

    await expect(artifacts.telephonyCallArtifactSweepHandler({ tenantId: TENANT })).resolves.toBeUndefined();

    expect(table('telephony_call_records')[0]).toMatchObject({
      call_record_id: callRecordId,
      artifact_status: 'pending',
      artifact_fetch_attempts: 1,
    });
  });
});
