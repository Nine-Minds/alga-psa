import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TicketActivityRow, TicketTimelineEntry } from '@alga-psa/shared/lib/ticketActivity';

import { interpolateFallback } from '@alga-psa/ui/lib/i18n/interpolateFallback';
import { formatEntries } from './TicketActivityTimeline';

function makeActivity(overrides: Partial<TicketActivityRow>): TicketActivityRow {
  return {
    tenant: 'tenant-1',
    audit_id: 'audit-1',
    ticket_id: 'ticket-1',
    event_type: 'TICKET_UPDATED',
    entity_type: 'ticket',
    entity_id: 'ticket-1',
    actor_type: 'user',
    actor_user_id: 'user-1',
    actor_contact_id: null,
    actor_display_name: 'Pat Agent',
    source: 'ui',
    occurred_at: '2026-07-09T12:00:00.000Z',
    changes: {},
    details: {},
    created_at: '2026-07-09T12:00:00.000Z',
    ...overrides,
  };
}

function activityEntry(activity: TicketActivityRow): TicketTimelineEntry {
  return {
    type: 'activity',
    occurredAt: activity.occurred_at,
    sortId: activity.audit_id,
    activity,
  };
}

describe('TicketActivityTimeline silent annotations', () => {
  it('annotates contact-suppressed update rows', () => {
    const [entry] = formatEntries([
      activityEntry(
        makeActivity({
          details: {
            notification_suppression: {
              suppress_contact_notifications: true,
              suppress_internal_notifications: false,
            },
          },
        })
      ),
    ]);

    expect(entry.title).toBe('Pat Agent updated the ticket');
    expect(entry.annotation).toBe('silent — contact not notified');
  });

  it('annotates fully-suppressed close rows', () => {
    const [entry] = formatEntries([
      activityEntry(
        makeActivity({
          event_type: 'TICKET_CLOSED',
          details: {
            notification_suppression: {
              suppress_contact_notifications: true,
              suppress_internal_notifications: true,
            },
          },
        })
      ),
    ]);

    expect(entry.title).toBe('Pat Agent closed the ticket');
    expect(entry.annotation).toBe('silent — no notifications');
  });

  it('does not call a comment-carried status change silent', () => {
    // "Status after posting": the customer's copy of this status change was
    // dropped only because the comment posted with it is their notice. Saying
    // "contact not notified" here would contradict the comment email that went
    // out, on the very screen the composer lives on.
    const [entry] = formatEntries([
      activityEntry(
        makeActivity({
          event_type: 'TICKET_STATUS_CHANGED',
          changes: { status_id: { old: 'In Progress', new: 'Waiting on Customer' } },
          details: {
            notification_suppression: {
              suppress_contact_notifications: true,
              suppress_internal_notifications: false,
              contact_notification_carried_by_comment: true,
            },
          },
        })
      ),
    ]);

    expect(entry.title).toBe('Pat Agent changed the status');
    expect(entry.annotation).toBe('contact notified in the comment');
  });

  it('shows the visibility transition with localized labels in internal history', () => {
    const [entry] = formatEntries([activityEntry(makeActivity({
      event_type: 'TICKET_EXTERNAL_LINK_UPDATED', source: 'external_link',
      changes: { portal_visible: { old: false, new: true } },
      details: { system_label: 'Vendor', external_id: '42' },
    }))], (visible) => visible ? 'Geteilt' : 'Intern');
    expect(entry.subtitle).toBe('Intern → Geteilt');
    expect(entry.actor).toBe('Pat Agent');
  });

  it('repeats the annotation in the expanded details panel', () => {
    // Source pin: the row's pill is the first answer, but the Event column clips it
    // when the drawer is narrow, and the payload under it carries only raw flags —
    // so "who was told" has to be readable in the panel as well.
    const source = fs.readFileSync(path.resolve(__dirname, 'TicketActivityTimeline.tsx'), 'utf8');
    expect(source).toContain('{selectedEntry.annotation}');
  });

  it('does not annotate normal activity rows', () => {
    const [entry] = formatEntries([
      activityEntry(makeActivity({ details: {} })),
    ]);

    expect(entry.annotation).toBeUndefined();
  });
});


describe('external-link activity system labels', () => {
  const t = (key: string, options: Record<string, unknown> & { defaultValue: string }) => {
    if (key === 'externalLinks.previousPsa') return 'Vorheriges PSA';
    return interpolateFallback(options.defaultValue, options as Record<string, string>);
  };
  it.each(['TICKET_EXTERNAL_LINK_ADDED', 'TICKET_EXTERNAL_LINK_UPDATED', 'TICKET_EXTERNAL_LINK_REMOVED'])(
    'translates the stored label key for %s', event_type => {
      const [entry] = formatEntries([activityEntry(makeActivity({
        event_type, details: { system: 'psa_import', system_label: 'Previous PSA', system_label_key: 'externalLinks.previousPsa', external_id: '42' },
      }))], undefined, t);
      expect(entry.title).toContain('Vorheriges PSA #42');
      expect(entry.title).not.toContain('Previous PSA');
    },
  );
  it.each(['TICKET_EXTERNAL_LINK_ADDED', 'TICKET_EXTERNAL_LINK_UPDATED', 'TICKET_EXTERNAL_LINK_REMOVED'])(
    'names the site for %s, and leaves older rows without one as they were', event_type => {
      const title = (realm?: string | null) => formatEntries([activityEntry(makeActivity({
        event_type, details: { system: 'github', system_label: 'GitHub', external_id: '42', ...(realm === undefined ? {} : { realm }) },
      }))], undefined, t)[0].title;
      expect(title('acme/one')).toContain('GitHub acme/one #42');
      expect(title('acme/two')).toContain('GitHub acme/two #42');
      expect(title(null)).toContain('GitHub #42');
      expect(title()).toContain('GitHub #42');
    },
  );
  it('resolves older activities by stable system identity', () => {
    const [entry] = formatEntries([activityEntry(makeActivity({
      event_type: 'TICKET_EXTERNAL_LINK_ADDED', details: { system: 'psa_import', system_label: 'Previous PSA' },
    }))], undefined, t);
    expect(entry.title).toContain('Vorheriges PSA');
  });
  it.each([
    { system: 'custom:vendor', system_label: 'Vendor chosen label' },
    { system_label: 'Legacy label' },
  ])('preserves custom and legacy snapshots: %j', details => {
    const [entry] = formatEntries([activityEntry(makeActivity({ event_type: 'TICKET_EXTERNAL_LINK_UPDATED', details }))], undefined, t);
    expect(entry.title).toContain(details.system_label);
  });
});
