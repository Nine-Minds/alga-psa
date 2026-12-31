// @vitest-environment jsdom

import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const createReportSchedule = vi.fn();
const updateReportSchedule = vi.fn();
const listReportScheduleRecipientOptions = vi.fn();
const listReportScheduleContactOptions = vi.fn();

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
  useFormatters: () => ({ formatDate: (date: Date) => date.toISOString() }),
}));

// The real TimePicker reaches for DateTimeField's i18n hooks the stub above
// does not provide; the send-time control is not what this suite covers.
vi.mock('@alga-psa/ui/components/TimePicker', () => ({
  TimePicker: ({ id, value }: { id?: string; value?: string }) => (
    <input id={id} value={value} readOnly />
  ),
}));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: ({ id, selectedClientId, onSelect }: any) =>
    <input id={id} value={selectedClientId ?? ''} onChange={event => onSelect(event.target.value)} />,
}));

vi.mock('@alga-psa/reporting/actions/reportScheduleActions', () => ({
  listReportScheduleFilterOptions: async () => ({}),
  createReportSchedule: (...args: unknown[]) => createReportSchedule(...args),
  updateReportSchedule: (...args: unknown[]) => updateReportSchedule(...args),
  listReportScheduleRecipientOptions: (...args: unknown[]) => listReportScheduleRecipientOptions(...args),
  listReportScheduleContactOptions: (...args: unknown[]) => listReportScheduleContactOptions(...args),
}));

import ScheduleReportDialog from './ScheduleReportDialog';

const RECIPIENTS = [
  { userId: 'u-1', email: 'ada@example.test', name: 'Ada Lovelace', locale: null },
  { userId: 'u-2', email: 'alan@example.test', name: 'Alan Turing', locale: null },
];

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.clearAllMocks();
  listReportScheduleRecipientOptions.mockResolvedValue(RECIPIENTS);
  listReportScheduleContactOptions.mockResolvedValue([]);
  createReportSchedule.mockResolvedValue({ success: true, scheduleId: 'schedule-1' });
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function open(reportId = 'ticket-workload', extra: Record<string, unknown> = {}) {
  const onSaved = vi.fn();
  const onClose = vi.fn();
  render(
    <ScheduleReportDialog
      isOpen
      reportId={reportId}
      onClose={onClose}
      onSaved={onSaved}
      {...extra}
    />,
  );
  return { onSaved, onClose };
}

