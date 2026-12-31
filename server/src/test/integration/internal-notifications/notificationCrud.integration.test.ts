import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import {
  createTestUser,
  cleanupNotifications,
  cleanupPreferences
} from '../../helpers/notificationTestHelpers';

import type { InternalNotification } from '@alga-psa/notifications';

// The actions live in @alga-psa/notifications and import the broadcaster
// relatively and the DB via @alga-psa/db — mock those seams, not server/src.
vi.mock('@alga-psa/notifications/realtime/internalNotificationBroadcaster', () => ({
  broadcastNotification: vi.fn().mockResolvedValue(undefined),
  broadcastNotificationRead: vi.fn().mockResolvedValue(undefined),
  broadcastAllNotificationsRead: vi.fn().mockResolvedValue(undefined),
  broadcastUnreadCount: vi.fn().mockResolvedValue(undefined)
}));

let testDb: Knex;
let testTenantId: string;
let testUserId: string;
let categoryId: number;
let subtypeId: number;
let templateName: string;

const { createTenantKnexMock } = vi.hoisted(() => ({
  createTenantKnexMock: vi.fn(async () => ({ knex: testDb, tenant: testTenantId }))
}));

// The actions are wrapped in withAuth and derive tenant/user from the
// session; inject the test user as the authenticated session user.
// The actions barrel also pulls in tenant-settings/user-query actions, which
// wrap exports in withOptionalAuth at module scope — the mock must provide it
// or the import of '@alga-psa/notifications/actions' fails before any test runs.
vi.mock('@alga-psa/auth', () => {
  const withSessionUser = (fn: any) => async (...args: any[]) =>
    fn(
      { user_id: testUserId, tenant: testTenantId, user_type: 'internal', roles: [] },
      { tenant: testTenantId },
      ...args
    );
  return {
    withAuth: withSessionUser,
    withOptionalAuth: withSessionUser,
    hasPermission: async () => true,
  };
});

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: createTenantKnexMock,
    getConnection: vi.fn(async () => testDb)
  };
});

import {
  broadcastNotification,
  broadcastNotificationRead,
  broadcastAllNotificationsRead
} from '@alga-psa/notifications/realtime/internalNotificationBroadcaster';

let createNotificationFromTemplateAction: typeof import('@alga-psa/notifications/actions')['createNotificationFromTemplateAction'];
let getNotificationsAction: typeof import('@alga-psa/notifications/actions')['getNotificationsAction'];
let getUnreadCountAction: typeof import('@alga-psa/notifications/actions')['getUnreadCountAction'];
let markAsReadAction: typeof import('@alga-psa/notifications/actions')['markAsReadAction'];
let markAllAsReadAction: typeof import('@alga-psa/notifications/actions')['markAllAsReadAction'];
let deleteNotificationAction: typeof import('@alga-psa/notifications/actions')['deleteNotificationAction'];

