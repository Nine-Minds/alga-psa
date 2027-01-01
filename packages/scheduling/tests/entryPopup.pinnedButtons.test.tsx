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

const popup = (isInDrawer: boolean) => (
  <EntryPopup
    slot={{ start: new Date('2026-12-31T09:00:00Z'), end: new Date('2026-12-31T10:00:00Z') }}
    onClose={() => {}}
    onSave={() => {}}
    canAssignMultipleAgents={false}
    users={[]}
    currentUserId="user-1"
    error={null}
    isInDrawer={isInDrawer}
    canModifySchedule
    focusedTechnicianId={null}
    canAssignOthers={false}
  />
);

describe('EntryPopup button row', () => {
  it.each([
    ['a dialog', () => popup(false)],
    ['a drawer', () => <Drawer isOpen onClose={() => {}}>{popup(true)}</Drawer>],
  ])('is pinned to the bottom edge in %s', (_overlay, element) => {
    render(element());
    const row = screen.getByRole('button', { name: /save/i }).closest('.sticky');
    expect(row?.className.split(/\s+/)).toEqual(
      expect.arrayContaining(['-bottom-dialog-y', '-mx-dialog-x', 'border-t', 'px-dialog-x']),
    );
  });
});
