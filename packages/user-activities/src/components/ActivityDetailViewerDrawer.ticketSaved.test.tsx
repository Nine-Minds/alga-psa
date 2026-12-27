/* @vitest-environment jsdom */
/**
 * Ticket edits made in the activity drawer must refresh the activities list. The drawer hands
 * renderTicketDetails an `onSaved` callback (on both the main path and the notification
 * back-nav path) that invalidates the shared cache and bumps the shared invalidation version
 * the list subscribes to.
 */
import React from 'react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  ticketProps: [] as any[],
  navigateToTicket: null as null | ((id: string) => Promise<void>),
  navigateToDocument: null as null | ((id: string, name: string) => void),
  getBlockContent: vi.fn(),
  fetchActivities: vi.fn(),
  getScheduleEntries: vi.fn(),
  getScheduleEntryById: vi.fn(),
  popupProps: [] as any[],
  adHocProps: [] as any[],
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', async () => ({
  useTranslation: (await import('react-i18next')).useTranslation,
}));
vi.mock('@alga-psa/ui', () => ({ useDrawer: () => ({ openDrawer: vi.fn(), closeDrawer: vi.fn() }) }));
vi.mock('@alga-psa/ui/components/providers/TenantProvider', () => ({ useTenant: () => 'tenant-1' }));
vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: any) => <div>{children}</div>,
  AlertDescription: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, ...p }: any) => <button {...p}>{children}</button> }));
vi.mock('@alga-psa/ui/components/Spinner', () => ({ default: () => <div /> }));
vi.mock('@alga-psa/ui/editor', () => ({ RichTextViewer: ({ content }: any) => <div>{JSON.stringify(content)}</div>, TextEditor: () => null }));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  getErrorMessage: (value: any) => value.permissionError ?? value.actionError ?? 'err',
  handleError: vi.fn(),
  isActionMessageError: (value: any) => typeof value?.actionError === 'string',
  isActionPermissionError: (value: any) => typeof value?.permissionError === 'string',
  isReturnedActionError: (value: any) => typeof value?.actionError === 'string' || typeof value?.permissionError === 'string',
}));
vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({
  getCurrentUser: vi.fn(async () => ({ user_id: 'u1' })),
  getAllUsersBasic: vi.fn(async () => []),
}));
vi.mock('react-hot-toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@alga-psa/notifications/components/NotificationDetailView', () => ({
  NotificationDetailView: ({ onNavigateToTicket, onNavigateToDocument }: any) => {
    mocks.navigateToTicket = onNavigateToTicket;
    mocks.navigateToDocument = onNavigateToDocument;
    return <div data-testid="notification" />;
  },
}));
vi.mock('@alga-psa/notifications/actions/internal-notification-actions/internalNotificationActions', () => ({
  getNotificationByIdAction: vi.fn(async () => ({
    internal_notification_id: 'n1',
    title: 'N',
    message: 'M',
    type: 'info',
    is_read: false,
    user_id: 'u1',
    created_at: new Date().toISOString(),
  })),
}));
vi.mock('../actions/activityServerActions', () => ({ fetchActivities: mocks.fetchActivities }));
vi.mock('./AdHocDetailPanel', () => ({ AdHocDetailPanel: (props: any) => { mocks.adHocProps.push(props); return <div data-testid="ad-hoc-panel" />; } }));
vi.mock('./OpportunityActivityPanel', () => ({ OpportunityActivityPanel: () => null }));

const crossFeature = {
  getBlockContent: mocks.getBlockContent,
  getConsolidatedTicketData: vi.fn(async () => ({ ticket: { ticket_id: 't1' } })),
  getScheduleEntries: mocks.getScheduleEntries,
  getScheduleEntryById: mocks.getScheduleEntryById,
  renderEntryPopup: (props: any) => {
    mocks.popupProps.push(props);
    return <div data-testid="entry-popup" />;
  },
  renderTicketDetails: (props: any) => {
    mocks.ticketProps.push(props);
    return <div data-testid="ticket-details" />;
  },
};
vi.mock('@alga-psa/ui/context', () => ({ useActivityCrossFeature: () => crossFeature }));

