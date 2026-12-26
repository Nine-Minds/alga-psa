// @vitest-environment jsdom

import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReportSchedule } from '@alga-psa/reporting/lib/schedulable/types';

const listReportSchedules = vi.fn();
const setReportSchedulePaused = vi.fn();
const sendReportScheduleNow = vi.fn();
const deleteReportSchedule = vi.fn();

// The server-suite setup stubs this hook with empty automationIdProps, which
// strips DOM ids off UI Buttons; this suite locates controls by id, so echo
// them back (same pattern as the other reports render tests).
vi.mock('@alga-psa/ui/ui-reflection/useAutomationIdAndRegister', () => ({
  useAutomationIdAndRegister: (params?: { id?: string }) => ({
    automationIdProps: params?.id ? { id: params.id, 'data-automation-id': params.id } : {},
    updateMetadata: vi.fn(),
  }),
}));

const stubT = (key: string, options?: Record<string, any>) => {
  const template = options?.defaultValue ?? key;
  if (typeof template !== 'string' || !options) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, token) =>
    options[token] === undefined ? match : String(options[token]),
  );
};
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: stubT }),
  useFormatters: () => ({ formatDate: (date: Date) => date.toISOString().slice(0, 16) }),
}));

vi.mock('@alga-psa/reporting/actions/reportScheduleActions', () => ({
  listReportSchedules: (...args: unknown[]) => listReportSchedules(...args),
  setReportSchedulePaused: (...args: unknown[]) => setReportSchedulePaused(...args),
  sendReportScheduleNow: (...args: unknown[]) => sendReportScheduleNow(...args),
  deleteReportSchedule: (...args: unknown[]) => deleteReportSchedule(...args),
  createReportSchedule: vi.fn(),
  updateReportSchedule: vi.fn(),
  listReportScheduleRecipientOptions: vi.fn(async () => []),
  listReportScheduleContactOptions: vi.fn(async () => []),
}));

import ScheduledReportsList from './ScheduledReportsList';

function schedule(overrides: Partial<ReportSchedule> = {}): ReportSchedule {
  return {
    scheduleId: 'schedule-1',
    reportId: 'ticket-workload',
    name: 'Weekly workload',
    parameters: { rangeToken: 'previousWeek', filters: {} },
    recurrence: { frequency: 'weekly', weekday: 3 },
    sendTime: '07:00',
    formats: { pdf: true, csv: false },
    includeLink: true,
    recipients: { userIds: ['u-1'], contactIds: [] },
    ownerUserId: 'owner-1',
    ownerName: 'Ada Lovelace',
    createdBy: 'owner-1',
    isPaused: false,
    pausedReason: null,
    nextRunAt: '2026-03-18T07:00:00.000Z',
    lastRunAt: '2026-03-11T07:00:00.000Z',
    lastError: null,
    consecutiveFailures: 0,
    canManage: true,
    canDelete: true,
    lastRunWarnings: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  setReportSchedulePaused.mockResolvedValue({ success: true });
  sendReportScheduleNow.mockResolvedValue({ success: true });
  deleteReportSchedule.mockResolvedValue({ success: true });
});

afterEach(cleanup);

