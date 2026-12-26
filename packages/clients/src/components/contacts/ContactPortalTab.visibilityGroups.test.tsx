/**
 * @vitest-environment jsdom
 */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContactPortalTab } from './ContactPortalTab';

const getUserByContactIdMock = vi.fn();
const getClientPortalVisibilityGroupsForContactMock = vi.fn();
const getContactGroupIdsForContactMock = vi.fn();
const setContactGroupsForContactMock = vi.fn();
const getContactReportCountMock = vi.fn();
const getRolesMock = vi.fn();
const getPortalInvitationsMock = vi.fn();
const sendPortalInvitationMock = vi.fn();
const toastMock = vi.fn();

vi.mock('@alga-psa/ui', () => ({
  useToast: () => ({
    toast: (...args: any[]) => toastMock(...args),
  }),
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, onClick, type = 'button', disabled, ...props }: any) => (
    <button type={type} onClick={onClick} disabled={disabled} {...props}>
      {children}
    </button>
  ),
}));

vi.mock('@alga-psa/ui/components/Switch', () => ({
  Switch: ({ checked, onCheckedChange, disabled }: any) => (
    <input
      aria-label="switch"
      type="checkbox"
      checked={checked}
      onChange={() => onCheckedChange?.(!checked)}
      disabled={disabled}
    />
  ),
}));