import { ActivityDetailViewerDrawer } from './ActivityDetailViewerDrawer';
import { scheduleEntryToActivity } from '@alga-psa/types';
import { ActivitiesCacheProvider, useActivitiesInvalidationSignal } from '../hooks/ActivitiesCacheProvider';
import { useActivitiesCache } from '../hooks/useActivitiesCache';

/** Stands in for the list: reads from the shared cache and watches the shared version. */
let listApi: { getActivities: any; version: number } | null = null;
function ListProbe() {
  const { getActivities } = useActivitiesCache();
  const { version } = useActivitiesInvalidationSignal();
  listApi = { getActivities, version };
  return null;
}

const listFilters = { types: ['ticket'] } as any;

function renderDrawer(activityType: string, onActionComplete = vi.fn(), workItemType?: string, selection: { id?: string; scheduleEntryId?: string; occurrenceStart?: string } = {}) {
  render(
    <ActivitiesCacheProvider>
      <ListProbe />
      <ActivityDetailViewerDrawer
        activityType={activityType as any}
        activityId={selection.id ?? 'a1'}
        scheduleEntryId={selection.scheduleEntryId}
        occurrenceStart={selection.occurrenceStart}
        workItemType={workItemType}
        onClose={vi.fn()}
        onActionComplete={onActionComplete}
      />
    </ActivitiesCacheProvider>
  );
  return onActionComplete;
}

async function expectSavedCallbackRefreshes(props: any, onActionComplete: any) {
  expect(typeof props.onSaved).toBe('function');
  // Populate the shared cache as the list would.
  await act(async () => { await listApi!.getActivities(listFilters, 1, 10); });
  expect(mocks.fetchActivities).toHaveBeenCalledTimes(1);
  const versionBefore = listApi!.version;

  act(() => { props.onSaved(); });

  expect(listApi!.version).toBe(versionBefore + 1); // the list's refetch trigger
  await act(async () => { await listApi!.getActivities(listFilters, 1, 10); });
  expect(mocks.fetchActivities).toHaveBeenCalledTimes(2); // shared cache entry was invalidated
  expect(onActionComplete).not.toHaveBeenCalled(); // saving a ticket keeps the drawer open
}

const retryLabels = [
  ['en', 'Try again'],
  ['de', 'Erneut versuchen'],
  ['es', 'Reintentar'],
  ['fr', 'Réessayer'],
  ['it', 'Riprova'],
  ['nl', 'Opnieuw proberen'],
  ['pl', 'Spróbuj ponownie'],
  ['pt', 'Tentar novamente'],
  ['sv', 'Försök igen'],
  ['xx', '⟦Ŧřẏ ȧɠȧīƞ⟧'],
  ['yy', '〖Ŧřẏ ȧɠȧīƞ ····〗'],
] as const;

beforeAll(async () => {
  // Read packs at runtime to avoid adding a workspace dependency on server.
  const resources = Object.fromEntries(retryLabels.map(([locale]) => [locale, {
    'msp/user-activities': JSON.parse(readFileSync(path.resolve(
      __dirname, `../../../../server/public/locales/${locale}/msp/user-activities.json`,
    ), 'utf8')),
  }]));
  await i18n.use(initReactI18next).init({
    lng: 'en',
    fallbackLng: 'en',
    resources,
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
  });
});

beforeEach(async () => {
  await i18n.changeLanguage('en');
  mocks.ticketProps.length = 0;
  mocks.navigateToTicket = null;
  mocks.navigateToDocument = null;
  mocks.getBlockContent.mockReset();
  mocks.fetchActivities.mockReset().mockResolvedValue({ activities: [], totalCount: 0 });
  mocks.getScheduleEntries.mockReset();
  mocks.getScheduleEntryById.mockReset();
  mocks.popupProps.length = 0;
  mocks.adHocProps.length = 0;
});

