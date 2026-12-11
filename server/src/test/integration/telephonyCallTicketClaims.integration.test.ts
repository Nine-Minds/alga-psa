/**
 * Auto-ticket suppression, both orders, against a real database
 * (#alga-2026-0003510).
 *
 * The question is always the same: a call must end with exactly one ticket,
 * whether the technician started it from the card before the hangup, after it,
 * or was still typing when the hangup landed — and a suppressed automatic
 * ticket must never simply vanish.
 *
 * Only the ticket *factory* is stubbed (creating a real ticket needs a board,
 * status, priority and contact that have nothing to do with this race). Every
 * claim, call record and the compare-and-set interlock between them is the
 * real table on the real connection.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createCloseRulesFixture, insertTicket, type CloseRulesFixture } from './helpers/closeRulesFixture';

const dbRef = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '' }));
// The ticket factory is the only stub: it inserts a real ticket row (every
// foreign key the interaction and the ledger need) without dragging the whole
// create path into a test about one race.
const createdTickets = vi.hoisted(() => ({ count: 0, make: async (): Promise<string> => '' }));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: dbRef.knex, tenant: dbRef.tenant })),
  getConnection: vi.fn(async () => dbRef.knex),
}));

vi.mock('@alga-psa/shared/models/ticketModel', () => ({
  TicketModel: {
    createTicketWithRetry: vi.fn(async () => {
      createdTickets.count += 1;
      return { ticket_id: await createdTickets.make(), ticket_number: `T-${createdTickets.count}` };
    }),
  },
}));

import { tenantDb } from '@alga-psa/db';
import {
  attachClaimTicketToCall,
  autoCreateTicketForCall,
  cancelCallTicketClaim,
  ingestCanonicalCall,
  listCallsOwedAnAutoTicket,
  matchCallTicketClaim,
  openCallTicketClaim,
  settleCallTicketClaim,
} from '@alga-psa/telephony';

const HOOK_TIMEOUT = 240_000;
const PROVIDER = 'yeastar';
const CALLER = '+15550100123';

let db: Knex;
let tenant: string;
let userId: string;
let fixture: CloseRulesFixture;
let DEFAULTS: { boardId: string; statusId: string; priorityId: string };

/** A real ticket, so the interaction's ticket_id has something to point at. */
async function makeTicket(): Promise<string> {
  return insertTicket(db, fixture);
}

function scoped() {
  return tenantDb(db, tenant);
}

async function callRecord(callRecordId: string) {
  return scoped().table('telephony_call_records').where({ call_record_id: callRecordId }).first();
}

function canonical(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    provider: PROVIDER,
    providerCallId: `call-${randomUUID()}`,
    direction: 'inbound' as const,
    callerNumber: { raw: CALLER, e164: CALLER },
    calleeNumber: { raw: '+15550100999', e164: '+15550100999' },
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    durationSeconds: 95,
    ...overrides,
  };
}

async function ingest(call: ReturnType<typeof canonical>) {
  const outcome = await ingestCanonicalCall({ tenantId: tenant, call: call as any, knex: db });
  if (outcome.status !== 'ingested') throw new Error(`ingest refused: ${outcome.reason}`);
  return outcome;
}

beforeAll(async () => {
  db = await createTestDbConnection();
  dbRef.knex = db;

  const tenantRow = await db('tenants').first('tenant');
  if (!tenantRow) throw new Error('The test database has no tenant to run against');
  tenant = tenantRow.tenant;
  dbRef.tenant = tenant;

  const user = await scoped().table('users').first('user_id');
  if (!user) throw new Error('The test database has no user to own a claim');
  userId = user.user_id;

  fixture = await createCloseRulesFixture(db, tenant, userId);
  DEFAULTS = { boardId: fixture.boardId, statusId: fixture.openStatusId, priorityId: fixture.priorityId };
  createdTickets.make = makeTicket;

  // The caller is a real contact, so a call with no claim still matches by
  // number and the automatic ticket is genuinely on the table.
  await scoped().table('contact_phone_numbers').insert({
    tenant,
    contact_name_id: fixture.contactId,
    phone_number: CALLER,
    canonical_type: 'work',
    is_default: true,
  } as any);
}, HOOK_TIMEOUT);

afterAll(async () => {
  await db?.destroy();
});

beforeEach(async () => {
  createdTickets.count = 0;
  await scoped().table('telephony_call_ticket_claims').del();
  await scoped().table('telephony_call_records').where({ provider: PROVIDER }).del();
});