vi.mock('@alga-psa/ui/components/Label', () => ({
  Label: ({ children, htmlFor, className }: any) => (
    <label htmlFor={htmlFor} className={className}>
      {children}
    </label>
  ),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, onValueChange, options, placeholder, disabled }: any) => (
    <select
      data-testid={id}
      aria-label={placeholder ?? id}
      value={value}
      onChange={(event) => onValueChange(event.target.value)}
      disabled={disabled}
    >
      {options.map((option: any) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/Card', () => ({
  Card: ({ children }: any) => <div>{children}</div>,
  CardContent: ({ children }: any) => <div>{children}</div>,
  CardDescription: ({ children }: any) => <div>{children}</div>,
  CardHeader: ({ children }: any) => <div>{children}</div>,
  CardTitle: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: any) => <div>{children}</div>,
  AlertDescription: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('lucide-react', () => ({
  Mail: () => <span />,
  Shield: () => <span />,
  User: () => <span />,
  Info: () => <span />,
  RefreshCw: () => <span />,
}));

// S12 added the billing-profile access section to this tab. Its behaviour has
// its own coverage (PortalBillingProfileAccess tests); loading the real one
// here drags the @alga-psa/ui components barrel (IconPicker and its full
// lucide-react icon set) into this suite's minimal lucide mock.
vi.mock('./PortalBillingProfileAccess', () => ({
  PortalBillingProfileAccess: () => null,
}));

// Same reason, for the read-only profile-membership panel this tab gained with
// the client merge work: it reaches the same barrel through its server action.
vi.mock('./ContactBillingProfileAssociations', () => ({
  ContactBillingProfileAssociations: () => null,
}));

vi.mock('@alga-psa/ui/components/Badge', () => ({
  Badge: ({ children }: any) => <span>{children}</span>,
}));

vi.mock('@alga-psa/ui/components/Checkbox', () => ({
  // The real Checkbox is a styled native input: consumers pass the standard
  // onChange prop (ContactPortalTab does). Keep onCheckedChange for any
  // callers still using the old callback shape.
  Checkbox: ({ checked, onChange, onCheckedChange, disabled, id, label }: any) => (
    <>
      <input
        type="checkbox"
        id={id}
        checked={checked}
        onChange={(event) => {
          onChange?.(event);
          onCheckedChange?.(!checked);
        }}
        disabled={disabled}
      />
      <span>{label}</span>
    </>
  ),
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: (props: any) => <input {...props} />,
}));

vi.mock('@alga-psa/ui/components/TextArea', () => ({
  TextArea: (props: any) => <textarea {...props} />,
}));

vi.mock('@alga-psa/ui/components/skeletons/SettingsTabSkeleton', () => ({
  default: () => <div>Loading</div>,
}));

vi.mock('../../actions/contact-actions/contactActions', () => ({
  updateContactPortalAdminStatus: vi.fn(),
  getUserByContactId: (...args: any[]) => getUserByContactIdMock(...args),
  getContactReportCount: (...args: any[]) => getContactReportCountMock(...args),
  getClientPortalVisibilityGroupsForContact: (...args: any[]) =>
    getClientPortalVisibilityGroupsForContactMock(...args),
  getContactGroupIdsForContact: (...args: any[]) =>
    getContactGroupIdsForContactMock(...args),
  setContactGroupsForContact: (...args: any[]) =>
    setContactGroupsForContactMock(...args),
}));

vi.mock('@alga-psa/auth/actions', () => ({
  assignRoleToUser: vi.fn(),
  removeRoleFromUser: vi.fn(),
  getRoles: (...args: any[]) => getRolesMock(...args),
}));

vi.mock('../../actions/contact-actions/portalInvitationBridgeActions', () => ({
  sendPortalInvitation: (...args: any[]) => sendPortalInvitationMock(...args),
  getPortalInvitations: (...args: any[]) => getPortalInvitationsMock(...args),
  revokePortalInvitation: vi.fn(),
  updateClientUser: vi.fn(),
}));

const contact = {
  contact_name_id: 'contact-1',
  full_name: 'Taylor Client',
  email: 'taylor@example.com',
  client_id: 'client-1',
  is_client_admin: false,
} as any;

describe('ContactPortalTab visibility groups', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getUserByContactIdMock.mockResolvedValue({ user: null });
    getRolesMock.mockResolvedValue([]);
    getPortalInvitationsMock.mockResolvedValue([]);
    sendPortalInvitationMock.mockResolvedValue({ success: true });
    getContactGroupIdsForContactMock.mockResolvedValue({ group_ids: ['group-1'] });
    getContactReportCountMock.mockResolvedValue(0);
  });

  afterEach(() => {
    cleanup();
  });

  const groups = [
    { group_id: 'group-1', name: 'Standard', description: null, board_count: 1, limits_portal_visibility: true, ticket_scope: 'client', asset_scope: 'client', project_scope: 'client', service_request_scope: 'client' },
    { group_id: 'group-2', name: 'HR', description: null, board_count: 2, limits_portal_visibility: true, ticket_scope: 'contact', asset_scope: 'client', project_scope: 'client', service_request_scope: 'contact' },
    { group_id: 'group-3', name: 'Approvers', description: null, board_count: 0, limits_portal_visibility: false, ticket_scope: 'client', asset_scope: 'client', project_scope: 'client', service_request_scope: 'group' },
  ];
  const box = (groupId: string) => document.getElementById(`contact-portal-group-${groupId}`) as HTMLInputElement;
  const renderTab = async () => {
    render(
      <ContactPortalTab
        contact={contact}
        currentUserPermissions={{ canInvite: true, canUpdateRoles: true, canRead: true }}
      />
    );
    await waitFor(() => expect(box('group-1')).toBeChecked());
  };

  it('T029: MSP staff see every group of the client and put the contact in several', async () => {
    getClientPortalVisibilityGroupsForContactMock.mockResolvedValue(groups);
    setContactGroupsForContactMock.mockResolvedValue(undefined);
    await renderTab();
    expect(box('group-2')).not.toBeChecked();
    expect(box('group-3')).not.toBeChecked();

    fireEvent.click(box('group-2'));
    await waitFor(() => expect(setContactGroupsForContactMock).toHaveBeenCalledWith('contact-1', ['group-1', 'group-2']));
    await waitFor(() => expect(box('group-1')).not.toBeDisabled());

    fireEvent.click(box('group-1'));
    await waitFor(() => expect(setContactGroupsForContactMock).toHaveBeenLastCalledWith('contact-1', ['group-2']));
  });

  it('shows the service request setting of every group, limiting or not', async () => {
    getClientPortalVisibilityGroupsForContactMock.mockResolvedValue(groups);
    await renderTab();
    const list = document.getElementById('contact-portal-groups')!;
    expect(list).toHaveTextContent('Service requests: Entire company');
    expect(list).toHaveTextContent('Service requests: Own and reports');
    expect(list).toHaveTextContent('not limited · Service requests: Group and reports');
  });

  it('counts the reports unless a group already shows every service request of the client', async () => {
    getClientPortalVisibilityGroupsForContactMock.mockResolvedValue(groups);
    getContactReportCountMock.mockResolvedValue(2);
    getContactGroupIdsForContactMock.mockResolvedValue({ group_ids: ['group-3'] });
    const view = render(
      <ContactPortalTab contact={contact} currentUserPermissions={{ canInvite: true, canUpdateRoles: true, canRead: true }} />
    );
    await waitFor(() => expect(document.getElementById('visibility-group-report-count')).toBeInTheDocument());
    view.unmount();

    getContactGroupIdsForContactMock.mockResolvedValue({ group_ids: ['group-1'] });
    await renderTab();
    await waitFor(() => expect(document.getElementById('visibility-group-report-count')).toBeNull());
  });

  it('puts the box back when the change is refused', async () => {
    getClientPortalVisibilityGroupsForContactMock.mockResolvedValue(groups);
    setContactGroupsForContactMock.mockResolvedValue({ actionError: 'Assigned contact group is invalid for this contact' });
    await renderTab();

    fireEvent.click(box('group-2'));
    await waitFor(() => expect(toastMock).toHaveBeenCalled());
    expect(box('group-2')).not.toBeChecked();
    expect(box('group-1')).toBeChecked();
  });

  it('shows the stored groups when the tab reloads its data', async () => {
    getClientPortalVisibilityGroupsForContactMock.mockResolvedValue(groups);
    await renderTab();
    getContactGroupIdsForContactMock.mockResolvedValue({ group_ids: ['group-2', 'group-3'] });

    fireEvent.click(screen.getByRole('button', { name: /Send portal invitation/ }));

    await waitFor(() => expect(sendPortalInvitationMock).toHaveBeenCalledWith('contact-1'));
    await waitFor(() => expect(box('group-2')).toBeChecked());
    expect(box('group-3')).toBeChecked();
    expect(box('group-1')).not.toBeChecked();
  });

  it('T030: groups are managed on the client, so the tab links there and has no group form', async () => {
    getClientPortalVisibilityGroupsForContactMock.mockResolvedValue(groups);
    await renderTab();

    const link = await screen.findByRole('link', { name: 'Manage this client’s contact groups' });
    expect(link).toHaveAttribute('id', 'contact-portal-manage-groups-link');
    expect(link).toHaveAttribute('href', '/msp/clients/client-1?tab=contact-groups');
    expect(screen.queryByLabelText('Group name')).toBeNull();
    expect(screen.queryByRole('button', { name: /Create group|Update group/ })).toBeNull();
  });

  it('shows an informational state for a contact with no assigned client, without erroring', async () => {
    const clientlessContact = { ...contact, client_id: null };

    render(
      <ContactPortalTab
        contact={clientlessContact}
        currentUserPermissions={{ canInvite: true, canUpdateRoles: true, canRead: true }}
      />
    );

    await waitFor(() => {
      expect(
        screen.getByText('Assign this contact to a client to manage portal access.')
      ).toBeInTheDocument();
    });

    expect(toastMock).not.toHaveBeenCalled();
    expect(getUserByContactIdMock).not.toHaveBeenCalled();
    expect(getClientPortalVisibilityGroupsForContactMock).not.toHaveBeenCalled();
    expect(getPortalInvitationsMock).not.toHaveBeenCalled();
  });
});
