/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Drawer from '@alga-psa/ui/components/Drawer';
import EntryPopup from '../src/components/schedule/EntryPopup';

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: true, loading: false, error: null }),
}));

vi.mock('@alga-psa/auth/lib/preCheckDeletion', () => ({ preCheckDeletion: vi.fn() }));

vi.mock('@alga-psa/scheduling/actions', () => ({
  getScheduleEntryTeamsMeeting: vi.fn().mockResolvedValue({ success: true, data: null }),
  approveAppointmentRequest: vi.fn(),
  declineAppointmentRequest: vi.fn(),
  getTeamsMeetingCapability: vi.fn().mockResolvedValue({ success: true, data: { available: false } }),
  getAppointmentRequestById: vi.fn(),
  getWorkItemById: vi.fn(),
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getUserAvatarUrlsBatchAction: vi.fn().mockResolvedValue({}),
}));

vi.mock('@alga-psa/ui', () => ({
  useDrawer: () => ({ openDrawer: vi.fn(), closeDrawer: vi.fn() }),
  DeleteEntityDialog: () => null,
}));

vi.mock('@alga-psa/scheduling/components/time-management/time-entry/time-sheet/WorkItemDrawer', () => ({
  WorkItemDrawer: () => null,
}));

vi.mock('@alga-psa/scheduling/components/time-management/time-entry/time-sheet/AddWorkItemDialog', () => ({
  AddWorkItemDialog: () => null,
}));

vi.mock('@alga-psa/ui/components/UserPicker', () => ({ default: () => null }));

afterEach(cleanup);

const popup = (isInDrawer: boolean, viewOnly = false) => (
  <EntryPopup
    event={null}
    slot={{ start: new Date('2026-12-31T09:00:00Z'), end: new Date('2026-12-31T10:00:00Z') }}
    onClose={() => {}}
    onSave={() => {}}
    canAssignMultipleAgents={false}
    users={[]}
    currentUserId="user-1"
    error={null}
    isInDrawer={isInDrawer}
    viewOnly={viewOnly}
    canModifySchedule
    focusedTechnicianId={null}
    canAssignOthers={false}
  />
);

describe('EntryPopup button row', () => {
  it('does not expose a submit target when the schedule is read-only', () => {
    render(popup(false, true));
    expect(document.getElementById('schedule-entry-form')).toBeTruthy();
    expect(document.getElementById('schedule-entry-form')?.tagName).not.toBe('FORM');
    expect(screen.queryByRole('button', { name: /save/i })).toBeNull();
  });

  it('pins the dialog footer outside the scrolling form', () => {
    render(popup(false));
    const save = screen.getByRole('button', { name: /save/i }) as HTMLButtonElement;
    const body = save.form?.closest('.overflow-y-auto');
    expect(body).toBeTruthy();
    const footer = body?.nextElementSibling;
    expect(footer).toHaveClass('flex-shrink-0', 'border-t', 'px-dialog-x');
    expect(footer).toContainElement(save);
  });

  it('sticks to the bottom edge inside the drawer', () => {
    render(<Drawer isOpen onClose={() => {}}>{popup(true)}</Drawer>);
    const row = screen.getByRole('button', { name: /save/i }).closest('.sticky');
    expect(row?.className.split(/\s+/)).toEqual(
      expect.arrayContaining(['-bottom-dialog-y', '-mx-dialog-x', 'border-t', 'px-dialog-x']),
    );
  });
});
