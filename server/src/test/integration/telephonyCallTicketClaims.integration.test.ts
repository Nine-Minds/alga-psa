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
const createdTickets = vi.hoisted(() => ({ count: 0, make: async (_trx: Knex): Promise<string> => '' }));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: dbRef.knex, tenant: dbRef.tenant })),
  getConnection: vi.fn(async () => dbRef.knex),
}));

vi.mock('@alga-psa/shared/models/ticketModel', () => ({
  TicketModel: {
    // On the caller's transaction, which holds locks on the contact.
    createTicketWithRetry: vi.fn(async (_input: unknown, _tenant: string, trx: Knex) => {
      createdTickets.count += 1;
      return { ticket_id: await createdTickets.make(trx), ticket_number: `T-${createdTickets.count}` };
    }),
  },
}));

// The quick form's save runs for real on the claims and calls. The ticket, time
// and close paths it hands over to have their own tests.
const writes = vi.hoisted(() => ({
  addTicket: vi.fn(), saveTimeEntry: vi.fn(), updateTicket: vi.fn(), addComment: vi.fn(),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => async (...args: any[]) => {
    const user = await dbRef.knex!('users').where({ tenant: dbRef.tenant }).first();
    return fn(user, { tenant: dbRef.tenant }, ...args);
  },
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/authorization/ticketRecordAuthorization', () => ({
  authorizeTicketRecordAccess: async () => ({ ticket_number: 'T-existing' }),
}));
vi.mock('@/lib/telephony/callPartyScope', () => ({
  authorizeCallParty: async (input: any) => ({ contactId: input.contactId, clientId: input.clientId }),
}));
vi.mock('@alga-psa/tickets/actions/ticketActions', () => ({ addTicket: writes.addTicket }));
vi.mock('@alga-psa/tickets/actions/optimizedTicketActions', () => ({
  addTicketCommentWithCache: writes.addComment, updateTicketWithCache: writes.updateTicket,
}));
vi.mock('@alga-psa/scheduling/actions/timeEntryActions', () => ({
  saveTimeEntry: writes.saveTimeEntry,
  fetchOrCreateTimeSheet: async () => ({ id: 'sheet' }),
  resolveDefaultTicketTimeEntryService: async () => ({ serviceId: 'service' }),
}));

import { tenantDb } from '@alga-psa/db';
import { saveQuickCallTicket } from '@/lib/actions/quickCallTicketActions';
import {
  attachClaimTicketToCall,
  autoCreateTicketForCall,
  cancelCallTicketClaim,
  findCallRecordForClaim,
  findCallTicketForClaim,
  ingestCanonicalCall,
  listCallsOwedAnAutoTicket,
  matchCallTicketClaim,
  openCallTicketClaim,
  settleCallTicketClaim,
  MANUAL_CALL_PROVIDER,
} from '@alga-psa/telephony';

const HOOK_TIMEOUT = 240_000;
const PROVIDER = 'yeastar';
/**
 * The other shape a claim comes in. 3CX's ledger `provider_call_id` is a hash
 * of the finished call (agent + number + type + start), so the card's claim
 * carries the PBX's *live* call id and the two never match: suppression has to
 * work on the number and the call window instead.
 */
const HASHED_PROVIDER = '3cx';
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
  createdTickets.make = (trx) => insertTicket(trx, fixture);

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
  await scoped().table('telephony_call_records').whereIn('provider', [PROVIDER, HASHED_PROVIDER, 'teams-phone', 'zoom-phone']).del();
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

describe('the quick screen opened after the automatic ticket already won', () => {
  it('adopts that ticket, so the technician cannot write a second one', async () => {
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

    // The technician presses "New ticket" on the wrap-up card: the claim is
    // opened only now, with no ticket of its own.
    const claim = await openCallTicketClaim({
      tenantId: tenant,
      provider: PROVIDER,
      providerCallId: call.providerCallId,
      phoneNumberE164: CALLER,
      userId,
      clientId: fixture.clientId,
      contactId: fixture.contactId,
      ringAt: call.startedAt,
      knex: db,
    });
    expect(claim.ticket_id).toBeNull();

    // What the screen asks before it writes anything: does this call already
    // have a ticket? It does, so the screen files notes and time onto it.
    const found = await findCallTicketForClaim({ knex: db, tenantId: tenant, claim });
    expect(found).toEqual({ callRecordId: outcome.callRecordId, ticketId: autoTicketId });
    expect(createdTickets.count).toBe(1);
  });
});

