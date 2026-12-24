// @vitest-environment jsdom
/**
 * Self-approval refusal reaches the user. The server refuses an approver's own sheet and RETURNS the
 * refusal (`permissionError` payload, as `timeSheetActionErrorFrom` produces it). From the approvals
 * drawer (Approve, Request Changes) and from Bulk Approve the refusal must render as visible text,
 * and nothing may be refreshed or closed as if the action had succeeded.
 */
import React, { useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { Toaster } from 'react-hot-toast';

import { timeSheetActionErrorFrom } from '../../../actions/timeSheetActionErrors';

// What the server really returns: the engine throws the refusal inside the row-locked transaction, and the
// action boundary maps it. Built by the real mapper so this test cannot drift from the server's shape.
const SELF_APPROVAL_REFUSAL = timeSheetActionErrorFrom(
  new Error('Permission denied: Cannot approve your own time submissions'),
);
const REFUSAL_TEXT = /approvers cannot approve their own time/i;

const mocks = vi.hoisted(() => {
  const t = (key: string, options?: string | Record<string, any>) => {
    if (typeof options === 'string') return options;
    const template = options?.defaultValue ?? key;
    return template.replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) => String(options?.[name] ?? ''));
  };
  const drawer = {
    content: null as unknown,
    listeners: new Set<() => void>(),
    set(content: unknown) {
      drawer.content = content;
      drawer.listeners.forEach((l) => l());
    },
  };
  return {
    t,
    drawer,
    fetchTimeSheetsForApproval: vi.fn(),
    bulkApproveTimeSheets: vi.fn(),
    approveTimeSheet: vi.fn(),
    requestChangesForTimeSheet: vi.fn(),
    fetchTimeSheetComments: vi.fn(),
    reverseTimeSheetApproval: vi.fn(),
    fetchTimeEntriesForTimeSheet: vi.fn(),
    fetchWorkItemsForTimeSheet: vi.fn(),
    updateTimeEntryApprovalStatus: vi.fn(),
    addCommentToTimeSheet: vi.fn(),
  };
});

vi.mock('../../../actions/timeSheetActions', () => ({
  fetchTimeSheetsForApproval: (...a: unknown[]) => mocks.fetchTimeSheetsForApproval(...a),
  bulkApproveTimeSheets: (...a: unknown[]) => mocks.bulkApproveTimeSheets(...a),
  approveTimeSheet: (...a: unknown[]) => mocks.approveTimeSheet(...a),
  requestChangesForTimeSheet: (...a: unknown[]) => mocks.requestChangesForTimeSheet(...a),
  fetchTimeSheetComments: (...a: unknown[]) => mocks.fetchTimeSheetComments(...a),
  reverseTimeSheetApproval: (...a: unknown[]) => mocks.reverseTimeSheetApproval(...a),
  addCommentToTimeSheet: (...a: unknown[]) => mocks.addCommentToTimeSheet(...a),
}));

vi.mock('../../../actions/timeEntryActions', () => ({
  fetchTimeEntriesForTimeSheet: (...a: unknown[]) => mocks.fetchTimeEntriesForTimeSheet(...a),
  fetchWorkItemsForTimeSheet: (...a: unknown[]) => mocks.fetchWorkItemsForTimeSheet(...a),
  updateTimeEntryApprovalStatus: (...a: unknown[]) => mocks.updateTimeEntryApprovalStatus(...a),
}));

vi.mock('@alga-psa/teams/hooks', () => ({ useTeamAuth: () => ({ isManager: true }) }));

// The drawer chrome is not under test: the provider's content is rendered in place.
vi.mock('@alga-psa/ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useDrawer: () => ({
    openDrawer: (content: unknown) => mocks.drawer.set(content),
    closeDrawer: () => mocks.drawer.set(null),
  }),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: mocks.t }),
  useFormatters: () => ({
    locale: 'en',
    dateFormat: { dateOrder: 'mdy', timeFormat: '12h' },
    formatDate: (value: Date | string) => new Date(value).toISOString().slice(0, 10),
  }),
}));

vi.mock('../time-entry/time-sheet/TimeEntryChangeRequestFeedback', () => ({
  TimeEntryChangeRequestIndicator: () => null,
  TimeEntryChangeRequestPanel: () => null,
}));

import ManagerApprovalDashboard from './ManagerApprovalDashboard';

const currentUser = { user_id: 'approver-1', first_name: 'Ada', last_name: 'Approver' } as any;

const ownSheet = {
  id: 'sheet-own',
  user_id: 'approver-1',
  employee_name: 'Ada Approver',
  approval_status: 'SUBMITTED',
  time_period: { start_date: '2026-12-01', end_date: '2026-12-07' },
};

