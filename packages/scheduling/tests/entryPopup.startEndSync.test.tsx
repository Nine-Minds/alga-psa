/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import EntryPopup from '../src/components/schedule/EntryPopup';

/**
 * Moving Start past End left an appointment that finished before it began, and
 * the dialog said nothing until submit — so the end time had to be re-picked
 * from scratch every time. Start now drags the end along, and the mismatch is
 * called out inline.
 */

const {
  getTeamsMeetingCapability,
  getAppointmentRequestById,
  approveAppointmentRequest,
  declineAppointmentRequest,
  getWorkItemById,
  getUserAvatarUrlsBatchAction,
} = vi.hoisted(() => ({
  getTeamsMeetingCapability: vi.fn(),
  getAppointmentRequestById: vi.fn(),
  approveAppointmentRequest: vi.fn(),
  declineAppointmentRequest: vi.fn(),
  getWorkItemById: vi.fn(),
  getUserAvatarUrlsBatchAction: vi.fn(),
}));

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: true, loading: false, error: null }),
}));

vi.mock('@alga-psa/scheduling/actions', () => ({
  getScheduleEntryTeamsMeeting: vi.fn().mockResolvedValue({ success: true, data: null }),
  approveAppointmentRequest,
  declineAppointmentRequest,
  getTeamsMeetingCapability,
  getAppointmentRequestById,
  getWorkItemById,
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getUserAvatarUrlsBatchAction,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => null,
  useTranslation: () => ({
    t: (key: string, options?: string | Record<string, any>) => {
      if (typeof options === 'string') return options;
      const template = options?.defaultValue ?? key;
      return template.replace(/\{\{(\w+)\}\}/g, (_match: string, name: string) =>
        String(options?.[name] ?? ''),
      );
    },
  }),
  useFormatters: () => ({
    formatDate: (value: Date | string) =>
      new Date(value).toISOString().slice(11, 16),
  }),
}));

vi.mock('react-hot-toast', () => ({
  default: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  handleError: vi.fn(),
  getErrorMessage: (value: unknown) => String(value),
  isActionMessageError: () => false,
  isActionPermissionError: () => false,
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  DialogFooter: ({ children }: any) => <div>{children}</div>,
  Dialog: ({ children, footer }: any) => <div>{children}{footer}</div>,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, onClick, ...props }: any) => (
    <button onClick={onClick} {...props}>
      {children}
    </button>
  ),
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: (props: any) => <input {...props} />,
}));

vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  DatePicker: ({ id, value, onChange }: any) => <input data-testid={id} value={value?.toISOString() ?? ''}
    onChange={event => onChange(new Date(event.target.value))} />,
}));

vi.mock('@alga-psa/ui/components/TextArea', () => ({
  TextArea: (props: any) => <textarea {...props} />,
}));

vi.mock('@alga-psa/ui/components/Switch', () => ({
  Switch: ({ id, checked, onCheckedChange, label }: any) => (
    <label htmlFor={id}>
      {label}
      <input
        id={id}
        type="checkbox"
        checked={checked}
        onChange={(event) => onCheckedChange(event.target.checked)}
      />
    </label>
  ),
}));

vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: any) => <div>{children}</div>,
  AlertTitle: ({ children }: any) => <div>{children}</div>,
  AlertDescription: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui', () => ({
  useDrawer: () => ({ openDrawer: vi.fn() }),
  DeleteEntityDialog: () => null,
}));

vi.mock('@alga-psa/scheduling/components/time-management/time-entry/time-sheet/WorkItemDrawer', () => ({
  WorkItemDrawer: () => null,
}));

vi.mock('@alga-psa/scheduling/components/time-management/time-entry/time-sheet/AddWorkItemDialog', () => ({
  AddWorkItemDialog: () => null,
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, label, options = [], value, onValueChange }: any) => (
    <select id={id} aria-label={label} value={value} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option: any) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/UserPicker', () => ({
  default: ({ id }: any) => <select id={id} />,
}));

vi.mock('@alga-psa/scheduling/components/time-management/time-entry/time-sheet/SelectedWorkItem', () => ({
  default: () => null,
}));

