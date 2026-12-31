import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock dependencies before importing the module under test
const mockLoggerInfo = vi.fn();
vi.mock('@alga-psa/core/logger', () => ({ default: { info: (...args: unknown[]) => mockLoggerInfo(...args), warn: vi.fn(), error: vi.fn() } }));

const isTenantSuspended = vi.fn(async (..._args: unknown[]) => false);
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  getConnection: async () => ({}),
  isTenantSuspended: (...args: unknown[]) => isTenantSuspended(...args),
}));

const mockGetActiveTokens = vi.fn();
const mockSendPush = vi.fn();

vi.mock('../../../lib/pushNotifications/pushTokenService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/pushNotifications/pushTokenService')>()),
  getActivePushTokensForUser: (...args: unknown[]) => mockGetActiveTokens(...args),
}));

vi.mock('../../../lib/pushNotifications/expoPushService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/pushNotifications/expoPushService')>();
  return {
    ...actual,
    buildTicketPushMessage: (params: { expoPushToken: string; title: string; body: string; ticketId: string; tenant: string; priority?: string }) => ({
      to: params.expoPushToken,
      title: params.title,
      body: params.body,
      data: { ticketId: params.ticketId },
    }),
    buildTaskPushMessage: (params: { expoPushToken: string; title: string; body: string; taskId: string; tenant: string; priority?: string }) => ({
      to: params.expoPushToken,
      title: params.title,
      body: params.body,
      data: { taskId: params.taskId, url: `alga://project-task/${params.taskId}` },
    }),
    sendPushNotifications: (...args: unknown[]) => mockSendPush(...args),
  };
});

import {
  DEFAULT_SCHEDULE_REMINDER_MIN_APP_VERSION,
  SCHEDULE_REMINDER_MIN_APP_VERSION_ENV,
  meetsMinAppVersion,
  resolvePushTarget,
  triggerPushForNotification,
} from '../../../lib/pushNotifications/pushNotificationDispatcher';