describe('ScheduledReportsList', () => {
  it('invites the first schedule when there is nothing set up', async () => {
    listReportSchedules.mockResolvedValue([]);
    render(<ScheduledReportsList />);
    await waitFor(() =>
      expect(screen.getByText(/Nothing is scheduled yet/)).toBeTruthy(),
    );
  });

  it('shows the cadence, the next run and the last run of a schedule', async () => {
    listReportSchedules.mockResolvedValue([schedule()]);
    render(<ScheduledReportsList />);

    await waitFor(() => expect(screen.getByText('Weekly workload')).toBeTruthy());
    expect(screen.getByText(/Weekly on Wednesday at 07:00/)).toBeTruthy();
    expect(screen.getByText(/Previous week/)).toBeTruthy();
    expect(screen.getByText(/Next run: 2026-03-18T07:00/)).toBeTruthy();
    expect(screen.getByText(/Owner: Ada Lovelace/)).toBeTruthy();
    expect(screen.getByText('Active')).toBeTruthy();
  });

  it('names the address a partly delivered run could not reach', async () => {
    listReportSchedules.mockResolvedValue([schedule({ lastRunWarnings: [{
      kind: 'user', id: 'u-2', email: 'bad@example.test', status: 'failed', reason: 'SMTP 550', reasonCode: 'send_failed',
    }] })]);
    render(<ScheduledReportsList />);
    expect(await screen.findByText('Delivery to bad@example.test failed: The message could not be delivered.')).toBeTruthy();
    expect(screen.getByText('Active')).toBeTruthy();
  });

  it('explains a paused schedule with the reason the system recorded', async () => {
    listReportSchedules.mockResolvedValue([
      schedule({ isPaused: true, pausedReason: 'owner_inactive', nextRunAt: null }),
    ]);
    render(<ScheduledReportsList />);

    await waitFor(() => expect(screen.getByText('Paused')).toBeTruthy());
    expect(screen.getByText(/owner of this schedule has been deactivated/)).toBeTruthy();
  });

  it('surfaces the last error and the recipients the last run had to skip', async () => {
    listReportSchedules.mockResolvedValue([
      schedule({
        lastError: 'SMTP 550',
        lastRunWarnings: [
          {
            kind: 'user',
            id: 'u-2',
            email: null,
            status: 'skipped',
            reason: 'Missing the reports:read permission',
          },
        ],
      }),
    ]);
    render(<ScheduledReportsList />);

    await waitFor(() => expect(screen.getByText(/Last error: The scheduled report could not be delivered/)).toBeTruthy());
    // No reasonCode on this row: a run recorded before the codes existed still
    // shows the English detail rather than nothing.
    expect(
      screen.getByText(/A recipient was skipped: Missing the reports:read permission/),
    ).toBeTruthy();
  });

  it('names a skip from its code, so the reason is in the viewer’s language', async () => {
    listReportSchedules.mockResolvedValue([
      schedule({
        lastRunWarnings: [
          {
            kind: 'contact',
            id: 'c-1',
            email: null,
            status: 'skipped',
            // What the job logged, in the workspace's language…
            reason: 'The contact belongs to a different client than the report',
            // …and the code the screen translates for THIS viewer.
            reasonCode: 'contact_other_client',
          },
        ],
      }),
    ]);
    render(<ScheduledReportsList />);

    await waitFor(() =>
      expect(
        screen.getByText(
          /A recipient was skipped: That contact belongs to a different client than the report./,
        ),
      ).toBeTruthy(),
    );
  });

  it('offers no controls on a schedule the caller may not manage', async () => {
    listReportSchedules.mockResolvedValue([schedule({ canManage: false, canDelete: false })]);
    render(<ScheduledReportsList />);

    await waitFor(() => expect(screen.getByText('Weekly workload')).toBeTruthy());
    for (const id of [
      'reports-schedule-sendnow-schedule-1',
      'reports-schedule-pause-schedule-1',
      'reports-schedule-edit-schedule-1',
      'reports-schedule-delete-schedule-1',
    ]) {
      expect(document.getElementById(id), id).toBeNull();
    }
  });

  it('pauses, resumes and sends now through the actions', async () => {
    listReportSchedules.mockResolvedValue([schedule()]);
    render(<ScheduledReportsList />);
    await waitFor(() => expect(document.getElementById('reports-schedule-pause-schedule-1')).toBeTruthy());

    await userEvent.click(document.getElementById('reports-schedule-pause-schedule-1')!);
    await waitFor(() => expect(setReportSchedulePaused).toHaveBeenCalledWith('schedule-1', true));

    await userEvent.click(document.getElementById('reports-schedule-sendnow-schedule-1')!);
    await waitFor(() => expect(sendReportScheduleNow).toHaveBeenCalledWith('schedule-1'));
    expect(screen.getByText('The report is being sent now.')).toBeTruthy();
  });

  it('shows a refusal from the action rather than failing silently', async () => {
    listReportSchedules.mockResolvedValue([schedule()]);
    setReportSchedulePaused.mockResolvedValue({
      permissionError: 'Only the schedule owner or an administrator can change it.',
    });
    render(<ScheduledReportsList />);
    await waitFor(() => expect(document.getElementById('reports-schedule-pause-schedule-1')).toBeTruthy());

    await userEvent.click(document.getElementById('reports-schedule-pause-schedule-1')!);
    await waitFor(() =>
      expect(screen.getByText(/Only the schedule owner or an administrator/)).toBeTruthy(),
    );
  });

  it('shows a read refusal instead of an empty list', async () => {
    listReportSchedules.mockResolvedValue({ permissionError: 'Permission denied: Cannot read reports' });
    render(<ScheduledReportsList />);
    await waitFor(() => expect(screen.getByText(/Cannot read reports/)).toBeTruthy());
  });
});

it('withholds delete when a manager has only the update verb', async () => {
  listReportSchedules.mockResolvedValue([schedule({ canDelete: false })]);
  render(<ScheduledReportsList />);
  await screen.findByText('Weekly workload');
  expect(screen.getByRole('button', { name: 'Edit' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
});

it('resumes a paused schedule', async () => {
  listReportSchedules.mockResolvedValue([schedule({ isPaused: true, pausedReason: 'manual' })]);
  render(<ScheduledReportsList />);
  await userEvent.click(await screen.findByRole('button', { name: 'Resume' }));
  expect(setReportSchedulePaused).toHaveBeenCalledWith('schedule-1', false);
});

it('deletes only after confirmation', async () => {
  listReportSchedules.mockResolvedValue([schedule()]);
  render(<ScheduledReportsList />);
  await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));
  expect(deleteReportSchedule).not.toHaveBeenCalled();
  const confirm = document.querySelector('#reports-schedule-delete-confirm-confirm');
  expect(confirm).toBeTruthy();
  await userEvent.click(confirm as HTMLElement);
  expect(deleteReportSchedule).toHaveBeenCalledWith('schedule-1');
});

it('offers delete independently when the owner lacks update permission', async () => {
  listReportSchedules.mockResolvedValue([schedule({ canManage: false, canDelete: true })]);
  render(<ScheduledReportsList />);
  await waitFor(() => expect(document.getElementById('reports-schedule-delete-schedule-1')).toBeTruthy());
  for (const action of ['sendnow', 'pause', 'edit']) expect(document.getElementById(`reports-schedule-${action}-schedule-1`)).toBeNull();
});

it('shows a localized failure instead of exposing the queue exception', async () => {
  listReportSchedules.mockResolvedValue([schedule()]);
  sendReportScheduleNow.mockRejectedValueOnce(new Error('private queue error'));
  render(<ScheduledReportsList />);
  await screen.findByText('Weekly workload');
  await userEvent.click(document.getElementById('reports-schedule-sendnow-schedule-1')!);
  expect(await screen.findByText('The schedule action failed. Please try again.')).toBeTruthy();
  expect(screen.queryByText(/private queue/)).toBeNull();
});
