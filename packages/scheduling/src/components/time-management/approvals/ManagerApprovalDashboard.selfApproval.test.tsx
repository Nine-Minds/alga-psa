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
import toast, { Toaster } from 'react-hot-toast';

import { timeSheetActionErrorFrom } from '../../../actions/timeSheetActionErrors';
import { ApproveSubjectDeniedError } from '../../../lib/selfApprovalDeniedError';

// What the server really returns: the engine throws the refusal inside the row-locked transaction, and the
// action boundary maps it. Built by the real mapper so this test cannot drift from the server's shape.
const SELF_APPROVAL_REFUSAL = timeSheetActionErrorFrom(
  new Error('Permission denied: Cannot approve your own time submissions'),
);
const REFUSAL_TEXT = /approvers cannot approve their own time/i;
// Another user's sheet refused by the approval policy: the toast must not claim self-approval.
const OTHER_REFUSAL = timeSheetActionErrorFrom(new ApproveSubjectDeniedError('policy said no'));
const OTHER_REFUSAL_TEXT = /not authorized to approve this user's time/i;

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
    fetchIsSoleApproverForOwnTime: vi.fn(),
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
  fetchIsSoleApproverForOwnTime: (...a: unknown[]) => mocks.fetchIsSoleApproverForOwnTime(...a),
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

const sheetFor = (id: string, name: string, start: string) => ({
  id,
  user_id: `user-${id}`,
  employee_name: name,
  approval_status: 'SUBMITTED',
  time_period: { start_date: start, end_date: start },
});
// Newest period first: [other-a, own (above), other-b] once sorted by the dashboard.
const otherA = sheetFor('sheet-a', 'Alan Analyst', '2026-12-20');
const otherB = sheetFor('sheet-b', 'Bea Builder', '2026-11-01');
const mixedSheets = [otherA, ownSheet, otherB];
const checkboxFor = (id: string) => document.getElementById(`timesheet-select-${id}`) as HTMLInputElement;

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
  await screen.findByRole('button', { name: 'Request changes' });
}

