import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@alga-psa/core/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { mockDeactivateInvalidTokens, mockSendPushNotificationsAsync } = vi.hoisted(() => ({
  mockDeactivateInvalidTokens: vi.fn(),
  mockSendPushNotificationsAsync: vi.fn(),
}));

vi.mock('../../../lib/pushNotifications/pushTokenService', () => ({
  deactivateInvalidTokens: (...args: unknown[]) => mockDeactivateInvalidTokens(...args),
}));

vi.mock('expo-server-sdk', () => {
  class MockExpo {
    chunkPushNotifications(messages: unknown[]) {
      return [messages];
    }
    sendPushNotificationsAsync(...args: unknown[]) {
      return mockSendPushNotificationsAsync(...args);
    }
    static isExpoPushToken(token: string) {
      return typeof token === 'string' && token.startsWith('ExponentPushToken[');
    }
  }
  return { default: MockExpo, __esModule: true };
});

import {
  sendPushNotifications,
  buildTicketPushMessage,
  buildGenericPushMessage,
  buildScheduleReminderPushMessage,
} from '../../../lib/pushNotifications/expoPushService';

describe('expoPushService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('buildTicketPushMessage', () => {
    it('builds a well-formed push message', () => {
      const msg = buildTicketPushMessage({
        expoPushToken: 'ExponentPushToken[abc]',
        title: 'Ticket Assigned',
        body: 'You were assigned ticket #42',
        ticketId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        tenant: 'tenant-1',
      });

      expect(msg).toEqual({
        to: 'ExponentPushToken[abc]',
        sound: 'default',
        title: 'Ticket Assigned',
        body: 'You were assigned ticket #42',
        data: {
          ticketId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          url: 'alga://ticket/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          // Defaults to 'normal' when the caller does not supply the configured priority.
          priority: 'normal',
        },
        priority: 'high',
        interruptionLevel: 'active',
        channelId: 'alga-priority-normal',
      });
    });

    it('maps the configured priority to OS delivery (task 35.9.2)', () => {
      const base = {
        expoPushToken: 'ExponentPushToken[abc]',
        title: 'T',
        body: 'B',
        ticketId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        tenant: 'tenant-1',
      };
      const high = buildTicketPushMessage({ ...base, priority: 'high' });
      expect(high).toMatchObject({ priority: 'high', interruptionLevel: 'time-sensitive', channelId: 'alga-priority-high', sound: 'default' });
      expect(high.data.priority).toBe('high');

      const low = buildTicketPushMessage({ ...base, priority: 'low' });
      expect(low).toMatchObject({ priority: 'normal', interruptionLevel: 'passive', channelId: 'alga-priority-low', sound: null });
      expect(low.data.priority).toBe('low');
    });

    it('carries the configured priority as payload metadata (task 29.8.46)', () => {
      const msg = buildTicketPushMessage({
        expoPushToken: 'ExponentPushToken[abc]',
        title: 'Ticket Assigned',
        body: 'You were assigned ticket #42',
        ticketId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        tenant: 'tenant-1',
        priority: 'high',
      });

      expect(msg.data.priority).toBe('high');
      expect(msg.priority).toBe('high');

      const low = buildTicketPushMessage({
        expoPushToken: 'ExponentPushToken[abc]',
        title: 'Ticket Assigned',
        body: 'You were assigned ticket #42',
        ticketId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        tenant: 'tenant-1',
        priority: 'low',
      });
      expect(low.data.priority).toBe('low');
    });
  });

  describe('buildGenericPushMessage', () => {
    it('builds a generic push message with default normal priority and omits ticket/task IDs', () => {
      const msg = buildGenericPushMessage({
        expoPushToken: 'ExponentPushToken[abc]',
        title: 'Workflow Alert',
        body: 'Maintenance window starting soon',
        tenant: 'tenant-1',
      });

      expect(msg).toEqual({
        to: 'ExponentPushToken[abc]',
        sound: 'default',
        title: 'Workflow Alert',
        body: 'Maintenance window starting soon',
        data: {
          kind: 'generic',
          priority: 'normal',
        },
        priority: 'high',
        interruptionLevel: 'active',
        channelId: 'alga-priority-normal',
      });
      expect(msg.data).not.toHaveProperty('ticketId');
      expect(msg.data).not.toHaveProperty('taskId');
      expect(msg.data).not.toHaveProperty('link');
    });

    it('maps high and low priorities to OS delivery fields identically to ticket messages', () => {
      const base = {
        expoPushToken: 'ExponentPushToken[abc]',
        title: 'Workflow Alert',
        body: 'Check queue',
        tenant: 'tenant-1',
      };

      const high = buildGenericPushMessage({ ...base, priority: 'high' });
      expect(high).toMatchObject({
        priority: 'high',
        interruptionLevel: 'time-sensitive',
        channelId: 'alga-priority-high',
        sound: 'default',
      });
      expect(high.data).toEqual({ kind: 'generic', priority: 'high' });

      const low = buildGenericPushMessage({ ...base, priority: 'low' });
      expect(low).toMatchObject({
        priority: 'normal',
        interruptionLevel: 'passive',
        channelId: 'alga-priority-low',
        sound: null,
      });
      expect(low.data).toEqual({ kind: 'generic', priority: 'low' });
    });

    it('includes optional link when non-empty and omits blank/null links', () => {
      const withLink = buildGenericPushMessage({
        expoPushToken: 'ExponentPushToken[abc]',
        title: 'Workflow Alert',
        body: 'See report',
        tenant: 'tenant-1',
        link: '/msp/reports/daily',
      });
      expect(withLink.data).toEqual({
        kind: 'generic',
        link: '/msp/reports/daily',
        priority: 'normal',
      });

      const withNullLink = buildGenericPushMessage({
        expoPushToken: 'ExponentPushToken[abc]',
        title: 'Workflow Alert',
        body: 'No link',
        tenant: 'tenant-1',
        link: null,
      });
      expect(withNullLink.data).toEqual({ kind: 'generic', priority: 'normal' });

      const withBlankLink = buildGenericPushMessage({
        expoPushToken: 'ExponentPushToken[abc]',
        title: 'Workflow Alert',
        body: 'Blank link',
        tenant: 'tenant-1',
        link: '   ',
      });
      expect(withBlankLink.data).toEqual({ kind: 'generic', priority: 'normal' });
    });
  });

  describe('buildScheduleReminderPushMessage', () => {
    const entryId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const workItemId = '11111111-2222-4333-8444-555555555555';

    it('builds a schedule reminder push message with no top-level ticketId or taskId', () => {
      const msg = buildScheduleReminderPushMessage({
        expoPushToken: 'ExponentPushToken[abc]',
        title: 'Call in 15 min: Reset VPN',
        body: '3:00 PM · Ticket TK-1042',
        entryId,
        workItemType: 'interaction',
        workItemId,
        tenant: 'tenant-1',
      });

      expect(msg).toEqual({
        to: 'ExponentPushToken[abc]',
        sound: 'default',
        title: 'Call in 15 min: Reset VPN',
        body: '3:00 PM · Ticket TK-1042',
        data: {
          kind: 'schedule-reminder',
          entryId,
          workItemType: 'interaction',
          workItemId,
          url: 'alga://schedule',
          priority: 'normal',
        },
        priority: 'high',
        interruptionLevel: 'active',
        channelId: 'alga-priority-normal',
      });
      expect('ticketId' in (msg.data as Record<string, unknown>)).toBe(false);
      expect('taskId' in (msg.data as Record<string, unknown>)).toBe(false);
    });

    it('preserves nullable workItemType and workItemId (e.g. ad_hoc entries)', () => {
      const adHoc = buildScheduleReminderPushMessage({
        expoPushToken: 'ExponentPushToken[abc]',
        title: 'Reminder starting now: Check backup',
        body: '9:00 AM · Check backup',
        entryId,
        workItemType: 'ad_hoc',
        workItemId: null,
        tenant: 'tenant-1',
      });

      expect(adHoc.data).toEqual({
        kind: 'schedule-reminder',
        entryId,
        workItemType: 'ad_hoc',
        workItemId: null,
        url: 'alga://schedule',
        priority: 'normal',
      });
      expect('ticketId' in (adHoc.data as Record<string, unknown>)).toBe(false);
      expect('taskId' in (adHoc.data as Record<string, unknown>)).toBe(false);

      const unknownWorkItem = buildScheduleReminderPushMessage({
        expoPushToken: 'ExponentPushToken[abc]',
        title: 'Reminder',
        body: 'Body',
        entryId,
        workItemType: null,
        workItemId: null,
        tenant: 'tenant-1',
      });

      expect(unknownWorkItem.data).toEqual({
        kind: 'schedule-reminder',
        entryId,
        workItemType: null,
        workItemId: null,
        url: 'alga://schedule',
        priority: 'normal',
      });
    });

    it('maps high, normal, and low priority to OS delivery settings', () => {
      const base = {
        expoPushToken: 'ExponentPushToken[abc]',
        title: 'Call in 15 min: Reset VPN',
        body: '3:00 PM',
        entryId,
        workItemType: 'ticket',
        workItemId,
        tenant: 'tenant-1',
      };

      const high = buildScheduleReminderPushMessage({ ...base, priority: 'high' });
      expect(high).toMatchObject({
        priority: 'high',
        interruptionLevel: 'time-sensitive',
        channelId: 'alga-priority-high',
        sound: 'default',
      });
      expect((high.data as Record<string, unknown>).priority).toBe('high');

      const normal = buildScheduleReminderPushMessage({ ...base, priority: 'normal' });
      expect(normal).toMatchObject({
        priority: 'high',
        interruptionLevel: 'active',
        channelId: 'alga-priority-normal',
        sound: 'default',
      });
      expect((normal.data as Record<string, unknown>).priority).toBe('normal');

      const low = buildScheduleReminderPushMessage({ ...base, priority: 'low' });
      expect(low).toMatchObject({
        priority: 'normal',
        interruptionLevel: 'passive',
        channelId: 'alga-priority-low',
        sound: null,
      });
      expect((low.data as Record<string, unknown>).priority).toBe('low');
    });
  });

  describe('sendPushNotifications', () => {
    it('sends messages and handles success', async () => {
      mockSendPushNotificationsAsync.mockResolvedValue([
        { status: 'ok', id: 'receipt-1' },
      ]);

      await sendPushNotifications(
        [{ to: 'ExponentPushToken[abc]', title: 'Test', body: 'Hello' }],
        'tenant-1',
      );

      expect(mockSendPushNotificationsAsync).toHaveBeenCalledTimes(1);
      expect(mockDeactivateInvalidTokens).not.toHaveBeenCalled();
    });

    it('deactivates tokens on DeviceNotRegistered error', async () => {
      mockSendPushNotificationsAsync.mockResolvedValue([
        { status: 'error', message: 'Device not registered', details: { error: 'DeviceNotRegistered' } },
      ]);
      mockDeactivateInvalidTokens.mockResolvedValue(undefined);

      await sendPushNotifications(
        [{ to: 'ExponentPushToken[expired]', title: 'Test', body: 'Hello' }],
        'tenant-1',
      );

      expect(mockDeactivateInvalidTokens).toHaveBeenCalledWith(
        'tenant-1',
        ['ExponentPushToken[expired]'],
      );
    });

    it('filters out invalid tokens', async () => {
      await sendPushNotifications(
        [{ to: 'not-a-valid-token', title: 'Test', body: 'Hello' }],
        'tenant-1',
      );

      expect(mockSendPushNotificationsAsync).not.toHaveBeenCalled();
    });

    it('handles send errors gracefully', async () => {
      mockSendPushNotificationsAsync.mockRejectedValue(new Error('Network error'));

      // Should not throw
      await sendPushNotifications(
        [{ to: 'ExponentPushToken[abc]', title: 'Test', body: 'Hello' }],
        'tenant-1',
      );
    });

    it('reports a per-device outcome so the test endpoint can explain failures', async () => {
      mockSendPushNotificationsAsync.mockResolvedValue([
        { status: 'ok', id: 'receipt-1' },
        { status: 'error', message: 'nope', details: { error: 'DeviceNotRegistered' } },
      ]);
      mockDeactivateInvalidTokens.mockResolvedValue(undefined);

      const results = await sendPushNotifications(
        [
          { to: 'ExponentPushToken[good]', title: 'T', body: 'B' },
          { to: 'ExponentPushToken[gone]', title: 'T', body: 'B' },
          { to: 'garbage', title: 'T', body: 'B' },
        ],
        'tenant-1',
      );

      expect(results).toEqual([
        { to: 'garbage', status: 'error', error: 'InvalidExpoPushToken' },
        { to: 'ExponentPushToken[good]', status: 'ok' },
        { to: 'ExponentPushToken[gone]', status: 'error', error: 'DeviceNotRegistered' },
      ]);
    });

    it('names an unreachable Expo service in the outcome', async () => {
      mockSendPushNotificationsAsync.mockRejectedValue(new Error('getaddrinfo ENOTFOUND exp.host'));

      const results = await sendPushNotifications(
        [{ to: 'ExponentPushToken[abc]', title: 'T', body: 'B' }],
        'tenant-1',
      );

      expect(results).toEqual([
        { to: 'ExponentPushToken[abc]', status: 'error', error: 'ExpoUnreachable: getaddrinfo ENOTFOUND exp.host' },
      ]);
    });
  });

  describe('buildTestPushMessage', () => {
    it('addresses the device and names the server it came from', async () => {
      const { buildTestPushMessage } = await import('../../../lib/pushNotifications/expoPushService');
      const msg = buildTestPushMessage('ExponentPushToken[abc]', 'alga.local');
      expect(msg.to).toBe('ExponentPushToken[abc]');
      expect(msg.body).toContain('alga.local');
      expect(msg.data).toEqual({ kind: 'push-test', priority: 'normal' });
    });
  });
});
