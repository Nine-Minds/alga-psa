/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UserManagementSettings } from './UserManagementSettings';
import ClientUserDetails from './ClientUserDetails';
import { createOrFindContactByEmail } from '@alga-psa/clients/actions/queryActions';

const openDrawerMock = vi.fn();
const closeDrawerMock = vi.fn();
const getCurrentUserMock = vi.fn();
const getUserRolesWithPermissionsMock = vi.fn();
const getUserClientIdMock = vi.fn();
const getClientUsersForClientMock = vi.fn();
const getClientPortalRolesMock = vi.fn();
const getClientUserRolesMock = vi.fn();
const getClientUserByIdMock = vi.fn();
const getClientUserManagerOptionsMock = vi.fn();

const USER_ID = 'user-ada';
const ROLE_NAME = 'Client Admin Role Text';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

vi.mock('@alga-psa/ui', () => ({
  useDrawer: () => ({ openDrawer: openDrawerMock, closeDrawer: closeDrawerMock }),
  DeleteEntityDialog: () => null,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => null,
  useTranslation: () => ({
    t: (key: string, fallback?: string | { defaultValue?: string }) =>
      typeof fallback === 'string' ? fallback : fallback?.defaultValue ?? key,
  }),
  useFormatters: () => ({
    formatDate: (date: Date, options?: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat('de', options).format(date),
  }),
}));

// Leaf UI only: Radix dropdown portals are awkward in jsdom. The real DataTable is used.
vi.mock('@alga-psa/ui/components/DropdownMenu', () => {
  const Ctx = React.createContext<{ open: boolean; setOpen: (v: boolean) => void }>({
    open: false,
    setOpen: () => {},
  });
  return {
    DropdownMenu: ({ children }: any) => {
      const [open, setOpen] = React.useState(false);
      return <Ctx.Provider value={{ open, setOpen }}>{children}</Ctx.Provider>;
    },
    DropdownMenuTrigger: ({ children }: any) => {
      const { open, setOpen } = React.useContext(Ctx);
      return React.cloneElement(children, { onClick: () => setOpen(!open) });
    },
    DropdownMenuContent: ({ children }: any) => {
      const { open } = React.useContext(Ctx);
      return open ? <div role="menu">{children}</div> : null;
    },
    DropdownMenuItem: ({ children, onClick, id }: any) => (
      <div role="menuitem" id={id} onClick={onClick}>{children}</div>
    ),
  };
});

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, onClick, type = 'button', variant, ...props }: any) => (
    <button type={type} onClick={onClick} {...props}>{children}</button>
  ),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value }: any) => <select id={id} value={value} onChange={() => {}}><option value={value}>{value}</option></select>,
}));

vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({
  getCurrentUser: (...a: any[]) => getCurrentUserMock(...a),
  getUserRolesWithPermissions: (...a: any[]) => getUserRolesWithPermissionsMock(...a),
  getUserClientId: (...a: any[]) => getUserClientIdMock(...a),
  getClientUsersForClient: (...a: any[]) => getClientUsersForClientMock(...a),
}));

vi.mock('@alga-psa/users/actions/user-actions/userActions', () => ({
  deactivateUserWithDisposition: vi.fn(),
  deleteUser: vi.fn(),
  getActiveInternalUsersForDeactivation: vi.fn(),
  getOpenWorkCountsForUserDeactivation: vi.fn(),
  updateUser: vi.fn(),
}));

vi.mock('@alga-psa/clients/actions/queryActions', () => ({
  createOrFindContactByEmail: vi.fn(),
}));

vi.mock('@alga-psa/auth/lib/preCheckDeletion', () => ({
  preCheckDeletion: vi.fn(),
}));

vi.mock('../../actions/client-portal-actions/clientUserActions', () => ({
  createClientUser: vi.fn(),
  getClientPortalRoles: (...a: any[]) => getClientPortalRolesMock(...a),
  getClientUserRoles: (...a: any[]) => getClientUserRolesMock(...a),
  getClientUserById: (...a: any[]) => getClientUserByIdMock(...a),
  getClientUserManagerOptions: (...a: any[]) => getClientUserManagerOptionsMock(...a),
  updateClientUser: vi.fn(),
  resetClientUserPassword: vi.fn(),
  assignClientUserRole: vi.fn(),
  removeClientUserRole: vi.fn(),
}));

const user = {
  user_id: USER_ID,
  first_name: 'Ada',
  last_name: 'Admin',
  email: 'ada.admin.2577@example.test',
  phone: '',
  is_inactive: false,
  last_login_at: null,
};

