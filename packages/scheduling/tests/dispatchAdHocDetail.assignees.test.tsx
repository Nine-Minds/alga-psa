/* @vitest-environment jsdom */
import React from 'react';
import { format } from 'date-fns';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';

const { getScheduleEntryById, getWorkItemById, getAppointmentRequestById, popupProps } = vi.hoisted(() => ({
  getScheduleEntryById: vi.fn(), getWorkItemById: vi.fn(), getAppointmentRequestById: vi.fn(), popupProps: { current: null as any },
}));
vi.mock('@alga-psa/scheduling/actions', () => ({ getScheduleEntryById, getWorkItemById, getAppointmentRequestById }));
vi.mock('../src/actions/clientInteractionLookupActions', () => ({ getSchedulingInteractionById: vi.fn() }));
vi.mock('../src/actions/ticketLookupActions', () => ({ getSchedulingTicketById: vi.fn() }));
vi.mock('../src/actions/projectTaskLookupActions', () => ({ getSchedulingProjectTaskById: vi.fn() }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: async () => ({ user_id: 'viewer' }), getAllUsersBasic: async () => [] }));
vi.mock('@alga-psa/ui/components/providers/TenantProvider', () => ({ useTenant: () => 'tenant' }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: (_key: string, options?: any) => options?.defaultValue ?? _key }), useFormatters: () => ({ formatDate: (date: Date | string) => typeof date === 'string' ? date : format(date, 'yyyy-MM-dd') }) }));
vi.mock('react-hot-toast', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({ getErrorMessage: String, handleError: vi.fn(), isActionMessageError: () => false, isActionPermissionError: () => false }));
vi.mock('@alga-psa/scheduling/components/schedule/EntryPopup', () => ({ default: (props: any) => {
  popupProps.current = props;
  return props.viewOnly ? <div data-testid="appointment-read-only">Read only</div>
    : <button onClick={() => props.onSave({ ...props.event, assigned_user_ids: props.event.assigned_user_ids })}>Save appointment</button>;
} }));

import { WorkItemDetailsDrawer } from '../src/components/technician-dispatch/WorkItemDetailsDrawer';

describe('Dispatch ad-hoc appointment detail', () => {
  afterEach(() => { cleanup(); vi.clearAllMocks(); });

  const storedEntry = { entry_id: 'selected-beyond-page-one', assigned_user_ids: ['tech-a', 'tech-b'], scheduled_start: new Date('2025-01-03T09:00:00Z'), scheduled_end: new Date('2025-01-03T10:00:00Z'), access: 'full', can_edit: true };
  const renderDrawer = (onScheduleUpdate = vi.fn()) => render(<WorkItemDetailsDrawer workItem={{ work_item_id: storedEntry.entry_id, type: 'ad_hoc' } as any} onClose={vi.fn()} onTaskUpdate={vi.fn()} onScheduleUpdate={onScheduleUpdate} />);
  const setupWorkItem = () => getWorkItemById.mockResolvedValue({ work_item_id: storedEntry.entry_id, type: 'ad_hoc', name: 'Visit', description: '', ...storedEntry });

  it('displays the stored calendar day for an appointment request', async () => {
    getAppointmentRequestById.mockResolvedValue({
      success: true,
      data: { requested_date: '2027-01-01', requested_time: '09:00', status: 'pending' },
    });

    render(<WorkItemDetailsDrawer
      workItem={{ work_item_id: 'request-1', type: 'appointment_request' } as any}
      onClose={vi.fn()}
      onTaskUpdate={vi.fn()}
      onScheduleUpdate={vi.fn()}
    />);

    expect(await screen.findByText('2027-01-01')).toBeTruthy();
  });

  it('loads stored assignees by selected identity and carries them through the authorized save payload beyond page one', async () => {
    setupWorkItem();
    getScheduleEntryById.mockResolvedValue(storedEntry);
    const onScheduleUpdate = vi.fn();
    renderDrawer(onScheduleUpdate);
    await screen.findByRole('button', { name: 'Save appointment' });
    expect(getScheduleEntryById).toHaveBeenCalledWith(storedEntry.entry_id);
    expect(popupProps.current.event.assigned_user_ids).toEqual(['tech-a', 'tech-b']);
    expect(popupProps.current.event.can_edit).toBe(true);
    expect(popupProps.current.event.access).toBe('full');
    expect(popupProps.current.viewOnly).toBe(false);
    screen.getByRole('button', { name: 'Save appointment' }).click();
    await waitFor(() => expect(onScheduleUpdate).toHaveBeenCalledWith(expect.objectContaining({ assigned_user_ids: ['tech-a', 'tech-b'] })));
  });

  it('fails closed when the authorized detail action cannot find the selected entry', async () => {
    setupWorkItem();
    getScheduleEntryById.mockResolvedValue(null);
    renderDrawer();
    await waitFor(() => expect(getScheduleEntryById).toHaveBeenCalledWith(storedEntry.entry_id));
    expect(screen.queryByRole('button', { name: 'Save appointment' })).toBeNull();
    expect(screen.queryByTestId('appointment-read-only')).toBeNull();
  });

  it.each([
    ['busy', { ...storedEntry, access: 'busy', can_edit: false, assigned_user_ids: [] }],
    ['read-only', { ...storedEntry, access: 'full', can_edit: false }],
  ])('preserves %s authorization and prevents saving', async (_label, detail) => {
    setupWorkItem();
    getScheduleEntryById.mockResolvedValue(detail);
    const onScheduleUpdate = vi.fn();
    renderDrawer(onScheduleUpdate);
    expect(await screen.findByTestId('appointment-read-only')).toBeTruthy();
    expect(popupProps.current.event.access).toBe(detail.access);
    expect(popupProps.current.event.can_edit).toBe(false);
    expect(popupProps.current.viewOnly).toBe(true);
    expect(screen.queryByRole('button', { name: 'Save appointment' })).toBeNull();
    expect(onScheduleUpdate).not.toHaveBeenCalled();
  });
});
