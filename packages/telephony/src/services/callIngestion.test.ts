import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalCallRecord } from '../types';

/**
 * In-memory stand-in for the tenant database. The ingestion path is the riskiest
 * code in telephony — it is the only thing standing between a re-delivered Graph
 * notification and a duplicate timeline entry — so it is exercised against a
 * fake that keeps rows, not against mocked call assertions.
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
          // Sub-builder: the add-on expiry predicate (null OR in the future).
          const clauses: Array<(row: any) => boolean> = [];
          const sub: any = {
            whereNull(name: string) {
              clauses.push((row) => row[column(name)] == null);
              return sub;
            },
            orWhere(name: string, _operator: string, _value: unknown) {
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
        // client_locations is compared through a raw digits expression.
        const isDigits = String(name).includes('regexp_replace');
        predicates.push((row) => values.includes(
          isDigits ? String(row.phone ?? '').replace(/\D+/g, '') : row[column(name)],
        ));
        return query;
      },
      whereRaw() {
        predicates.push(row => row.is_inactive !== true && row.is_active !== false);
        return query;
      },
      whereNotNull(name: string) {
        predicates.push((row) => row[column(name)] != null);
        return query;
      },
      whereNull(name: string) {
        predicates.push((row) => row[column(name)] == null);
        return query;
      },
      // The auto-ticket tail and the claim compare-and-set lock the call row.
      forUpdate() { return query; },
      async del() {
        const rows = filtered();
        const all = rowsFor(expression);
        for (const row of rows) all.splice(all.indexOf(row), 1);
        return rows.length;
      },
      distinct() { return query; },
      select() { return query; },
      orderBy() { return query; },
      limit() { return query; },
      offset() { return query; },
      async first(..._columns: unknown[]) {
        const row = clone(filtered()[0]);
        if (typeof row?.raw === 'string') row.raw = JSON.parse(row.raw);
        return row;
      },
      insert(values: Record<string, unknown>) {
        sequence += 1;
        const row = { call_record_id: `call-record-${sequence}`, ...values };
        rowsFor(expression).push(row);
        // knex's insert is chainable: `.returning()` or awaited directly.
        return {
          returning: async () => [row],
          then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([row]).then(resolve),
        };
      },
      async delete() {
        const matched = filtered();
        for (const row of matched) rowsFor(expression).splice(rowsFor(expression).indexOf(row), 1);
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
  knexMock.fn = { now: () => '2026-08-22T00:00:00.000Z' };
  knexMock.raw = (sql: string) => sql;

  const interactionCreate = vi.fn(async ({ tenant, interactionData }: any) => {
    sequence += 1;
    const row = { tenant, interaction_id: `interaction-${sequence}`, ...interactionData };
    rowsFor('interactions').push(row);
    return row;
  });

  const createTicketWithRetry = vi.fn(async (payload: any) => ({
    ticket_id: 'ticket-created-1',
    ticket_number: '2001',
    ...payload,
  }));

  return { tables, knexMock, sync: vi.fn(), created: vi.fn(), publish: vi.fn(), createComment: vi.fn(), interactionCreate, createTicketWithRetry, rowsFor };
});

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@alga-psa/db', () => ({
  registerAfterCommit: (_trx: unknown, run: () => void) => run(),
  createTenantKnex: async () => ({ knex: hoisted.knexMock }),
  withTransaction: async (_knex: any, fn: (trx: any) => Promise<unknown>) => fn(hoisted.knexMock),
  tenantDb: (conn: any, tenant: string) => ({
    // `countries` is registered 'global' in tenantTableMetadata, so the real
    // tenantDb returns it unscoped; scoping it here would hide that.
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
  publishInteractionCreatedSideEffects: hoisted.created,
  syncInteractionScheduleEntries: hoisted.sync,
  publishInteractionSearchEvent: hoisted.publish,
}));

vi.mock('@alga-psa/shared/models/ticketModel', () => ({
  TicketModel: { createComment: hoisted.createComment, createTicketWithRetry: hoisted.createTicketWithRetry },
}));

import { ingestCanonicalCall } from './ingestCanonicalCall';
import { resolveCallMatch } from './resolveCallMatch';
import { autoCreateTicketForCall } from './autoTicketFromCall';

const TENANT = 'tenant-1';

function table(name: string): any[] {
  return hoisted.rowsFor(name);
}

function seedTenantBasics(): void {
  for (const client_id of ['client-oz', 'client-emerald', 'client-other', 'client-forest', 'chosen']) {
    table('clients').push({ tenant: TENANT, client_id, is_inactive: false });
  }
  table('system_interaction_types').push({ tenant: TENANT, type_id: 'type-call', type_name: 'Call' });
  table('users').push({
    tenant: TENANT,
    user_id: 'user-system',
    user_type: 'internal',
    is_inactive: false,
    created_at: '2020-01-01T00:00:00Z',
  });
}

function setTenantCountry(countryCode: string): void {
  table('tenant_companies').push({
    tenant: TENANT,
    client_id: 'client-own-company',
    is_default: true,
    deleted_at: null,
  });
  table('client_locations').push({
    tenant: TENANT,
    client_id: 'client-own-company',
    is_default: true,
    is_active: true,
    country_code: countryCode,
    phone: null,
  });
  // The shared tenancy resolver validates the code against the countries
  // reference table, which is populated in every real deployment.
  table('countries').push({
    code: countryCode,
    name: countryCode,
    is_active: true,
  });
}

function knownContact(): void {
  table('contacts').push({ tenant: TENANT, contact_name_id: 'contact-dorothy', client_id: 'client-oz' });
  table('contact_phone_numbers').push({
    tenant: TENANT,
    contact_name_id: 'contact-dorothy',
    full_name: 'Dorothy Gale',
    client_id: 'client-oz',
    is_inactive: false,
    normalized_phone_number: '15551234567',
    phone_number: '+1 (555) 123-4567',
  });
}

const inboundCall: CanonicalCallRecord = {
  provider: 'teams-phone',
  providerCallId: 'graph-call-1',
  direction: 'inbound',
  callerNumber: { raw: '+1 (555) 123-4567', e164: '+15551234567' },
  calleeNumber: { raw: '+15559998888', e164: '+15559998888' },
  startedAt: '2026-08-22T15:00:00.000Z',
  endedAt: '2026-08-22T15:03:30.000Z',
  durationSeconds: 210,
  modality: 'audio',
  raw: { id: 'graph-call-1' },
};

describe('ingestCanonicalCall', () => {
  beforeEach(() => {
    for (const name of Object.keys(hoisted.tables)) {
      hoisted.tables[name].length = 0;
    }
    hoisted.interactionCreate.mockClear();
    hoisted.created.mockClear();
    hoisted.createTicketWithRetry.mockClear();
    seedTenantBasics();
  });

  it('rejects a payload that is not a canonical call record', async () => {

    const outcome = await ingestCanonicalCall({
      tenantId: TENANT,
      call: { provider: 'teams-phone', direction: 'inbound' } as unknown as CanonicalCallRecord,
    });

    expect(outcome).toEqual({ status: 'skipped', reason: 'invalid_payload' });
    expect(table('telephony_call_records')).toHaveLength(0);
  });

  it.each([true, false])('finalizes a media-first Zoom call exactly once (known caller=%s)', async known => {
    knownContact();
    const call = { ...inboundCall, provider: 'zoom-phone', durationSeconds: 72 };
    const media = { ...call, raw: { provisional: true }, durationSeconds: 4,
      callerNumber: known ? call.callerNumber : undefined, direction: 'missed' as const };
    const first = await ingestCanonicalCall({ tenantId: TENANT, call: media });
    if (first.status !== 'ingested') throw new Error('missing call');
    const final = await ingestCanonicalCall({ tenantId: TENANT, call });
    expect(final).toMatchObject({ created: false, finalized: true, matchStatus: 'matched', callRecordId: first.callRecordId });
    expect(await ingestCanonicalCall({ tenantId: TENANT, call })).not.toHaveProperty('finalized');
    await ingestCanonicalCall({ tenantId: TENANT, call: media });
    expect(table('interactions')).toHaveLength(1);
    expect(table('interactions')[0].notes).toContain('1m 12s');
    expect(table('telephony_call_records')[0]).toMatchObject({ duration_seconds: 72, direction: 'inbound' });
  });

  it('fills a missing party and keeps the original transcript owner across transfers', async () => {
    knownContact();
    const call = { ...inboundCall, provider: 'zoom-phone' };
    const deliver = (id: string, raw?: string) => ingestCanonicalCall({ tenantId: TENANT,
      call: { ...call, raw: { callElementId: id }, callerNumber: { raw } } });
    await deliver('empty');
    expect(table('interactions')).toHaveLength(0);
    const known = await deliver('known', '+15551234567');
    if (known.status !== 'ingested') throw new Error('Expected call');
    table('telephony_call_artifacts').push({ tenant: TENANT, call_record_id: known.callRecordId,
      artifact_type: 'transcript', document_id: 'doc' });
    table('document_associations').push({ tenant: TENANT, document_id: 'doc', entity_type: 'client', entity_id: 'client-oz' });
    table('client_locations').push({ tenant: TENANT, client_id: 'client-other', phone: '+15557654321' });
    hoisted.sync.mockClear();
    hoisted.publish.mockClear();
    await deliver('corrected', '+15557654321');
    await deliver('known', '+15551234567');
    await deliver('corrected', '+15557654321');
    expect(table('interactions')).toHaveLength(1);
    expect(table('interactions')[0]).toMatchObject({ interaction_id: known.interactionId,
      client_id: 'client-oz', contact_name_id: 'contact-dorothy' });
    expect(table('telephony_call_records')[0]).toMatchObject({ matched_client_id: 'client-oz', matched_contact_id: 'contact-dorothy' });
    expect(table('document_associations').filter(row => row.entity_type === 'client')).toMatchObject([{ entity_id: 'client-oz' }]);
    expect(hoisted.sync).not.toHaveBeenCalled();
    expect(hoisted.publish).not.toHaveBeenCalled();
  });

  it('preserves historical attribution when the same element is replayed after a number transfer', async () => {
    knownContact();
    const call = { ...inboundCall, provider: 'zoom-phone', raw: { callElementId: 'final', eventTimestamp: 123 } };
    await ingestCanonicalCall({ tenantId: TENANT, call });
    table('contact_phone_numbers')[0].client_id = 'client-other';
    await ingestCanonicalCall({ tenantId: TENANT, call });
    expect(hoisted.created).toHaveBeenCalledTimes(1);
    expect(hoisted.created).toHaveBeenCalledWith(expect.objectContaining({
      tenant: TENANT, interaction: expect.objectContaining({ client_id: 'client-oz', contact_name_id: 'contact-dorothy' }),
      revalidate: false,
    }));
    expect(table('interactions')).toMatchObject([{ client_id: 'client-oz' }]);
    expect(table('telephony_call_records')[0].matched_client_id).toBe('client-oz');
    expect(await ingestCanonicalCall({ tenantId: TENANT, call: { ...call, raw: { provisional: true } } }))
      .toEqual({ status: 'skipped', reason: 'conflicting_media' });
  });

  it.each([true, false])('withholds the call ID from conflicting media (provisional=%s)', async provisional => {
    knownContact();
    const call = { ...inboundCall, provider: 'zoom-phone', raw: { provisional } };
    await ingestCanonicalCall({ tenantId: TENANT, call });
    table('client_locations').push({ tenant: TENANT, client_id: 'client-other', phone: '+15557654321' });
    for (const raw of ['+15557654321', 'unknown']) {
      expect(await ingestCanonicalCall({ tenantId: TENANT, call: {
        ...call, callerNumber: { raw }, raw: { provisional: true },
      } })).toEqual({ status: 'skipped', reason: 'conflicting_media' });
    }
    expect(table('interactions')).toMatchObject([{ client_id: 'client-oz' }]);
  });

  it('keeps a voicemail transcript with its original caller when a transfer leg completes', async () => {
    knownContact();
    const call = { ...inboundCall, provider: 'zoom-phone' };
    await ingestCanonicalCall({ tenantId: TENANT, call: { ...call, raw: { provisional: true } } });
    table('telephony_call_artifacts').push({ tenant: TENANT, call_record_id: table('telephony_call_records')[0].call_record_id,
      artifact_type: 'transcript', provider_artifact_id: 'voicemail:one', document_id: 'doc' });
    table('client_locations').push({ tenant: TENANT, client_id: 'client-other', phone: '+15557654321' });
    expect(await ingestCanonicalCall({ tenantId: TENANT, call: { ...call, callerNumber: { raw: '+15557654321' } } }))
      .toMatchObject({ reason: 'conflicting_media' });
    expect(table('document_associations')).toHaveLength(0);
    await ingestCanonicalCall({ tenantId: TENANT, call });
    expect(table('interactions')).toMatchObject([{ client_id: 'client-oz' }]);
    expect(table('document_associations').filter(row => row.entity_type === 'client')).toMatchObject([{ entity_id: 'client-oz' }]);
  });

  it.each([true, false])('ignores an unseen older element (with completion times=%s)', async timed => {
    knownContact();
    table('client_locations').push({ tenant: TENANT, client_id: 'client-other', phone: '+15557654321' });
    const deliver = (later: boolean) => ingestCanonicalCall({ tenantId: TENANT, call: {
      ...inboundCall, provider: 'zoom-phone', callerNumber: { raw: later ? '+15551234567' : '+15557654321' },
      endedAt: timed ? (later ? '2026-08-22T15:03:00Z' : '2026-08-22T15:01:00Z') : null,
      raw: { callElementId: later ? 'latest' : 'first', eventTimestamp: later === timed ? 100 : 200 },
    } });
    await deliver(true);
    await deliver(false);
    await deliver(true);
    expect(table('telephony_call_records')[0].matched_client_id).toBe('client-oz');
    expect(table('interactions')).toMatchObject([{ client_id: 'client-oz' }]);
  });

  it('uses the actual time range and preserves a moved interaction and technician edits', async () => {
    knownContact();
    const call = { ...inboundCall, provider: 'zoom-phone', durationSeconds: 60, endedAt: '2026-08-22T15:03:00.000Z' };
    await ingestCanonicalCall({ tenantId: TENANT, call });
    const interaction = table('interactions')[0];
    expect(interaction.duration).toBe(3);
    const edits = { title: 'Follow up', notes: 'Reviewed', interaction_date: '2026-08-20T14:00:00Z',
      start_time: '2026-08-20T14:00:00Z', end_time: '2026-08-20T14:08:00Z', duration: 8 };
    Object.assign(interaction, edits);
    await ingestCanonicalCall({ tenantId: TENANT, call: { ...call, endedAt: inboundCall.endedAt } });
    expect(interaction).toMatchObject(edits);
    interaction.client_id = 'survivor';
    await ingestCanonicalCall({ tenantId: TENANT, call: { ...call, endedAt: '2026-08-22T15:04:00.000Z' } });
    expect(interaction.client_id).toBe('survivor');
    expect(table('telephony_call_records')[0].matched_client_id).toBe('client-oz');
  });

  it.each(['3cx', 'yeastar', 'zoom-phone'])('journals %s minutes only for calls someone took', async provider => {
    knownContact();
    const minutes = async (direction: 'inbound' | 'missed', seconds: number) => {
      await ingestCanonicalCall({ tenantId: TENANT, call: { ...inboundCall, provider, direction,
        providerCallId: `${direction}-${seconds}`, durationSeconds: seconds,
        endedAt: new Date(Date.parse(inboundCall.startedAt!) + seconds * 1000).toISOString() } });
      return table('interactions').at(-1)?.duration ?? null;
    };
    expect(await minutes('missed', 35)).toBeNull();
    expect(await minutes('inbound', 20)).toBe(1);
    expect(await minutes('inbound', 95)).toBe(2);
    expect(await minutes('inbound', 0)).toBeNull();
    expect(table('interactions')).toHaveLength(4);
  });

  it('keeps a manual resolution when the completed element matches another client', async () => {
    knownContact();
    const call = { ...inboundCall, provider: 'zoom-phone' };
    const first = await ingestCanonicalCall({ tenantId: TENANT,
      call: { ...call, callerNumber: undefined, durationSeconds: 4, endedAt: null, raw: { provisional: true } } });
    if (first.status !== 'ingested') throw new Error('missing call');
    await resolveCallMatch({ tenantId: TENANT, callRecordId: first.callRecordId, clientId: 'chosen' });
    await ingestCanonicalCall({ tenantId: TENANT, call });
    expect(table('telephony_call_records')[0]).toMatchObject({ match_status: 'resolved', matched_client_id: 'chosen' });
    expect(table('interactions')).toHaveLength(1);
    expect(table('interactions')[0]).toMatchObject({ client_id: 'chosen', notes: expect.stringContaining('3m 30s') });
    expect(new Date(table('interactions')[0].end_time).toISOString()).toBe(call.endedAt);
  });

  it('T024: a matched inbound call is stored and filed as a Call interaction', async () => {
    knownContact();

    const outcome = await ingestCanonicalCall({ tenantId: TENANT, call: inboundCall });

    expect(outcome).toMatchObject({ status: 'ingested', matchStatus: 'matched', created: true });

    const [record] = table('telephony_call_records');
    expect(record).toMatchObject({
      tenant: TENANT,
      provider: 'teams-phone',
      provider_call_id: 'graph-call-1',
      direction: 'inbound',
      caller_number_e164: '+15551234567',
      match_status: 'matched',
      matched_contact_id: 'contact-dorothy',
      matched_client_id: 'client-oz',
    });
    expect(record.interaction_id).toBe((outcome as any).interactionId);

    const [interaction] = table('interactions');
    expect(interaction).toMatchObject({
      type_id: 'type-call',
      user_id: 'user-system',
      contact_name_id: 'contact-dorothy',
      client_id: 'client-oz',
      title: 'Inbound call from +1 (555) 123-4567',
      // interactions.duration is minutes everywhere else in the product.
      duration: 4,
    });
    expect(new Date(interaction.start_time).toISOString()).toBe('2026-08-22T15:00:00.000Z');
    expect(new Date(interaction.end_time).toISOString()).toBe('2026-08-22T15:03:30.000Z');
  });

  it('uses the tenant own-company country to normalize and match national numbers', async () => {
    setTenantCountry('GB');
    table('contacts').push({ tenant: TENANT, contact_name_id: 'contact-london', client_id: 'client-london' });
    table('contact_phone_numbers').push({
      tenant: TENANT,
      contact_name_id: 'contact-london',
      full_name: 'London Contact',
      client_id: 'client-london',
      is_inactive: false,
      normalized_phone_number: '442079460958',
      phone_number: '+44 20 7946 0958',
    });

    const outcome = await ingestCanonicalCall({
      tenantId: TENANT,
      call: {
        ...inboundCall,
        providerCallId: 'graph-call-gb-national',
        callerNumber: { raw: '020 7946 0958', e164: null },
      },
    });

    expect(outcome).toMatchObject({ status: 'ingested', matchStatus: 'matched' });
    expect(table('telephony_call_records')[0]).toMatchObject({
      caller_number_e164: '+442079460958',
      matched_contact_id: 'contact-london',
      matched_client_id: 'client-london',
    });
  });

  // Deliberate widening from the query this replaced, which required the
  // strictly is_default location: the shared tenancy resolver falls back to the
  // billing address, so a tenant whose only active location is their billing
  // address now gets a numbering context instead of none.
  it('falls back to the billing-address location for the numbering context', async () => {
    table('tenant_companies').push({
      tenant: TENANT,
      client_id: 'client-own-company',
      is_default: true,
      deleted_at: null,
    });
    table('client_locations').push({
      tenant: TENANT,
      client_id: 'client-own-company',
      is_default: false,
      is_billing_address: true,
      is_active: true,
      country_code: 'GB',
      phone: null,
    });
    table('countries').push({ code: 'GB', name: 'United Kingdom', is_active: true });
    table('contacts').push({ tenant: TENANT, contact_name_id: 'contact-london', client_id: 'client-london' });
    table('contact_phone_numbers').push({
      tenant: TENANT,
      contact_name_id: 'contact-london',
      full_name: 'London Contact',
      client_id: 'client-london',
      is_inactive: false,
      normalized_phone_number: '442079460958',
      phone_number: '+44 20 7946 0958',
    });

    const outcome = await ingestCanonicalCall({
      tenantId: TENANT,
      call: {
        ...inboundCall,
        providerCallId: 'graph-call-gb-billing-only',
        callerNumber: { raw: '020 7946 0958', e164: null },
      },
    });

    expect(outcome).toMatchObject({ status: 'ingested', matchStatus: 'matched' });
    expect(table('telephony_call_records')[0].caller_number_e164).toBe('+442079460958');
  });

  it('leaves a national number unmatched when the tenant country is not configured', async () => {

    const outcome = await ingestCanonicalCall({
      tenantId: TENANT,
      call: {
        ...inboundCall,
        providerCallId: 'graph-call-no-country',
        callerNumber: { raw: '020 7946 0958', e164: null },
      },
    });

    expect(outcome).toMatchObject({ status: 'ingested', matchStatus: 'unmatched' });
    expect(table('telephony_call_records')[0].caller_number_e164).toBeNull();
  });

  it('T023: the same provider call id ingested twice keeps one record and one interaction', async () => {
    knownContact();

    const first = await ingestCanonicalCall({ tenantId: TENANT, call: inboundCall });
    const second = await ingestCanonicalCall({
      tenantId: TENANT,
      // Graph re-delivers with a later, fuller payload.
      call: { ...inboundCall, durationSeconds: 240, endedAt: '2026-08-22T15:04:00.000Z' },
    });

    expect(table('telephony_call_records')).toHaveLength(1);
    expect(table('interactions')).toHaveLength(1);
    expect(hoisted.interactionCreate).toHaveBeenCalledTimes(1);
    expect(second).toMatchObject({
      status: 'ingested',
      created: false,
      callRecordId: (first as any).callRecordId,
      interactionId: (first as any).interactionId,
    });
    // The replay still refreshes the payload it carried.
    expect(table('telephony_call_records')[0].duration_seconds).toBe(240);
  });

  it('T025: an unmatched call is recorded without an interaction', async () => {

    const outcome = await ingestCanonicalCall({ tenantId: TENANT, call: inboundCall });

    expect(outcome).toMatchObject({ status: 'ingested', matchStatus: 'unmatched', interactionId: null });
    expect(table('telephony_call_records')[0]).toMatchObject({
      match_status: 'unmatched',
      matched_contact_id: null,
      matched_client_id: null,
    });
    expect(table('interactions')).toHaveLength(0);
  });

  it('T025: a contact with no client still persists the call instead of losing it', async () => {
    // contacts.client_id is nullable by design, so the ladder can match a
    // contact and still have nowhere to file the interaction.
    table('contact_phone_numbers').push({
      tenant: TENANT,
      contact_name_id: 'contact-orphan',
      full_name: 'Unaffiliated Munchkin',
      client_id: null,
      is_inactive: false,
      normalized_phone_number: '15551234567',
      phone_number: '+1 (555) 123-4567',
    });
    table('contacts').push({ tenant: TENANT, contact_name_id: 'contact-orphan', client_id: null });

    const outcome = await ingestCanonicalCall({ tenantId: TENANT, call: inboundCall });

    expect(outcome).toMatchObject({ status: 'ingested', matchStatus: 'matched', interactionId: null });
    expect(table('telephony_call_records')).toHaveLength(1);
    expect(table('telephony_call_records')[0]).toMatchObject({
      matched_contact_id: 'contact-orphan',
      matched_client_id: null,
    });
    expect(table('telephony_call_records')[0].interaction_id).toBeUndefined();
    expect(table('interactions')).toHaveLength(0);
  });

  it('T025: an ambiguous call is recorded with its candidates and no attribution', async () => {
    knownContact();
    table('contact_phone_numbers').push({
      tenant: TENANT,
      contact_name_id: 'contact-toto',
      full_name: 'Toto',
      client_id: 'client-kansas',
      is_inactive: false,
      normalized_phone_number: '15551234567',
      phone_number: '+1 (555) 123-4567',
    });

    const outcome = await ingestCanonicalCall({ tenantId: TENANT, call: inboundCall });

    expect(outcome).toMatchObject({ status: 'ingested', matchStatus: 'ambiguous', interactionId: null });
    const [record] = table('telephony_call_records');
    expect(record.matched_client_id).toBeNull();
    expect(JSON.parse(record.match_candidates)).toHaveLength(2);
    expect(table('interactions')).toHaveLength(0);
  });

  it('T029: an outbound call matches on the callee and titles as outbound', async () => {
    table('contacts').push({ tenant: TENANT, contact_name_id: 'contact-scarecrow', client_id: 'client-oz' });
    table('contact_phone_numbers').push({
      tenant: TENANT,
      contact_name_id: 'contact-scarecrow',
      full_name: 'Scarecrow',
      client_id: 'client-oz',
      is_inactive: false,
      normalized_phone_number: '15557654321',
      phone_number: '+1 (555) 765-4321',
    });

    const outcome = await ingestCanonicalCall({
      tenantId: TENANT,
      call: {
        ...inboundCall,
        providerCallId: 'graph-call-out',
        direction: 'outbound',
        callerNumber: { raw: '+15559998888', e164: '+15559998888' },
        calleeNumber: { raw: '+1 (555) 765-4321', e164: '+15557654321' },
      },
    });

    expect(outcome).toMatchObject({ status: 'ingested', matchStatus: 'matched' });
    expect(table('telephony_call_records')[0]).toMatchObject({
      direction: 'outbound',
      matched_contact_id: 'contact-scarecrow',
    });
    expect(table('interactions')[0].title).toBe('Outbound call to +1 (555) 765-4321');
  });

  it.each(['teams-phone', 'zoom-phone'])('files a %s outbound call on its originating ticket', async provider => {
    table('tickets').push({ tenant: TENANT, ticket_id: 'ticket-1', client_id: 'client-oz', contact_name_id: 'contact-scarecrow' });
    table('contacts').push({ tenant: TENANT, client_id: 'client-oz', contact_name_id: 'contact-scarecrow' });
    const providerUserId = provider === 'zoom-phone' ? 'user-agent' : 'entra-agent-1';
    table('telephony_call_intents').push({
      tenant: TENANT,
      intent_id: 'intent-ticket-1',
      provider,
      user_id: 'user-agent',
      provider_user_id: providerUserId,
      ticket_id: 'ticket-1',
      client_id: 'client-oz',
      contact_id: 'contact-scarecrow',
      phone_number_e164: '+15557654321',
      status: 'pending',
      created_at: '2026-08-22T14:59:30.000Z',
      expires_at: '2026-08-22T17:00:00.000Z',
    });

    if (provider === 'zoom-phone') {
      knownContact();
      const early = await ingestCanonicalCall({ tenantId: TENANT, call: {
        ...inboundCall, provider, providerCallId: 'call-intent', raw: { provisional: true },
        direction: 'outbound', calleeNumber: { raw: '+15557654321' },
      } });
      if (early.status !== 'ingested') throw new Error('Expected a call');
      table('telephony_call_artifacts').push({ tenant: TENANT, call_record_id: early.callRecordId,
        artifact_type: 'transcript', document_id: 'early-transcript' });
    }
    const outcome = await ingestCanonicalCall({
      tenantId: TENANT,
      call: {
        ...inboundCall,
        provider, providerCallId: 'call-intent',
        direction: 'outbound',
        organizerUserId: providerUserId,
        callerNumber: { raw: '+15559998888', e164: '+15559998888' },
        calleeNumber: { raw: '+1 (555) 765-4321', e164: '+15557654321' },
      },
    });

    expect(outcome).toMatchObject({ status: 'ingested', matchStatus: 'matched' });
    expect(table('telephony_call_records')[0]).toMatchObject({
      matched_contact_id: 'contact-scarecrow',
      matched_client_id: 'client-oz',
      ticket_id: 'ticket-1',
    });
    expect(table('interactions')[0]).toMatchObject({
      user_id: 'user-agent',
      contact_name_id: 'contact-scarecrow',
      client_id: 'client-oz',
      ticket_id: 'ticket-1',
    });
    if (provider === 'zoom-phone') {
      expect(table('document_associations').filter(row => row.entity_type === 'contact')).toMatchObject([
        { document_id: 'early-transcript', entity_id: 'contact-scarecrow' },
      ]);
    }
    expect(table('telephony_call_intents')[0]).toMatchObject({
      status: 'matched',
      call_record_id: (outcome as any).callRecordId,
    });
  });

  it.each(['teams-phone', '3cx', 'yeastar', 'zoom-phone'].flatMap(provider =>
    ['reassigned', 'changed contact', 'competing call'].map(scenario => [provider, scenario] as const),
  ))('validates and claims a %s intent before filing (%s)', async (provider, scenario) => {
    table('tickets').push({ tenant: TENANT, ticket_id: 'ticket', client_id: scenario === 'reassigned' ? 'client-other' : 'client-oz',
      contact_name_id: scenario === 'changed contact' ? 'new' : null });
    table('telephony_call_intents').push({
      tenant: TENANT, provider, user_id: 'agent', provider_user_id: 'agent',
      ticket_id: 'ticket', client_id: 'client-oz', contact_id: null,
      phone_number_e164: '+15551234567', status: 'pending', intent_id: 'bound',
      created_at: '2026-08-22T14:59:30Z', expires_at: '2026-08-22T17:00:00Z',
    });
    const dial = (providerCallId: string) => ingestCanonicalCall({ tenantId: TENANT, call: {
      ...inboundCall, providerCallId, provider, organizerUserId: 'agent', direction: 'outbound',
      calleeNumber: inboundCall.callerNumber,
    } });
    await Promise.all([dial('one'), dial('two')]);
    const linked = table('telephony_call_records').filter(row => row.ticket_id);
    expect(linked).toHaveLength(scenario === 'competing call' ? 1 : 0);
    expect(table('interactions')).toHaveLength(linked.length);
    if (linked.length) expect(table('telephony_call_intents')[0].call_record_id).toBe(linked[0].call_record_id);
  });

  it.each(['teams-phone', '3cx', 'yeastar', 'zoom-phone'].flatMap(provider =>
    [null, 'other-agent', 'agent'].map(user => [provider, user] as const),
  ))('keeps a conflicting %s intent pending even with a mapped user (%s)', async (provider, organizerUserId) => {
    knownContact();
    table('tickets').push({ tenant: TENANT, ticket_id: 'other-ticket', client_id: 'client-other' });
    table('telephony_call_intents').push({
      tenant: TENANT, provider, user_id: 'agent', provider_user_id: 'agent',
      ticket_id: 'other-ticket', client_id: 'client-other', contact_id: null,
      phone_number_e164: '+15551234567', status: 'pending', intent_id: 'bound',
      created_at: '2026-08-22T14:59:30Z', expires_at: '2026-08-22T17:00:00Z',
    });
    await ingestCanonicalCall({ tenantId: TENANT, call: {
      ...inboundCall, provider, organizerUserId, direction: 'outbound',
      callerNumber: inboundCall.calleeNumber, calleeNumber: inboundCall.callerNumber,
    } });
    expect(table('interactions')).toMatchObject([{ client_id: 'client-oz', user_id: 'user-system', ticket_id: null }]);
    expect(table('telephony_call_intents')[0].status).toBe('pending');
  });

  it.each([
    ['client-oz', 'client-oz', 'ticket'], ['client-oz', 'client-other', 'ticket'], ['client-emerald', 'client-other', null],
  ])('files a clicked call to a shared number unless every owner is another client (%s, %s)', async (firstOwner, secondOwner, filed) => {
    knownContact();
    table('contact_phone_numbers')[0].client_id = firstOwner;
    table('contacts').push({ tenant: TENANT, contact_name_id: 'contact-toto', client_id: secondOwner });
    table('contact_phone_numbers').push({
      tenant: TENANT, contact_name_id: 'contact-toto', client_id: secondOwner, is_inactive: false,
      normalized_phone_number: '15551234567', phone_number: '+1 (555) 123-4567',
    });
    table('tickets').push({ tenant: TENANT, ticket_id: 'ticket', client_id: 'client-oz', contact_name_id: 'contact-dorothy' });
    table('telephony_call_intents').push({
      tenant: TENANT, provider: 'teams-phone', user_id: 'agent', provider_user_id: 'entra-agent',
      ticket_id: 'ticket', client_id: 'client-oz', contact_id: 'contact-dorothy',
      phone_number_e164: '+15551234567', status: 'pending', intent_id: 'bound',
      created_at: '2026-08-22T14:59:30Z', expires_at: '2026-08-22T17:00:00Z',
    });
    await ingestCanonicalCall({ tenantId: TENANT, call: {
      ...inboundCall, organizerUserId: 'entra-agent', direction: 'outbound', calleeNumber: inboundCall.callerNumber,
    } });
    expect(table('telephony_call_records')[0].ticket_id).toBe(filed);
  });

  it.each(['teams-phone', '3cx', 'yeastar', 'zoom-phone'])('files a clicked %s call to an inactive contact under the ticket client', async provider => {
    knownContact();
    table('contacts')[0].is_inactive = table('contact_phone_numbers')[0].is_inactive = true;
    table('tickets').push({ tenant: TENANT, ticket_id: 'ticket', client_id: 'client-oz', contact_name_id: 'contact-dorothy' });
    table('telephony_call_intents').push({
      tenant: TENANT, provider, user_id: 'agent', provider_user_id: 'agent',
      ticket_id: 'ticket', client_id: 'client-oz', contact_id: 'contact-dorothy',
      phone_number_e164: '+15551234567', status: 'pending', intent_id: 'bound',
      created_at: '2026-08-22T14:59:30Z', expires_at: '2026-08-22T17:00:00Z',
    });
    await ingestCanonicalCall({ tenantId: TENANT, call: {
      ...inboundCall, provider, organizerUserId: 'agent', direction: 'outbound', calleeNumber: inboundCall.callerNumber,
    } });
    expect(table('telephony_call_records')[0]).toMatchObject({ ticket_id: 'ticket', matched_client_id: 'client-oz', matched_contact_id: null });
  });

  it('does not consume another Teams user\'s outbound intent', async () => {
    table('telephony_call_intents').push({
      tenant: TENANT,
      intent_id: 'intent-other-user',
      provider: 'teams-phone',
      user_id: 'user-other',
      provider_user_id: 'entra-other-user',
      ticket_id: 'ticket-other',
      client_id: 'client-other',
      contact_id: null,
      phone_number_e164: '+15557654321',
      status: 'pending',
      created_at: '2026-08-22T14:59:30.000Z',
      expires_at: '2026-08-22T17:00:00.000Z',
    });

    const outcome = await ingestCanonicalCall({
      tenantId: TENANT,
      call: {
        ...inboundCall,
        providerCallId: 'graph-call-other-user',
        direction: 'outbound',
        organizerUserId: 'entra-agent-1',
        callerNumber: { raw: '+15559998888', e164: '+15559998888' },
        calleeNumber: { raw: '+1 (555) 765-4321', e164: '+15557654321' },
      },
    });

    expect(outcome).toMatchObject({ status: 'ingested', matchStatus: 'unmatched' });
    expect(table('telephony_call_records')[0].ticket_id).toBeNull();
    expect(table('telephony_call_intents')[0].status).toBe('pending');
  });

  it('T024: a client-only match still files the call on the client timeline', async () => {
    table('client_locations').push({ tenant: TENANT, client_id: 'client-emerald', is_active: true, phone: '+1 (555) 123-4567' });

    const outcome = await ingestCanonicalCall({ tenantId: TENANT, call: inboundCall });

    expect(outcome).toMatchObject({ status: 'ingested', matchStatus: 'matched' });
    expect(table('interactions')[0]).toMatchObject({ client_id: 'client-emerald' });
    expect(table('interactions')[0].contact_name_id).toBeUndefined();
  });
});

describe('ingestCanonicalCall preferredContactId', () => {
  beforeEach(() => {
    for (const name of Object.keys(hoisted.tables)) {
      hoisted.tables[name].length = 0;
    }
    hoisted.interactionCreate.mockClear();
    hoisted.created.mockClear();
    seedTenantBasics();
  });

  it('T178: an active preferred contact is the match even when the number points elsewhere', async () => {
    knownContact();
    table('contacts').push({
      tenant: TENANT,
      contact_name_id: 'contact-scarecrow',
      client_id: 'client-emerald',
      is_inactive: false,
    });

    const outcome = await ingestCanonicalCall({
      tenantId: TENANT,
      call: inboundCall,
      preferredContactId: 'contact-scarecrow',
    });

    expect(outcome).toMatchObject({ status: 'ingested', matchStatus: 'matched', created: true });
    expect(table('telephony_call_records')[0]).toMatchObject({
      matched_contact_id: 'contact-scarecrow',
      matched_client_id: 'client-emerald',
      match_candidates: '[]',
    });
    expect(table('interactions')[0]).toMatchObject({
      contact_name_id: 'contact-scarecrow',
      client_id: 'client-emerald',
    });
  });

  it('T179: an inactive preferred contact falls back to number matching', async () => {
    knownContact();
    table('contacts').push({
      tenant: TENANT,
      contact_name_id: 'contact-scarecrow',
      client_id: 'client-emerald',
      is_inactive: true,
    });

    await ingestCanonicalCall({ tenantId: TENANT, call: inboundCall, preferredContactId: 'contact-scarecrow' });

    expect(table('telephony_call_records')[0]).toMatchObject({
      match_status: 'matched',
      matched_contact_id: 'contact-dorothy',
      matched_client_id: 'client-oz',
    });
  });

  it('T179: a preferred contact that does not exist in the tenant falls back to number matching', async () => {
    table('contacts').push({
      tenant: 'tenant-other',
      contact_name_id: 'contact-foreign',
      client_id: 'client-foreign',
      is_inactive: false,
    });

    await ingestCanonicalCall({ tenantId: TENANT, call: inboundCall, preferredContactId: 'contact-foreign' });

    expect(table('telephony_call_records')[0]).toMatchObject({
      match_status: 'unmatched',
      matched_contact_id: null,
    });
    expect(table('interactions')).toHaveLength(0);
  });
});

describe('resolveCallMatch', () => {
  beforeEach(() => {
    for (const name of Object.keys(hoisted.tables)) {
      hoisted.tables[name].length = 0;
    }
    hoisted.interactionCreate.mockClear();
    hoisted.created.mockClear();
    seedTenantBasics();
  });

  it('T026: resolving an unmatched call mints the interaction and stamps the record', async () => {
    await ingestCanonicalCall({ tenantId: TENANT, call: inboundCall });
    const record = table('telephony_call_records')[0];
    table('contacts').push({ tenant: TENANT, contact_name_id: 'contact-lion', client_id: 'client-forest' });

    const outcome = await resolveCallMatch({
      tenantId: TENANT,
      callRecordId: record.call_record_id,
      contactId: 'contact-lion',
      user: { user_id: 'user-dispatcher' } as any,
    });

    expect(outcome.status).toBe('resolved');
    expect(hoisted.interactionCreate.mock.calls[0][0].user).toEqual({ user_id: 'user-dispatcher' });
    expect(table('telephony_call_records')[0]).toMatchObject({
      match_status: 'resolved',
      matched_contact_id: 'contact-lion',
      // The client is inferred from the contact when only a contact is picked.
      matched_client_id: 'client-forest',
      interaction_id: (outcome as any).interactionId,
    });
    expect(table('interactions')[0]).toMatchObject({
      contact_name_id: 'contact-lion',
      client_id: 'client-forest',
      user_id: 'user-dispatcher',
      title: 'Inbound call from +1 (555) 123-4567',
    });
  });

  it.each([null, 'contact'])('resolves a stale merge candidate to the active client (contact=%s)', async contactId => {
    await ingestCanonicalCall({ tenantId: TENANT, call: inboundCall });
    const record = table('telephony_call_records')[0];
    table('clients').push({ tenant: TENANT, client_id: 'retired', is_inactive: true, merged_into_client_id: 'client-oz' });
    table('contacts').push({ tenant: TENANT, contact_name_id: 'contact', client_id: 'client-oz' });
    await resolveCallMatch({ tenantId: TENANT, callRecordId: record.call_record_id, clientId: 'retired', contactId });
    expect(record.matched_client_id).toBe('client-oz');
    expect(table('interactions')[0].client_id).toBe('client-oz');
  });

  it('T026: resolving to a client alone is enough', async () => {
    await ingestCanonicalCall({ tenantId: TENANT, call: inboundCall });
    const record = table('telephony_call_records')[0];

    const outcome = await resolveCallMatch({
      tenantId: TENANT,
      callRecordId: record.call_record_id,
      clientId: 'client-emerald',
    });

    expect(outcome.status).toBe('resolved');
    expect(table('interactions')[0]).toMatchObject({ client_id: 'client-emerald' });
  });

  it('T026: a second resolve is a no-op rather than a second interaction', async () => {
    await ingestCanonicalCall({ tenantId: TENANT, call: inboundCall });
    const record = table('telephony_call_records')[0];

    await resolveCallMatch({ tenantId: TENANT, callRecordId: record.call_record_id, clientId: 'client-emerald' });
    const second = await resolveCallMatch({
      tenantId: TENANT,
      callRecordId: record.call_record_id,
      clientId: 'client-kansas',
    });

    expect(second.status).toBe('already_resolved');
    expect(table('interactions')).toHaveLength(1);
    expect(table('telephony_call_records')[0].matched_client_id).toBe('client-emerald');
  });

  it('T026: resolving to a contact with no client asks for a client instead', async () => {
    await ingestCanonicalCall({ tenantId: TENANT, call: inboundCall });
    const record = table('telephony_call_records')[0];
    table('contacts').push({ tenant: TENANT, contact_name_id: 'contact-orphan', client_id: null });

    await expect(resolveCallMatch({
      tenantId: TENANT,
      callRecordId: record.call_record_id,
      contactId: 'contact-orphan',
    })).rejects.toThrow(/not associated with a client/);

    expect(table('interactions')).toHaveLength(0);
    expect(table('telephony_call_records')[0].match_status).toBe('unmatched');
  });

  it('T026: an unknown call record is reported, not invented', async () => {
    await expect(resolveCallMatch({ tenantId: TENANT, callRecordId: 'nope', clientId: 'client-oz' }))
      .resolves.toEqual({ status: 'not_found' });
  });

  it('T026: resolving without a contact or a client is refused', async () => {
    await ingestCanonicalCall({ tenantId: TENANT, call: inboundCall });
    const record = table('telephony_call_records')[0];

    await expect(resolveCallMatch({ tenantId: TENANT, callRecordId: record.call_record_id }))
      .rejects.toThrow(/requires a contact or a client/);
  });
});

describe('autoCreateTicketForCall', () => {
  const defaults = { boardId: 'board-1', statusId: 'status-open', priorityId: 'priority-normal' };

  beforeEach(() => {
    for (const name of Object.keys(hoisted.tables)) {
      hoisted.tables[name].length = 0;
    }
    hoisted.interactionCreate.mockClear();
    hoisted.created.mockClear();
    hoisted.createTicketWithRetry.mockClear();
    seedTenantBasics();
  });

  it('rechecks client status after ingestion before opening a ticket', async () => {
    knownContact();
    const result = await ingestCanonicalCall({ tenantId: TENANT, call: inboundCall });
    if (result.status !== 'ingested') throw new Error('Expected call');
    table('clients')[0].is_inactive = true;
    expect(await autoCreateTicketForCall({ tenantId: TENANT, callRecordId: result.callRecordId, defaults }))
      .toMatchObject({ status: 'skipped' });
    expect(hoisted.createTicketWithRetry).not.toHaveBeenCalled();
  });

  it.each(['teams-phone', '3cx', 'yeastar', 'zoom-phone'])('files a deferred %s ticket under a corrected contact, never another client', async provider => {
    knownContact();
    const result = await ingestCanonicalCall({ tenantId: TENANT, call: { ...inboundCall, provider } });
    if (result.status !== 'ingested') throw new Error('Expected call');
    const input = { tenantId: TENANT, callRecordId: result.callRecordId, defaults };
    table('contacts').push({ tenant: TENANT, contact_name_id: 'contact-new', client_id: 'client-oz' });
    const [interaction] = table('interactions');
    interaction.contact_name_id = 'contact-new';
    interaction.client_id = 'client-other';
    expect(await autoCreateTicketForCall(input)).toMatchObject({ reason: 'unmatched' });
    interaction.client_id = 'client-oz';
    expect(await autoCreateTicketForCall(input)).toMatchObject({ status: 'created' });
    const party = { client_id: 'client-oz', contact_id: 'contact-new' };
    expect(hoisted.createTicketWithRetry.mock.calls[0][0]).toMatchObject(party);
    expect(table('telephony_call_records')[0]).toMatchObject({
      matched_client_id: party.client_id, matched_contact_id: party.contact_id, ticket_id: 'ticket-created-1',
    });
  });

  it.each([true, false])('keeps the transcript out of the portal description regardless of arrival order (early=%s)', async early => {
    hoisted.createComment.mockClear();
    knownContact();
    const outcome = await ingestCanonicalCall({ tenantId: TENANT, call: inboundCall });
    if (outcome.status !== 'ingested') throw new Error('Expected call');
    const callRecordId = outcome.callRecordId;
    const input = { tenantId: TENANT, callRecordId, defaults, voicemailArtifactId: 'vm' };
    expect(await autoCreateTicketForCall(input)).toMatchObject({ reason: 'voicemail_disabled' });
    table('telephony_providers').push({ tenant: TENANT, provider: inboundCall.provider, voicemail_create_tickets: true });
    expect(await autoCreateTicketForCall(input)).toMatchObject({ reason: 'no_audio' });
    const artifact = { tenant: TENANT, call_record_id: callRecordId, provider_artifact_id: 'vm' };
    const addTranscript = () => {
      table('telephony_call_artifacts').push({ ...artifact, artifact_type: 'transcript', document_id: 'text' });
      table('document_block_content').push({ tenant: TENANT, document_id: 'text', block_data: [{ content: [{ text: 'Please call.' }] }] });
    };
    if (early) addTranscript();
    table('telephony_call_artifacts').push({ ...artifact, artifact_type: 'voicemail', document_id: 'audio' });
    expect(await autoCreateTicketForCall(input)).toMatchObject({ status: 'created' });
    expect(table('document_associations')[0]).toMatchObject({ entity_type: 'ticket', document_id: 'audio' });
    expect(hoisted.createTicketWithRetry.mock.calls[0][0].description).not.toContain('Please call.');
    table('tickets').push({ tenant: TENANT, ticket_id: 'ticket-created-1', client_id: 'client-oz' });
    if (!early) addTranscript();
    await autoCreateTicketForCall(input);
    expect(table('document_associations')).toHaveLength(2);
    table('document_associations').length = 0;
    await autoCreateTicketForCall(input);
    expect(table('document_associations')).toHaveLength(0);
    expect(hoisted.createComment).toHaveBeenCalledTimes(1);
    expect(hoisted.createComment.mock.calls[0][0]).toMatchObject({ content: expect.not.stringContaining('Please call.'), is_internal: true });
    expect(hoisted.createTicketWithRetry).toHaveBeenCalledTimes(1);
  });

  function seedVoicemail() {
    const record = table('telephony_call_records')[0];
    table('telephony_providers').push({ tenant: TENANT, provider: record.provider, voicemail_create_tickets: true });
    for (const type of ['voicemail', 'transcript']) {
      table('telephony_call_artifacts').push({ tenant: TENANT, call_record_id: record.call_record_id,
        provider_artifact_id: 'vm', artifact_type: type, document_id: type });
    }
    table('document_block_content').push({ tenant: TENANT, document_id: 'transcript',
      block_data: [{ content: [{ text: 'Private voicemail' }] }] });
    return { tenantId: TENANT, callRecordId: record.call_record_id, defaults, voicemailArtifactId: 'vm' };
  }

  it('rejects a stale contact candidate before filing voicemail on a different client', async () => {
    await ingestCanonicalCall({ tenantId: TENANT, call: { ...inboundCall, provider: 'zoom-phone' } });
    const { callRecordId } = seedVoicemail();
    table('telephony_providers')[0].status = 'active';
    table('contacts').push({ tenant: TENANT, contact_name_id: 'moved', client_id: 'client-other' });
    await expect(resolveCallMatch({
      tenantId: TENANT, callRecordId, clientId: 'client-oz', contactId: 'moved',
      getVoicemailTicketDefaults: async () => defaults,
    })).rejects.toThrow('client has changed');
    expect(table('interactions')).toHaveLength(0);
    expect(table('document_associations')).toHaveLength(0);
    expect(hoisted.createTicketWithRetry).not.toHaveBeenCalled();
  });

  it('remembers unlinking a call ticket before the first voicemail arrives', async () => {
    knownContact();
    const call = { ...inboundCall, provider: 'zoom-phone', raw: { callElementId: 'origin' } };
    await ingestCanonicalCall({ tenantId: TENANT, call });
    const [record] = table('telephony_call_records');
    const input = { tenantId: TENANT, callRecordId: record.call_record_id, defaults };
    expect(await autoCreateTicketForCall(input)).toMatchObject({ status: 'created' });
    table('interactions')[0].ticket_id = null;
    await ingestCanonicalCall({ tenantId: TENANT, call: { ...call, raw: { ...call.raw, provisional: true } } });
    expect(record).toMatchObject({ ticket_id: null, ticket_unlinked: true });
    const voicemail = seedVoicemail();
    await ingestCanonicalCall({ tenantId: TENANT, call: { ...call, raw: { callElementId: 'later' } } });
    for (const replay of [voicemail, input, voicemail]) {
      expect(await autoCreateTicketForCall(replay)).toMatchObject({ reason: 'already_ticketed' });
    }
    expect(hoisted.createTicketWithRetry).toHaveBeenCalledOnce();
    expect(table('document_associations').filter(row => row.entity_type === 'ticket')).toHaveLength(0);
  });

  it('does not recreate a filed ticket after unlinking and replaying voicemail', async () => {
    knownContact();
    const call = { ...inboundCall, provider: 'zoom-phone', raw: { provisional: true, mediaArtifactId: 'vm' } };
    await ingestCanonicalCall({ tenantId: TENANT, call });
    const input = seedVoicemail();
    expect(await autoCreateTicketForCall(input)).toMatchObject({ status: 'created' });
    table('interactions')[0].ticket_id = null;
    await ingestCanonicalCall({ tenantId: TENANT, call });
    expect(table('telephony_call_records')[0].ticket_id).toBeNull();
    for (const voicemailArtifactId of ['vm', undefined]) {
      expect(await autoCreateTicketForCall({ ...input, voicemailArtifactId })).toMatchObject({ reason: 'already_ticketed' });
    }
    expect(hoisted.createTicketWithRetry).toHaveBeenCalledOnce();
    expect(table('interactions')[0].ticket_id).toBeNull();
    expect(table('telephony_call_artifacts').map(row => row.filed_ticket_ids))
      .toEqual([['ticket-created-1'], ['ticket-created-1']]);
  });

  it('schedules filing on assignment when the default priority is missing', async () => {
    await ingestCanonicalCall({ tenantId: TENANT, call: { ...inboundCall, provider: 'zoom-phone' } });
    const input = seedVoicemail();
    table('telephony_providers')[0].status = 'active';
    expect(await resolveCallMatch({
      tenantId: TENANT, callRecordId: input.callRecordId, clientId: 'chosen',
      getVoicemailTicketDefaults: async () => ({ ...defaults, priorityId: null }),
    })).toMatchObject({ status: 'resolved' });
    expect(hoisted.createTicketWithRetry).not.toHaveBeenCalled();
    expect(table('telephony_call_records')[0].voicemail_ticket_due_at).toBeInstanceOf(Date);
    expect(await autoCreateTicketForCall(input)).toMatchObject({ status: 'created' });
    expect(hoisted.createTicketWithRetry.mock.calls[0][0].client_id).toBe('chosen');
  });

  it('tracks filing separately for each voicemail and destination ticket', async () => {
    knownContact();
    hoisted.createComment.mockClear();
    await ingestCanonicalCall({ tenantId: TENANT, call: inboundCall });
    const input = seedVoicemail();
    const media = table('telephony_call_artifacts');
    media.push(...media.map(row => ({ ...row, provider_artifact_id: 'second', document_id: row.document_id + '-2' })));
    table('document_block_content').push({ tenant: TENANT, document_id: 'transcript-2',
      block_data: [{ content: [{ text: 'Another message' }] }] });
    table('document_associations').push({ tenant: TENANT, document_id: 'transcript', entity_type: 'ticket', entity_id: 'one' });
    for (const ticket_id of ['one', 'two']) table('tickets').push({ tenant: TENANT, ticket_id, client_id: 'client-oz' });
    for (const ticket_id of ['one', 'two', 'one']) {
      table('interactions')[0].ticket_id = table('telephony_call_records')[0].ticket_id = ticket_id;
      for (const voicemailArtifactId of ['vm', 'second']) await autoCreateTicketForCall({ ...input, voicemailArtifactId });
      table('document_associations').length = 0;
    }
    expect(hoisted.createComment.mock.calls.map(([comment]) => [comment.ticket_id, comment.metadata.provider_artifact_id])).toEqual([
      ['one', 'vm'], ['one', 'second'], ['two', 'vm'], ['two', 'second'],
    ]);
  });

  it.each(['leg-a', undefined])('defers numberless media until its origin is proven (leg=%s)', async callElementId => {
    knownContact();
    table('client_locations').push({ tenant: TENANT, client_id: 'client-other', phone: '+15557654321' });
    const call = { ...inboundCall, provider: 'zoom-phone' };
    const raw = { provisional: true, callElementId, mediaArtifactId: 'vm' };
    await ingestCanonicalCall({ tenantId: TENANT, call: { ...call, raw, callerNumber: undefined } });
    const input = seedVoicemail();
    for (const provisional of [false, true]) {
      expect(await ingestCanonicalCall({ tenantId: TENANT, call: {
        ...call, raw: { callElementId: 'leg-b', provisional, mediaArtifactId: 'another' },
        callerNumber: { raw: '+15557654321' },
      } })).toMatchObject({ reason: 'conflicting_media' });
    }
    expect(await autoCreateTicketForCall(input)).toMatchObject({ reason: 'unmatched' });
    expect(table('interactions')).toHaveLength(0);
    expect(table('document_associations')).toHaveLength(0);
    const origin = await ingestCanonicalCall({ tenantId: TENANT, call: {
      ...call, raw: callElementId ? { callElementId } : raw,
    } });
    expect(origin).toMatchObject({ matchStatus: 'matched' });
    expect(await autoCreateTicketForCall(input)).toMatchObject({ status: 'created' });
    expect(hoisted.createTicketWithRetry.mock.calls[0][0]).toMatchObject({
      client_id: 'client-oz', description: expect.not.stringContaining('Private voicemail'),
    });
  });

  it('remembers a leg supplied only by the second half of a numberless voicemail', async () => {
    knownContact();
    const call = { ...inboundCall, provider: 'zoom-phone' };
    const media = { ...call, callerNumber: undefined, raw: { provisional: true, mediaArtifactId: 'vm' } };
    await ingestCanonicalCall({ tenantId: TENANT, call: media });
    const input = seedVoicemail();
    await ingestCanonicalCall({ tenantId: TENANT, call: { ...media, raw: { ...media.raw, callElementId: 'a' } } });
    expect(await ingestCanonicalCall({ tenantId: TENANT, call: { ...call, raw: { callElementId: 'b' } } }))
      .toMatchObject({ reason: 'conflicting_media' });
    expect(await ingestCanonicalCall({ tenantId: TENANT, call: { ...call, raw: { callElementId: 'a' } } }))
      .toMatchObject({ matchStatus: 'matched' });
    expect(await autoCreateTicketForCall(input)).toMatchObject({ status: 'created' });
  });

  it('rejects late media and filing when the same contact has moved to a different client', async () => {
    knownContact();
    const call = { ...inboundCall, provider: 'zoom-phone', raw: { callElementId: 'leg' } };
    await ingestCanonicalCall({ tenantId: TENANT, call });
    const input = seedVoicemail();
    table('contacts')[0].client_id = 'client-other';
    expect(await ingestCanonicalCall({ tenantId: TENANT, call: {
      ...call, callerNumber: undefined, raw: { ...call.raw, provisional: true, mediaArtifactId: 'vm' },
    } })).toMatchObject({ reason: 'conflicting_media' });
    expect(await autoCreateTicketForCall(input)).toMatchObject({ reason: 'unmatched' });
    expect(hoisted.createTicketWithRetry).not.toHaveBeenCalled();
    expect(table('document_associations')).toHaveLength(0);
  });

  it('does not redirect a transcript via an edited contact from another client', async () => {
    knownContact();
    const call = { ...inboundCall, provider: 'zoom-phone' };
    await ingestCanonicalCall({ tenantId: TENANT, call });
    const input = seedVoicemail();
    table('contacts').push({ tenant: TENANT, client_id: 'client-other', contact_name_id: 'other' });
    table('interactions')[0].contact_name_id = 'other';
    expect(await ingestCanonicalCall({ tenantId: TENANT, call })).toMatchObject({ reason: 'conflicting_media' });
    expect(await autoCreateTicketForCall(input)).toMatchObject({ reason: 'unmatched' });
    expect(table('document_associations')).toHaveLength(0);
  });

  it('keeps a ticketed caller’s leg when a transfer completes before numberless voicemail', async () => {
    knownContact();
    const call = { ...inboundCall, provider: 'zoom-phone', raw: { callElementId: 'origin' } };
    await ingestCanonicalCall({ tenantId: TENANT, call });
    const [record] = table('telephony_call_records');
    await autoCreateTicketForCall({ tenantId: TENANT, callRecordId: record.call_record_id, defaults });
    table('client_locations').push({ tenant: TENANT, client_id: 'client-other', phone: '+15557654321' });
    await ingestCanonicalCall({ tenantId: TENANT, call: {
      ...call, callerNumber: { raw: '+15557654321' }, raw: { callElementId: 'transfer' },
    } });
    expect(JSON.parse(record.raw).callElementId).toBe('origin');
    expect(record).toMatchObject({ ticket_id: 'ticket-created-1', matched_client_id: 'client-oz' });
    expect(await ingestCanonicalCall({ tenantId: TENANT, call: {
      ...call, callerNumber: undefined, raw: { provisional: true, callElementId: 'transfer' },
    } })).toEqual({ status: 'skipped', reason: 'conflicting_media' });
  });

  it.each([true, false])('accepts earlier-leg recordings for the same caller (ordered=%s)', async ordered => {
    knownContact();
    const call = { ...inboundCall, provider: 'zoom-phone' };
    const first = { ...call, raw: { callElementId: 'first' }, endedAt: '2026-08-22T15:00:30Z' };
    const last = { ...call, raw: { callElementId: 'last' } };
    for (const leg of ordered ? [first, last] : [last, first]) {
      await ingestCanonicalCall({ tenantId: TENANT, call: leg });
    }
    const raw = { provisional: true, callElementId: 'first', mediaArtifactId: 'recording' };
    for (const callerNumber of [call.callerNumber, undefined]) {
      expect(await ingestCanonicalCall({ tenantId: TENANT, call: { ...call, callerNumber, raw } }))
        .toMatchObject({ status: 'ingested', created: false });
    }
    expect(JSON.parse(table('telephony_call_records')[0].raw).callElementId).toBe('last');
    expect(await ingestCanonicalCall({ tenantId: TENANT, call: {
      ...call, raw, callerNumber: { raw: '+15557654321' },
    } })).toMatchObject({ reason: 'conflicting_media' });
  });

  it.each(['notes', 'title', 'attachment'])('keeps a technician’s %s with the original caller on transfer', async edit => {
    knownContact();
    table('client_locations').push({ tenant: TENANT, client_id: 'client-other', phone: '+15557654321' });
    const call = { ...inboundCall, provider: 'zoom-phone', raw: { callElementId: 'original' } };
    await ingestCanonicalCall({ tenantId: TENANT, call });
    const [interaction] = table('interactions');
    if (edit === 'attachment') {
      table('document_associations').push({ tenant: TENANT, entity_type: 'interaction', entity_id: interaction.interaction_id });
    } else {
      interaction[edit] = 'Confidential account information';
    }
    const before = { ...interaction };
    await ingestCanonicalCall({ tenantId: TENANT, call: {
      ...call, callerNumber: { raw: '+15557654321' }, raw: { callElementId: 'transfer' },
    } });
    expect(table('interactions')).toEqual([before]);
    expect(table('telephony_call_records')).toMatchObject([{
      matched_client_id: 'client-oz', matched_contact_id: 'contact-dorothy', caller_number_e164: '+15551234567',
    }]);
  });

  it.each(['client-oz', 'client-other'])('checks the current ticket client on a settled claim (%s)', async client_id => {
    knownContact();
    const call = { ...inboundCall, provider: 'zoom-phone' };
    table('tickets').push({ tenant: TENANT, ticket_id: 'claimed', client_id });
    table('telephony_call_ticket_claims').push({
      tenant: TENANT, provider: call.provider, provider_call_id: call.providerCallId, status: 'linked',
      ticket_id: 'claimed', client_id: 'client-oz', contact_id: 'contact-dorothy',
    });
    await ingestCanonicalCall({ tenantId: TENANT, call });
    const [record] = table('telephony_call_records');
    const ticket = client_id === 'client-oz' ? 'claimed' : null;
    expect(record).toMatchObject({ ticket_id: ticket, matched_client_id: 'client-oz' });
    await autoCreateTicketForCall({ tenantId: TENANT, callRecordId: record.call_record_id, defaults });
    expect(record.ticket_id).toBe(ticket);
    expect(table('interactions')[0].ticket_id).toBe(ticket);
    expect(hoisted.createTicketWithRetry).not.toHaveBeenCalled();
  });

  it.each(['missing', 'foreign'])('rejects a %s interaction ticket on replay', async ticket_id => {
    knownContact();
    const call = { ...inboundCall, provider: 'zoom-phone', raw: { callElementId: 'original' } };
    await ingestCanonicalCall({ tenantId: TENANT, call });
    table('tickets').push({ tenant: TENANT, ticket_id: 'foreign', client_id: 'client-other' });
    table('interactions')[0].ticket_id = ticket_id;
    expect(await ingestCanonicalCall({ tenantId: TENANT, call })).toMatchObject({ status: 'skipped' });
    expect(table('telephony_call_records')).toMatchObject([{
      ticket_id: null, match_status: 'matched', matched_client_id: 'client-oz',
    }]);
  });

  it('forgets prior leg evidence after a client transfer', async () => {
    knownContact();
    table('client_locations').push({ tenant: TENANT, client_id: 'client-other', phone: '+15557654321' });
    const call = { ...inboundCall, provider: 'zoom-phone' };
    for (const callElementId of ['one', 'two', 'three']) {
      const callerNumber = callElementId === 'three' ? { raw: '+15557654321' } : call.callerNumber;
      await ingestCanonicalCall({ tenantId: TENANT, call: { ...call, callerNumber, raw: { callElementId } } });
    }
    expect(table('telephony_call_records')[0].matched_client_id).toBe('client-other');
    expect(await ingestCanonicalCall({ tenantId: TENANT, call: { ...call, callerNumber: undefined,
      raw: { provisional: true, callElementId: 'one', mediaArtifactId: 'recording' },
    } })).toMatchObject({ reason: 'conflicting_media' });
  });

  it('updates same-caller history after voicemail without changing the media leg', async () => {
    knownContact();
    const call = { ...inboundCall, provider: 'zoom-phone', durationSeconds: 8,
      endedAt: '2026-08-22T15:00:08Z', raw: { callElementId: 'origin' } };
    await ingestCanonicalCall({ tenantId: TENANT, call });
    seedVoicemail();
    const later = { ...call, durationSeconds: 80, endedAt: '2026-08-22T15:01:20Z', raw: { callElementId: 'later' } };
    expect(await ingestCanonicalCall({ tenantId: TENANT, call: later })).toMatchObject({ status: 'ingested' });
    await ingestCanonicalCall({ tenantId: TENANT, call });
    const media = (callElementId: string) => ingestCanonicalCall({ tenantId: TENANT, call: {
      ...call, callerNumber: undefined, raw: { provisional: true, callElementId },
    } });
    expect(await media('origin')).toMatchObject({ status: 'ingested' });
    expect(await media('later')).toMatchObject({ reason: 'conflicting_media' });
    expect(table('telephony_call_records')).toMatchObject([{ duration_seconds: 80 }]);
    expect(new Date(table('interactions')[0].end_time).getTime()).toBe(Date.parse(later.endedAt));
  });

  it('rejects numberless media without proof of the matched leg', async () => {
    knownContact();
    const call = { ...inboundCall, provider: 'zoom-phone', raw: { callElementId: 'leg-b' } };
    await ingestCanonicalCall({ tenantId: TENANT, call });
    for (const callElementId of ['leg-a', undefined]) {
      expect(await ingestCanonicalCall({ tenantId: TENANT, call: {
        ...call, callerNumber: undefined, raw: { provisional: true, callElementId },
      } })).toMatchObject({ reason: 'conflicting_media' });
    }
  });

  it.each([true, false])('links media and applies voicemail policy on manual assignment (enabled=%s)', async enabled => {
    const call = { ...inboundCall, provider: 'zoom-phone', raw: { provisional: true } };
    await ingestCanonicalCall({ tenantId: TENANT, call });
    const input = seedVoicemail();
    Object.assign(table('telephony_providers')[0], { status: 'active', voicemail_create_tickets: enabled });
    const getVoicemailTicketDefaults = vi.fn(async () => defaults);
    const assignment = { tenantId: TENANT, callRecordId: input.callRecordId, clientId: 'chosen', getVoicemailTicketDefaults };
    await resolveCallMatch(assignment);
    await resolveCallMatch(assignment);
    const [interaction] = table('interactions');
    const associations = table('document_associations');
    expect(associations.filter(row => row.entity_type === 'interaction')).toMatchObject([
      { document_id: 'voicemail', entity_id: interaction.interaction_id },
      { document_id: 'transcript', entity_id: interaction.interaction_id },
    ]);
    expect(associations.filter(row => row.entity_type === 'client')).toMatchObject([
      { document_id: 'transcript', entity_id: 'chosen' },
    ]);
    expect(getVoicemailTicketDefaults).toHaveBeenCalledTimes(enabled ? 1 : 0);
    expect(hoisted.createTicketWithRetry).toHaveBeenCalledTimes(enabled ? 1 : 0);
    if (enabled) {
      expect(hoisted.createTicketWithRetry.mock.calls[0][0]).toMatchObject({
        client_id: 'chosen', description: expect.not.stringContaining('Private voicemail'),
      });
      expect(interaction.ticket_id).toBe('ticket-created-1');
      table('tickets').push({ tenant: TENANT, ticket_id: interaction.ticket_id, client_id: 'chosen' });
    }
    await ingestCanonicalCall({ tenantId: TENANT, call });
    await autoCreateTicketForCall(input);
    expect(associations.filter(row => row.entity_type === 'ticket')).toHaveLength(enabled ? 2 : 0);
    expect(hoisted.createTicketWithRetry).toHaveBeenCalledTimes(enabled ? 1 : 0);
  });

  it('fills a missing caller from voicemail without replacing the completed leg', async () => {
    knownContact();
    const call = { ...inboundCall, provider: 'zoom-phone', raw: { callElementId: 'final' } };
    await ingestCanonicalCall({ tenantId: TENANT, call: { ...call, callerNumber: undefined } });
    const media = { ...call, raw: { provisional: true }, direction: 'missed' as const,
      startedAt: '2026-08-22T14:59:00Z', durationSeconds: 4 };
    await ingestCanonicalCall({ tenantId: TENANT, call: media });
    const input = seedVoicemail();
    await ingestCanonicalCall({ tenantId: TENANT, call: media });
    expect(table('telephony_call_records')).toMatchObject([{ matched_client_id: 'client-oz',
      duration_seconds: 210, direction: 'inbound', caller_number_e164: '+15551234567', raw: JSON.stringify(call.raw) }]);
    expect(table('interactions')).toMatchObject([{ client_id: 'client-oz', notes: expect.stringContaining('3m 30s') }]);
    expect(await autoCreateTicketForCall(input)).toMatchObject({ status: 'created' });
  });

  it.each(['client', 'ticket'])('respects a changed interaction %s on late voicemail and during ticket creation', async edit => {
    knownContact();
    hoisted.createComment.mockClear();
    const call = { ...inboundCall, provider: 'zoom-phone' };
    await ingestCanonicalCall({ tenantId: TENANT, call });
    const input = seedVoicemail();
    const interaction = table('interactions')[0];
    if (edit === 'ticket') {
      interaction.ticket_id = 'manual';
      table('tickets').push({ tenant: TENANT, ticket_id: 'manual', client_id: 'client-oz' });
    } else {
      Object.assign(interaction, { client_id: 'client-other', contact_name_id: null });
      table('document_associations').push({ tenant: TENANT, document_id: 'transcript',
        entity_type: 'client', entity_id: 'client-oz' });
    }
    // The edit can race the ticket job even after the last event was ingested.
    expect(await autoCreateTicketForCall(input)).toMatchObject({ status: 'skipped' });
    expect(hoisted.createTicketWithRetry).not.toHaveBeenCalled();
    await ingestCanonicalCall({ tenantId: TENANT, call: { ...call, durationSeconds: 4, raw: { provisional: true } } });
    await autoCreateTicketForCall(input);
    expect(table('telephony_call_records')[0]).toMatchObject({ matched_client_id: 'client-oz', duration_seconds: 210 });
    if (edit === 'ticket') {
      expect(table('telephony_call_records')[0]).toMatchObject({ match_status: 'resolved', ticket_id: 'manual' });
      expect(interaction.ticket_id).toBe('manual');
      expect(hoisted.createTicketWithRetry).not.toHaveBeenCalled();
      expect(hoisted.createComment).toHaveBeenCalledWith(expect.objectContaining({
        ticket_id: 'manual', content: expect.not.stringContaining('Private voicemail'), is_internal: true,
      }), TENANT, expect.anything());
    } else {
      expect(await ingestCanonicalCall({ tenantId: TENANT, call })).toMatchObject({ reason: 'conflicting_media' });
      expect(await autoCreateTicketForCall(input)).toMatchObject({ reason: 'unmatched' });
      expect(hoisted.createTicketWithRetry).not.toHaveBeenCalled();
      expect(hoisted.createComment).not.toHaveBeenCalled();
      expect(table('document_associations')).toMatchObject([{ entity_type: 'client', entity_id: 'client-oz' }]);
    }
  });

  it('never attaches late voicemail to a ticket moved to a different client', async () => {
    hoisted.createComment.mockClear();
    knownContact();
    await ingestCanonicalCall({ tenantId: TENANT, call: inboundCall });
    const record = table('telephony_call_records')[0];
    record.ticket_id = 'moved';
    table('interactions')[0].ticket_id = 'moved';
    table('tickets').push({ tenant: TENANT, ticket_id: 'moved', client_id: 'client-other' });
    table('telephony_providers').push({ tenant: TENANT, provider: record.provider, voicemail_create_tickets: true });
    for (const type of ['voicemail', 'transcript']) {
      table('telephony_call_artifacts').push({ tenant: TENANT, call_record_id: record.call_record_id,
        provider_artifact_id: 'vm', artifact_type: type, document_id: type });
    }
    await autoCreateTicketForCall({ tenantId: TENANT, callRecordId: record.call_record_id, defaults, voicemailArtifactId: 'vm' });
    expect(table('document_associations')).toHaveLength(0);
    expect(hoisted.createComment).not.toHaveBeenCalled();
    expect(hoisted.createTicketWithRetry).not.toHaveBeenCalled();
  });

  it('uses the tenant language for Zoom interactions and voicemail tickets', async () => {
    knownContact();
    table('tenant_settings').push({ tenant: TENANT, settings: { defaultLocale: 'de' } });
    const call = { ...inboundCall, provider: 'zoom-phone', direction: 'missed' as const };
    const result = await ingestCanonicalCall({ tenantId: TENANT, call });
    if (result.status !== 'ingested') throw new Error('Expected a call');
    expect(table('interactions')[0].title).toContain('Verpasster Anruf von');
    expect(table('interactions')[0].notes).toContain('Dauer: 3 Min. 30 Sek.');
    table('telephony_providers').push({ tenant: TENANT, provider: call.provider, voicemail_create_tickets: true });
    table('telephony_call_artifacts').push({ tenant: TENANT, call_record_id: result.callRecordId,
      artifact_type: 'voicemail', provider_artifact_id: 'vm', document_id: 'audio' });
    await autoCreateTicketForCall({ tenantId: TENANT, callRecordId: result.callRecordId, defaults, voicemailArtifactId: 'vm' });
    expect(hoisted.createTicketWithRetry.mock.calls[0][0].title).toContain('Sprachnachricht von');
  });

  it('T043: a matched call yields a ticket carrying the call attribution', async () => {
    knownContact();
    const outcome = await ingestCanonicalCall({ tenantId: TENANT, call: inboundCall });

    const result = await autoCreateTicketForCall({
      tenantId: TENANT,
      callRecordId: (outcome as any).callRecordId,
      defaults,
    });

    expect(result).toMatchObject({ status: 'created', ticketId: 'ticket-created-1' });
    expect(hoisted.createTicketWithRetry.mock.calls[0][0]).toMatchObject({
      title: 'Inbound call from +1 (555) 123-4567',
      client_id: 'client-oz',
      contact_id: 'contact-dorothy',
      board_id: 'board-1',
      status_id: 'status-open',
      priority_id: 'priority-normal',
      source: 'telephony',
    });
    expect(table('telephony_call_records')[0].ticket_id).toBe('ticket-created-1');
    expect(table('interactions')[0].ticket_id).toBe('ticket-created-1');
  });

  it('T043: an unmatched call never auto-creates a ticket', async () => {
    const outcome = await ingestCanonicalCall({ tenantId: TENANT, call: inboundCall });

    const result = await autoCreateTicketForCall({
      tenantId: TENANT,
      callRecordId: (outcome as any).callRecordId,
      defaults,
    });

    expect(result).toEqual({ status: 'skipped', reason: 'unmatched' });
    expect(hoisted.createTicketWithRetry).not.toHaveBeenCalled();
  });

  it('T043: a call that already has a ticket is left alone', async () => {
    knownContact();
    const outcome = await ingestCanonicalCall({ tenantId: TENANT, call: inboundCall });
    table('telephony_call_records')[0].ticket_id = 'ticket-existing';

    const result = await autoCreateTicketForCall({
      tenantId: TENANT,
      callRecordId: (outcome as any).callRecordId,
      defaults,
    });

    expect(result).toEqual({ status: 'skipped', reason: 'already_ticketed' });
    expect(hoisted.createTicketWithRetry).not.toHaveBeenCalled();
  });

  it('T043: missing board/status/priority defaults stop the ticket, not the call', async () => {
    knownContact();
    const outcome = await ingestCanonicalCall({ tenantId: TENANT, call: inboundCall });

    const result = await autoCreateTicketForCall({
      tenantId: TENANT,
      callRecordId: (outcome as any).callRecordId,
      defaults: { ...defaults, priorityId: null },
    });

    expect(result).toEqual({ status: 'skipped', reason: 'no_defaults' });
    expect(hoisted.createTicketWithRetry).not.toHaveBeenCalled();
  });
});

describe('callDurationMinutes', () => {
  it('keeps the minute floor for a short answered call', async () => {
    const { callDurationMinutes } = await import('./ingestCanonicalCall');
    expect(callDurationMinutes('inbound', 20)).toBe(1);
    expect(callDurationMinutes('inbound', 95)).toBe(2);
    expect(callDurationMinutes('outbound', 1)).toBe(1);
  });

  it('records nothing for a missed or zero-length call', async () => {
    const { callDurationMinutes } = await import('./ingestCanonicalCall');
    // A 1-minute journal entry for a call nobody took reads as a conversation
    // that happened, and looks billable.
    expect(callDurationMinutes('missed', 42)).toBeUndefined();
    expect(callDurationMinutes('inbound', 0)).toBeUndefined();
    expect(callDurationMinutes('inbound', null)).toBeUndefined();
    expect(callDurationMinutes('inbound', undefined)).toBeUndefined();
  });
});