describe('a call linked to a ticket that already has call history', () => {
  it('still reaches that ticket, and the automatic ticket stands down', async () => {
    const ticketId = await makeTicket();

    // Yesterday's call from the same caller, already filed on that ticket —
    // exactly what makes a ticket worth linking a call to.
    const yesterday = new Date(Date.now() - 24 * 60 * 60_000);
    const older = await ingest(canonical({
      startedAt: yesterday.toISOString(),
      endedAt: new Date(yesterday.getTime() + 60_000).toISOString(),
    }));
    await attachClaimTicketToCall({
      tenantId: tenant,
      callRecordId: older.callRecordId,
      ticketId,
      knex: db,
    });

    // Today's call: the agent picks that ticket on the card while the phone is
    // still ringing, which settles a claim straight onto it.
    const ringAt = new Date();
    const claim = await openCallTicketClaim({
      tenantId: tenant,
      provider: PROVIDER,
      phoneNumberE164: CALLER,
      userId,
      clientId: fixture.clientId,
      contactId: fixture.contactId,
      ringAt: ringAt.toISOString(),
      knex: db,
    });
    await settleCallTicketClaim({ tenantId: tenant, claimId: claim.claim_id, ticketId, knex: db });

    const outcome = await ingest(canonical({
      startedAt: new Date(ringAt.getTime() + 15_000).toISOString(),
      endedAt: new Date(ringAt.getTime() + 95_000).toISOString(),
    }));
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

    // A claim with no provider call id at all (the softphone link's shape),
    // matched on number + ring time alone.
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

describe('a provider whose ledger call id the card could never know (3CX)', () => {
  const ringAt = new Date('2026-12-11T13:00:00.000Z');
  /** What the card has: the PBX's live call id, not the hash the CDR brings. */
  const cardCallId = 'pbx-live-1834';
  const hashedCall = () => canonical({
    provider: HASHED_PROVIDER,
    providerCallId: `sha-${randomUUID()}`,
    startedAt: new Date(ringAt.getTime() + 10_000).toISOString(),
    endedAt: new Date(ringAt.getTime() + 95_000).toISOString(),
  });

  it('suppresses the automatic ticket for a ticket already made from the card', async () => {
    const claim = await openCallTicketClaim({
      tenantId: tenant,
      provider: HASHED_PROVIDER,
      providerCallId: cardCallId,
      phoneNumberE164: CALLER,
      userId,
      clientId: fixture.clientId,
      contactId: fixture.contactId,
      ringAt: ringAt.toISOString(),
      knex: db,
    });
    const ticketId = await makeTicket();
    await settleCallTicketClaim({ tenantId: tenant, claimId: claim.claim_id, ticketId, knex: db });

    const outcome = await ingest(hashedCall());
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

  it('defers the automatic ticket while the technician is still filling the form', async () => {
    await openCallTicketClaim({
      tenantId: tenant,
      provider: HASHED_PROVIDER,
      providerCallId: cardCallId,
      phoneNumberE164: CALLER,
      userId,
      clientId: fixture.clientId,
      contactId: fixture.contactId,
      ringAt: ringAt.toISOString(),
      knex: db,
    });

    const outcome = await ingest(hashedCall());
    expect((await callRecord(outcome.callRecordId)).auto_ticket_state).toBe('deferred');
    const tail = await autoCreateTicketForCall({
      tenantId: tenant,
      callRecordId: outcome.callRecordId,
      defaults: DEFAULTS,
      knex: db,
    });
    expect(tail).toEqual({ status: 'skipped', reason: 'claimed' });
    expect(createdTickets.count).toBe(0);
  });
});

describe('a claim opened from the softphone link, which knows no provider', () => {
  it('still becomes the call’s ticket, whichever phone system journals it', async () => {
    const ringAt = new Date('2026-12-11T14:00:00.000Z');
    const claim = await openCallTicketClaim({
      tenantId: tenant,
      provider: MANUAL_CALL_PROVIDER,
      phoneNumberE164: CALLER,
      userId,
      clientId: fixture.clientId,
      contactId: fixture.contactId,
      ringAt: ringAt.toISOString(),
      source: 'link',
      knex: db,
    });
    const ticketId = await makeTicket();
    await settleCallTicketClaim({ tenantId: tenant, claimId: claim.claim_id, ticketId, knex: db });

    const outcome = await ingest(canonical({
      startedAt: new Date(ringAt.getTime() + 20_000).toISOString(),
      endedAt: new Date(ringAt.getTime() + 120_000).toISOString(),
    }));
    expect((await callRecord(outcome.callRecordId)).ticket_id).toBe(ticketId);
    // The client the call was attributed to comes back with the row: linking
    // the call to a ticket is refused across clients, and this is what that
    // refusal is decided on.
    expect(await findCallRecordForClaim({ knex: db, tenantId: tenant, claim })).toEqual({
      call_record_id: outcome.callRecordId,
      matched_client_id: fixture.clientId,
    });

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

describe('a claim whose call id is another call’s ledger id', () => {
  it('is left to that call, so the next call still gets its automatic ticket', async () => {
    const firstStart = new Date('2026-12-11T15:00:00.000Z');
    const first = canonical({
      startedAt: firstStart.toISOString(),
      endedAt: new Date(firstStart.getTime() + 60_000).toISOString(),
    });
    // Yeastar's ring and CDR share one id, so this claim names call one exactly.
    await openCallTicketClaim({
      tenantId: tenant,
      provider: PROVIDER,
      providerCallId: first.providerCallId,
      phoneNumberE164: CALLER,
      userId,
      clientId: fixture.clientId,
      ringAt: firstStart.toISOString(),
      knex: db,
    });
    const firstRecord = await ingest(first);
    expect((await callRecord(firstRecord.callRecordId)).auto_ticket_state).toBe('deferred');

    // A second call from the same number two minutes later: inside the window,
    // but that claim is call one's by its id.
    const second = await ingest(canonical({
      startedAt: new Date(firstStart.getTime() + 120_000).toISOString(),
      endedAt: new Date(firstStart.getTime() + 180_000).toISOString(),
    }));
    expect((await callRecord(second.callRecordId)).auto_ticket_state).toBeNull();
    const tail = await autoCreateTicketForCall({
      tenantId: tenant,
      callRecordId: second.callRecordId,
      defaults: DEFAULTS,
      knex: db,
    });
    expect(tail.status).toBe('created');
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

const PROVIDERS = ['teams-phone', '3cx', 'yeastar', 'zoom-phone'];

describe('saving the quick form after the technician corrects the caller to another client', () => {
  let other: CloseRulesFixture;

  beforeAll(async () => {
    other = await createCloseRulesFixture(db, tenant, userId);
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    await scoped().table('time_periods').insert({ tenant, start_date: day(-3), end_date: day(3) });
  }, HOOK_TIMEOUT);

  beforeEach(() => {
    vi.clearAllMocks();
    writes.addTicket.mockImplementation(async (form: FormData) => ({
      // The requester follows the client the technician chose.
      ticket_id: await insertTicket(db, {
        ...fixture,
        clientId: String(form.get('client_id')),
        contactId: String(form.get('client_id')) === other.clientId ? other.contactId : fixture.contactId,
      }),
      ticket_number: 'T-new',
    }));
    writes.saveTimeEntry.mockResolvedValue({ entry_id: 'entry' });
    writes.updateTicket.mockResolvedValue({});
    writes.addComment.mockResolvedValue({});
  });

  const claimFor = (call: ReturnType<typeof canonical>) => openCallTicketClaim({
    tenantId: tenant, provider: call.provider, providerCallId: call.providerCallId, phoneNumberE164: CALLER,
    userId, clientId: other.clientId, contactId: other.contactId, ringAt: call.startedAt, knex: db,
  });
  const save = (claimId: string, clientId = other.clientId, contactId = other.contactId) => saveQuickCallTicket({
    claimId, clientId, contactId, title: 'Call', description: 'Printer', timeMinutes: 2, timeServiceId: 'service',
    boardId: fixture.boardId, statusId: fixture.openStatusId, priorityId: fixture.priorityId,
    closeStatusId: fixture.closedStatusId,
  });
  const tail = (callRecordId: string) =>
    autoCreateTicketForCall({ tenantId: tenant, callRecordId, defaults: DEFAULTS, knex: db });

  const orders = PROVIDERS.flatMap((provider) => ['before', 'after'].map((hangup) => [provider, hangup] as const));

  it.each(orders)('keeps a %s call on its own client when the hangup lands %s the save', async (provider, hangup) => {
    const call = canonical({ provider });
    const claim = await claimFor(call);
    let outcome = hangup === 'before' ? await ingest(call) : null;
    if (outcome) expect((await tail(outcome.callRecordId))).toEqual({ status: 'skipped', reason: 'claimed' });

    const first = await save(claim.claim_id);
    expect(first).toMatchObject({
      success: true, ticketNumber: 'T-new', callNotLinked: true, completed: ['ticket', 'call', 'time', 'close'],
    });
    expect(writes.saveTimeEntry).toHaveBeenCalledWith(expect.objectContaining({ work_item_id: first.ticketId }));
    expect(writes.updateTicket).toHaveBeenCalledWith(first.ticketId, { status_id: fixture.closedStatusId });

    outcome ??= await ingest(call);
    const record = await callRecord(outcome.callRecordId);
    expect(record).toMatchObject({ matched_client_id: fixture.clientId, ticket_id: null });
    expect(await scoped().table('interactions').where({ interaction_id: record.interaction_id }).first())
      .toMatchObject({ client_id: fixture.clientId, ticket_id: null });

    expect(await save(claim.claim_id)).toMatchObject({ success: true, ticketId: first.ticketId, callNotLinked: true });
    expect(writes.addTicket).toHaveBeenCalledTimes(1);
    // No automatic ticket is owed now, or after the settled claim is purged.
    expect(await listCallsOwedAnAutoTicket({ tenantId: tenant, knex: db })).toEqual([]);
    expect((await tail(outcome.callRecordId)).status).toBe('skipped');
    await scoped().table('telephony_call_ticket_claims').del();
    expect(await listCallsOwedAnAutoTicket({ tenantId: tenant, knex: db })).toEqual([]);
    expect(createdTickets.count).toBe(0);
  });

  it.each(orders)('links a %s call to a ticket of its own client (hangup %s the save)', async (provider, hangup) => {
    const call = canonical({ provider });
    const claim = await claimFor(call);
    let outcome = hangup === 'before' ? await ingest(call) : null;
    const saved = await save(claim.claim_id, fixture.clientId, fixture.contactId);
    expect(saved.success).toBe(true);
    expect(saved.callNotLinked).toBeUndefined();
    outcome ??= await ingest(call);
    expect((await callRecord(outcome.callRecordId)).ticket_id).toBe(saved.ticketId);
  });

  it.each(PROVIDERS)('does not send the notes to a %s call’s ticket once that ticket moved to another client', async (provider) => {
    const outcome = await ingest(canonical({ provider }));
    const linked = await makeTicket();
    const attach = (ticketId: string) =>
      attachClaimTicketToCall({ tenantId: tenant, callRecordId: outcome.callRecordId, ticketId, knex: db });
    expect(await attach(linked)).toEqual({ ticketId: linked, wonRace: true });
    await scoped().table('tickets').where({ ticket_id: linked }).update({ client_id: other.clientId, contact_name_id: null });
    const own = await makeTicket();
    expect(await attach(own)).toEqual({ ticketId: own, wonRace: false, refused: 'client_mismatch' });
    expect((await callRecord(outcome.callRecordId)).ticket_id).toBe(linked);
  });
});