describe('ActivityDetailViewerDrawer document read failure', () => {
  it.each(retryLabels)('offers a localized retry in %s and reloads the document', async (locale, retryLabel) => {
    await i18n.changeLanguage(locale);
    mocks.getBlockContent.mockResolvedValueOnce({ permissionError: 'Cannot read this document' });
    renderDrawer('document');
    await screen.findByText('Cannot read this document');

    const retry = screen.getByRole('button', { name: retryLabel });
    mocks.getBlockContent.mockResolvedValue({
      block_data: [{ type: 'paragraph', content: 'Recovered document content' }],
    });
    fireEvent.click(retry);

    await screen.findByText(/Recovered document content/);
    expect(mocks.getBlockContent).toHaveBeenCalledTimes(2);
    expect(mocks.getBlockContent).toHaveBeenLastCalledWith('a1');
    expect(screen.queryByText('Cannot read this document')).toBeNull();
    expect(screen.queryByRole('button', { name: retryLabel })).toBeNull();
  });

  it('shows the permission error for a directly opened document', async () => {
    mocks.getBlockContent.mockResolvedValue({ permissionError: 'Cannot read this document' });
    renderDrawer('document');
    await screen.findByText('Cannot read this document');
    expect(screen.queryByText('Edit')).toBeNull();
  });
  it.each(['permissionError', 'actionError'])('shows a returned %s instead of stale document content and can recover', async (key) => {
    mocks.getBlockContent.mockResolvedValue({ block_data: [{ type: 'paragraph', content: 'Stored document content' }] });
    renderDrawer('notification');
    await waitFor(() => expect(mocks.navigateToDocument).toBeTruthy());
    await act(async () => { mocks.navigateToDocument!('doc-1', 'Review document'); });
    await screen.findByText(/Stored document content/);

    mocks.getBlockContent.mockResolvedValue({ [key]: 'Document access is denied' });
    await act(async () => { mocks.navigateToDocument!('doc-1', 'Review document'); });
    await screen.findByText('Document access is denied');
    expect(screen.queryByText(/Stored document content/)).toBeNull();

    mocks.getBlockContent.mockResolvedValue({ block_data: [{ type: 'paragraph', content: 'Recovered document content' }] });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByTestId('notification');
    expect(screen.queryByText('Document access is denied')).toBeNull();
    await act(async () => { mocks.navigateToDocument!('doc-1', 'Review document'); });
    await screen.findByText(/Recovered document content/);
  });
});
afterEach(cleanup);