// A list keeps its filters in the page address, so no test may see those of the one before.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('UserManagementSettings actions column', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getCurrentUserMock.mockResolvedValue({ user_id: USER_ID, roles: [] });
    getUserRolesWithPermissionsMock.mockResolvedValue([
      { permissions: [{ resource: 'user', action: 'update' }] },
    ]);
    getUserClientIdMock.mockResolvedValue('client-1');
    getClientUsersForClientMock.mockResolvedValue([user]);
    getClientPortalRolesMock.mockResolvedValue([]);
    getClientUserRolesMock.mockResolvedValue([{ role_id: 'r1', role_name: ROLE_NAME }]);
    getClientUserByIdMock.mockResolvedValue(user);
    getClientUserManagerOptionsMock.mockResolvedValue({
      options: [{ contact_name_id: 'c2', full_name: 'Grace Manager' }],
      managerContactId: null,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('renders the per-user actions menu in the Actions cell, not the roles text', async () => {
    render(<UserManagementSettings />);

    const trigger = await waitFor(() => {
      const el = document.querySelector(`#user-actions-menu-${USER_ID}`);
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });

    expect(trigger.closest('table')).not.toBeNull();

    const actionsCell = trigger.closest('td') as HTMLElement;
    expect(actionsCell).not.toBeNull();
    expect(within(actionsCell).queryByText(ROLE_NAME)).toBeNull();
    // Roles text still renders in its own column.
    await waitFor(() => expect(screen.getByText(ROLE_NAME)).toBeTruthy());
  });

  it('writes the last login date in the language of the user', async () => {
    getClientUsersForClientMock.mockResolvedValue([{ ...user, last_login_at: '2026-05-05T12:00:00.000Z' }]);
    render(<UserManagementSettings />);

    expect(await screen.findByText('5. Mai 2026')).toBeTruthy();
  });

  it('opens ClientUserDetails with the Reports-to select from the Edit menu item', async () => {
    render(<UserManagementSettings />);

    const trigger = await waitFor(() => {
      const el = document.querySelector(`#user-actions-menu-${USER_ID}`);
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    fireEvent.click(trigger);

    const editItem = document.querySelector(`#edit-user-menu-item-${USER_ID}`) as HTMLElement;
    expect(editItem).not.toBeNull();
    fireEvent.click(editItem);

    expect(openDrawerMock).toHaveBeenCalledTimes(1);
    const element = openDrawerMock.mock.calls[0][0] as React.ReactElement<any>;
    expect(element.type).toBe(ClientUserDetails);
    expect(element.props.userId).toBe(USER_ID);

    cleanup();
    render(element);
    await waitFor(() => {
      expect(document.querySelector(`#user-${USER_ID}-reports-to`)).not.toBeNull();
    });
  });
});

describe('UserManagementSettings new user with an address already in use', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getCurrentUserMock.mockResolvedValue({ user_id: USER_ID, roles: [] });
    getUserRolesWithPermissionsMock.mockResolvedValue([
      { permissions: [{ resource: 'user', action: 'create' }, { resource: 'user', action: 'update' }] },
    ]);
    getUserClientIdMock.mockResolvedValue('client-1');
    getClientUsersForClientMock.mockResolvedValue([user]);
    getClientPortalRolesMock.mockResolvedValue([]);
    getClientUserRolesMock.mockResolvedValue([]);
  });
  afterEach(() => cleanup());

  async function submitNewUser() {
    render(<UserManagementSettings />);
    const create = await waitFor(() => {
      const el = document.querySelector('#create-new-user-btn');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    fireEvent.click(create);
    fireEvent.change(document.querySelector('#firstName') as HTMLElement, { target: { value: 'Ben' } });
    fireEvent.change(document.querySelector('#lastName') as HTMLElement, { target: { value: 'Dixon' } });
    fireEvent.change(document.querySelector('#email') as HTMLElement, { target: { value: 'ben@example.test' } });
    fireEvent.click(document.querySelector('#submit-new-user-btn') as HTMLElement);
  }

  it('shows the returned sentence that names who holds the address', async () => {
    const named = 'This email address already belongs to Benjamin Dixon at Muscle Corp.';
    vi.mocked(createOrFindContactByEmail).mockResolvedValue({ actionError: named } as any);
    await submitNewUser();
    expect(await screen.findByText(named)).toBeTruthy();
  });

  it('still shows the generic in-use text when the action throws the generic refusal', async () => {
    vi.mocked(createOrFindContactByEmail).mockRejectedValue(
      new Error('EMAIL_EXISTS: This email address is already in use'),
    );
    await submitNewUser();
    expect(await screen.findByText('A contact with this email address already exists')).toBeTruthy();
  });
});