describe('a ticket made from the card before the hangup', () => {
  it('is the call\'s only ticket: the ledger row is stamped with it and the tail stands down', async () => {
    const call = canonical();
    const claim = await openCallTicketClaim({
      tenantId: tenant,
      provider: PROVIDER,
      providerCallId: call.providerCallId,
      phoneNumberE164: CALLER,
      userId,
      clientId: fixture.clientId,
      contactId: fixture.contactId,
      knex: db,
    });
    const ticketId = await makeTicket();
    await settleCallTicketClaim({ tenantId: tenant, claimId: claim.claim_id, ticketId, knex: db });

    const outcome = await ingest(call);
    expect((await callRecord(outcome.callRecordId)).ticket_id).toBe(ticketId);

    const tail = await autoCreateTicketForCall({
      tenantId: tenant,
      callRecordId: outcome.callRecordId,
      defaults: DEFAULTS,
      knex: db,
    });
    expect(tail).toEqual({ status: 'skipped', reason: 'already_ticketed' });
    expect(createdTickets.count).toBe(0);
  });
});

describe('a hangup that lands while the technician is still filling the form', () => {
  it('defers the automatic ticket instead of creating a second one', async () => {
    const call = canonical();
    const claim = await openCallTicketClaim({
      tenantId: tenant,
      provider: PROVIDER,
      providerCallId: call.providerCallId,
      phoneNumberE164: CALLER,
      userId,
      clientId: fixture.clientId,
      contactId: fixture.contactId,
      knex: db,
    });

    const outcome = await ingest(call);
    const record = await callRecord(outcome.callRecordId);
    expect(record.ticket_id).toBeNull();
    expect(record.auto_ticket_state).toBe('deferred');

    const tail = await autoCreateTicketForCall({
      tenantId: tenant,
      callRecordId: outcome.callRecordId,
      defaults: DEFAULTS,
      knex: db,
    });
    expect(tail).toEqual({ status: 'skipped', reason: 'claimed' });
    expect(createdTickets.count).toBe(0);

    // The technician finishes: their ticket becomes the call's ticket.
    const ticketId = await makeTicket();
    await settleCallTicketClaim({ tenantId: tenant, claimId: claim.claim_id, ticketId, knex: db });
    const attached = await attachClaimTicketToCall({
      tenantId: tenant,
      callRecordId: outcome.callRecordId,
      ticketId,
      knex: db,
    });
    expect(attached).toEqual({ ticketId, wonRace: true });
    expect((await callRecord(outcome.callRecordId)).ticket_id).toBe(ticketId);
  });

  it('still owes the call a ticket when the technician cancels', async () => {
    const call = canonical();
    const claim = await openCallTicketClaim({
      tenantId: tenant,
      provider: PROVIDER,
      providerCallId: call.providerCallId,
      phoneNumberE164: CALLER,
      userId,
      clientId: fixture.clientId,
      contactId: fixture.contactId,
      knex: db,
    });
    const outcome = await ingest(call);
    await autoCreateTicketForCall({
      tenantId: tenant,
      callRecordId: outcome.callRecordId,
      defaults: DEFAULTS,
      knex: db,
    });
    expect(await listCallsOwedAnAutoTicket({ tenantId: tenant, knex: db })).toEqual([]);

    await cancelCallTicketClaim({ tenantId: tenant, claimId: claim.claim_id, knex: db });
    const owed = await listCallsOwedAnAutoTicket({ tenantId: tenant, knex: db });
    expect(owed.map((row) => row.callRecordId)).toEqual([outcome.callRecordId]);

    const retried = await autoCreateTicketForCall({
      tenantId: tenant,
      callRecordId: outcome.callRecordId,
      defaults: DEFAULTS,
      knex: db,
    });
    expect(retried.status).toBe('created');
    expect(createdTickets.count).toBe(1);
    expect(await listCallsOwedAnAutoTicket({ tenantId: tenant, knex: db })).toEqual([]);
  });
});

describe('a ticket made from the wrap-up card, after the automatic one already won', () => {
  it('keeps the automatic ticket and tells the form to use it', async () => {
    const call = canonical();
    const outcome = await ingest(call);
    const tail = await autoCreateTicketForCall({
      tenantId: tenant,
      callRecordId: outcome.callRecordId,
      defaults: DEFAULTS,
      knex: db,
    });
    expect(tail.status).toBe('created');
    const autoTicketId = (tail as { ticketId: string }).ticketId;

    const attached = await attachClaimTicketToCall({
      tenantId: tenant,
      callRecordId: outcome.callRecordId,
      ticketId: await makeTicket(),
      knex: db,
    });
    expect(attached).toEqual({ ticketId: autoTicketId, wonRace: false });
    expect((await callRecord(outcome.callRecordId)).ticket_id).toBe(autoTicketId);
    expect(createdTickets.count).toBe(1);
  });
});

describe('a re-delivered hangup', () => {
  it('updates the ledger row and never mints a second ticket', async () => {
    const call = canonical();
    const first = await ingest(call);
    const tail = await autoCreateTicketForCall({
      tenantId: tenant,
      callRecordId: first.callRecordId,
      defaults: DEFAULTS,
      knex: db,
    });
    expect(tail.status).toBe('created');

    const second = await ingest(call);
    expect(second.created).toBe(false);
    expect(second.callRecordId).toBe(first.callRecordId);

    const again = await autoCreateTicketForCall({
      tenantId: tenant,
      callRecordId: second.callRecordId,
      defaults: DEFAULTS,
      knex: db,
    });
    expect(again).toEqual({ status: 'skipped', reason: 'already_ticketed' });
    expect(createdTickets.count).toBe(1);
  });
});

