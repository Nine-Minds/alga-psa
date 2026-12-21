// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/**
 * The team-invitation validity control follows the settings read: an admin who may read settings
 * sees the stored period and can change it, and a viewer whose read is refused is shown no control
 * at all rather than one whose save would be refused.
 */
const settings = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn() }));
const actions = vi.hoisted(() => ({ users: vi.fn(), usage: vi.fn() }));

vi.mock('@alga-psa/ui/hooks', () => ({
  useCapability: () => ({ enabled: false, admitted: false, resolved: true }),
  useFeatureFlag: () => ({ enabled: false }),
}));
vi.mock('@/lib/actions/coManagedSeatActions', () => ({ listCoManagedSeatTechniciansAction: vi.fn() }));
vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({
  getAllUsers: actions.users, getUserWithRoles: vi.fn(), getMSPRoles: vi.fn(async () => []), getClientPortalRoles: vi.fn(async () => []),
}));
vi.mock('@alga-psa/user-composition/actions/avatarActions', () => ({ getUserAvatarUrlsBatchAction: vi.fn() }));
vi.mock('@alga-psa/users/actions/user-actions/userActions', () => ({ addUser: vi.fn() }));
vi.mock('@alga-psa/users/actions/user-actions/userInvitationActions', () => ({
  sendUserInvitation: vi.fn(), getUserInvitations: vi.fn(async () => []), revokeUserInvitation: vi.fn(),
}));
vi.mock('@alga-psa/users/actions/user-actions/userInvitationSettingsActions', () => ({
  getUserInvitationSettings: settings.get, updateUserInvitationSettings: settings.update,
}));
vi.mock('@alga-psa/clients/actions/queryActions', () => ({ getContactsByClient: vi.fn(), getAllContacts: vi.fn() }));
vi.mock('@alga-psa/clients/actions/contact-actions/contactActions', () => ({ addContact: vi.fn(), getContactsEligibleForInvitation: vi.fn() }));
vi.mock('@alga-psa/client-portal/actions/portal-actions/portalInvitationActions', () => ({ sendPortalInvitation: vi.fn(), createClientPortalUser: vi.fn() }));
vi.mock('@/lib/actions/licensingActions', () => ({ getLicenseUsageAction: actions.usage, getUserSeatAvailabilityAction: vi.fn(async () => null) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@alga-psa/clients/components/contacts/QuickAddContact', () => ({ default: () => null }));
vi.mock('@alga-psa/clients/lib/contactActionErrorCodes', () => ({ parseContactActionError: vi.fn() }));
vi.mock('@alga-psa/ui/components/UserPicker', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: () => null }));
vi.mock('@alga-psa/ui/components/ContactPicker', () => ({ ContactPicker: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, onValueChange, options }: any) => (
    <select id={id} value={value} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));
vi.mock('@/context/TierContext', () => ({ useTier: () => ({ isSolo: false }) }));
vi.mock('@/components/settings/general/CopyClientPortalLinkButton', () => ({ CopyClientPortalLinkButton: () => null }));
vi.mock('@/components/settings/general/org-chart/OrgChart', () => ({ default: () => null }));
vi.mock('@/components/settings/general/UserList', () => ({ default: () => <ul aria-label="staff" /> }));
vi.mock('@/components/settings/general/SeatTechnicianUsers', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (k: string, o?: any) => (o?.defaultValue ?? k) }),
}));

import UserManagement from '@/components/settings/general/UserManagement';

const validitySelect = (): HTMLSelectElement | null =>
  document.querySelector<HTMLSelectElement>('#user-invitation-validity-days');

beforeEach(() => {
  actions.users.mockReset().mockResolvedValue([]);
  actions.usage.mockReset().mockResolvedValue({ success: false });
  settings.get.mockReset().mockResolvedValue({ invitationValidityDays: 14 });
  settings.update.mockReset().mockImplementation(async ({ invitationValidityDays }: any) => ({ invitationValidityDays }));
});
afterEach(cleanup);

describe('team invitation validity control', () => {
  it('shows the stored period and saves a new one', async () => {
    render(<UserManagement />);
    await waitFor(() => expect(validitySelect()).not.toBeNull());
    expect(validitySelect()!.value).toBe('14');

    fireEvent.change(validitySelect()!, { target: { value: '3' } });
    await waitFor(() => expect(settings.update).toHaveBeenCalledWith({ invitationValidityDays: 3 }));
    await waitFor(() => expect(validitySelect()!.value).toBe('3'));
  });

  it('shows no control when the settings read is refused', async () => {
    settings.get.mockResolvedValue({ permissionError: 'Permission denied: settings:read required' });
    render(<UserManagement />);
    await waitFor(() => expect(screen.getByLabelText('staff')).toBeInTheDocument());
    expect(validitySelect()).toBeNull();
    expect(screen.queryByText('Invitation validity')).not.toBeInTheDocument();
    expect(settings.update).not.toHaveBeenCalled();
  });
});