function DrawerSlot() {
  const content = useSyncExternalStore(
    (cb) => { mocks.drawer.listeners.add(cb); return () => mocks.drawer.listeners.delete(cb); },
    () => mocks.drawer.content,
  );
  return <div data-testid="drawer-slot">{content as React.ReactNode}</div>;
}

function renderDashboard() {
  return render(
    <>
      <Toaster />
      <ManagerApprovalDashboard currentUser={currentUser} />
      <DrawerSlot />
    </>,
  );
}

async function openOwnSheetDrawer() {
  fireEvent.click(await screen.findByText('Ada Approver'));
  await screen.findByRole('button', { name: 'Request Changes' });
}

describe('self-approval refusal is visible in the approvals UI', () => {
  beforeEach(() => {
    // jsdom has no matchMedia; the real Toaster reads prefers-reduced-motion.
    window.matchMedia = ((query: string) => ({
      matches: false, media: query, onchange: null,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    mocks.drawer.content = null;
    mocks.fetchTimeSheetsForApproval.mockResolvedValue([ownSheet]);
    mocks.fetchTimeEntriesForTimeSheet.mockResolvedValue([]);
    mocks.fetchTimeSheetComments.mockResolvedValue([]);
    mocks.fetchWorkItemsForTimeSheet.mockResolvedValue([]);
    mocks.approveTimeSheet.mockResolvedValue(SELF_APPROVAL_REFUSAL);
    mocks.requestChangesForTimeSheet.mockResolvedValue(SELF_APPROVAL_REFUSAL);
    mocks.bulkApproveTimeSheets.mockResolvedValue(SELF_APPROVAL_REFUSAL);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('drawer Approve renders the refusal and leaves the drawer open', async () => {
    renderDashboard();
    await openOwnSheetDrawer();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));

    expect(await screen.findByText(REFUSAL_TEXT)).toBeInTheDocument();
    expect(mocks.approveTimeSheet).toHaveBeenCalledWith('sheet-own', 'approver-1');
    expect(screen.getByTestId('drawer-slot')).not.toBeEmptyDOMElement();
    expect(mocks.fetchTimeSheetsForApproval).toHaveBeenCalledTimes(1);
  });

  it('drawer Request Changes renders the refusal and leaves the drawer open', async () => {
    renderDashboard();
    await openOwnSheetDrawer();
    fireEvent.click(screen.getByRole('button', { name: 'Request Changes' }));

    expect(await screen.findByText(REFUSAL_TEXT)).toBeInTheDocument();
    expect(mocks.requestChangesForTimeSheet).toHaveBeenCalledWith('sheet-own', 'approver-1');
    expect(screen.getByTestId('drawer-slot')).not.toBeEmptyDOMElement();
    expect(mocks.fetchTimeSheetsForApproval).toHaveBeenCalledTimes(1);
  });

  it('Bulk Approve Selected renders the refusal and keeps the selection', async () => {
    renderDashboard();
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(await screen.findByRole('button', { name: /Bulk Approve Selected/ }));

    expect(await screen.findByText(REFUSAL_TEXT)).toBeInTheDocument();
    expect(mocks.bulkApproveTimeSheets).toHaveBeenCalledWith(['sheet-own'], 'approver-1');
    await waitFor(() => expect(screen.getByText(/1 selected/)).toBeInTheDocument());
    expect(mocks.fetchTimeSheetsForApproval).toHaveBeenCalledTimes(1);
  });

  describe('a refusal that is thrown instead of returned never leaves the click silent', () => {
    const GENERIC_TEXT = /could not be completed/i;

    it('drawer Approve', async () => {
      mocks.approveTimeSheet.mockRejectedValue(new Error('An error occurred in the Server Components render.'));
      renderDashboard();
      await openOwnSheetDrawer();
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));

      expect(await screen.findByText(GENERIC_TEXT)).toBeInTheDocument();
      expect(screen.getByTestId('drawer-slot')).not.toBeEmptyDOMElement();
    });

    it('drawer Request Changes', async () => {
      mocks.requestChangesForTimeSheet.mockRejectedValue(new Error('An error occurred in the Server Components render.'));
      renderDashboard();
      await openOwnSheetDrawer();
      fireEvent.click(screen.getByRole('button', { name: 'Request Changes' }));

      expect(await screen.findByText(GENERIC_TEXT)).toBeInTheDocument();
    });

    it('Bulk Approve Selected', async () => {
      mocks.bulkApproveTimeSheets.mockRejectedValue(new Error('An error occurred in the Server Components render.'));
      renderDashboard();
      fireEvent.click(await screen.findByRole('checkbox'));
      fireEvent.click(await screen.findByRole('button', { name: /Bulk Approve Selected/ }));

      expect(await screen.findByText(GENERIC_TEXT)).toBeInTheDocument();
      await waitFor(() => expect(screen.getByText(/1 selected/)).toBeInTheDocument());
    });
  });
});