vi.mock('@alga-psa/ui/components/DateTimePicker', () => ({
  DateTimePicker: ({ id, value, onChange, disabled }: any) => (
    <input
      id={id}
      data-testid={id}
      type="text"
      disabled={disabled}
      value={value ? new Date(value).toISOString() : ''}
      onChange={(event) => onChange(new Date(event.target.value))}
    />
  ),
}));

vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: () => null,
}));

vi.mock('@alga-psa/ui/components/Label', () => ({
  Label: ({ children }: any) => <label>{children}</label>,
}));

vi.mock('@alga-psa/auth/lib/preCheckDeletion', () => ({
  preCheckDeletion: vi.fn(),
}));

const slot = {
  start: new Date('2026-08-12T14:00:00.000Z'),
  end: new Date('2026-08-12T14:15:00.000Z'),
};

// An hour-long entry, the shape you get by dragging out a default slot. The
// picker commits on every hour/minute/period click, so reaching 14:35 from here
// walks through intermediate times that must not redefine how long it is.
const hourLongSlot = {
  start: new Date('2026-08-12T10:15:00.000Z'),
  end: new Date('2026-08-12T11:15:00.000Z'),
};

const END_AFTER_START = 'End date must be after start date';

const renderPopup = (activeSlot: typeof slot = slot, onSave = vi.fn()) => ({
  onSave,
  ...render(
    <EntryPopup
      event={null}
      slot={activeSlot}
      onClose={vi.fn()}
      onSave={onSave}
      canAssignMultipleAgents={false}
      users={[] as any}
      currentUserId="tech-1"
      canModifySchedule={true}
      focusedTechnicianId={null}
      canAssignOthers={true}
    />
  ),
});

const setPicker = (testId: string, iso: string) => {
  fireEvent.change(screen.getByTestId(testId), { target: { value: iso } });
};

