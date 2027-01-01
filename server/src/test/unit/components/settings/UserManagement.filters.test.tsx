// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@alga-psa/ui/hooks', () => ({
  useCapability: () => ({ enabled: false, admitted: false, resolved: true }),
  useFeatureFlag: () => ({ enabled: false }),
}));
vi.mock('@/lib/actions/coManagedSeatActions', () => ({ listCoManagedSeatTechniciansAction: vi.fn() }));
vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({
  getAllUsers: vi.fn(async () => [
    { user_id: 'u1', first_name: 'Ada', last_name: 'Lovelace', email: 'ada@msp.test', user_type: 'internal', is_inactive: false },
    { user_id: 'u2', first_name: 'Grace', last_name: 'Hopper', email: 'grace@msp.test', user_type: 'internal', is_inactive: true },
    { user_id: 'u3', first_name: 'Alan', last_name: 'Turing', email: 'alan@msp.test', user_type: 'internal', is_inactive: false },
    { user_id: 'c1', first_name: 'Cara', last_name: 'Client', email: 'cara@client.test', user_type: 'client', is_inactive: false },
  ]),
  getUserWithRoles: vi.fn(), getMSPRoles: vi.fn(async () => []), getClientPortalRoles: vi.fn(async () => []),
}));
vi.mock('@alga-psa/user-composition/actions/avatarActions', () => ({ getUserAvatarUrlsBatchAction: vi.fn() }));
vi.mock('@alga-psa/users/actions/user-actions/userActions', () => ({ addUser: vi.fn() }));
vi.mock('@alga-psa/users/actions/user-actions/userInvitationActions', () => ({
  sendUserInvitation: vi.fn(), getUserInvitations: vi.fn(async () => []), revokeUserInvitation: vi.fn(),
}));
vi.mock('@alga-psa/client-portal/actions/client-portal-actions/clientPortalFeatureSettingsActions', () => ({
  getClientPortalFeatureSettings: vi.fn(async () => ({})), updateClientPortalFeatureSettings: vi.fn(),
}));
vi.mock('@alga-psa/users/actions/user-actions/userInvitationSettingsActions', () => ({
  getUserInvitationSettings: vi.fn(async () => ({ invitationValidityDays: 7 })), updateUserInvitationSettings: vi.fn(),
}));
vi.mock('@alga-psa/clients/actions/queryActions', () => ({ getContactsByClient: vi.fn(), getAllContacts: vi.fn() }));
vi.mock('@alga-psa/clients/actions/contact-actions/contactActions', () => ({ addContact: vi.fn(), getContactsEligibleForInvitation: vi.fn() }));
vi.mock('@alga-psa/client-portal/actions/portal-actions/portalInvitationActions', () => ({ sendPortalInvitation: vi.fn(), createClientPortalUser: vi.fn() }));
vi.mock('@/lib/actions/licensingActions', () => ({ getLicenseUsageAction: vi.fn(async () => ({ success: false })), getUserSeatAvailabilityAction: vi.fn(async () => null) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams(window.location.search) }));
vi.mock('@alga-psa/clients/components/contacts/QuickAddContact', () => ({ default: () => null }));
vi.mock('@alga-psa/clients/lib/contactActionErrorCodes', () => ({ parseContactActionError: vi.fn() }));
vi.mock('@alga-psa/ui/components/UserPicker', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: () => null }));
vi.mock('@alga-psa/ui/components/ContactPicker', () => ({ ContactPicker: () => null }));
vi.mock('@/context/TierContext', () => ({ useTier: () => ({ isSolo: false }) }));
vi.mock('@/components/settings/general/CopyClientPortalLinkButton', () => ({ CopyClientPortalLinkButton: () => null }));
vi.mock('@/components/settings/general/org-chart/OrgChart', () => ({ default: () => null }));
vi.mock('@/components/settings/general/UserList', () => ({ default: ({ users, selectedClientId }: any) => (
    <ul data-client={selectedClientId ?? ''}>{users.map((user: any) => <li key={user.user_id}>{user.first_name}</li>)}</ul>
  ) }));
vi.mock('@/components/settings/general/SeatTechnicianUsers', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ formatDate: String }),
  useTranslation: () => ({ t: (k: string, o?: any) => (o?.defaultValue ?? k) }),
}));

import UserManagement from '@/components/settings/general/UserManagement';

const shown = () => screen.queryAllByRole('listitem').map((item) => item.textContent);
const open = async (query: string, expected: string[]) => {
  window.history.replaceState(null, '', `/msp/settings?tab=users${query}`);
  render(<UserManagement />);
  await waitFor(() => expect(shown()).toEqual(expected));
};

afterEach(cleanup);

describe('user list filters', () => {
  it('starts with the active users and searches on each key', async () => {
    await open('', ['Ada', 'Alan']);
    fireEvent.change(document.getElementById('users-search')!, { target: { value: 'TUR' } });
    expect(shown()).toEqual(['Alan']);
    await waitFor(() => expect(window.location.search).toBe('?tab=users&search=TUR'));
    fireEvent.click(document.getElementById('users-reset')!);
    expect(shown()).toEqual(['Ada', 'Alan']);
    expect(window.location.search).toBe('?tab=users');
  });

  it.each([
    ['&status=all', ['Ada', 'Alan', 'Grace']],
    ['&status=inactive', ['Grace']],
    ['&search=msp.test&status=all', ['Ada', 'Alan', 'Grace']],
  ])('opens with the filters of the address %s', async (query, expected) => {
    await open(query, expected);
  });

  it('opens the client portal view again after a reload', async () => {
    await open('', ['Ada', 'Alan']);
    fireEvent.click(screen.getByRole('button', { name: 'users.viewSwitcher.clientPortal' }));
    await waitFor(() => expect(shown()).toEqual(['Cara']));
    fireEvent.change(document.getElementById('users-search')!, { target: { value: 'cara' } });
    await waitFor(() => expect(window.location.search).toBe('?tab=users&view=client&search=cara'));
    cleanup();
    await open('&view=client&search=cara', ['Cara']);
  });

  it('opens with the client of the address and drops it with the client portal view', async () => {
    await open('&view=client&client=client-1', ['Cara']);
    expect(screen.getByRole('list').getAttribute('data-client')).toBe('client-1');
    fireEvent.click(screen.getByRole('button', { name: 'users.viewSwitcher.msp' }));
    await waitFor(() => expect(shown()).toEqual(['Ada', 'Alan']));
    expect(window.location.search).toBe('?tab=users');
  });
});
