import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock dependencies before importing the module under test
vi.mock('@alga-psa/core/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const mockGetActiveTokens = vi.fn();
const mockSendPush = vi.fn();

vi.mock('../../../lib/pushNotifications/pushTokenService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/pushNotifications/pushTokenService')>()),
  getActivePushTokensForUser: (...args: unknown[]) => mockGetActiveTokens(...args),
}));

vi.mock('../../../lib/pushNotifications/expoPushService', () => ({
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
  buildGenericPushMessage: (params: { expoPushToken: string; title: string; body: string; tenant: string; priority?: string; link?: string | null }) => ({
    to: params.expoPushToken,
    title: params.title,
    body: params.body,
    data: {
      kind: 'generic',
      ...(params.link?.trim() ? { link: params.link.trim() } : {}),
      priority: params.priority ?? 'normal',
    },
  }),
  sendPushNotifications: (...args: unknown[]) => mockSendPush(...args),
}));

import { triggerPushForNotification } from '../../../lib/pushNotifications/pushNotificationDispatcher';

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
});
