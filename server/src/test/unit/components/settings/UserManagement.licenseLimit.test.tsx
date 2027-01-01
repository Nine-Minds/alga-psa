// @vitest-environment jsdom
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/**
 * The Users screen at the MSP license limit: the way to buy licenses is offered where the
 * limit is met (banner, create action, open form, server refusal), only to a viewer who can
 * use it, the seat state is the server's (pending invitations included), and nothing typed
 * into an open form is lost on the way to the purchase page.
 */
const actions = vi.hoisted(() => ({
  users: vi.fn(),
  usage: vi.fn(),
  seats: vi.fn(),
  addUser: vi.fn(),
  invite: vi.fn(),
  push: vi.fn(),
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: actions.push }), useSearchParams: () => new URLSearchParams() }));
vi.mock('@alga-psa/ui/hooks', () => ({
  useCapability: () => ({ enabled: false, admitted: false, resolved: true }),
  useFeatureFlag: () => ({ enabled: false }),
}));
vi.mock('@/lib/actions/coManagedSeatActions', () => ({ listCoManagedSeatTechniciansAction: vi.fn() }));
vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({
  getAllUsers: actions.users,
  getUserWithRoles: vi.fn(),
  getMSPRoles: vi.fn(async () => [{ role_id: 'role-1', role_name: 'Technician' }]),
  getClientPortalRoles: vi.fn(async () => []),
}));
vi.mock('@alga-psa/user-composition/actions/avatarActions', () => ({ getUserAvatarUrlsBatchAction: vi.fn() }));
vi.mock('@alga-psa/users/actions/user-actions/userActions', () => ({ addUser: actions.addUser }));
vi.mock('@alga-psa/users/actions/user-actions/userInvitationActions', () => ({
  sendUserInvitation: actions.invite, getUserInvitations: vi.fn(async () => []), revokeUserInvitation: vi.fn(),
}));
vi.mock('@alga-psa/client-portal/actions/client-portal-actions/clientPortalFeatureSettingsActions', () => ({
  getClientPortalFeatureSettings: vi.fn(async () => ({ invitationValidityDays: 7 })), updateClientPortalFeatureSettings: vi.fn(),
}));
vi.mock('@alga-psa/users/actions/user-actions/userInvitationSettingsActions', () => ({
  getUserInvitationSettings: vi.fn(async () => ({ invitationValidityDays: 7 })), updateUserInvitationSettings: vi.fn(),
}));
vi.mock('@alga-psa/clients/actions/queryActions', () => ({ getContactsByClient: vi.fn(), getAllContacts: vi.fn() }));
vi.mock('@alga-psa/clients/actions/contact-actions/contactActions', () => ({ addContact: vi.fn(), getContactsEligibleForInvitation: vi.fn() }));
vi.mock('@alga-psa/client-portal/actions/portal-actions/portalInvitationActions', () => ({ sendPortalInvitation: vi.fn(), createClientPortalUser: vi.fn() }));
vi.mock('@/lib/actions/licensingActions', () => ({
  getLicenseUsageAction: actions.usage,
  getUserSeatAvailabilityAction: actions.seats,
}));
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
vi.mock('react-hot-toast', () => ({ default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ formatDate: String }),
  useTranslation: () => ({
    t: (key: string, options?: any) => {
      if (options?.defaultValue !== undefined) return options.defaultValue;
      const plural = options?.count === 1 ? options?.defaultValue_one : options?.defaultValue_other;
      return plural ? plural.replace('{{count}}', String(options.count)) : key;
    },
  }),
}));

import UserManagement from '@/components/settings/general/UserManagement';

const PURCHASE_PATH = '/msp/licenses/purchase';
const atLimit = {
  createRefusal: 'LICENSE_LIMIT_REACHED',
  inviteRefusal: 'LICENSE_LIMIT_REACHED',
  pendingInvitations: 0,
  purchaseInApp: true,
  canPurchaseLicenses: true,
};

const byId = (id: string) => document.getElementById(id);

async function openFormAndType(firstName: string) {
  fireEvent.click(await screen.findByText('users.actions.createNewUser'));
  const input = await waitFor(() => byId('first-name') as HTMLInputElement);
  fireEvent.change(input, { target: { value: firstName } });
  fireEvent.change(byId('last-name')!, { target: { value: 'Lovelace' } });
  fireEvent.change(byId('email')!, { target: { value: 'ada@example.com' } });
}