describe('ScheduleReportDialog', () => {
  it('offers only the recipients the action says are allowed to see the report', async () => {
    open();
    await waitFor(() => expect(document.getElementById('reports-schedule-user-u-1')).toBeTruthy());
    expect(document.getElementById('reports-schedule-user-u-2')).toBeTruthy();
    expect(screen.getByText(/Only users who are allowed to see this report/)).toBeTruthy();
    expect(listReportScheduleRecipientOptions).toHaveBeenCalledWith('ticket-workload', null, undefined);
  });

  it('says so when nobody in the workspace may receive the report', async () => {
    listReportScheduleRecipientOptions.mockResolvedValue([]);
    open();
    await waitFor(() =>
      expect(screen.getByText(/No user in this workspace is allowed to receive this report/)).toBeTruthy(),
    );
  });

  it('states that this report is not shareable with client contacts', async () => {
    // Every current report is tenant-wide or internal-operational, so the
    // contact section is replaced by the reason it is absent.
    open();
    await waitFor(() =>
      expect(screen.getByText(/not shareable with client contacts/)).toBeTruthy(),
    );
    expect(document.getElementById('reports-schedule-contacts')).toBeNull();
    expect(listReportScheduleContactOptions).not.toHaveBeenCalled();
  });

  it('cannot be saved until a recipient is picked', async () => {
    open();
    await waitFor(() => expect(document.getElementById('reports-schedule-save')).toBeTruthy());
    const save = document.getElementById('reports-schedule-save') as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    await userEvent.click(save);
    expect(createReportSchedule).not.toHaveBeenCalled();
    expect(screen.getByText('common:form.missing.selectItem')).toBeTruthy();

    await userEvent.click(document.getElementById('reports-schedule-user-u-1')!);
    await waitFor(() => expect((document.getElementById('reports-schedule-save') as HTMLButtonElement).disabled).toBe(false));
  });

  it('saves the cadence, window, formats and recipients it was given', async () => {
    const { onSaved, onClose } = open();
    await waitFor(() => expect(document.getElementById('reports-schedule-user-u-1')).toBeTruthy());

    await userEvent.click(document.getElementById('reports-schedule-user-u-1')!);
    await userEvent.click(document.getElementById('reports-schedule-format-csv')!);
    await userEvent.click(document.getElementById('reports-schedule-save')!);

    await waitFor(() => expect(createReportSchedule).toHaveBeenCalledTimes(1));
    expect(createReportSchedule).toHaveBeenCalledWith({
      reportId: 'ticket-workload',
      name: 'Ticket workload digest',
      // The report's first offered window is the default.
      parameters: { rangeToken: 'last7Days', filters: {} },
      recurrence: { frequency: 'weekly', weekday: 1 },
      sendTime: '07:00',
      formats: { pdf: true, csv: true },
      includeLink: true,
      recipients: { userIds: ['u-1'], contactIds: [] },
    });
    expect(onSaved).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('offers no window for a report that takes none', async () => {
    open('project-hours');
    await waitFor(() =>
      expect(screen.getByText(/covers all active work and takes no date range/)).toBeTruthy(),
    );
    expect(document.getElementById('reports-schedule-range')).toBeNull();
  });

  it('shows the refusal the save returned instead of closing', async () => {
    createReportSchedule.mockResolvedValue({
      actionError: 'This recipient cannot receive deferred-revenue: Missing the reports:read permission',
    });
    const { onClose } = open();
    await waitFor(() => expect(document.getElementById('reports-schedule-user-u-1')).toBeTruthy());

    await userEvent.click(document.getElementById('reports-schedule-user-u-1')!);
    await userEvent.click(document.getElementById('reports-schedule-save')!);

    await waitFor(() => expect(screen.getByText(/Missing the reports:read permission/)).toBeTruthy());
    expect(onClose).not.toHaveBeenCalled();
  });

  it('seeds the form from an existing schedule when editing', async () => {
    const schedule = {
      scheduleId: 'schedule-1',
      reportId: 'ticket-workload',
      name: 'Monday numbers',
      parameters: { rangeToken: 'previousWeek' as const, filters: {} },
      recurrence: { frequency: 'monthly' as const, day: 'last' as const },
      sendTime: '18:30',
      formats: { pdf: false, csv: true },
      includeLink: false,
      recipients: { userIds: ['u-2'], contactIds: [] },
      ownerUserId: 'owner-1',
      ownerName: 'Ada Lovelace',
      createdBy: 'owner-1',
      isPaused: false,
      pausedReason: null,
      nextRunAt: null,
      lastRunAt: null,
      lastError: null,
      consecutiveFailures: 0,
      canManage: true,
      lastRunWarnings: [],
    };
    updateReportSchedule.mockResolvedValue({ success: true });
    open('ticket-workload', { schedule });

    await waitFor(() => expect(document.getElementById('reports-schedule-user-u-2')).toBeTruthy());
    expect((document.getElementById('reports-schedule-name') as HTMLInputElement).value).toBe('Monday numbers');
    // A monthly schedule shows the month-day control, not the weekday one.
    expect(document.getElementById('reports-schedule-monthday')).toBeTruthy();
    expect(document.getElementById('reports-schedule-weekday')).toBeNull();

    await userEvent.click(document.getElementById('reports-schedule-save')!);
    await waitFor(() => expect(updateReportSchedule).toHaveBeenCalledTimes(1));
    expect(updateReportSchedule).toHaveBeenCalledWith(
      'schedule-1',
      expect.objectContaining({
        name: 'Monday numbers',
        recurrence: { frequency: 'monthly', day: 'last' },
        sendTime: '18:30',
        formats: { pdf: false, csv: true },
        includeLink: false,
        recipients: { userIds: ['u-2'], contactIds: [] },
      }),
    );
  });
});

it('lets an owner remove a stored recipient who no longer qualifies', async () => {
  const user = userEvent.setup();
  updateReportSchedule.mockResolvedValue({ success: true });
  open('ticket-workload', { schedule: {
    scheduleId: 's-1', name: 'Repair recipients', parameters: { rangeToken: 'last7Days', filters: {} },
    recurrence: { frequency: 'weekly', weekday: 1 }, sendTime: '07:00', formats: { pdf: false, csv: true },
    includeLink: true, recipients: { userIds: ['u-1', 'revoked-user'], contactIds: ['moved-contact'] },
  } });
  await waitFor(() => expect(document.getElementById('reports-schedule-user-u-1')).toBeTruthy());
  await user.click(document.getElementById('reports-schedule-unavailable-user-revoked-user')!);
  await user.click(document.getElementById('reports-schedule-unavailable-contact-moved-contact')!);
  await user.click(document.getElementById('reports-schedule-save')!);
  await waitFor(() => expect(updateReportSchedule).toHaveBeenCalledWith('s-1', expect.objectContaining({
    recipients: { userIds: ['u-1'], contactIds: [] },
  })));
});

it('loads and saves descriptor filters without clearing the saved values', async () => {
  const user = userEvent.setup();
  updateReportSchedule.mockResolvedValue({ success: true });
  open('spend-by-billing-profile', { schedule: {
    scheduleId: 's-2', name: 'Spend comparison', parameters: { rangeToken: 'previousMonth', clientId: 'client-1', filters: { compare: true } },
    recurrence: { frequency: 'monthly', day: 1 }, sendTime: '07:00', formats: { pdf: false, csv: true },
    includeLink: true, recipients: { userIds: ['u-1'], contactIds: [] },
  } });
  await waitFor(() => expect(document.getElementById('reports-schedule-user-u-1')).toBeTruthy());
  expect((document.getElementById('reports-schedule-filter-compare') as HTMLInputElement).checked).toBe(true);
  await user.click(document.getElementById('reports-schedule-save')!);
  await waitFor(() => expect(updateReportSchedule).toHaveBeenCalledWith('s-2', expect.objectContaining({
    parameters: { rangeToken: 'previousMonth', clientId: 'client-1', filters: { compare: true } },
  })));
});

it('keeps the applied CSAT client and lets the user remove a missing technician', async () => {
  const clientId = '22222222-2222-4222-8222-222222222222';
  open('csat-analytics', { initialContext: { filters: { clientId, technicianId: 'inactive' } } });
  expect((document.getElementById('reports-schedule-filter-clientId') as HTMLInputElement).value).toBe(clientId);
  await userEvent.click(document.getElementById('reports-schedule-filter-technicianId-inactive')!);
  await userEvent.click(document.getElementById('reports-schedule-user-u-1')!);
  await userEvent.click(document.getElementById('reports-schedule-save')!);
  expect(createReportSchedule.mock.calls[0][0].parameters.filters).toEqual({ clientId });
});

it('hides unexpected errors when saving', async () => {
  createReportSchedule.mockRejectedValueOnce(new Error('private database detail'));
  open();
  await waitFor(() => expect(document.getElementById('reports-schedule-user-u-1')).toBeTruthy());
  await userEvent.click(document.getElementById('reports-schedule-user-u-1')!);
  await userEvent.click(document.getElementById('reports-schedule-save')!);
  expect(await screen.findByText('The schedule could not be saved.')).toBeTruthy();
  expect(screen.queryByText(/private database/)).toBeNull();
});

it('keeps filters inside a bounded list and Save outside the scrolling dialog body', async () => {
  open('inventory-ghost-usage', { initialContext: { filters: { boardIds: ['retired'] } } });
  await waitFor(() => expect(document.getElementById('reports-schedule-filter-boardIds-retired')).toBeTruthy());
  const filter = document.getElementById('reports-schedule-filter-boardIds-retired')!;
  const list = filter.closest('.overflow-y-auto');
  expect(list?.classList.contains('max-h-40')).toBe(true);
  const body = list?.parentElement?.closest('.overflow-y-auto');
  expect(body).toBeTruthy();
  const save = document.getElementById('reports-schedule-save');
  expect(save).toBeTruthy();
  expect(body?.contains(save)).toBe(false);
});
