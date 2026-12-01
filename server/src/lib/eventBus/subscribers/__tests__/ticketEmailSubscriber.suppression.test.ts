import { describe, expect, it } from 'vitest';

import { ticketEmailSubscriberTestHarness } from '../ticketEmailSubscriber';

const {
  resolveTicketNotificationSuppression,
  resolveAccumulatedTicketNotificationSuppression,
  splitAccumulatedChangesForContact,
  isContactSuppressedEvent,
  shouldSendContactFacingTicketEmail,
  shouldSendInternalTicketEmail,
  shouldSendTicketCommentNotification,
  shouldSendTicketWatcherEmail,
  shouldSendTicketClosedWatcherEmail,
} = ticketEmailSubscriberTestHarness;

describe('ticketEmailSubscriber suppression policy', () => {
  it('T017: contact suppression disables primary contact and bundle child requester close emails', () => {
    const suppression = resolveTicketNotificationSuppression({
      suppressContactNotifications: true,
    });

    expect(shouldSendContactFacingTicketEmail(suppression)).toBe(false);
  });

  it('T018: contact-only suppression still allows assignee, additional-agent, and internal-watcher close emails', () => {
    const suppression = resolveTicketNotificationSuppression({
      suppressContactNotifications: true,
    });

    expect(shouldSendInternalTicketEmail(suppression)).toBe(true);
    expect(shouldSendTicketClosedWatcherEmail(suppression, true)).toBe(true);
  });

  it('T019: contact suppression disables external-watcher close emails', () => {
    const suppression = resolveTicketNotificationSuppression({
      suppressContactNotifications: true,
    });

    expect(shouldSendTicketClosedWatcherEmail(suppression, false)).toBe(false);
  });

  it('T020: full suppression disables all ticket closed emails', () => {
    const suppression = resolveTicketNotificationSuppression({
      suppressContactNotifications: true,
      suppressInternalNotifications: true,
    });

    expect(shouldSendContactFacingTicketEmail(suppression)).toBe(false);
    expect(shouldSendInternalTicketEmail(suppression)).toBe(false);
    expect(shouldSendTicketClosedWatcherEmail(suppression, true)).toBe(false);
    expect(shouldSendTicketClosedWatcherEmail(suppression, false)).toBe(false);
  });

  // alga-2026-0002907: API creates with no contact fall back to the client's own
  // address, so contact suppression is the only thing that keeps them silent.
  it('ticket created contact suppression disables the client-fallback email but keeps assignee and internal-watcher mail', () => {
    const suppression = resolveTicketNotificationSuppression({
      suppressContactNotifications: true,
    });

    expect(shouldSendContactFacingTicketEmail(suppression)).toBe(false);
    expect(shouldSendInternalTicketEmail(suppression)).toBe(true);
    expect(shouldSendTicketWatcherEmail(suppression, true)).toBe(true);
    expect(shouldSendTicketWatcherEmail(suppression, false)).toBe(false);
  });

  it('full suppression on ticket created sends nothing at all', () => {
    const suppression = resolveTicketNotificationSuppression({
      suppressContactNotifications: true,
      suppressInternalNotifications: true,
    });

    expect(shouldSendContactFacingTicketEmail(suppression)).toBe(false);
    expect(shouldSendInternalTicketEmail(suppression)).toBe(false);
    expect(shouldSendTicketWatcherEmail(suppression, true)).toBe(false);
    expect(shouldSendTicketWatcherEmail(suppression, false)).toBe(false);
  });

  it('a create that sets no flag keeps every ticket-created recipient class enabled', () => {
    const suppression = resolveTicketNotificationSuppression({});

    expect(shouldSendContactFacingTicketEmail(suppression)).toBe(true);
    expect(shouldSendInternalTicketEmail(suppression)).toBe(true);
    expect(shouldSendTicketWatcherEmail(suppression, true)).toBe(true);
    expect(shouldSendTicketWatcherEmail(suppression, false)).toBe(true);
  });

  it('T025: normal close leaves all close recipient classes enabled', () => {
    const suppression = resolveTicketNotificationSuppression({});

    expect(shouldSendContactFacingTicketEmail(suppression)).toBe(true);
    expect(shouldSendInternalTicketEmail(suppression)).toBe(true);
    expect(shouldSendTicketClosedWatcherEmail(suppression, true)).toBe(true);
    expect(shouldSendTicketClosedWatcherEmail(suppression, false)).toBe(true);
  });

  it('T026: ticket update contact suppression disables the client update email', () => {
    const suppression = resolveTicketNotificationSuppression({
      suppressContactNotifications: true,
    });

    expect(shouldSendContactFacingTicketEmail(suppression)).toBe(false);
  });

  it('T027: accumulated ticket updates suppress the client email only when every event is silent', () => {
    const allSilent = resolveAccumulatedTicketNotificationSuppression([
      {
        timestamp: '2026-07-09T12:00:00.000Z',
        userId: 'user-1',
        eventType: 'TICKET_UPDATED',
        payload: {
          suppressContactNotifications: true,
          suppressInternalNotifications: false,
        },
      },
      {
        timestamp: '2026-07-09T12:00:01.000Z',
        userId: 'user-2',
        eventType: 'TICKET_UPDATED',
        payload: {
          suppressContactNotifications: true,
          suppressInternalNotifications: false,
        },
      },
    ], true);

    expect(shouldSendContactFacingTicketEmail(allSilent)).toBe(false);
    expect(shouldSendInternalTicketEmail(allSilent)).toBe(true);

    // A loud update inside the accumulation window makes the batch loud —
    // an earlier silent update must not swallow it.
    const mixed = resolveAccumulatedTicketNotificationSuppression([
      {
        timestamp: '2026-07-09T12:00:00.000Z',
        userId: 'user-1',
        eventType: 'TICKET_UPDATED',
        payload: {
          suppressContactNotifications: true,
          suppressInternalNotifications: false,
        },
      },
      {
        timestamp: '2026-07-09T12:00:01.000Z',
        userId: 'user-2',
        eventType: 'TICKET_UPDATED',
        payload: {},
      },
    ], true);

    expect(shouldSendContactFacingTicketEmail(mixed)).toBe(true);
    expect(shouldSendInternalTicketEmail(mixed)).toBe(true);
  });

  it('T028: update watcher sends keep internal recipients on contact-only silence and drop all recipients on full silence', () => {
    const contactOnly = resolveTicketNotificationSuppression({
      suppressContactNotifications: true,
    });
    const full = resolveTicketNotificationSuppression({
      suppressContactNotifications: true,
      suppressInternalNotifications: true,
    });

    expect(shouldSendTicketWatcherEmail(contactOnly, false)).toBe(false);
    expect(shouldSendTicketWatcherEmail(contactOnly, true)).toBe(true);
    expect(shouldSendTicketWatcherEmail(full, false)).toBe(false);
    expect(shouldSendTicketWatcherEmail(full, true)).toBe(false);
  });

  it('T030: assignment suppression gates client assignment emails separately from internal assignment emails', () => {
    const contactOnly = resolveTicketNotificationSuppression({
      suppressContactNotifications: true,
    });
    const full = resolveTicketNotificationSuppression({
      suppressContactNotifications: true,
      suppressInternalNotifications: true,
    });

    expect(shouldSendContactFacingTicketEmail(contactOnly)).toBe(false);
    expect(shouldSendInternalTicketEmail(contactOnly)).toBe(true);
    expect(shouldSendContactFacingTicketEmail(full)).toBe(false);
    expect(shouldSendInternalTicketEmail(full)).toBe(false);
  });

  it('suppresses closing-resolution comment emails for the selected recipient classes', () => {
    const contactOnly = resolveTicketNotificationSuppression({
      suppressContactNotifications: true,
    });
    const full = resolveTicketNotificationSuppression({
      suppressContactNotifications: true,
      suppressInternalNotifications: true,
    });

    expect(shouldSendTicketCommentNotification(contactOnly, 'contact')).toBe(false);
    expect(shouldSendTicketCommentNotification(contactOnly, 'internal')).toBe(true);
    expect(shouldSendTicketCommentNotification(full, 'contact')).toBe(false);
    expect(shouldSendTicketCommentNotification(full, 'internal')).toBe(false);
  });

  // Ticket comment status-after-posting: a status change paired 1:1 with a
  // customer-visible comment forces suppressContactNotifications on that one
  // TICKET_UPDATED event. The blanket every()-based rule above cannot tell that
  // event apart from an unrelated loud change in the same accumulation window;
  // splitAccumulatedChangesForContact is what the contact-facing copy (and only
  // the contact-facing copy) is built from.
  describe('splitAccumulatedChangesForContact', () => {
    const event = (overrides: Partial<{
      timestamp: string;
      userId: string;
      changes: Record<string, { old?: unknown; new?: unknown }>;
      suppressContactNotifications: boolean;
    }> = {}) => ({
      timestamp: overrides.timestamp ?? '2026-11-01T12:00:00.000Z',
      userId: overrides.userId ?? 'user-1',
      eventType: 'TICKET_UPDATED' as const,
      payload: {
        changes: overrides.changes ?? { status_id: { old: 'status-1', new: 'status-2' } },
        suppressContactNotifications: overrides.suppressContactNotifications,
      },
    });

    it('a mixed batch keeps every change for internal recipients but only the loud ones for the contact', () => {
      const silentStatusChange = event({
        changes: { status_id: { old: 'status-1', new: 'status-2' } },
        suppressContactNotifications: true,
      });
      const loudPriorityChange = event({
        changes: { priority_id: { old: 1, new: 2 } },
        suppressContactNotifications: false,
      });

      const { allChanges, contactFacingChanges } = splitAccumulatedChangesForContact([
        silentStatusChange,
        loudPriorityChange,
      ], true);

      expect(allChanges).toHaveLength(2);
      expect(allChanges.flatMap((change) => Object.keys(change.changes))).toEqual(
        expect.arrayContaining(['status_id', 'priority_id']),
      );

      // The customer never sees the status line — only the unrelated loud change.
      expect(contactFacingChanges).toHaveLength(1);
      expect(contactFacingChanges[0].changes).toEqual({ priority_id: { old: 1, new: 2 } });
    });

    it('skips the contact copy entirely when every event in the batch is suppressed', () => {
      const { allChanges, contactFacingChanges } = splitAccumulatedChangesForContact([
        event({ suppressContactNotifications: true }),
        event({ changes: { priority_id: { old: 1, new: 2 } }, suppressContactNotifications: true }),
      ], true);

      expect(allChanges).toHaveLength(2);
      expect(contactFacingChanges).toHaveLength(0);
    });

    it('a batch with no suppression flag set at all reaches the contact in full', () => {
      const { allChanges, contactFacingChanges } = splitAccumulatedChangesForContact([
        event({ suppressContactNotifications: undefined }),
      ], true);

      expect(contactFacingChanges).toEqual(allChanges);
      expect(contactFacingChanges).toHaveLength(1);
    });

    it('drops events with no changes, the same way the accumulator skip-check does today', () => {
      const { allChanges, contactFacingChanges } = splitAccumulatedChangesForContact([
        event({ changes: {} }),
      ], true);

      expect(allChanges).toHaveLength(0);
      expect(contactFacingChanges).toHaveLength(0);
    });
  });

  // A customer copy that a comment email carries: the suppression is
  // conditional, not absolute. `contactNotificationCarriedByComment` says the
  // comment email published with the update IS the customer's copy, so when
  // that email cannot go out (a tenant with comment emails switched off), the
  // update has to notify the customer itself - one submit must never notify
  // them zero times where the two-step flow notified them once.
  describe('a customer copy carried by a comment email', () => {
    const carriedStatusChange = {
      timestamp: '2026-12-01T12:00:00.000Z',
      userId: 'user-1',
      eventType: 'TICKET_UPDATED' as const,
      payload: {
        changes: { status_id: { old: 'status-1', new: 'status-2' } },
        suppressContactNotifications: true,
        contactNotificationCarriedByComment: true,
      },
    };

    it('stays suppressed while the comment email goes out', () => {
      expect(isContactSuppressedEvent(carriedStatusChange.payload, true)).toBe(true);
      expect(splitAccumulatedChangesForContact([carriedStatusChange], true).contactFacingChanges).toHaveLength(0);
      expect(
        shouldSendContactFacingTicketEmail(
          resolveAccumulatedTicketNotificationSuppression([carriedStatusChange], true),
        ),
      ).toBe(false);
    });

    it('reaches the customer when the comment email cannot go out', () => {
      expect(isContactSuppressedEvent(carriedStatusChange.payload, false)).toBe(false);
      const { contactFacingChanges } = splitAccumulatedChangesForContact([carriedStatusChange], false);
      expect(contactFacingChanges).toHaveLength(1);
      expect(contactFacingChanges[0].changes).toEqual({ status_id: { old: 'status-1', new: 'status-2' } });
      expect(
        shouldSendContactFacingTicketEmail(
          resolveAccumulatedTicketNotificationSuppression([carriedStatusChange], false),
        ),
      ).toBe(true);
    });

    it('leaves a plain ticked-checkbox suppression absolute', () => {
      const checkbox = {
        ...carriedStatusChange,
        payload: { ...carriedStatusChange.payload, contactNotificationCarriedByComment: false },
      };

      expect(isContactSuppressedEvent(checkbox.payload, false)).toBe(true);
      expect(splitAccumulatedChangesForContact([checkbox], false).contactFacingChanges).toHaveLength(0);
    });

    it('keeps internal recipients notified either way', () => {
      for (const commentCarriesContactCopy of [true, false]) {
        expect(
          shouldSendInternalTicketEmail(
            resolveAccumulatedTicketNotificationSuppression([carriedStatusChange], commentCarriesContactCopy),
          ),
        ).toBe(true);
      }
    });
  });

  // Internal note + a status chosen on the composer's "status after posting"
  // picker: the comment itself never reaches the customer, so the paired
  // status-change email is governed by the same "Don't notify the customer"
  // checkbox the ticket info panel uses — not forced either way.
  describe('internal note + status-after-posting: the checkbox governs the status email', () => {
    it('an unticked checkbox still sends the customer "Ticket Updated"', () => {
      const suppression = resolveTicketNotificationSuppression({
        suppressContactNotifications: false,
      });

      expect(shouldSendContactFacingTicketEmail(suppression)).toBe(true);
      expect(shouldSendInternalTicketEmail(suppression)).toBe(true);
    });

    it('a ticked checkbox sends the customer nothing for the status change', () => {
      const suppression = resolveTicketNotificationSuppression({
        suppressContactNotifications: true,
      });

      expect(shouldSendContactFacingTicketEmail(suppression)).toBe(false);
      // Agents and watchers keep their normal status-change notification.
      expect(shouldSendInternalTicketEmail(suppression)).toBe(true);
    });
  });
});