beforeEach(() => {
  actions.users.mockReset().mockResolvedValue([]);
  actions.usage.mockReset().mockResolvedValue({ success: true, data: { limit: 3, used: 3, remaining: 0 } });
  actions.seats.mockReset().mockResolvedValue(atLimit);
  actions.addUser.mockReset();
  actions.invite.mockReset();
  actions.push.mockReset();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Users screen at the license limit', () => {
  it('links from the banner to the purchase page route', async () => {
    render(<UserManagement />);
    const link = await waitFor(() => {
      const button = byId('msp-licence-usage-add-licenses-btn');
      expect(button).not.toBeNull();
      return button!;
    });
    expect(byId('msp-licence-usage-banner')!.textContent).toContain('All of your MSP user licenses are in use.');

    fireEvent.click(link);
    expect(actions.push).toHaveBeenCalledWith(PURCHASE_PATH);
    // The route the link follows is a real page of this app.
    expect(fs.existsSync(path.join(process.cwd(), 'src/app', PURCHASE_PATH, 'page.tsx'))).toBe(true);

    expect(byId('create-user-add-licenses-btn')).not.toBeNull();
  });

  it('says when pending invitations hold the remaining seats, as the server counts them', async () => {
    actions.usage.mockResolvedValue({ success: true, data: { limit: 3, used: 1, remaining: 2 } });
    actions.seats.mockResolvedValue({ ...atLimit, createRefusal: null, pendingInvitations: 2 });
    render(<UserManagement />);
    await waitFor(() => expect(byId('msp-licence-usage-banner')!.textContent)
      .toContain('2 pending invitations are holding the remaining licenses'));
    expect(byId('msp-licence-usage-add-licenses-btn')).not.toBeNull();
  });

  it('shows nothing extra while the server admits new users', async () => {
    actions.usage.mockResolvedValue({ success: true, data: { limit: 3, used: 1, remaining: 2 } });
    actions.seats.mockResolvedValue({ ...atLimit, createRefusal: null, inviteRefusal: null });
    render(<UserManagement />);
    await waitFor(() => expect(byId('msp-licence-usage-banner')).not.toBeNull());
    await waitFor(() => expect(actions.seats).toHaveBeenCalled());
    expect(byId('msp-licence-usage-add-licenses-btn')).toBeNull();
    expect(byId('create-user-add-licenses-btn')).toBeNull();
  });

  it('keeps the open form: submit still submits, and the purchase page opens in a new tab', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    actions.invite.mockResolvedValue({ success: false, error: 'limit', errorCode: 'LICENSE_LIMIT_REACHED' });
    render(<UserManagement />);
    await openFormAndType('Ada');

    expect(byId('new-user-license-limit-notice')).not.toBeNull();
    fireEvent.click(byId('new-user-form-add-licenses-btn')!);
    expect(open).toHaveBeenCalledWith(PURCHASE_PATH, '_blank', 'noopener,noreferrer');
    expect(actions.push).not.toHaveBeenCalled();
    expect((byId('first-name') as HTMLInputElement).value).toBe('Ada');

    const submit = byId('submit-new-msp-user-btn')!;
    expect(submit.textContent).toBe('Send invitation');
    fireEvent.click(submit);
    await waitFor(() => expect(actions.invite).toHaveBeenCalled());
    await waitFor(() => expect(byId('new-user-error-add-licenses-btn')).not.toBeNull());
    expect((byId('first-name') as HTMLInputElement).value).toBe('Ada');
  });

  it('renders the purchase link on a LICENSE_LIMIT_REACHED refusal from user creation', async () => {
    actions.seats.mockResolvedValue({ ...atLimit, createRefusal: null, inviteRefusal: null });
    actions.addUser.mockResolvedValue({ success: false, code: 'LICENSE_LIMIT_REACHED', error: 'limit' });
    render(<UserManagement />);
    await openFormAndType('Ada');
    fireEvent.change(byId('password')!, { target: { value: 'Str0ng!Passw0rd' } });
    fireEvent.click(byId('submit-new-msp-user-btn')!);

    await waitFor(() => expect(actions.addUser).toHaveBeenCalled());
    await waitFor(() => expect(byId('new-user-error-add-licenses-btn')).not.toBeNull());
  });

  it('asks a viewer without account management access to go to an administrator', async () => {
    actions.usage.mockRejectedValue(new Error('Permission denied'));
    actions.seats.mockResolvedValue({ ...atLimit, canPurchaseLicenses: false });
    render(<UserManagement />);
    await waitFor(() => expect(byId('msp-user-license-limit-hint')!.textContent)
      .toContain('Ask an account administrator to add licenses.'));
    expect(byId('create-user-add-licenses-btn')).toBeNull();
    expect(byId('msp-licence-usage-add-licenses-btn')).toBeNull();
  });

  it('offers no link where licenses are not bought in the app (Community Edition, appliance)', async () => {
    actions.usage.mockResolvedValue({ success: true, data: { limit: null, used: 9, remaining: null } });
    actions.seats.mockResolvedValue({ ...atLimit, purchaseInApp: false, canPurchaseLicenses: false });
    actions.addUser.mockResolvedValue({ success: false, code: 'LICENSE_LIMIT_REACHED', error: 'appliance limit' });
    render(<UserManagement />);
    await openFormAndType('Ada');
    fireEvent.change(byId('password')!, { target: { value: 'Str0ng!Passw0rd' } });
    fireEvent.click(byId('submit-new-msp-user-btn')!);

    await waitFor(() => expect(actions.addUser).toHaveBeenCalled());
    await waitFor(() => expect(screen.getAllByText('appliance limit').length).toBeGreaterThan(0));
    expect(document.querySelector('[id$="add-licenses-btn"]')).toBeNull();
    expect(byId('new-user-license-limit-notice')).toBeNull();
  });
});