describe('Internal notification CRUD (integration)', () => {
  beforeAll(async () => {
    const actions = await import('@alga-psa/notifications/actions');
    createNotificationFromTemplateAction = actions.createNotificationFromTemplateAction;
    getNotificationsAction = actions.getNotificationsAction;
    getUnreadCountAction = actions.getUnreadCountAction;
    markAsReadAction = actions.markAsReadAction;
    markAllAsReadAction = actions.markAllAsReadAction;
    deleteNotificationAction = actions.deleteNotificationAction;

    testDb = await createTestDbConnection();
    await testDb.migrate.latest();
    testTenantId = uuidv4();
    templateName = `crud-template-${Date.now()}`;

    await testDb('tenants').insert({
      tenant: testTenantId,
      client_name: 'CRUD Tenant',
      email: 'crud@example.com',
      created_at: new Date(),
      updated_at: new Date()
    });

    const user = await createTestUser(testDb, testTenantId, { user_type: 'client' });
    testUserId = user.user_id;

    const categoryRows = await testDb('internal_notification_categories')
      .insert({
        name: `crud-category-${uuidv4()}`,
        description: 'CRUD test category',
        is_enabled: true,
        is_default_enabled: true,
        available_for_client_portal: true
      })
      .returning('internal_notification_category_id');
    const categoryRow = Array.isArray(categoryRows) ? categoryRows[0] : categoryRows;
    categoryId = typeof categoryRow === 'number' ? categoryRow : categoryRow.internal_notification_category_id;

    const subtypeRows = await testDb('internal_notification_subtypes')
      .insert({
        internal_category_id: categoryId,
        name: `crud-subtype-${uuidv4()}`,
        description: 'CRUD subtype',
        is_enabled: true,
        is_default_enabled: true,
        available_for_client_portal: true
      })
      .returning('internal_notification_subtype_id');
    const subtypeRow = Array.isArray(subtypeRows) ? subtypeRows[0] : subtypeRows;
    subtypeId = typeof subtypeRow === 'number' ? subtypeRow : subtypeRow.internal_notification_subtype_id;

    await testDb('internal_notification_templates').insert([
      {
        name: templateName,
        language_code: 'en',
        title: 'Ticket {{ticketId}} assigned',
        message: 'Ticket {{ticketTitle}} assigned',
        subtype_id: subtypeId
      },
      {
        name: templateName,
        language_code: 'es',
        title: 'Ticket {{ticketId}} asignado',
        message: 'Ticket {{ticketTitle}} asignado',
        subtype_id: subtypeId
      }
    ]);
  });

  beforeEach(async () => {
    createTenantKnexMock.mockClear();
    await cleanupNotifications(testDb, testTenantId);
    await cleanupPreferences(testDb, testTenantId, testUserId);
    await testDb('user_preferences').where({ tenant: testTenantId, user_id: testUserId }).delete();

    await testDb('internal_notification_categories')
      .where({ internal_notification_category_id: categoryId })
      .update({ is_enabled: true, is_default_enabled: true });

    await testDb('internal_notification_subtypes')
      .where({ internal_notification_subtype_id: subtypeId })
      .update({ is_enabled: true, is_default_enabled: true });

    vi.mocked(broadcastNotification).mockClear();
    vi.mocked(broadcastNotificationRead).mockClear();
    vi.mocked(broadcastAllNotificationsRead).mockClear();
  });

  afterAll(async () => {
    await cleanupNotifications(testDb, testTenantId);
    await cleanupPreferences(testDb, testTenantId);
    await testDb('user_preferences').where({ tenant: testTenantId }).delete();
    await testDb('internal_notification_templates').where({ name: templateName }).delete();
    await testDb('internal_notification_subtypes').where({ internal_notification_subtype_id: subtypeId }).delete();
    await testDb('internal_notification_categories').where({ internal_notification_category_id: categoryId }).delete();
    await testDb('users').where({ tenant: testTenantId }).delete();
    await testDb('tenants').where({ tenant: testTenantId }).delete();
    await testDb.destroy();
  });

  async function createNotification(data: Partial<Record<string, unknown>> = {}) {
    return createNotificationFromTemplateAction({
      tenant: testTenantId,
      user_id: testUserId,
      template_name: templateName,
      data: {
        ticketId: data.ticketId ?? uuidv4(),
        ticketTitle: data.ticketTitle ?? 'Ticket title'
      },
      type: (data.type as any) ?? 'info',
      category: (data.category as string) ?? 'integration',
      metadata: data.metadata ?? undefined,
      link: data.link ?? undefined
    });
  }

  async function fetchNotifications(): Promise<InternalNotification[]> {
    const response = await getNotificationsAction({
      tenant: testTenantId,
      user_id: testUserId
    });
    return response.notifications as InternalNotification[];
  }

  it('creates notification with metadata and default locale', async () => {
    const result = await createNotification({
      ticketId: 'T-500',
      ticketTitle: 'Integration Ticket',
      metadata: { scope: 'crud-test' },
      link: '/tickets/T-500'
    });

    expect(result).toBeTruthy();
    expect(result?.language_code).toBe('en');
    expect(result?.link).toBe('/tickets/T-500');
    expect(broadcastNotification).toHaveBeenCalledTimes(1);

    const stored = (await fetchNotifications())[0];
    expect(stored.title).toBe('Ticket T-500 assigned');
  });

  it('supports locale preference during creation', async () => {
    await testDb('user_preferences').insert({
      tenant: testTenantId,
      user_id: testUserId,
      setting_name: 'locale',
      setting_value: JSON.stringify('es'),
      updated_at: new Date()
    });

    await createNotification({ ticketId: 'T-600', ticketTitle: 'Servidor' });

    const stored = (await fetchNotifications())[0];
    expect(stored.language_code).toBe('es');
    expect(stored.title).toBe('Ticket T-600 asignado');
  });

  it('paginates and filters notifications', async () => {
    const ids: number[] = [];
    for (let index = 0; index < 3; index++) {
      const created = await createNotification({ ticketTitle: `Ticket ${index}` });
      ids.push(created!.internal_notification_id);
    }

    await markAsReadAction(testTenantId, testUserId, ids[0]);

    const page = await getNotificationsAction({
      tenant: testTenantId,
      user_id: testUserId,
      limit: 2,
      offset: 0
    });
    expect(page.notifications).toHaveLength(2);
    expect(page.has_more).toBe(true);

    const unread = await getNotificationsAction({
      tenant: testTenantId,
      user_id: testUserId,
      is_read: false
    });
    expect(unread.notifications.every(n => !n.is_read)).toBe(true);
  });

  it('counts the filtered total and the unfiltered badges in one read', async () => {
    const first = await createNotification({ category: 'integration' });
    await createNotification({ category: 'integration' });
    await createNotification({ category: 'other' });
    await markAsReadAction(testTenantId, testUserId, first!.internal_notification_id);

    // A filter that matches nothing on the page still reports the user's badges.
    const filtered = await getNotificationsAction({
      tenant: testTenantId,
      user_id: testUserId,
      is_read: true,
      category: 'other',
      limit: 5,
    });
    expect(filtered.notifications).toHaveLength(0);
    expect(filtered.total).toBe(0);
    expect(filtered.unread_count).toBe(2);

    const unreadIntegration = await getNotificationsAction({
      tenant: testTenantId,
      user_id: testUserId,
      is_read: false,
      category: 'integration',
      limit: 1,
    });
    expect(unreadIntegration.total).toBe(1);
    expect(unreadIntegration.notifications).toHaveLength(1);
    expect(unreadIntegration.has_more).toBe(false);
    expect(unreadIntegration.unread_count).toBe(2);
    expect(typeof unreadIntegration.unread_high).toBe('number');
  });

  it('derives the badges from a short unfiltered first page and counts for full or later pages', async () => {
    const empty = await getNotificationsAction({ tenant: testTenantId, user_id: testUserId, limit: 5 });
    expect(empty).toMatchObject({ total: 0, unread_count: 0, unread_high: 0, has_more: false });

    const first = await createNotification({ category: 'integration' });
    await createNotification({ category: 'other' });
    await createNotification({ category: 'other' });
    await markAsReadAction(testTenantId, testUserId, first!.internal_notification_id);

    const short = await getNotificationsAction({ tenant: testTenantId, user_id: testUserId, limit: 5 });
    expect(short.notifications).toHaveLength(3);
    expect(short).toMatchObject({ total: 3, unread_count: 2, has_more: false });

    // Exactly full: the aggregate answers, and has_more reflects nothing beyond.
    const full = await getNotificationsAction({ tenant: testTenantId, user_id: testUserId, limit: 3 });
    expect(full).toMatchObject({ total: 3, unread_count: 2, has_more: false });

    // A later page past the end still reports the badges.
    const later = await getNotificationsAction({ tenant: testTenantId, user_id: testUserId, limit: 3, offset: 3 });
    expect(later.notifications).toHaveLength(0);
    expect(later).toMatchObject({ total: 3, unread_count: 2 });
  });

  it('returns unread counts with category breakdown', async () => {
    await createNotification({ category: 'integration' });
    const readNotification = await createNotification({ category: 'integration' });
    await markAsReadAction(testTenantId, testUserId, readNotification!.internal_notification_id);
    await createNotification({ category: 'other' });

    const counts = await getUnreadCountAction(testTenantId, testUserId, true);
    expect(counts.unread_count).toBe(2);
    expect(counts.by_category?.integration).toBe(1);
    expect(counts.by_category?.other).toBe(1);
  });

  it('marks notification as read with timestamp and broadcast', async () => {
    const notification = await createNotification();
    const updated = await markAsReadAction(testTenantId, testUserId, notification!.internal_notification_id);
    expect(updated.is_read).toBe(true);
    expect(updated.read_at).toBeTruthy();
    expect(broadcastNotificationRead).toHaveBeenCalledWith(testTenantId, testUserId, notification!.internal_notification_id);
  });

  it('marks all notifications as read and soft deletes', async () => {
    const notification = await createNotification();
    const bulk = await markAllAsReadAction(testTenantId, testUserId);
    expect(bulk.updated_count).toBeGreaterThanOrEqual(1);
    expect(broadcastAllNotificationsRead).toHaveBeenCalledTimes(1);

    await deleteNotificationAction(testTenantId, testUserId, notification!.internal_notification_id);
    const remaining = await fetchNotifications();
    expect(remaining.find(n => n.internal_notification_id === notification!.internal_notification_id)).toBeUndefined();
  });
});