describe('pushNotificationDispatcher', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const baseNotification = {
    tenant: '00000000-0000-0000-0000-000000000001',
    user_id: '00000000-0000-0000-0000-000000000002',
    template_name: 'ticket-assigned',
    title: 'Ticket Assigned',
    message: 'Ticket #42 assigned to you',
    link: 'https://app.example.com/msp/tickets/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    metadata: null,
  };

  it('sends nothing while the tenant is suspended', async () => {
    isTenantSuspended.mockResolvedValueOnce(true);
    await triggerPushForNotification(baseNotification as never);
    expect(isTenantSuspended).toHaveBeenCalledWith(expect.anything(), baseNotification.tenant);
    expect(mockGetActiveTokens).not.toHaveBeenCalled();
    expect(mockSendPush).not.toHaveBeenCalled();
  });

  it('sends push for ticket-related templates', async () => {
    mockGetActiveTokens.mockResolvedValue([
      { expo_push_token: 'ExponentPushToken[abc]', device_id: 'dev1', platform: 'ios' },
    ]);
    mockSendPush.mockResolvedValue(undefined);

    await triggerPushForNotification(baseNotification);

    expect(mockGetActiveTokens).toHaveBeenCalledWith(
      baseNotification.tenant,
      baseNotification.user_id,
    );
    expect(mockSendPush).toHaveBeenCalledWith(
      [expect.objectContaining({
        to: 'ExponentPushToken[abc]',
        title: 'Ticket Assigned',
        body: 'Ticket #42 assigned to you',
        data: { ticketId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' },
      })],
      baseNotification.tenant,
    );
  });

  it('honors each device push priority threshold (task 35.9.2)', async () => {
    mockGetActiveTokens.mockResolvedValue([
      { expo_push_token: 'ExponentPushToken[all]', device_id: 'd1', platform: 'ios', push_priority_threshold: 'low' },
      { expo_push_token: 'ExponentPushToken[normal]', device_id: 'd2', platform: 'android', push_priority_threshold: 'normal' },
      { expo_push_token: 'ExponentPushToken[high]', device_id: 'd3', platform: 'ios', push_priority_threshold: 'high' },
    ]);
    mockSendPush.mockResolvedValue(undefined);

    await triggerPushForNotification({ ...baseNotification, priority: 'normal' });
    expect(mockSendPush).toHaveBeenLastCalledWith(
      [expect.objectContaining({ to: 'ExponentPushToken[all]' }), expect.objectContaining({ to: 'ExponentPushToken[normal]' })],
      baseNotification.tenant,
    );

    await triggerPushForNotification({ ...baseNotification, priority: 'low' });
    expect(mockSendPush).toHaveBeenLastCalledWith([expect.objectContaining({ to: 'ExponentPushToken[all]' })], baseNotification.tenant);

    mockSendPush.mockClear();
    mockGetActiveTokens.mockResolvedValue([
      { expo_push_token: 'ExponentPushToken[high]', device_id: 'd3', platform: 'ios', push_priority_threshold: 'high' },
    ]);
    await triggerPushForNotification({ ...baseNotification, priority: 'low' });
    expect(mockSendPush).not.toHaveBeenCalled();
  });

  it('skips non-ticket templates', async () => {
    await triggerPushForNotification({
      ...baseNotification,
      template_name: 'project-created',
    });

    expect(mockGetActiveTokens).not.toHaveBeenCalled();
    expect(mockSendPush).not.toHaveBeenCalled();
  });

  it('skips when no active tokens exist', async () => {
    mockGetActiveTokens.mockResolvedValue([]);

    await triggerPushForNotification(baseNotification);

    expect(mockSendPush).not.toHaveBeenCalled();
  });

  it('sends to multiple devices', async () => {
    mockGetActiveTokens.mockResolvedValue([
      { expo_push_token: 'ExponentPushToken[abc]', device_id: 'dev1', platform: 'ios' },
      { expo_push_token: 'ExponentPushToken[xyz]', device_id: 'dev2', platform: 'android' },
    ]);
    mockSendPush.mockResolvedValue(undefined);

    await triggerPushForNotification(baseNotification);

    expect(mockSendPush).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ to: 'ExponentPushToken[abc]' }),
        expect.objectContaining({ to: 'ExponentPushToken[xyz]' }),
      ]),
      baseNotification.tenant,
    );
  });

  it('extracts ticketId from notification link', async () => {
    mockGetActiveTokens.mockResolvedValue([
      { expo_push_token: 'ExponentPushToken[abc]', device_id: 'dev1', platform: 'ios' },
    ]);
    mockSendPush.mockResolvedValue(undefined);

    await triggerPushForNotification({
      ...baseNotification,
      link: 'https://app.example.com/msp/tickets/11111111-2222-3333-4444-555555555555#comment-xyz',
    });

    expect(mockSendPush).toHaveBeenCalledWith(
      [expect.objectContaining({
        data: { ticketId: '11111111-2222-3333-4444-555555555555' },
      })],
      baseNotification.tenant,
    );
  });

  it('handles missing link gracefully', async () => {
    mockGetActiveTokens.mockResolvedValue([
      { expo_push_token: 'ExponentPushToken[abc]', device_id: 'dev1', platform: 'ios' },
    ]);
    mockSendPush.mockResolvedValue(undefined);

    await triggerPushForNotification({
      ...baseNotification,
      link: null,
    });

    expect(mockSendPush).toHaveBeenCalledWith(
      [expect.objectContaining({
        data: { ticketId: '' },
      })],
      baseNotification.tenant,
    );
  });

  it('handles all supported ticket templates', async () => {
    const templates = [
      'ticket-created', 'ticket-assigned', 'ticket-reassigned',
      'ticket-additional-agent-assigned', 'ticket-additional-agent-added',
      'ticket-comment-added', 'ticket-comment-added-client',
      'ticket-comment-updated', 'ticket-status-changed',
      'ticket-priority-changed', 'ticket-closed', 'ticket-updated',
    ];

    for (const template of templates) {
      vi.clearAllMocks();
      mockGetActiveTokens.mockResolvedValue([
        { expo_push_token: 'ExponentPushToken[t]', device_id: 'd', platform: 'ios' },
      ]);
      mockSendPush.mockResolvedValue(undefined);

      await triggerPushForNotification({ ...baseNotification, template_name: template });

      expect(mockGetActiveTokens).toHaveBeenCalled();
      expect(mockSendPush).toHaveBeenCalled();
    }
  });

  describe('project tasks and mentions', () => {
    const taskId = '33333333-4444-4555-8666-777777777777';
    const taskLink = `https://app.example.com/msp/projects/11111111-2222-4333-8444-555555555555?phaseId=x&taskId=${taskId}`;

    beforeEach(() => {
      mockGetActiveTokens.mockResolvedValue([
        { expo_push_token: 'ExponentPushToken[t]', device_id: 'd', platform: 'ios' },
      ]);
      mockSendPush.mockResolvedValue(undefined);
    });

    it.each(['task-assigned', 'task-additional-agent-assigned', 'task-additional-agent-added', 'task-comment-added'])(
      'pushes %s with the task id from metadata, not the link',
      async (template) => {
        await triggerPushForNotification({
          ...baseNotification,
          template_name: template,
          link: taskLink,
          metadata: { taskId, projectId: '11111111-2222-4333-8444-555555555555' },
        });

        expect(mockSendPush).toHaveBeenCalledWith(
          [expect.objectContaining({ data: { taskId, url: `alga://project-task/${taskId}` } })],
          baseNotification.tenant,
        );
      },
    );

    it('reads metadata that arrived as a JSON string', async () => {
      await triggerPushForNotification({
        ...baseNotification,
        template_name: 'task-comment-added',
        link: taskLink,
        metadata: JSON.stringify({ taskId }) as unknown as Record<string, unknown>,
      });
      expect(mockSendPush).toHaveBeenCalledWith(
        [expect.objectContaining({ data: expect.objectContaining({ taskId }) })],
        baseNotification.tenant,
      );
    });

    it('pushes a user-mentioned notification only when the mention is on a task', async () => {
      await triggerPushForNotification({
        ...baseNotification,
        template_name: 'user-mentioned',
        link: taskLink,
        metadata: { taskId, entityType: 'task comment' },
      });
      expect(mockSendPush).toHaveBeenCalledWith(
        [expect.objectContaining({ data: expect.objectContaining({ taskId }) })],
        baseNotification.tenant,
      );

      mockSendPush.mockClear();
      mockGetActiveTokens.mockClear();
      await triggerPushForNotification({
        ...baseNotification,
        template_name: 'user-mentioned',
        link: 'https://app.example.com/msp/documents/abc',
        metadata: { documentId: 'abc' },
      });
      expect(mockGetActiveTokens).not.toHaveBeenCalled();
      expect(mockSendPush).not.toHaveBeenCalled();
    });

    it('pushes a ticket comment @mention', async () => {
      await triggerPushForNotification({
        ...baseNotification,
        template_name: 'user-mentioned-in-comment',
        link: null,
        metadata: { ticketId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', commentId: 'c1' },
      });
      expect(mockSendPush).toHaveBeenCalledWith(
        [expect.objectContaining({ data: { ticketId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' } })],
        baseNotification.tenant,
      );
    });

    it('prefers the ticket id in metadata over the link and still pushes without a link', async () => {
      await triggerPushForNotification({
        ...baseNotification,
        link: null,
        metadata: { ticketId: '99999999-8888-4777-8666-555555555555' },
      });
      expect(mockSendPush).toHaveBeenCalledWith(
        [expect.objectContaining({ data: { ticketId: '99999999-8888-4777-8666-555555555555' } })],
        baseNotification.tenant,
      );
    });
  });

  describe('SLA, board notification, and workflow-custom templates (F008)', () => {
    const ticketId = '12345678-1234-4123-8123-123456789abc';

    beforeEach(() => {
      mockGetActiveTokens.mockResolvedValue([
        { expo_push_token: 'ExponentPushToken[t]', device_id: 'd', platform: 'ios', push_priority_threshold: 'low' },
      ]);
      mockSendPush.mockResolvedValue(undefined);
    });

    it.each(['sla-warning', 'sla-breach', 'sla-escalation'])(
      'pushes %s using snake_case metadata.ticket_id even when link is omitted',
      async (template) => {
        await triggerPushForNotification({
          ...baseNotification,
          template_name: template,
          link: null,
          metadata: { ticket_id: ticketId.toUpperCase(), sla_template: template },
        });

        expect(mockSendPush).toHaveBeenCalledWith(
          [expect.objectContaining({ data: { ticketId } })],
          baseNotification.tenant,
        );
      },
    );

    it.each(['sla-warning', 'sla-breach', 'sla-escalation'])(
      'falls back to link extraction for %s when metadata has no ticket id',
      async (template) => {
        await triggerPushForNotification({
          ...baseNotification,
          template_name: template,
          link: `/msp/tickets/${ticketId}`,
          metadata: null,
        });

        expect(mockSendPush).toHaveBeenCalledWith(
          [expect.objectContaining({ data: { ticketId } })],
          baseNotification.tenant,
        );
      },
    );

    it.each(['ticket-board-customer-reply', 'ticket-board-unassigned-escalation'])(
      'pushes %s as a ticket notification',
      async (template) => {
        await triggerPushForNotification({
          ...baseNotification,
          template_name: template,
          link: `/msp/tickets/${ticketId}`,
          metadata: { ticketId },
        });

        expect(mockSendPush).toHaveBeenCalledWith(
          [expect.objectContaining({ data: { ticketId } })],
          baseNotification.tenant,
        );
      },
    );

    it('pushes workflow-custom as a ticket push when linked to a ticket via link or metadata', async () => {
      await triggerPushForNotification({
        ...baseNotification,
        template_name: 'workflow-custom',
        title: 'Ticket Escalated',
        message: 'Check ticket immediately',
        link: `/msp/tickets/${ticketId}`,
        metadata: { source: 'workflow', run_id: 'run-1' },
      });

      expect(mockSendPush).toHaveBeenCalledWith(
        [expect.objectContaining({
          title: 'Ticket Escalated',
          body: 'Check ticket immediately',
          data: { ticketId },
        })],
        baseNotification.tenant,
      );

      mockSendPush.mockClear();
      await triggerPushForNotification({
        ...baseNotification,
        template_name: 'workflow-custom',
        link: null,
        metadata: { source: 'workflow', ticket_id: ticketId },
      });

      expect(mockSendPush).toHaveBeenCalledWith(
        [expect.objectContaining({ data: { ticketId } })],
        baseNotification.tenant,
      );
    });

    it('pushes workflow-custom as a generic push when not linked to a ticket', async () => {
      await triggerPushForNotification({
        ...baseNotification,
        template_name: 'workflow-custom',
        title: 'Daily Summary',
        message: 'All jobs passed',
        link: '/msp/dashboard',
        metadata: { source: 'workflow', run_id: 'run-2' },
      });

      expect(mockSendPush).toHaveBeenCalledWith(
        [expect.objectContaining({
          title: 'Daily Summary',
          body: 'All jobs passed',
          data: { kind: 'generic', link: '/msp/dashboard', priority: 'normal' },
        })],
        baseNotification.tenant,
      );

      mockSendPush.mockClear();
      await triggerPushForNotification({
        ...baseNotification,
        template_name: 'workflow-custom',
        title: 'Ping',
        message: 'No link attached',
        link: null,
        metadata: { source: 'workflow' },
      });

      expect(mockSendPush).toHaveBeenCalledWith(
        [expect.objectContaining({
          data: { kind: 'generic', priority: 'normal' },
        })],
        baseNotification.tenant,
      );
    });

    it.each([
      'sla-warning',
      'sla-breach',
      'sla-escalation',
      'ticket-board-customer-reply',
      'ticket-board-unassigned-escalation',
      'workflow-custom',
    ])('honors per-device push_priority_threshold for %s', async (template) => {
      mockGetActiveTokens.mockResolvedValue([
        { expo_push_token: 'ExponentPushToken[low]', device_id: 'd1', platform: 'ios', push_priority_threshold: 'low' },
        { expo_push_token: 'ExponentPushToken[normal]', device_id: 'd2', platform: 'android', push_priority_threshold: 'normal' },
        { expo_push_token: 'ExponentPushToken[high]', device_id: 'd3', platform: 'ios', push_priority_threshold: 'high' },
      ]);

      await triggerPushForNotification({
        ...baseNotification,
        template_name: template,
        priority: 'normal',
        link: template === 'workflow-custom' ? null : `/msp/tickets/${ticketId}`,
      });

      expect(mockSendPush).toHaveBeenLastCalledWith(
        [
          expect.objectContaining({ to: 'ExponentPushToken[low]' }),
          expect.objectContaining({ to: 'ExponentPushToken[normal]' }),
        ],
        baseNotification.tenant,
      );

      await triggerPushForNotification({
        ...baseNotification,
        template_name: template,
        priority: 'high',
        link: template === 'workflow-custom' ? null : `/msp/tickets/${ticketId}`,
      });

      expect(mockSendPush).toHaveBeenLastCalledWith(
        [
          expect.objectContaining({ to: 'ExponentPushToken[low]' }),
          expect.objectContaining({ to: 'ExponentPushToken[normal]' }),
          expect.objectContaining({ to: 'ExponentPushToken[high]' }),
        ],
        baseNotification.tenant,
      );
    });
  });

  describe('meetsMinAppVersion', () => {
    it('accepts versions equal to or greater than the minimum (numeric semver comparison)', () => {
      expect(meetsMinAppVersion('2.1.0', '2.1.0')).toBe(true);
      expect(meetsMinAppVersion('v2.1.0', '2.1.0')).toBe(true);
      expect(meetsMinAppVersion('2.1.0+build.42', '2.1.0')).toBe(true);
      expect(meetsMinAppVersion('2.1.1', '2.1.0')).toBe(true);
      expect(meetsMinAppVersion('2.1.1-rc.1', '2.1.0')).toBe(true);
      expect(meetsMinAppVersion('2.10.0', '2.2.0')).toBe(true);
      expect(meetsMinAppVersion('3.0.0', '2.1.0')).toBe(true);
      expect(meetsMinAppVersion('2.1.0-rc.10', '2.1.0-rc.2')).toBe(true);
      expect(meetsMinAppVersion('2.1.0-alpha.1', '2.1.0-alpha')).toBe(true);
      expect(meetsMinAppVersion('2.1.0-alpha', '2.1.0-1')).toBe(true);
    });

    it('rejects versions below the minimum including pre-releases of the minimum', () => {
      expect(meetsMinAppVersion('2.0.0', '2.1.0')).toBe(false);
      expect(meetsMinAppVersion('2.0.9', '2.1.0')).toBe(false);
      expect(meetsMinAppVersion('1.9.9', '2.1.0')).toBe(false);
      expect(meetsMinAppVersion('2.1.0-rc.1', '2.1.0')).toBe(false);
      expect(meetsMinAppVersion('2.2.0', '2.10.0')).toBe(false);
      expect(meetsMinAppVersion('2.1.0-rc.2', '2.1.0-rc.10')).toBe(false);
    });

    it('fails closed for null, undefined, blank, or unparseable appVersion or minVersion', () => {
      expect(meetsMinAppVersion(null, '2.1.0')).toBe(false);
      expect(meetsMinAppVersion(undefined, '2.1.0')).toBe(false);
      expect(meetsMinAppVersion('', '2.1.0')).toBe(false);
      expect(meetsMinAppVersion('   ', '2.1.0')).toBe(false);
      expect(meetsMinAppVersion('not-a-version', '2.1.0')).toBe(false);
      expect(meetsMinAppVersion('2.1', '2.1.0')).toBe(false);
      expect(meetsMinAppVersion('02.1.0', '2.1.0')).toBe(false);
      expect(meetsMinAppVersion('2.1.0-', '2.1.0')).toBe(false);
      expect(meetsMinAppVersion('2.1.0+', '2.1.0')).toBe(false);
      expect(meetsMinAppVersion('9.9.9', '')).toBe(false);
      expect(meetsMinAppVersion('9.9.9', 'invalid')).toBe(false);
      expect(meetsMinAppVersion('9.9.9', '2.1')).toBe(false);
    });
  });

  describe('schedule entry due reminders', () => {
    const entryId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const interactionId = '11111111-2222-4333-8444-555555555555';
    const ticketId = '99999999-8888-4777-8666-555555555555';
    const originalMinVersionEnv = process.env[SCHEDULE_REMINDER_MIN_APP_VERSION_ENV];

    beforeEach(() => {
      delete process.env[SCHEDULE_REMINDER_MIN_APP_VERSION_ENV];
      mockSendPush.mockResolvedValue(undefined);
    });

    afterEach(() => {
      if (originalMinVersionEnv === undefined) {
        delete process.env[SCHEDULE_REMINDER_MIN_APP_VERSION_ENV];
      } else {
        process.env[SCHEDULE_REMINDER_MIN_APP_VERSION_ENV] = originalMinVersionEnv;
      }
    });

    it('defaults the minimum mobile app version strictly above 2.0.0', () => {
      expect(DEFAULT_SCHEDULE_REMINDER_MIN_APP_VERSION).toBe('2.1.0');
      expect(meetsMinAppVersion('2.0.0', DEFAULT_SCHEDULE_REMINDER_MIN_APP_VERSION)).toBe(false);
      expect(meetsMinAppVersion('2.1.0', DEFAULT_SCHEDULE_REMINDER_MIN_APP_VERSION)).toBe(true);
    });

    it.each(['schedule-entry-reminder', 'schedule-entry-reminder-now'])(
      'resolves %s to a schedule target without forwarding ticketId',
      (template) => {
        const target = resolvePushTarget({
          template_name: template,
          link: `/msp/tickets/${ticketId}`,
          metadata: {
            entryId,
            occurrenceStart: '2026-12-07T15:00:00.000Z',
            leadMinutes: template === 'schedule-entry-reminder-now' ? 0 : 15,
            workItemType: 'interaction',
            workItemId: interactionId,
            ticketId,
          },
        });

        expect(target).toEqual({
          kind: 'schedule',
          entryId,
          workItemType: 'interaction',
          workItemId: interactionId,
        });
        expect('ticketId' in (target as Record<string, unknown>)).toBe(false);
        expect('taskId' in (target as Record<string, unknown>)).toBe(false);
      },
    );

    it.each(['schedule-entry-reminder', 'schedule-entry-reminder-now'])(
      'sends %s push with schedule-reminder data and never leaks ticketId or taskId',
      async (template) => {
        mockGetActiveTokens.mockResolvedValue([
          {
            expo_push_token: 'ExponentPushToken[v210]',
            device_id: 'dev-new',
            platform: 'ios',
            app_version: '2.1.0',
            push_priority_threshold: 'low',
          },
        ]);

        await triggerPushForNotification({
          ...baseNotification,
          template_name: template,
          title: 'Call in 15 min: Confirm VPN',
          message: '3:00 PM · Ticket TK-1042',
          link: `/msp/tickets/${ticketId}`,
          metadata: {
            entryId,
            workItemType: 'interaction',
            workItemId: interactionId,
            ticketId,
          },
        });

        expect(mockSendPush).toHaveBeenCalledTimes(1);
        const [messages, tenant] = mockSendPush.mock.calls[0];
        expect(tenant).toBe(baseNotification.tenant);
        expect(messages).toHaveLength(1);
        expect(messages[0]).toMatchObject({
          to: 'ExponentPushToken[v210]',
          title: 'Call in 15 min: Confirm VPN',
          body: '3:00 PM · Ticket TK-1042',
          data: {
            kind: 'schedule-reminder',
            entryId,
            workItemType: 'interaction',
            workItemId: interactionId,
            url: 'alga://schedule',
            priority: 'normal',
          },
        });
        expect('ticketId' in messages[0].data).toBe(false);
        expect('taskId' in messages[0].data).toBe(false);
      },
    );

    it('accepts schedule reminder metadata serialized as a JSON string', async () => {
      mockGetActiveTokens.mockResolvedValue([
        {
          expo_push_token: 'ExponentPushToken[v210]',
          device_id: 'dev-new',
          platform: 'android',
          app_version: '2.1.0',
          push_priority_threshold: 'low',
        },
      ]);

      await triggerPushForNotification({
        ...baseNotification,
        template_name: 'schedule-entry-reminder',
        title: 'Ad-hoc in 5 min: Check backup',
        message: '9:00 AM · Check backup',
        link: `/msp/schedule?entryId=${entryId}`,
        metadata: JSON.stringify({
          entryId,
          workItemType: 'ad_hoc',
          workItemId: null,
        }),
      });

      expect(mockSendPush).toHaveBeenCalledWith(
        [expect.objectContaining({
          to: 'ExponentPushToken[v210]',
          data: {
            kind: 'schedule-reminder',
            entryId,
            workItemType: 'ad_hoc',
            workItemId: null,
            url: 'alga://schedule',
            priority: 'normal',
          },
        })],
        baseNotification.tenant,
      );
    });

    it('gates schedule reminders by app_version across mixed devices', async () => {
      mockGetActiveTokens.mockResolvedValue([
        { expo_push_token: 'ExponentPushToken[exact]', device_id: 'd1', platform: 'ios', app_version: '2.1.0', push_priority_threshold: 'low' },
        { expo_push_token: 'ExponentPushToken[patch]', device_id: 'd2', platform: 'ios', app_version: '2.1.1', push_priority_threshold: 'low' },
        { expo_push_token: 'ExponentPushToken[minor10]', device_id: 'd3', platform: 'android', app_version: '2.10.0', push_priority_threshold: 'low' },
        { expo_push_token: 'ExponentPushToken[major3]', device_id: 'd4', platform: 'ios', app_version: '3.0.0', push_priority_threshold: 'low' },
        { expo_push_token: 'ExponentPushToken[old200]', device_id: 'd5', platform: 'ios', app_version: '2.0.0', push_priority_threshold: 'low' },
        { expo_push_token: 'ExponentPushToken[old209]', device_id: 'd6', platform: 'android', app_version: '2.0.9', push_priority_threshold: 'low' },
        { expo_push_token: 'ExponentPushToken[rc]', device_id: 'd7', platform: 'ios', app_version: '2.1.0-rc.1', push_priority_threshold: 'low' },
        { expo_push_token: 'ExponentPushToken[null]', device_id: 'd8', platform: 'ios', app_version: null, push_priority_threshold: 'low' },
        { expo_push_token: 'ExponentPushToken[undef]', device_id: 'd9', platform: 'ios', push_priority_threshold: 'low' },
        { expo_push_token: 'ExponentPushToken[bad]', device_id: 'd10', platform: 'android', app_version: 'dev-build', push_priority_threshold: 'low' },
      ]);

      await triggerPushForNotification({
        ...baseNotification,
        template_name: 'schedule-entry-reminder',
        metadata: { entryId, workItemType: 'ticket', workItemId: ticketId, ticketId },
      });

      expect(mockSendPush).toHaveBeenCalledTimes(1);
      const sentTokens = mockSendPush.mock.calls[0][0].map((m: { to: string }) => m.to);
      expect(sentTokens).toEqual([
        'ExponentPushToken[exact]',
        'ExponentPushToken[patch]',
        'ExponentPushToken[minor10]',
        'ExponentPushToken[major3]',
      ]);
      expect(mockLoggerInfo).toHaveBeenCalledWith(
        '[PushDispatcher] Sent push notifications',
        expect.objectContaining({
          target: 'schedule',
          deviceCount: 4,
          filteredByThreshold: 0,
          filteredByVersion: 6,
          minAppVersion: '2.1.0',
        }),
      );
    });

    it('skips sendPushNotifications and logs counts when all devices are below the minimum version', async () => {
      mockGetActiveTokens.mockResolvedValue([
        { expo_push_token: 'ExponentPushToken[old]', device_id: 'd1', platform: 'ios', app_version: '2.0.0', push_priority_threshold: 'low' },
        { expo_push_token: 'ExponentPushToken[missing]', device_id: 'd2', platform: 'android', app_version: null, push_priority_threshold: 'low' },
      ]);

      await triggerPushForNotification({
        ...baseNotification,
        template_name: 'schedule-entry-reminder',
        metadata: { entryId, workItemType: 'ad_hoc', workItemId: null },
      });

      expect(mockSendPush).not.toHaveBeenCalled();
      expect(mockLoggerInfo).toHaveBeenCalledWith(
        '[PushDispatcher] All devices filtered out; skipping',
        expect.objectContaining({
          target: 'schedule',
          deviceCount: 2,
          filteredByThreshold: 0,
          filteredByVersion: 2,
          minAppVersion: '2.1.0',
        }),
      );
    });

    it('honors SCHEDULE_REMINDER_PUSH_MIN_APP_VERSION env override and fails closed if invalid', async () => {
      mockGetActiveTokens.mockResolvedValue([
        { expo_push_token: 'ExponentPushToken[v210]', device_id: 'd1', platform: 'ios', app_version: '2.1.0', push_priority_threshold: 'low' },
        { expo_push_token: 'ExponentPushToken[v220]', device_id: 'd2', platform: 'ios', app_version: '2.2.0', push_priority_threshold: 'low' },
      ]);

      process.env[SCHEDULE_REMINDER_MIN_APP_VERSION_ENV] = '2.2.0';
      await triggerPushForNotification({
        ...baseNotification,
        template_name: 'schedule-entry-reminder',
        metadata: { entryId, workItemType: 'ad_hoc', workItemId: null },
      });
      expect(mockSendPush).toHaveBeenCalledTimes(1);
      expect(mockSendPush.mock.calls[0][0].map((m: { to: string }) => m.to)).toEqual(['ExponentPushToken[v220]']);

      // Blank env falls back to default (2.1.0).
      mockSendPush.mockClear();
      process.env[SCHEDULE_REMINDER_MIN_APP_VERSION_ENV] = '   ';
      await triggerPushForNotification({
        ...baseNotification,
        template_name: 'schedule-entry-reminder',
        metadata: { entryId, workItemType: 'ad_hoc', workItemId: null },
      });
      expect(mockSendPush).toHaveBeenCalledTimes(1);
      expect(mockSendPush.mock.calls[0][0].map((m: { to: string }) => m.to)).toEqual([
        'ExponentPushToken[v210]',
        'ExponentPushToken[v220]',
      ]);

      // Invalid env value fails closed.
      mockSendPush.mockClear();
      process.env[SCHEDULE_REMINDER_MIN_APP_VERSION_ENV] = 'not-valid';
      await triggerPushForNotification({
        ...baseNotification,
        template_name: 'schedule-entry-reminder',
        metadata: { entryId, workItemType: 'ad_hoc', workItemId: null },
      });
      expect(mockSendPush).not.toHaveBeenCalled();
    });

    it('still enforces device push priority threshold for schedule reminders', async () => {
      mockGetActiveTokens.mockResolvedValue([
        { expo_push_token: 'ExponentPushToken[highOnly]', device_id: 'd1', platform: 'ios', app_version: '2.1.0', push_priority_threshold: 'high' },
        { expo_push_token: 'ExponentPushToken[normalOk]', device_id: 'd2', platform: 'android', app_version: '2.1.0', push_priority_threshold: 'normal' },
        { expo_push_token: 'ExponentPushToken[oldAll]', device_id: 'd3', platform: 'ios', app_version: '2.0.0', push_priority_threshold: 'low' },
      ]);

      await triggerPushForNotification({
        ...baseNotification,
        template_name: 'schedule-entry-reminder',
        priority: 'normal',
        metadata: { entryId, workItemType: 'ad_hoc', workItemId: null },
      });

      expect(mockSendPush).toHaveBeenCalledTimes(1);
      expect(mockSendPush.mock.calls[0][0].map((m: { to: string }) => m.to)).toEqual(['ExponentPushToken[normalOk]']);
      expect(mockLoggerInfo).toHaveBeenCalledWith(
        '[PushDispatcher] Sent push notifications',
        expect.objectContaining({
          deviceCount: 1,
          filteredByThreshold: 1,
          filteredByVersion: 1,
        }),
      );
    });

    it('does not version-gate ticket or task pushes even when app_version is missing or older', async () => {
      mockGetActiveTokens.mockResolvedValue([
        { expo_push_token: 'ExponentPushToken[old]', device_id: 'd1', platform: 'ios', app_version: '2.0.0', push_priority_threshold: 'low' },
        { expo_push_token: 'ExponentPushToken[null]', device_id: 'd2', platform: 'android', app_version: null, push_priority_threshold: 'low' },
      ]);

      await triggerPushForNotification(baseNotification);
      expect(mockSendPush).toHaveBeenCalledTimes(1);
      expect(mockSendPush.mock.calls[0][0].map((m: { to: string }) => m.to)).toEqual([
        'ExponentPushToken[old]',
        'ExponentPushToken[null]',
      ]);

      mockSendPush.mockClear();
      await triggerPushForNotification({
        ...baseNotification,
        template_name: 'task-assigned',
        metadata: { taskId: '33333333-4444-4555-8666-777777777777' },
      });
      expect(mockSendPush).toHaveBeenCalledTimes(1);
      expect(mockSendPush.mock.calls[0][0].map((m: { to: string }) => m.to)).toEqual([
        'ExponentPushToken[old]',
        'ExponentPushToken[null]',
      ]);
    });
  });
});
