/**
 * SLA correction accountability, T003 (ee/docs/plans/2026-11-17-sla-correction-accountability).
 *
 * A ticket with an original breach notification and two successive corrections reads back, through
 * the ticket timeline, in the order things happened, attributed to who did them, with the original
 * alert still there and unchanged. Real database, nothing mocked.
 *
 * The original SLA events are inserted in the shape the SLA services write them
 * (`logNotificationEvent` in slaNotificationService, `logSlaEvent('resolution_recorded')` in
 * slaService); the corrections go through `recordSlaCorrection`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { recordSlaCorrection } from '@alga-psa/shared/lib/sla/slaCorrections';
import {
  TICKET_ACTIVITY_ACTOR,
  TICKET_ACTIVITY_ENTITY,
  TICKET_ACTIVITY_EVENT,
  TICKET_ACTIVITY_SOURCE,
  buildUnifiedTicketTimeline,
  readTicketSlaEvents,
  writeTicketActivity,
} from '@alga-psa/shared/lib/ticketActivity';
import {
  cleanupTenant,
  createSlaCorrectionFixture,
  insertSlaTicket,
  type SlaCorrectionFixture,
} from './helpers/slaCorrectionFixture';

const HOOK_TIMEOUT = 240_000;

const DUE_AT = '2026-11-20T10:00:00.000Z';
const BREACH_ALERT_AT = '2026-11-20T10:00:05.000Z';
const TICKET_CLOSED_AT = '2026-11-20T11:30:00.000Z';
const RESOLVED_AT = '2026-11-20T11:30:00.000Z';
const FIRST_CORRECTED_AT = '2026-11-20T09:45:00.000Z';
const SECOND_CORRECTED_AT = '2026-11-20T09:50:00.000Z';

describe('ticket history: SLA corrections next to the original SLA events', () => {
  let db: Knex;
  let fixture: SlaCorrectionFixture;
  let ticketId: string;
  let breachAlertBefore: Record<string, unknown>;
  let outcomeBefore: Record<string, unknown>;
  let firstCorrectionLogId: string;
  let secondCorrectionLogId: string;

  const auditRow = (eventType: string) =>
    db('sla_audit_log').where({ tenant: fixture.tenant, ticket_id: ticketId, event_type: eventType }).first();

  beforeAll(async () => {
    db = await createTestDbConnection();
    fixture = await createSlaCorrectionFixture(db, 'SLA correction history');
    ticketId = await insertSlaTicket(db, fixture, 'HISTORY', {
      sla_resolution_due_at: DUE_AT, sla_resolution_at: RESOLVED_AT, sla_resolution_met: false,
    });

    // What the SLA engine wrote at the time: lifecycle noise, the breach alert, and the breached outcome.
    await db('sla_audit_log').insert([
      {
        tenant: fixture.tenant, ticket_id: ticketId, event_type: 'sla_started', created_at: '2026-11-20T08:00:00.000Z',
        event_data: JSON.stringify({ policy_id: 'not-shown-in-history' }),
      },
      {
        tenant: fixture.tenant, ticket_id: ticketId, event_type: 'notification_sent', created_at: BREACH_ALERT_AT,
        event_data: JSON.stringify({
          type: 'breach', threshold_percent: 100, sla_type: 'resolution',
          recipient_count: 2, in_app_sent: 2, email_sent: 2, errors: [],
        }),
      },
      {
        tenant: fixture.tenant, ticket_id: ticketId, event_type: 'resolution_recorded', created_at: TICKET_CLOSED_AT,
        event_data: JSON.stringify({
          resolved_at: RESOLVED_AT, resolved_by: fixture.managerId, due_at: DUE_AT, total_pause_minutes: 0, met: false,
        }),
      },
    ]);
    await writeTicketActivity(db, {
      tenant: fixture.tenant, ticketId, eventType: TICKET_ACTIVITY_EVENT.CLOSED, entityType: TICKET_ACTIVITY_ENTITY.TICKET,
      actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: fixture.managerId },
      source: TICKET_ACTIVITY_SOURCE.UI, occurredAt: TICKET_CLOSED_AT,
    });
    breachAlertBefore = await auditRow('notification_sent');
    outcomeBefore = await auditRow('resolution_recorded');

    // Two successive corrections, each in the transaction that updates the ticket.
    firstCorrectionLogId = (await db.transaction(async (trx) => {
      await trx('tickets').where({ tenant: fixture.tenant, ticket_id: ticketId })
        .update({ sla_resolution_met: true, sla_resolution_at: FIRST_CORRECTED_AT });
      return recordSlaCorrection(trx, {
        tenant: fixture.tenant, ticketId, operationId: 'history-correction-1', actorUserId: fixture.managerId,
        phase: 'resolution', reason: 'Customer confirmed the fix at 09:45; the ticket was closed late.',
        prior: { met: false, at: RESOLVED_AT }, corrected: { met: true, at: FIRST_CORRECTED_AT },
      });
    })).logId;
    secondCorrectionLogId = (await db.transaction(async (trx) => {
      await trx('tickets').where({ tenant: fixture.tenant, ticket_id: ticketId })
        .update({ sla_resolution_at: SECOND_CORRECTED_AT });
      return recordSlaCorrection(trx, {
        tenant: fixture.tenant, ticketId, operationId: 'history-correction-2', actorUserId: fixture.secondManagerId,
        phase: 'resolution', reason: 'Phone log shows the confirmation call ended at 09:50.',
        prior: { at: FIRST_CORRECTED_AT }, corrected: { at: SECOND_CORRECTED_AT },
      });
    })).logId;
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    if (!db) return;
    if (fixture?.tenant) await cleanupTenant(db, fixture.tenant);
    await db.destroy();
  }, HOOK_TIMEOUT);

  it('reads the breach alert, the recorded outcome and both corrections in the order they happened', async () => {
    const events = await readTicketSlaEvents(db, fixture.tenant, ticketId);

    expect(events.map((event) => [event.kind, event.event_type])).toEqual([
      ['alert', 'notification_sent'],
      ['outcome', 'resolution_recorded'],
      ['correction', 'sla_corrected'],
      ['correction', 'sla_corrected'],
    ]);
    expect(events.map((event) => event.log_id).slice(2)).toEqual([firstCorrectionLogId, secondCorrectionLogId]);
    const times = events.map((event) => new Date(event.occurred_at).getTime());
    expect([...times].sort((a, b) => a - b)).toEqual(times);
    expect(new Set(times).size).toBe(times.length);
    // Lifecycle events that explain nothing about the outcome stay out of ticket history.
    expect(events.some((event) => event.event_type === 'sla_started')).toBe(false);
  });

  it('attributes each correction to the user who made it, with reason, phase and before/after values', async () => {
    const [alert, outcome, first, second] = await readTicketSlaEvents(db, fixture.tenant, ticketId);

    expect(alert).toMatchObject({
      phase: 'resolution', actor_user_id: null, actor_display_name: null,
      alert: { type: 'breach', threshold_percent: 100 },
    });
    expect(outcome).toMatchObject({
      phase: 'resolution', actor_user_id: null,
      outcome: { met: false, at: RESOLVED_AT, due_at: DUE_AT },
    });
    expect(first).toMatchObject({
      phase: 'resolution', actor_user_id: fixture.managerId, actor_display_name: 'Sam Manager',
      correction: {
        reason: 'Customer confirmed the fix at 09:45; the ticket was closed late.',
        prior: { met: false, at: RESOLVED_AT },
        corrected: { met: true, at: FIRST_CORRECTED_AT },
      },
    });
    expect(second).toMatchObject({
      phase: 'resolution', actor_user_id: fixture.secondManagerId, actor_display_name: 'Dana Lead',
      correction: {
        reason: 'Phone log shows the confirmation call ended at 09:50.',
        prior: { at: FIRST_CORRECTED_AT },
        corrected: { at: SECOND_CORRECTED_AT },
      },
    });
    // The second correction starts from what the first one left.
    expect(second.correction!.prior.at).toBe(first.correction!.corrected.at);
  });

  it('retains the original alert and outcome exactly as written, although the ticket now says met', async () => {
    expect(await auditRow('notification_sent')).toEqual(breachAlertBefore);
    expect(await auditRow('resolution_recorded')).toEqual(outcomeBefore);

    const ticket = await db('tickets').where({ tenant: fixture.tenant, ticket_id: ticketId }).first();
    expect(ticket.sla_resolution_met).toBe(true);
    expect(new Date(ticket.sla_resolution_at).toISOString()).toBe(SECOND_CORRECTED_AT);

    const events = await readTicketSlaEvents(db, fixture.tenant, ticketId);
    expect(events[0].alert).toEqual({ type: 'breach', threshold_percent: 100 });
    expect(events[1].outcome?.met).toBe(false);
  });

  it('merges SLA events into the ticket timeline with the other ticket activity, oldest first or newest first', async () => {
    const ascending = await buildUnifiedTicketTimeline(db, fixture.tenant, ticketId, { order: 'asc', includeSlaEvents: true });
    expect(ascending.map((entry) => entry.type === 'sla_event' ? `sla:${entry.slaEvent!.kind}` : `${entry.type}:${entry.activity?.event_type}`))
      .toEqual([
        'sla:alert',
        // Same instant as the ticket close: the close activity and the recorded outcome sit together.
        ...[`activity:${TICKET_ACTIVITY_EVENT.CLOSED}`, 'sla:outcome'].sort((a, b) => {
          const sortId = (label: string) => ascending.find((entry) =>
            (entry.type === 'sla_event' ? `sla:${entry.slaEvent!.kind}` : `${entry.type}:${entry.activity?.event_type}`) === label)!.sortId;
          return sortId(a).localeCompare(sortId(b));
        }),
        'sla:correction',
        'sla:correction',
      ]);
    expect(ascending.filter((entry) => entry.type === 'sla_event').map((entry) => entry.sortId).slice(-2))
      .toEqual([firstCorrectionLogId, secondCorrectionLogId]);

    const descending = await buildUnifiedTicketTimeline(db, fixture.tenant, ticketId, { order: 'desc', includeSlaEvents: true });
    expect(descending.map((entry) => entry.sortId)).toEqual([...ascending].reverse().map((entry) => entry.sortId));
  });

  it('leaves SLA events out unless the caller asks for them', async () => {
    const timeline = await buildUnifiedTicketTimeline(db, fixture.tenant, ticketId, { order: 'asc' });
    expect(timeline.map((entry) => entry.type)).toEqual(['activity']);
  });

  it('never reads another tenant\'s SLA events', async () => {
    const other = await createSlaCorrectionFixture(db, 'SLA correction history other');
    try {
      expect(await readTicketSlaEvents(db, other.tenant, ticketId)).toEqual([]);
    } finally {
      await cleanupTenant(db, other.tenant);
    }
  });
});
