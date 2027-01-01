/**
 * @vitest-environment jsdom
 */
/**
 * Regression for the calendar share picker: a Technician (user_schedule:read
 * only, no user:read) must see colleagues fed by getShareableUsers, and the
 * "Not assigned" clear option must not be offered in an add-recipient picker.
 * The server-side filtering is covered by the sharedCalendars integration test.
 */
import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

const {
  getGroupCalendarShares,
  updateGroupCalendar,
  setGroupCalendarShares,
  getMyCalendarShares,
  getShareableTeams,
  getShareableUsers,
  setMyCalendarShares,
  getUserAvatarUrlsBatchAction,
} = vi.hoisted(() => ({
  getGroupCalendarShares: vi.fn(),
  updateGroupCalendar: vi.fn(),
  setGroupCalendarShares: vi.fn(),
  getMyCalendarShares: vi.fn(),
  getShareableTeams: vi.fn(),
  getShareableUsers: vi.fn(),
  setMyCalendarShares: vi.fn(),
  getUserAvatarUrlsBatchAction: vi.fn(),
}));

vi.mock('@alga-psa/scheduling/actions', () => ({
  getGroupCalendarShares,
  updateGroupCalendar,
  setGroupCalendarShares,
  getMyCalendarShares,
  getShareableTeams,
  getShareableUsers,
  setMyCalendarShares,
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getUserAvatarUrlsBatchAction,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  // Stable references: ShareCalendarDialog lists `t` in its load-effect deps, so
  // a fresh `t` per render would re-run the fetch in an infinite loop.
  const translation = {
    t: (_key: string, options?: Record<string, unknown> & { defaultValue?: string }) => {
      if (_key.startsWith('groupCalendars.errors.')) return 'translated ' + _key;
      const template = (options?.defaultValue as string) ?? _key;
      return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) =>
        options && name in options ? String(options[name]) : match);
    },
  };
  return { useTranslation: () => translation };
});

import GroupCalendarDialog from '../src/components/schedule/sharing/GroupCalendarDialog';
import ShareCalendarDialog from '../src/components/schedule/sharing/ShareCalendarDialog';

const sharedUser = {
  user_id: 'user-scarecrow',
  first_name: 'Scarecrow',
  last_name: 'Cornfield',
  email: 'scarecrow@cornfield.oz',
  user_type: 'internal' as const,
  is_inactive: false,
};

describe('Calendar share picker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getMyCalendarShares.mockResolvedValue({ success: true, data: [] });
    getShareableTeams.mockResolvedValue({ success: true, data: [] });
    getShareableUsers.mockResolvedValue({ success: true, data: [sharedUser] });
    getUserAvatarUrlsBatchAction.mockResolvedValue(new Map());
  });

  const manage = (access = 'manage', archived = true) => {
    const calendar = { calendar_id: 'team', name: 'Team', access_level: access, is_archived: archived };
    render(<GroupCalendarDialog isOpen onClose={vi.fn()} currentUserId="owner"
      calendar={calendar as React.ComponentProps<typeof GroupCalendarDialog>['calendar']} />);
    return () => fireEvent.submit(document.getElementById('group-calendar-form')!);
  };

  it('waits for loaded shares and submits only once while the update runs', async () => {
    let finish!: (value: unknown) => void;
    getGroupCalendarShares.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    updateGroupCalendar.mockReturnValueOnce(new Promise(() => {}));
    const submit = manage();
    submit();
    expect(updateGroupCalendar).not.toHaveBeenCalled();
    await act(async () => finish({ success: true, data: [] }));
    submit();
    submit();
    expect(updateGroupCalendar).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Permission denied to manage this calendar.', 'permission'],
    ['Permission denied to view schedules.', 'view'],
    ['Calendar not found.', 'notFound'],
    ['Failed to load calendar members.', 'loadMembers'],
  ])('translates the membership failure "%s" and keeps the calendar unchanged', async (error, key) => {
    getGroupCalendarShares.mockResolvedValueOnce({ success: false, error });
    const submit = manage();
    expect(await screen.findByText('translated groupCalendars.errors.' + key)).toBeInTheDocument();
    expect(screen.queryByText(error)).toBeNull();
    submit();
    expect(updateGroupCalendar).not.toHaveBeenCalled();
    expect(setGroupCalendarShares).not.toHaveBeenCalled();
  });

  it.each([
    ['A calendar needs at least one member who can manage it.', 'managerRequired'],
    ['Invalid share recipient.', 'invalidRecipient'],
    ['Invalid access level for this calendar.', 'invalidAccess'],
    ['Each user or team can only be listed once.', 'duplicateMember'],
    ['Calendars can only be shared with MSP users.', 'internalOnly'],
    ['One or more teams could not be found.', 'teamNotFound'],
  ])('translates and links the membership refusal "%s" after Save', async (error, key) => {
    getGroupCalendarShares.mockResolvedValueOnce({ success: true, data: [] });
    updateGroupCalendar.mockResolvedValueOnce({ success: true });
    setGroupCalendarShares.mockResolvedValueOnce({ success: false, error });
    const submit = manage('manage', false);
    await act(async () => {});
    submit();
    expect(await screen.findByText('translated groupCalendars.errors.' + key)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Members' })).toHaveAttribute('data-field-link');
    expect(screen.queryByText(error)).toBeNull();
  });

  it.each([
    ['Permission denied to manage this calendar.', 'permission'],
    ['Calendar not found.', 'notFound'],
    ['Failed to update calendar.', 'update'],
  ])('translates the calendar save refusal "%s"', async (error, key) => {
    getGroupCalendarShares.mockResolvedValueOnce({ success: true, data: [] });
    updateGroupCalendar.mockResolvedValueOnce({ success: false, error });
    const submit = manage();
    await act(async () => {});
    submit();
    expect(await screen.findByText('translated groupCalendars.errors.' + key)).toBeVisible();
    expect(screen.queryByText(error)).toBeNull();
    expect(setGroupCalendarShares).not.toHaveBeenCalled();
  });

  it.each(['failed', 'read'])('prevents calendar writes when the lookup or access is %s', async (scenario) => {
    getGroupCalendarShares.mockResolvedValueOnce(scenario === 'failed'
      ? { success: false, error: 'Could not load shares' }
      : { success: true, data: [] });
    const submit = manage(scenario === 'failed' ? 'manage' : 'read');
    await act(async () => {});
    submit();
    expect(updateGroupCalendar).not.toHaveBeenCalled();
    expect(setGroupCalendarShares).not.toHaveBeenCalled();
  });

  it('shows the specific refusal for sharing a calendar with its owner', async () => {
    const onClose = vi.fn();
    setMyCalendarShares.mockResolvedValueOnce({ success: false, error: 'You cannot share a calendar with its owner.' });
    render(<ShareCalendarDialog isOpen onClose={onClose} currentUserId="owner" />);
    await screen.findByText('Add a person or team');
    fireEvent.submit(document.getElementById('share-calendar-form')!);
    expect(await screen.findByText('translated groupCalendars.errors.owner')).toBeVisible();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('lists users from getShareableUsers and hides the Not assigned option', async () => {
    render(
      <ShareCalendarDialog isOpen onClose={() => {}} currentUserId="owner-tinman" />,
    );

    // Users come from getShareableUsers (not getAllUsers/user:read).
    expect(await screen.findByText('Add a person or team')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Add a person or team'));

    expect(await screen.findByText('Scarecrow Cornfield')).toBeInTheDocument();
    expect(screen.queryByText('Not assigned')).toBeNull();
    expect(getShareableUsers).toHaveBeenCalledTimes(1);
  });
});