describe('self-approval refusal is visible in the approvals UI', () => {
  beforeEach(() => {
    // jsdom has no matchMedia; the real Toaster reads prefers-reduced-motion.
    window.matchMedia = ((query: string) => ({
      matches: false, media: query, onchange: null,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    toast.remove(); // toasts are module-global; an earlier test's refusal must not leak into this one
    mocks.drawer.content = null;
    mocks.fetchTimeSheetsForApproval.mockResolvedValue([ownSheet]);
    mocks.fetchIsSoleApproverForOwnTime.mockResolvedValue(false);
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

  it("a policy refusal of someone else's sheet renders its own text, never the self-approval one", async () => {
    mocks.fetchTimeSheetsForApproval.mockResolvedValue(mixedSheets);
    mocks.bulkApproveTimeSheets.mockResolvedValue(OTHER_REFUSAL);
    renderDashboard();
    await screen.findByText('Alan Analyst');
    fireEvent.click(checkboxFor('sheet-a'));
    fireEvent.click(await screen.findByRole('button', { name: /Bulk approve selected/ }));

    expect(await screen.findByText(OTHER_REFUSAL_TEXT)).toBeInTheDocument();
    expect(screen.queryByText(REFUSAL_TEXT)).not.toBeInTheDocument();
  });

  it('drawer Request Changes renders the refusal and leaves the drawer open', async () => {
    renderDashboard();
    await openOwnSheetDrawer();
    fireEvent.click(screen.getByRole('button', { name: 'Request changes' }));

    expect(await screen.findByText(REFUSAL_TEXT)).toBeInTheDocument();
    expect(mocks.requestChangesForTimeSheet).toHaveBeenCalledWith('sheet-own', 'approver-1');
    expect(screen.getByTestId('drawer-slot')).not.toBeEmptyDOMElement();
    expect(mocks.fetchTimeSheetsForApproval).toHaveBeenCalledTimes(1);
  });

  it('Bulk Approve Selected renders a returned refusal and keeps the selection', async () => {
    mocks.fetchTimeSheetsForApproval.mockResolvedValue(mixedSheets);
    mocks.bulkApproveTimeSheets.mockResolvedValue(SELF_APPROVAL_REFUSAL);
    renderDashboard();
    await screen.findByText('Alan Analyst');
    fireEvent.click(checkboxFor('sheet-a'));
    fireEvent.click(await screen.findByRole('button', { name: /Bulk approve selected/ }));

    expect(await screen.findByText(REFUSAL_TEXT)).toBeInTheDocument();
    expect(mocks.bulkApproveTimeSheets).toHaveBeenCalledWith(['sheet-a'], 'approver-1');
    await waitFor(() => expect(screen.getByText(/1 selected/)).toBeInTheDocument());
    expect(mocks.fetchTimeSheetsForApproval).toHaveBeenCalledTimes(1);
  });

  it('offers no enabled bulk checkbox on the approver\'s own sheet', async () => {
    mocks.fetchTimeSheetsForApproval.mockResolvedValue(mixedSheets);
    renderDashboard();
    await screen.findByText('Alan Analyst');

    expect(checkboxFor('sheet-own')).toBeDisabled();
    expect(checkboxFor('sheet-a')).toBeEnabled();
    expect(checkboxFor('sheet-b')).toBeEnabled();
    fireEvent.click(checkboxFor('sheet-own'));
    expect(screen.queryByText(/selected/)).not.toBeInTheDocument();
  });

  it('range selection across the own sheet never includes it', async () => {
    mocks.fetchTimeSheetsForApproval.mockResolvedValue(mixedSheets);
    mocks.bulkApproveTimeSheets.mockResolvedValue({ success: true });
    renderDashboard();
    await screen.findByText('Alan Analyst');
    fireEvent.click(checkboxFor('sheet-a'));
    fireEvent.click(checkboxFor('sheet-b'), { shiftKey: true });
    await waitFor(() => expect(screen.getByText(/2 selected/)).toBeInTheDocument());
    fireEvent.click(await screen.findByRole('button', { name: /Bulk approve selected/ }));

    await waitFor(() => expect(mocks.bulkApproveTimeSheets).toHaveBeenCalledTimes(1));
    const [ids, manager] = mocks.bulkApproveTimeSheets.mock.calls[0];
    expect([...ids].sort()).toEqual(['sheet-a', 'sheet-b']);
    expect(ids).not.toContain('sheet-own');
    expect(manager).toBe('approver-1');
  });

  it('a skipped response renders the skipped toast, reloads and clears the selection', async () => {
    mocks.fetchTimeSheetsForApproval.mockResolvedValue(mixedSheets);
    mocks.bulkApproveTimeSheets.mockResolvedValue({
      success: true,
      skipped: [{ time_sheet_id: 'sheet-own', reason: 'self_approval' }],
    });
    renderDashboard();
    await screen.findByText('Alan Analyst');
    fireEvent.click(checkboxFor('sheet-a'));
    fireEvent.click(await screen.findByRole('button', { name: /Bulk approve selected/ }));

    expect(await screen.findByText(/your own time sheet was skipped/i)).toBeInTheDocument();
    await waitFor(() => expect(mocks.fetchTimeSheetsForApproval).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText(/selected/)).not.toBeInTheDocument());
  });

  describe('sole approver', () => {
    it('enables the own-sheet checkbox, bulk approves it, and shows no skip or refusal text', async () => {
      mocks.fetchTimeSheetsForApproval.mockResolvedValue(mixedSheets);
      mocks.fetchIsSoleApproverForOwnTime.mockResolvedValue(true);
      mocks.bulkApproveTimeSheets.mockResolvedValue({ success: true });
      renderDashboard();
      await screen.findByText('Alan Analyst');
      await waitFor(() => expect(checkboxFor('sheet-own')).toBeEnabled());

      fireEvent.click(checkboxFor('sheet-own'));
      await waitFor(() => expect(screen.getByText(/1 selected/)).toBeInTheDocument());
      fireEvent.click(await screen.findByRole('button', { name: /Bulk approve selected/ }));

      await waitFor(() => expect(mocks.bulkApproveTimeSheets).toHaveBeenCalledTimes(1));
      expect(mocks.bulkApproveTimeSheets.mock.calls[0][0]).toEqual(['sheet-own']);
      await waitFor(() => expect(mocks.fetchTimeSheetsForApproval).toHaveBeenCalledTimes(2));
      expect(screen.queryByText(/was skipped/i)).not.toBeInTheDocument();
      expect(screen.queryByText(REFUSAL_TEXT)).not.toBeInTheDocument();
      expect(screen.queryByText(/another approver must approve/i)).not.toBeInTheDocument();
    });

    it('a stale true value still surfaces the engine skip', async () => {
      mocks.fetchTimeSheetsForApproval.mockResolvedValue(mixedSheets);
      mocks.fetchIsSoleApproverForOwnTime.mockResolvedValue(true);
      mocks.bulkApproveTimeSheets.mockResolvedValue({
        success: true,
        skipped: [{ time_sheet_id: 'sheet-own', reason: 'self_approval' }],
      });
      renderDashboard();
      await screen.findByText('Alan Analyst');
      await waitFor(() => expect(checkboxFor('sheet-own')).toBeEnabled());
      fireEvent.click(checkboxFor('sheet-own'));
      fireEvent.click(await screen.findByRole('button', { name: /Bulk approve selected/ }));

      expect(await screen.findByText(/another approver must approve it/i)).toBeInTheDocument();
    });
  });

  describe('not the sole approver', () => {
    it('keeps the own-sheet checkbox disabled and shows the "another approver" text when the server skips it', async () => {
      mocks.fetchTimeSheetsForApproval.mockResolvedValue(mixedSheets);
      mocks.fetchIsSoleApproverForOwnTime.mockResolvedValue(false);
      mocks.bulkApproveTimeSheets.mockResolvedValue({
        success: true,
        skipped: [{ time_sheet_id: 'sheet-own', reason: 'self_approval' }],
      });
      renderDashboard();
      await screen.findByText('Alan Analyst');
      await waitFor(() => expect(mocks.fetchIsSoleApproverForOwnTime).toHaveBeenCalled());
      expect(checkboxFor('sheet-own')).toBeDisabled();

      fireEvent.click(checkboxFor('sheet-a'));
      fireEvent.click(await screen.findByRole('button', { name: /Bulk approve selected/ }));
      expect(await screen.findByText(/another approver must approve it/i)).toBeInTheDocument();
    });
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
      fireEvent.click(screen.getByRole('button', { name: 'Request changes' }));

      expect(await screen.findByText(GENERIC_TEXT)).toBeInTheDocument();
    });

    it('Bulk Approve Selected', async () => {
      mocks.bulkApproveTimeSheets.mockRejectedValue(new Error('An error occurred in the Server Components render.'));
      mocks.fetchTimeSheetsForApproval.mockResolvedValue(mixedSheets);
      renderDashboard();
      await screen.findByText('Alan Analyst');
      fireEvent.click(checkboxFor('sheet-a'));
      fireEvent.click(await screen.findByRole('button', { name: /Bulk approve selected/ }));

      expect(await screen.findByText(GENERIC_TEXT)).toBeInTheDocument();
      await waitFor(() => expect(screen.getByText(/1 selected/)).toBeInTheDocument());
    });
  });
});
