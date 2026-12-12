/* @vitest-environment jsdom */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';

const { getScheduleEntryById, getWorkItemById, popupProps, save } = vi.hoisted(() => ({
  getScheduleEntryById: vi.fn(), getWorkItemById: vi.fn(), popupProps: { current: null as any }, save: vi.fn(),
}));
vi.mock('@alga-psa/scheduling/actions', () => ({ getScheduleEntryById, getWorkItemById }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: async () => ({ user_id: 'viewer' }), getAllUsersBasic: async () => [] }));
vi.mock('@alga-psa/ui/components/providers/TenantProvider', () => ({ useTenant: () => 'tenant' }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: (_key: string, options?: any) => options?.defaultValue ?? _key }), useFormatters: () => ({ formatDate: () => '' }) }));
vi.mock('react-hot-toast', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({ getErrorMessage: String, handleError: vi.fn(), isActionMessageError: () => false, isActionPermissionError: () => false }));
vi.mock('@alga-psa/scheduling/components/schedule/EntryPopup', () => ({ default: (props: any) => {
  popupProps.current = props;
  return <button onClick={() => props.onSave({ ...props.event, assigned_user_ids: props.event.assigned_user_ids })}>Save appointment</button>;
} }));

import { WorkItemDetailsDrawer } from '../src/components/technician-dispatch/WorkItemDetailsDrawer';

describe('Dispatch ad-hoc appointment detail', () => {
  afterEach(() => { cleanup(); vi.clearAllMocks(); });

  it('loads stored assignees by selected identity and carries them through the save payload beyond page one', async () => {
    const storedEntry = { entry_id: 'selected-beyond-page-one', assigned_user_ids: ['tech-a', 'tech-b'], scheduled_start: new Date('2025-01-03T09:00:00Z'), scheduled_end: new Date('2025-01-03T10:00:00Z') };
    getWorkItemById.mockResolvedValue({ work_item_id: storedEntry.entry_id, type: 'ad_hoc', name: 'Visit', description: '', ...storedEntry });
    getScheduleEntryById.mockResolvedValue(storedEntry);
    const onScheduleUpdate = vi.fn();
    render(<WorkItemDetailsDrawer workItem={{ work_item_id: storedEntry.entry_id, type: 'ad_hoc' } as any} onClose={vi.fn()} onTaskUpdate={vi.fn()} onScheduleUpdate={onScheduleUpdate} />);
    await screen.findByRole('button', { name: 'Save appointment' });
    expect(getScheduleEntryById).toHaveBeenCalledWith(storedEntry.entry_id);
    expect(popupProps.current.event.assigned_user_ids).toEqual(['tech-a', 'tech-b']);
    screen.getByRole('button', { name: 'Save appointment' }).click();
    await waitFor(() => expect(onScheduleUpdate).toHaveBeenCalledWith(expect.objectContaining({ assigned_user_ids: ['tech-a', 'tech-b'] })));
  });
});