describe('EntryPopup start/end synchronisation', () => {
  beforeEach(() => {
    getTeamsMeetingCapability.mockResolvedValue({ available: false });
    getAppointmentRequestById.mockResolvedValue({ success: false });
    getWorkItemById.mockResolvedValue(null);
    getUserAvatarUrlsBatchAction.mockResolvedValue({});
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('ignores a repeated submission while the schedule update is pending', () => {
    const onSave = vi.fn(() => new Promise<void>(() => {}));
    const { container } = render(<EntryPopup
      event={{ entry_id: 'pending', title: 'Scheduled work', scheduled_start: new Date('2026-10-25T10:00:00Z'),
        scheduled_end: new Date('2026-10-25T11:00:00Z'), assigned_user_ids: ['tech-1'], work_item_type: 'ad_hoc',
        status: 'scheduled', tenant: 'test' } as any}
      onClose={vi.fn()} onSave={onSave} canAssignMultipleAgents={false}
      users={[] as any} currentUserId="tech-1" canModifySchedule focusedTechnicianId={null} canAssignOthers
    />);
    const form = container.querySelector('form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('shows imported all-day boundaries at local midnight and preserves their UTC dates on save', () => {
    const onSave = vi.fn();
    const { container } = render(<EntryPopup
      event={{ entry_id: 'all-day', title: 'Imported all-day', is_all_day: true, scheduled_start: new Date('2026-10-25T00:00:00Z'),
        scheduled_end: new Date('2026-10-26T00:00:00Z'), assigned_user_ids: ['tech-1'], work_item_type: 'ad_hoc',
        status: 'scheduled', tenant: 'test' } as any}
      onClose={vi.fn()} onSave={onSave} canAssignMultipleAgents={false}
      users={[] as any} currentUserId="tech-1" canModifySchedule={true} focusedTechnicianId={null} canAssignOthers={true}
    />);
    expect((screen.getByTestId('scheduled_start') as HTMLInputElement).value).toBe(new Date(2026, 9, 25).toISOString());
    expect((screen.getByTestId('scheduled_end') as HTMLInputElement).value).toBe(new Date(2026, 9, 26).toISOString());
    fireEvent.change(container.querySelector('#title')!, { target: { value: 'Renamed all-day' } });
    fireEvent.submit(container.querySelector('form')!);
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][0].title).toBe('Renamed all-day');
    expect(new Date(onSave.mock.calls[0][0].scheduled_start).toISOString()).toBe('2026-10-25T00:00:00.000Z');
    expect(new Date(onSave.mock.calls[0][0].scheduled_end).toISOString()).toBe('2026-10-26T00:00:00.000Z');
    // Moving a 25-hour DST day must retain one calendar day, not 25 hours.
    setPicker('scheduled_start', new Date(2026, 9, 26).toISOString());
    expect((screen.getByTestId('scheduled_end') as HTMLInputElement).value).toBe(new Date(2026, 9, 27).toISOString());
    fireEvent.submit(container.querySelector('form')!);
    expect(new Date(onSave.mock.calls[1][0].scheduled_start).toISOString()).toBe('2026-10-26T00:00:00.000Z');
    expect(new Date(onSave.mock.calls[1][0].scheduled_end).toISOString()).toBe('2026-10-27T00:00:00.000Z');
  });

  it.each([[false, true], [true, true], [false, false], [true, false]])(
    'preserves recurrence date semantics (existing %s, all-day %s)', (existing, allDay) => {
    const onSave = vi.fn();
    const { container } = render(<EntryPopup
      event={{ entry_id: 'all-day-series', title: 'All-day series', is_all_day: allDay,
        scheduled_start: new Date('2026-10-26T00:00:00Z'), scheduled_end: new Date('2026-10-27T00:00:00Z'),
        assigned_user_ids: ['tech-1'], work_item_type: 'ad_hoc', status: 'scheduled', tenant: 'test',
        recurrence_pattern: existing ? { frequency: 'weekly', interval: 1, startDate: new Date('2026-10-26T00:00:00Z'),
          endDate: new Date('2026-10-30T00:00:00Z') } : null,
      } as any}
      onClose={vi.fn()} onSave={onSave} canAssignMultipleAgents={false}
      users={[] as any} currentUserId="tech-1" canModifySchedule={true} focusedTechnicianId={null} canAssignOthers={true}
    />);
    if (existing) {
      expect((screen.getByTestId('endDate') as HTMLInputElement).value).toBe(
        allDay ? new Date(2026, 9, 30).toISOString() : '2026-10-30T00:00:00.000Z');
    } else {
      fireEvent.change(screen.getByRole('group', { name: 'Recurrence' }).querySelector('select')!, { target: { value: 'weekly' } });
      fireEvent.change(screen.getAllByRole('group', { name: 'End' }).find(group => group.querySelector('select'))!.querySelector('select')!, { target: { value: 'date' } });
    }
    fireEvent.change(screen.getByTestId('endDate'), { target: { value: new Date(2026, 9, 31).toISOString() } });
    fireEvent.submit(container.querySelector('form')!);
    expect(onSave).toHaveBeenCalledTimes(1);
    const saved = onSave.mock.calls[0][0];
    expect(saved.is_all_day).toBe(allDay);
    expect(saved.recurrence_pattern.startDate.toISOString()).toBe('2026-10-26T00:00:00.000Z');
    expect(saved.recurrence_pattern.endDate.toISOString()).toBe(
      allDay ? '2026-10-31T00:00:00.000Z' : new Date(2026, 9, 31).toISOString());
  });

  it('links an invalid recurrence end only while the date option is active', () => {
    const onSave = vi.fn();
    const { container } = renderPopup(slot, onSave);
    fireEvent.change(container.querySelector('#title')!, { target: { value: 'Series' } });
    fireEvent.change(screen.getByRole('group', { name: 'Recurrence' }).querySelector('select')!, { target: { value: 'weekly' } });
    const end = screen.getAllByRole('group', { name: 'End' }).find(group => group.querySelector('select'))!.querySelector('select')!;
    fireEvent.change(end, { target: { value: 'date' } });
    fireEvent.change(screen.getByTestId('endDate'), { target: { value: '2020-01-01T00:00:00Z' } });
    fireEvent.submit(container.querySelector('form')!);
    expect(onSave).not.toHaveBeenCalled();
    expect(container.querySelector('[data-field-link]')?.textContent).toBe('End date');
    fireEvent.change(end, { target: { value: 'never' } });
    expect(container.querySelector('[data-field-link]')).toBeNull();
    fireEvent.submit(container.querySelector('form')!);
    expect(onSave).toHaveBeenCalledOnce();
  });

  it('keeps the occurrences field and the last number while the field is emptied', () => {
    const onSave = vi.fn();
    const { container } = renderPopup(slot, onSave);
    fireEvent.change(container.querySelector('#title')!, { target: { value: 'Series' } });
    fireEvent.change(screen.getByRole('group', { name: 'Recurrence' }).querySelector('select')!, { target: { value: 'weekly' } });
    fireEvent.change(screen.getAllByRole('group', { name: 'End' }).find(group => group.querySelector('select'))!.querySelector('select')!, { target: { value: 'count' } });
    const count = () => container.querySelector('#count') as HTMLInputElement;

    fireEvent.change(count(), { target: { value: '12' } });
    fireEvent.change(count(), { target: { value: '' } });
    expect(count().value).toBe('');
    fireEvent.blur(count());
    expect(count().value).toBe('12');

    fireEvent.change(count(), { target: { value: '150' } });
    fireEvent.blur(count());
    fireEvent.submit(container.querySelector('form')!);
    expect(onSave.mock.calls[0][0].recurrence_pattern.count).toBe(100);
  });

  it('shifts the end forward, keeping the duration, when the start passes it', () => {
    renderPopup();

    setPicker('scheduled_start', '2026-08-12T14:35:00.000Z');

    expect((screen.getByTestId('scheduled_end') as HTMLInputElement).value)
      .toBe('2026-08-12T14:50:00.000Z');
    expect(screen.queryByText(END_AFTER_START)).toBeNull();
  });

  it('warns after leaving an end time before the start', async () => {
    renderPopup();

    setPicker('scheduled_end', '2026-08-12T13:45:00.000Z');

    fireEvent.focus(screen.getByTestId('scheduled_end'));
    fireEvent.blur(screen.getByTestId('scheduled_end'));
    expect(await screen.findByText(END_AFTER_START)).toBeTruthy();

    setPicker('scheduled_end', '2026-08-12T15:20:00.000Z');

    expect(screen.queryByText(END_AFTER_START)).toBeNull();
  });

  // Deriving the duration from whatever the fields happened to show meant the
  // half-built times the hour/minute/period buttons pass through — 02:35 on the
  // way to 14:35 — were read as the intended length, and the end landed hours
  // out.
  it.each([
    ['hour, minute, then period', ['02:15', '02:35', '14:35']],
    ['period, hour, then minute', ['22:15', '14:15', '14:35']],
  ])('keeps the hour-long duration when the start is built %s', (_name, steps) => {
    renderPopup(hourLongSlot);

    for (const time of steps) {
      setPicker('scheduled_start', `2026-08-12T${time}:00.000Z`);
    }

    expect((screen.getByTestId('scheduled_end') as HTMLInputElement).value)
      .toBe('2026-08-12T15:35:00.000Z');
    expect(screen.queryByText(END_AFTER_START)).toBeNull();
  });

  it('adopts a new duration once the end itself is edited', () => {
    renderPopup(hourLongSlot);

    setPicker('scheduled_end', '2026-08-12T12:45:00.000Z');
    setPicker('scheduled_start', '2026-08-12T14:35:00.000Z');

    // Two and a half hours, as the edited end asked for — not the original one.
    expect((screen.getByTestId('scheduled_end') as HTMLInputElement).value)
      .toBe('2026-08-12T17:05:00.000Z');
  });

  it('refuses to save an entry that ends before it starts', () => {
    const { onSave, container } = renderPopup();

    fireEvent.change(container.querySelector('#title') as HTMLInputElement, {
      target: { name: 'title', value: 'Onsite visit' },
    });
    setPicker('scheduled_end', '2026-08-12T13:45:00.000Z');
    fireEvent.submit(container.querySelector('form') as HTMLFormElement);

    expect(onSave).not.toHaveBeenCalled();
    expect(container.querySelector('[data-form-error-summary] [data-field-link]')?.textContent).toBe('End');
    expect(screen.getByText(END_AFTER_START)).toBeTruthy();
  });
});
