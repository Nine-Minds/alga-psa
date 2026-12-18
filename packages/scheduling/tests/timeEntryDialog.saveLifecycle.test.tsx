// @vitest-environment jsdom
/**
 * Rendered save lifecycle for the real TimeEntryDialog.
 *
 * The launcher stubs elsewhere only assert that onSave rejects/resolves; this
 * suite mounts the shipped dialog (with the heavy entry form replaced by a
 * controlled stub) so a failed persistence attempt is proven to keep the typed
 * values on screen and show an error without a success toast or close, and a
 * successful one to close exactly once. It also pins the work-item context
 * handed to save and the timezone-sensitive start time the provider derives.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const mocks = vi.hoisted(() => {
  const t = (key: string, options?: string | Record<string, any>) => {
    if (typeof options === 'string') return options;
    const template = options?.defaultValue ?? key;
    return template.replace(/\{\{(\w+)\}\}/g, (_match: string, name: string) =>
      String(options?.[name] ?? ''),
    );
  };
  return {
    t,
    fetchServicesForTimeEntry: vi.fn(),
    fetchTaxRegions: vi.fn(),
    deleteTimeEntry: vi.fn(),
    fetchTimeEntriesForTimeSheet: vi.fn(),
    saveTimeEntry: vi.fn(),
    getClientIdForWorkItem: vi.fn(),
    toast: {
      loading: vi.fn(() => 'loading-toast'),
      dismiss: vi.fn(),
      success: vi.fn(),
      error: vi.fn(),
    },
  };
});

vi.mock('../src/actions/timeEntryActions', () => ({
  isServiceOptionalForWorkItem: vi.fn(async () => false),
  fetchServicesForTimeEntry: (...args: unknown[]) => mocks.fetchServicesForTimeEntry(...args),
  fetchTaxRegions: (...args: unknown[]) => mocks.fetchTaxRegions(...args),
  fetchClientTaxRateForWorkItem: vi.fn(async () => null),
  fetchScheduleEntryForWorkItem: vi.fn(async () => null),
  deleteTimeEntry: (...args: unknown[]) => mocks.deleteTimeEntry(...args),
  fetchTimeEntriesForTimeSheet: (...args: unknown[]) => mocks.fetchTimeEntriesForTimeSheet(...args),
  fetchOrCreateTimeSheet: vi.fn(async () => ({ id: 'sheet-1' })),
  saveTimeEntry: (...args: unknown[]) => mocks.saveTimeEntry(...args),
}));

vi.mock('../src/lib/contractLineDisambiguation', () => ({
  getClientIdForWorkItem: (...args: unknown[]) => mocks.getClientIdForWorkItem(...args),
}));

vi.mock('../src/actions/clientInteractionLookupActions', () => ({
  getSchedulingClientById: vi.fn(async () => null),
}));

vi.mock('../src/context/SchedulingCrossFeatureContext', () => ({
  useSchedulingCrossFeatureOptional: () => undefined,
}));

vi.mock('react-hot-toast', () => ({ toast: mocks.toast, default: mocks.toast }));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: mocks.t }),
  useFormatters: () => ({
    locale: 'en',
    dateFormat: { dateOrder: 'mdy', timeFormat: '12h' },
    formatDate: (value: Date | string) => new Date(value).toISOString().slice(0, 10),
  }),
  translate: (_namespace: string, _key: string, options?: any) => options?.defaultValue ?? _key,
}));

vi.mock('../src/components/time-management/time-entry/time-sheet/SingleTimeEntryForm', () => ({
  default: (props: any) => (
    <div data-testid="entry-form-stub">
      <select
        data-testid="dialog-service-select"
        value={props.entry.service_id ?? ''}
        onChange={(event) =>
          props.onUpdateEntry(0, { ...props.entry, service_id: event.target.value, isDirty: true })
        }
      >
        <option value="">none</option>
        {(props.services ?? []).map((service: any) => (
          <option key={service.id} value={service.id}>
            {service.name}
          </option>
        ))}
      </select>
      <input
        data-testid="dialog-note-input"
        value={props.entry.notes ?? ''}
        onChange={(event) => props.onUpdateEntry(0, { ...props.entry, notes: event.target.value, isDirty: true })}
      />
      {props.showErrors && props.errors?.service && (
        <span data-testid="dialog-service-error">{props.errors.service}</span>
      )}
    </div>
  ),
}));

import TimeEntryDialog from '../src/components/time-management/time-entry/time-sheet/TimeEntryDialog';
import { createTimeEntrySaveHandler } from '../src/lib/timeEntrySaveAdapter';
import { actionError } from '@alga-psa/ui/lib/errorHandling';

const timePeriod = {
  period_id: 'period-1',
  start_date: '2026-09-01',
  end_date: '2026-09-08',
  tenant: 'tenant-1',
};

// Stable references: the dialog re-initializes entries from its effect deps, so
// inline Dates/objects would reset the form on every render.
const date = new Date('2026-09-01T12:00:00.000Z');
const defaultStartTime = new Date('2026-09-01T12:00:00.000Z');
const defaultEndTime = new Date('2026-09-01T13:00:00.000Z');

const projectTask = {
  work_item_id: 'task-1',
  type: 'project_task' as const,
  name: 'Build feature',
  description: '',
  service_id: 'service-1',
  service_name: 'Implementation',
  is_billable: true,
};

const ticket = {
  work_item_id: 'ticket-1',
  type: 'ticket' as const,
  name: 'Ticket 1',
  description: '',
  is_billable: true,
};

function renderDialog(overrides: Record<string, unknown> = {}) {
  const onSave = vi.fn();
  const onClose = vi.fn();
  render(
    <TimeEntryDialog
      isOpen={true}
      onClose={onClose}
      onSave={onSave}
      workItem={projectTask as any}
      date={date}
      timePeriod={timePeriod as any}
      isEditable={true}
      defaultStartTime={defaultStartTime}
      defaultEndTime={defaultEndTime}
      timeSheetId="sheet-1"
      inDrawer={true}
      {...overrides}
    />,
  );
  return { onSave, onClose };
}

async function waitForForm() {
  await screen.findByTestId('entry-form-stub');
}

describe('TimeEntryDialog save lifecycle (real dialog)', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  function primeProvider() {
    mocks.fetchServicesForTimeEntry.mockResolvedValue([
      { id: 'service-1', name: 'Implementation', billing_method: 'hourly' },
    ]);
    mocks.fetchTaxRegions.mockResolvedValue([]);
    mocks.getClientIdForWorkItem.mockResolvedValue(null);
  }

  it('requires a nonblank correction reason and sends it trimmed', async () => {
    primeProvider();
    const onSave = vi.fn();
    const { onClose } = renderDialog({
      auditedCorrection: true,
      onSave,
      existingEntries: [{
        tenant: 'tenant-1', entry_id: 'entry-1', user_id: 'original-owner', time_sheet_id: 'sheet-1',
        approval_status: 'SUBMITTED', work_item_id: projectTask.work_item_id, work_item_type: 'project_task', workItem: projectTask,
        start_time: defaultStartTime.toISOString(), end_time: defaultEndTime.toISOString(),
        created_at: date.toISOString(), updated_at: date.toISOString(),
        notes: 'Original', service_id: 'service-1', billable_duration: 60,
      }],
    });
    await waitForForm();
    const reason = screen.getByLabelText('Reason for correction (required)');
    fireEvent.change(reason, { target: { value: '  \t ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Enter a reason for the correction.')).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.change(reason, { target: { value: '  Corrected after review  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ entry_id: 'entry-1', user_id: 'original-owner' }),
      'Corrected after review',
    ));
  });

  it.each([
    {
      name: 'saves a subject-day entry that crosses browser midnight',
      start: '2026-08-09T23:30:00Z',
      end: '2026-08-10T00:30:00Z',
      workTimeZone: 'Pacific/Auckland',
      canSave: true,
    },
    {
      name: 'rejects subject-midnight crossings within one browser day',
      start: '2026-08-10T11:30:00Z',
      end: '2026-08-10T12:30:00Z',
      workTimeZone: 'Pacific/Auckland',
      canSave: false,
    },
    {
      name: 'retains browser-day validation when no subject timezone is provided',
      start: '2026-08-09T23:30:00Z',
      end: '2026-08-10T00:30:00Z',
      workTimeZone: undefined,
      canSave: false,
    },
  ])('$name', async ({ start, end, workTimeZone, canSave }) => {
    vi.stubEnv('TZ', 'UTC');
    const alertMock = vi.fn();
    vi.stubGlobal('alert', alertMock);
    primeProvider();
    mocks.saveTimeEntry.mockResolvedValue({ entry_id: 'entry-1' });

    const onComplete = vi.fn();
    const { onClose } = renderDialog({
      onSave: createTimeEntrySaveHandler(onComplete),
      date: new Date(start),
      defaultStartTime: new Date(start),
      defaultEndTime: new Date(end),
      timePeriod: { ...timePeriod, start_date: '2026-08-10', end_date: '2026-08-17' },
      workTimeZone,
    });
    await waitForForm();
    fireEvent.change(screen.getByTestId('dialog-note-input'), { target: { value: 'timezone boundary' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    if (canSave) {
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(mocks.saveTimeEntry).toHaveBeenCalledTimes(1);
      expect(new Date(mocks.saveTimeEntry.mock.calls[0][0].start_time).toISOString()).toBe(new Date(start).toISOString());
      expect(new Date(mocks.saveTimeEntry.mock.calls[0][0].end_time).toISOString()).toBe(new Date(end).toISOString());
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(mocks.toast.success).toHaveBeenCalledTimes(1);
      expect(alertMock).not.toHaveBeenCalled();
    } else {
      // Refused inline (the form shows the field errors): no alert, no toast, nothing sent.
      await waitFor(() => expect(mocks.saveTimeEntry).not.toHaveBeenCalled());
      expect(alertMock).not.toHaveBeenCalled();
      expect(mocks.toast.error).not.toHaveBeenCalled();
      expect(onComplete).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      expect(mocks.toast.success).not.toHaveBeenCalled();
      expect(screen.getByTestId('dialog-note-input')).toHaveValue('timezone boundary');
    }
  });

  it('a returned action error through the save adapter keeps values and never closes, completes, or toasts success', async () => {
    primeProvider();
    mocks.saveTimeEntry.mockResolvedValue(
      actionError(
        'This time sheet is locked. Choose a draft sheet or a sheet with changes requested.',
        'msp/time-entry:errors.timeSheet.notEditable',
      ),
    );

    const onComplete = vi.fn();
    const { onClose } = renderDialog({ onSave: createTimeEntrySaveHandler(onComplete) });
    await waitForForm();

    fireEvent.change(screen.getByTestId('dialog-note-input'), { target: { value: 'my detailed note' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(mocks.saveTimeEntry).toHaveBeenCalledTimes(1));

    // The action error is turned into a rejection by the adapter, so the dialog
    // must keep the user's values and report failure without success/close.
    expect(mocks.saveTimeEntry.mock.calls[0][0].work_item_id).toBe('task-1');
    expect(mocks.saveTimeEntry.mock.calls[0][0].work_item_type).toBe('project_task');
    expect(screen.getByTestId('dialog-note-input')).toHaveValue('my detailed note');
    expect(onComplete).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(mocks.toast.success).not.toHaveBeenCalled();
    // The rejection already says what to do, so it is shown instead of the generic copy.
    expect(mocks.toast.error).toHaveBeenCalledWith(
      'This time sheet is locked. Choose a draft sheet or a sheet with changes requested.',
    );
  });

  it('a thrown save exception keeps values and never closes, completes, or toasts success', async () => {
    primeProvider();
    mocks.saveTimeEntry.mockRejectedValue(new Error('network down'));

    const onComplete = vi.fn();
    const { onClose } = renderDialog({ onSave: createTimeEntrySaveHandler(onComplete) });
    await waitForForm();

    fireEvent.change(screen.getByTestId('dialog-note-input'), { target: { value: 'keep me' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(mocks.saveTimeEntry).toHaveBeenCalledTimes(1));

    expect(screen.getByTestId('dialog-note-input')).toHaveValue('keep me');
    expect(onComplete).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(mocks.toast.success).not.toHaveBeenCalled();
    // An unexpected failure keeps the generic copy rather than leaking internals.
    expect(mocks.toast.error).toHaveBeenCalledWith('Failed to save time entry. Please try again.');
  });

  it('a successful save through the adapter closes once, completes once, and passes the timezone-sensitive start time', async () => {
    primeProvider();
    mocks.saveTimeEntry.mockResolvedValue({ entry_id: 'entry-1' });

    const onComplete = vi.fn();
    const { onClose } = renderDialog({ onSave: createTimeEntrySaveHandler(onComplete) });
    await waitForForm();

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(mocks.toast.success).toHaveBeenCalled();
    // 08:00 in the subject timezone was supplied as 12:00Z.
    expect(new Date(mocks.saveTimeEntry.mock.calls[0][0].start_time).toISOString()).toBe(
      '2026-09-01T12:00:00.000Z',
    );
  });

  it('prefills a default service the picker offers', async () => {
    primeProvider();
    renderDialog({ onSave: vi.fn().mockResolvedValue(undefined) });
    await waitForForm();

    expect(screen.getByTestId('dialog-service-select')).toHaveValue('service-1');
  });

  it('prefills the default even when the surface supplies no start and end time', async () => {
    // Surfaces that open an entry without default times (the 08:00 fallback)
    // used to hardcode an empty service, losing the task/phase/project default.
    primeProvider();
    renderDialog({
      onSave: vi.fn().mockResolvedValue(undefined),
      defaultStartTime: undefined,
      defaultEndTime: undefined,
      workItem: { ...projectTask, service_source: 'project' },
    });
    await waitForForm();

    expect(screen.getByTestId('dialog-service-select')).toHaveValue('service-1');
  });

  it('drops a default service the hourly-only picker cannot hold', async () => {
    // A phase (or task, or project) default set to a fixed/usage service used to
    // prefill an id the picker had no option for: the field looked blank and the
    // save then failed on "invalid service". Now no default is applied at all.
    primeProvider();
    const onSave = vi.fn().mockResolvedValue(undefined);
    renderDialog({
      onSave,
      workItem: {
        ...projectTask,
        service_id: 'service-fixed',
        service_name: 'Emerald City Security',
        service_source: 'phase',
      },
    });
    await waitForForm();

    expect(screen.getByTestId('dialog-service-select')).toHaveValue('');

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    // Field errors render inline in the service slot; no toast.
    expect(await screen.findByTestId('dialog-service-error')).toHaveTextContent('Service is required for time entries');
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('a ticket entry retains ticket context and reaches save after a service is chosen', async () => {
    mocks.fetchServicesForTimeEntry.mockResolvedValue([
      { id: 'service-1', name: 'Implementation', billing_method: 'hourly' },
    ]);
    mocks.fetchTaxRegions.mockResolvedValue([]);
    mocks.getClientIdForWorkItem.mockResolvedValue(null);

    const onSave = vi.fn().mockResolvedValue(undefined);
    renderDialog({ onSave, workItem: ticket });
    await waitForForm();

    fireEvent.change(screen.getByTestId('dialog-service-select'), { target: { value: 'service-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0].work_item_id).toBe('ticket-1');
    expect(onSave.mock.calls[0][0].work_item_type).toBe('ticket');
  });
});