describe('ActivityDetailViewerDrawer ticket save signal', () => {
  it('renders a generic unavailable error when direct schedule lookup is rejected', async () => {
    mocks.getScheduleEntryById.mockResolvedValue({ actionError: 'Schedule results exceeded the work limit.' });
    renderDrawer('schedule', vi.fn(), 'ticket');
    await waitFor(() => expect(document.body.textContent).toContain('Failed to load activity details'));
    expect(document.body.textContent).not.toMatch(/work limit/i);
    expect(mocks.getScheduleEntryById).toHaveBeenCalledWith('a1', undefined);
    expect(mocks.getScheduleEntries).not.toHaveBeenCalled();
  });

  it('resolves a recurring activity by stored UUID and validated occurrence start, then disables mutations', async () => {
    const storedEntryId = '1b1aa72b-c97a-5071-8a68-c0caf4e1f601';
    const occurrenceStart = '2026-12-11T15:00:00.000Z';
    const activity = scheduleEntryToActivity({
      entry_id: `${storedEntryId}_${Date.parse(occurrenceStart)}`,
      original_entry_id: storedEntryId,
      tenant: 'tenant-1',
      work_item_id: null,
      work_item_type: 'ad_hoc',
      title: 'Daily service check',
      status: 'scheduled',
      scheduled_start: new Date(occurrenceStart),
      scheduled_end: new Date('2026-12-11T15:30:00.000Z'),
      assigned_user_ids: ['u1'],
      created_at: new Date('2026-12-01T00:00:00.000Z'),
      updated_at: new Date('2026-12-01T00:00:00.000Z'),
      is_recurring: true,
    } as any);
    mocks.getScheduleEntryById.mockResolvedValue({
      entry_id: activity.id,
      original_entry_id: storedEntryId,
      work_item_id: null,
      work_item_type: 'ad_hoc',
      title: 'Daily service check',
      notes: '',
      scheduled_start: new Date(occurrenceStart),
      scheduled_end: new Date('2026-12-11T15:30:00.000Z'),
      status: 'scheduled',
      assigned_user_ids: ['u1'],
    });

    renderDrawer('schedule', vi.fn(), activity.workItemType, {
      id: activity.id,
      scheduleEntryId: activity.originalEntryId,
      occurrenceStart: activity.occurrenceStart,
    });

    await waitFor(() => expect(mocks.popupProps).toHaveLength(1));
    expect(mocks.getScheduleEntryById).toHaveBeenCalledWith(storedEntryId, occurrenceStart);
    expect(mocks.getScheduleEntries).not.toHaveBeenCalled();
    expect(mocks.adHocProps).toHaveLength(0);
    expect(mocks.popupProps[0]).toMatchObject({
      canModifySchedule: false,
      viewOnly: true,
      event: {
        entry_id: `${storedEntryId}_${Date.parse(occurrenceStart)}`,
        original_entry_id: storedEntryId,
        scheduled_start: new Date(occurrenceStart),
        scheduled_end: new Date('2026-12-11T15:30:00.000Z'),
      },
    });
  });

  it('resolves ordinary ticket linked detail by its stored UUID through authorized direct lookup', async () => {
    const ordinaryId = '1b1aa72b-c97a-5071-8a68-c0caf4e1f601';
    mocks.getScheduleEntryById.mockResolvedValue({ entry_id: ordinaryId, title: 'One off', scheduled_start: new Date(), scheduled_end: new Date(), assigned_user_ids: [] });
    renderDrawer('schedule', vi.fn(), 'ticket', { id: ordinaryId });
    await waitFor(() => expect(mocks.popupProps).toHaveLength(1));
    expect(mocks.getScheduleEntryById).toHaveBeenCalledWith(ordinaryId, undefined);
    expect(mocks.getScheduleEntries).not.toHaveBeenCalled();
    expect(mocks.popupProps[0].viewOnly).toBe(false);
  });

  it('does not fall back to a calendar scan when direct lookup denies access', async () => {
    mocks.getScheduleEntryById.mockResolvedValue(null);
    renderDrawer('schedule', vi.fn(), 'ticket', { id: '1b1aa72b-c97a-5071-8a68-c0caf4e1f601' });
    await waitFor(() => expect(document.body.textContent).toContain('Failed to load activity details'));
    expect(mocks.getScheduleEntries).not.toHaveBeenCalled();
    expect(mocks.popupProps).toHaveLength(0);
  });

  it('keeps dateless ad-hoc details on their direct entry lookup path', async () => {
    renderDrawer('schedule', vi.fn(), 'ad_hoc', { id: 'dateless-ad-hoc-entry' });
    await waitFor(() => expect(mocks.adHocProps).toHaveLength(1));
    expect(mocks.adHocProps[0].activityId).toBe('dateless-ad-hoc-entry');
    expect(mocks.getScheduleEntries).not.toHaveBeenCalled();
    expect(mocks.getScheduleEntryById).not.toHaveBeenCalled();
  });

  it('rejects malformed occurrence identity without trying a master-series lookup', async () => {
    renderDrawer('schedule', vi.fn(), 'ad_hoc', {
      id: '1b1aa72b-c97a-5071-8a68-c0caf4e1f601_1797001200000',
      scheduleEntryId: '1b1aa72b-c97a-5071-8a68-c0caf4e1f601',
      occurrenceStart: 'not-an-instant',
    });
    await waitFor(() => expect(document.body.textContent).toContain('Failed to load activity details'));
    expect(mocks.getScheduleEntryById).not.toHaveBeenCalled();
    expect(mocks.getScheduleEntries).not.toHaveBeenCalled();
    expect(mocks.adHocProps).toHaveLength(0);
    expect(mocks.popupProps).toHaveLength(0);
  });

  it('main path: passes onSaved that refreshes the list', async () => {
    const onActionComplete = renderDrawer('ticket');
    await waitFor(() => expect(mocks.ticketProps.length).toBeGreaterThan(0));
    await expectSavedCallbackRefreshes(mocks.ticketProps.at(-1), onActionComplete);
  });

  it('notification back-nav path: passes onSaved that refreshes the list', async () => {
    const onActionComplete = renderDrawer('notification');
    await waitFor(() => expect(mocks.navigateToTicket).toBeTruthy());
    await act(async () => { await mocks.navigateToTicket!('t1'); });
    await waitFor(() => expect(mocks.ticketProps.length).toBeGreaterThan(0));
    await expectSavedCallbackRefreshes(mocks.ticketProps.at(-1), onActionComplete);
  });
});