describe('two calls from the same number ten minutes apart', () => {
  it('a claim made by hand for the first never swallows the second', async () => {
    const firstStart = new Date('2026-12-11T09:00:00.000Z');
    const secondStart = new Date('2026-12-11T09:10:00.000Z');

    // 3CX hashes its ReportCall id, so this claim has no provider call id and
    // must be matched on number + ring time alone.
    const claim = await openCallTicketClaim({
      tenantId: tenant,
      provider: PROVIDER,
      phoneNumberE164: CALLER,
      userId,
      clientId: fixture.clientId,
      contactId: fixture.contactId,
      ringAt: firstStart.toISOString(),
      knex: db,
    });
    const handMadeTicket = await makeTicket();
    await settleCallTicketClaim({ tenantId: tenant, claimId: claim.claim_id, ticketId: handMadeTicket, knex: db });

    const first = await ingest(canonical({ startedAt: firstStart.toISOString(), endedAt: firstStart.toISOString() }));
    const second = await ingest(canonical({ startedAt: secondStart.toISOString(), endedAt: secondStart.toISOString() }));

    expect((await callRecord(first.callRecordId)).ticket_id).toBe(handMadeTicket);
    expect((await callRecord(second.callRecordId)).ticket_id).toBeNull();

    const firstTail = await autoCreateTicketForCall({
      tenantId: tenant,
      callRecordId: first.callRecordId,
      defaults: DEFAULTS,
      knex: db,
    });
    const secondTail = await autoCreateTicketForCall({
      tenantId: tenant,
      callRecordId: second.callRecordId,
      defaults: DEFAULTS,
      knex: db,
    });

    expect(firstTail).toEqual({ status: 'skipped', reason: 'already_ticketed' });
    expect(secondTail.status).toBe('created');
    // Exactly one ticket each: the first by hand, the second automatically.
    expect(createdTickets.count).toBe(1);
  });

  it('a claim is consumed once, even by a call two minutes later', async () => {
    const firstStart = new Date('2026-12-11T11:00:00.000Z');
    const secondStart = new Date('2026-12-11T11:02:00.000Z');

    const claim = await openCallTicketClaim({
      tenantId: tenant,
      provider: PROVIDER,
      phoneNumberE164: CALLER,
      userId,
      clientId: fixture.clientId,
      ringAt: firstStart.toISOString(),
      knex: db,
    });
    const handMadeTicket = await makeTicket();
    await settleCallTicketClaim({ tenantId: tenant, claimId: claim.claim_id, ticketId: handMadeTicket, knex: db });

    const first = await ingest(canonical({ startedAt: firstStart.toISOString(), endedAt: firstStart.toISOString() }));
    const second = await ingest(canonical({ startedAt: secondStart.toISOString(), endedAt: secondStart.toISOString() }));

    expect((await callRecord(first.callRecordId)).ticket_id).toBe(handMadeTicket);
    // Inside the window, but the claim has already done its job.
    expect((await callRecord(second.callRecordId)).ticket_id).toBeNull();
  });

  it('refuses to guess when two claims could fit one call', async () => {
    const ringAt = new Date('2026-12-11T09:00:00.000Z').toISOString();
    for (const _ of [0, 1]) {
      await openCallTicketClaim({
        tenantId: tenant,
        provider: PROVIDER,
        phoneNumberE164: CALLER,
        userId,
        clientId: fixture.clientId,
        ringAt,
        knex: db,
      });
    }
    const matched = await matchCallTicketClaim({
      trx: db,
      tenantId: tenant,
      provider: PROVIDER,
      phoneNumberE164: CALLER,
      startedAt: ringAt,
    });
    expect(matched).toBeNull();
  });
});

describe('two browser tabs showing the same call', () => {
  it('share one claim rather than opening two', async () => {
    const providerCallId = `call-${randomUUID()}`;
    const first = await openCallTicketClaim({
      tenantId: tenant,
      provider: PROVIDER,
      providerCallId,
      phoneNumberE164: CALLER,
      userId,
      clientId: fixture.clientId,
      contactId: fixture.contactId,
      knex: db,
    });
    const second = await openCallTicketClaim({
      tenantId: tenant,
      provider: PROVIDER,
      providerCallId,
      phoneNumberE164: CALLER,
      userId,
      clientId: fixture.clientId,
      contactId: fixture.contactId,
      knex: db,
    });
    expect(second.claim_id).toBe(first.claim_id);
    const rows = await scoped().table('telephony_call_ticket_claims').where({ provider_call_id: providerCallId });
    expect(rows).toHaveLength(1);
  });
});
