/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VisibilityGroupsSettings } from './VisibilityGroupsSettings';

// jsdom lacks ResizeObserver, which the Radix switch needs to render.
vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });

const toastMock = vi.fn();
const getClientPortalVisibilityGroupsMock = vi.fn();
const getClientPortalVisibilityContactsMock = vi.fn();
const getClientPortalVisibilityGroupBoardsMock = vi.fn();
const deleteClientPortalVisibilityGroupMock = vi.fn();
const getDeleteImpactMock = vi.fn();
const addMemberMock = vi.fn();
const removeMemberMock = vi.fn();
const createClientPortalVisibilityGroupMock = vi.fn();
const getClientPortalVisibilityGroupMock = vi.fn();
const updateClientPortalVisibilityGroupMock = vi.fn();

vi.mock('@alga-psa/ui', () => ({
  useToast: () => ({
    toast: (...args: any[]) => toastMock(...args),
  }),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string | { defaultValue?: string; [option: string]: unknown }) => {
      if (typeof fallback === 'string' || fallback === undefined) return fallback ?? _key;
      // i18next-style options: interpolate {{name}} into the default value.
      return (fallback.defaultValue ?? _key).replace(/\{\{(\w+)\}\}/g, (_m, name) => String(fallback[name] ?? ''));
    },
  }),
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, onClick, type = 'button', disabled, ...props }: any) => (
    <button type={type} onClick={onClick} disabled={disabled} {...props}>
      {children}
    </button>
  ),
}));

vi.mock('@alga-psa/ui/components/Card', () => ({
  Card: ({ children }: any) => <div>{children}</div>,
  CardContent: ({ children, ...props }: any) => <div {...props}>{children}</div>,
  CardDescription: ({ children }: any) => <div>{children}</div>,
  CardHeader: ({ children }: any) => <div>{children}</div>,
  CardTitle: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: ({ isOpen, title, message, onConfirm, onClose, confirmLabel = 'Confirm', cancelLabel = 'Cancel', id }: any) =>
    isOpen ? (
      <div data-testid={id || 'confirmation-dialog'}>
        <div>{title}</div>
        <div>{message}</div>
        <button onClick={onClose}>{cancelLabel}</button>
        <button onClick={() => onConfirm()}>{confirmLabel}</button>
      </div>
    ) : null,
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: (props: any) => <input {...props} />,
}));

vi.mock('@alga-psa/ui/components/Label', () => ({
  Label: ({ children, htmlFor }: any) => <label htmlFor={htmlFor}>{children}</label>,
}));

vi.mock('@alga-psa/ui/components/TextArea', () => ({
  TextArea: (props: any) => <textarea {...props} />,
}));

// The searchable dropdown has its own tests; a native select keeps the choice explicit here.
vi.mock('@alga-psa/ui/components/SearchableSelect', () => ({
  default: ({ id, label, options, value, onChange }: any) => (
    <select id={id} aria-label={label} value={value} onChange={(event) => onChange(event.target.value)}>
      <option value="" />
      {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));

vi.mock('../../actions/client-portal-actions/visibilityGroupActions', () => ({
  addClientPortalVisibilityGroupMember: (...args: any[]) => addMemberMock(...args),
  removeClientPortalVisibilityGroupMember: (...args: any[]) => removeMemberMock(...args),
  createClientPortalVisibilityGroup: (...args: any[]) =>
    createClientPortalVisibilityGroupMock(...args),
  deleteClientPortalVisibilityGroup: (...args: any[]) =>
    deleteClientPortalVisibilityGroupMock(...args),
  getClientPortalVisibilityGroupDeleteImpact: (...args: any[]) => getDeleteImpactMock(...args),
  getClientPortalVisibilityContacts: (...args: any[]) =>
    getClientPortalVisibilityContactsMock(...args),
  getClientPortalVisibilityGroup: (...args: any[]) =>
    getClientPortalVisibilityGroupMock(...args),
  getClientPortalVisibilityGroupBoards: (...args: any[]) =>
    getClientPortalVisibilityGroupBoardsMock(...args),
  getClientPortalVisibilityGroups: (...args: any[]) =>
    getClientPortalVisibilityGroupsMock(...args),
  updateClientPortalVisibilityGroup: (...args: any[]) =>
    updateClientPortalVisibilityGroupMock(...args),
}));

const group = {
  group_id: 'group-1',
  client_id: 'client-1',
  name: 'Assigned Empty Group',
  description: null,
  board_ids: [],
  board_count: 0,
  assigned_contact_count: 1,
  limits_portal_visibility: true,
  service_request_scope: 'contact',
};

const contact = {
  contact_name_id: 'contact-1',
  full_name: 'Restricted User 0415',
  email: 'restricted.user.0415@emeraldcity.oz',
  is_client_admin: false,
  group_ids: ['group-1'],
};
const other = { ...contact, contact_name_id: 'contact-2', full_name: 'Toto', email: 'toto@emeraldcity.oz', group_ids: ['group-9'] };

describe('VisibilityGroupsSettings behavior', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    getClientPortalVisibilityGroupsMock.mockResolvedValue([group]);
    getClientPortalVisibilityContactsMock.mockResolvedValue([contact]);
    getClientPortalVisibilityGroupBoardsMock.mockResolvedValue([
      { board_id: 'board-1', board_name: 'General Support' },
    ]);
    addMemberMock.mockResolvedValue(undefined);
    removeMemberMock.mockResolvedValue(undefined);
    createClientPortalVisibilityGroupMock.mockResolvedValue(undefined);
    getClientPortalVisibilityGroupMock.mockResolvedValue(null);
    updateClientPortalVisibilityGroupMock.mockResolvedValue(undefined);
    getDeleteImpactMock.mockResolvedValue({
      limitsPortalVisibility: true,
      serviceRequestScope: 'contact',
      members: [{ contact_name_id: 'contact-1', full_name: 'Restricted User 0415' }],
      serviceRequestCount: 2,
      ticketCount: 3,
    });
  });

  afterEach(() => {
    cleanup();
  });

  const boardCheckbox = () => document.querySelector('#visibility-group-board-board-1') as HTMLInputElement | null;
  const warning = () => screen.queryByText('This group shows its members no tickets in the client portal.');

  it('limits a new group by default, and with the limit off keeps only the service request setting', async () => {
    render(<VisibilityGroupsSettings />);
    await waitFor(() => expect(boardCheckbox()).toBeInTheDocument());

    const limit = screen.getByRole('switch', { name: 'Limit what members see in the client portal' });
    expect(limit).toBeChecked();
    expect(warning()).toBeInTheDocument();
    fireEvent.click(boardCheckbox()!);
    expect(warning()).toBeNull();

    fireEvent.click(limit);
    expect(boardCheckbox()).toBeNull();
    expect(screen.queryAllByRole('radio')).toHaveLength(3);
    expect(screen.getByRole('radio', { name: /serviceRequestScopeContact$/ })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: /serviceRequestScopeGroup$/ }));

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Approvers' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }));
    await waitFor(() => expect(createClientPortalVisibilityGroupMock).toHaveBeenCalledWith({
      name: 'Approvers', description: null, limitsPortalVisibility: false, serviceRequestScope: 'group',
    }));
  });

  it('offers each board as a shared checkbox, marking the ones hidden from the portal', async () => {
    getClientPortalVisibilityGroupBoardsMock.mockResolvedValue([
      { board_id: 'board-1', board_name: 'General Support', client_portal_visible: true },
      { board_id: 'board-2', board_name: 'Internal', client_portal_visible: false },
    ]);
    render(<VisibilityGroupsSettings />);

    const hidden = await screen.findByRole('checkbox', { name: 'Internal Hidden from client portal' });
    expect(hidden).toHaveClass('alga-checkbox');
    fireEvent.click(screen.getByText('General Support'));
    expect(screen.getByRole('checkbox', { name: 'General Support' })).toBeChecked();
    expect(hidden).not.toBeChecked();
  });

  it('lists a group without a limit as not limited, with its service request setting', async () => {
    getClientPortalVisibilityGroupsMock.mockResolvedValue([{ ...group, limits_portal_visibility: false, service_request_scope: 'group' }]);
    render(<VisibilityGroupsSettings />);
    expect(await screen.findByText(/Portal visibility: not limited · Service requests: Group and reports/)).toBeInTheDocument();
  });

  it.each([
    ['contact', null],
    ['group', 'Members no longer see each other’s service requests, unless another group shares them.'],
    ['client', 'Members then see only their own service requests and those of their reports, unless another group shares more.'],
  ])('says before deleting what a group with %s scope stops sharing', async (serviceRequestScope, note) => {
    getDeleteImpactMock.mockResolvedValue({
      limitsPortalVisibility: false, serviceRequestScope, members: [{ contact_name_id: 'contact-1', full_name: 'Restricted User 0415' }],
      serviceRequestCount: 0, ticketCount: 0,
    });
    render(<VisibilityGroupsSettings />);
    await screen.findByText('Assigned Empty Group');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await screen.findByTestId('visibility-group-delete-confirmation');
    expect(document.querySelector('#visibility-group-delete-requests-note')?.textContent ?? null).toBe(note);
  });

  it.each([true, false])('says before deleting whether new tickets start with the group (%s)', async (isClientDefault) => {
    getDeleteImpactMock.mockResolvedValue({
      limitsPortalVisibility: false, serviceRequestScope: 'contact', members: [], hiddenMemberCount: 0, serviceRequestCount: 0, ticketCount: 0, isClientDefault,
    });
    render(<VisibilityGroupsSettings />);
    await screen.findByText('Assigned Empty Group');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await screen.findByTestId('visibility-group-delete-confirmation');
    expect(document.querySelector('#visibility-group-delete-default')?.textContent ?? null)
      .toBe(isClientDefault ? 'This is the default group for new tickets. New tickets are then no longer shared with a group automatically.' : null);
  });

  it('names the members and counts the forms before deleting, and reports a group that is already gone', async () => {
    deleteClientPortalVisibilityGroupMock.mockResolvedValue({ ok: false, code: 'NOT_FOUND' });

    render(<VisibilityGroupsSettings />);
    await screen.findByText('Assigned Empty Group');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    const dialog = within(await screen.findByTestId('visibility-group-delete-confirmation'));
    expect(dialog.getByText('Delete this contact group?')).toBeInTheDocument();
    expect(dialog.getByText('Restricted User 0415')).toBeInTheDocument();
    expect(dialog.getByText('Members that no other group limits see all of this client’s tickets, devices and projects in the client portal.')).toBeInTheDocument();
    expect(dialog.getByText(/offered to this group: 2\./)).toBeInTheDocument();
    expect(dialog.getByText(/shared with this group: 3\./)).toBeInTheDocument();

    fireEvent.click(dialog.getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(toastMock).toHaveBeenCalledWith({
      variant: 'destructive',
      title: 'Unable to delete contact group',
      description: 'This contact group no longer exists.',
    }));
    expect(deleteClientPortalVisibilityGroupMock).toHaveBeenCalledWith('group-1', { confirmed: true });
    expect(getClientPortalVisibilityGroupsMock).toHaveBeenCalledTimes(1);
  });

  const toggleMembers = async () => {
    render(<VisibilityGroupsSettings />);
    await screen.findByText('Assigned Empty Group');
    fireEvent.click(document.querySelector('#visibility-group-members-toggle-group-1')!);
  };

  it('adds a contact that is in another group and refreshes the count', async () => {
    getClientPortalVisibilityContactsMock
      .mockResolvedValueOnce([contact, other])
      .mockResolvedValue([contact, { ...other, group_ids: ['group-9', 'group-1'] }]);
    getClientPortalVisibilityGroupsMock
      .mockResolvedValueOnce([group])
      .mockResolvedValue([{ ...group, assigned_contact_count: 2 }]);
    await toggleMembers();

    const select = screen.getByLabelText('Add a contact');
    expect(within(select).queryByText(/Restricted User/)).toBeNull();
    fireEvent.change(select, { target: { value: 'contact-2' } });
    fireEvent.click(document.querySelector('#visibility-group-add-member-button-group-1')!);

    await waitFor(() => expect(addMemberMock).toHaveBeenCalledWith({ groupId: 'group-1', contactId: 'contact-2' }));
    expect(await screen.findByRole('button', { name: 'Remove Toto from the group' })).toBeInTheDocument();
    expect(toastMock).toHaveBeenCalledWith({ title: 'Contact added to the group' });
  });

  it('asks before removing a member of a limiting group', async () => {
    await toggleMembers();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Restricted User 0415 from the group' }));

    const dialog = within(screen.getByTestId('visibility-group-remove-member-confirmation'));
    expect(dialog.getByText(/^Restricted User 0415 leaves this group\. If no other group limits them, they see all .* client portal\.$/)).toBeInTheDocument();
    expect(removeMemberMock).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(removeMemberMock).toHaveBeenCalledWith({ groupId: 'group-1', contactId: 'contact-1' }));
  });

  it('asks before removing a member of a group that only shares service requests', async () => {
    getClientPortalVisibilityGroupsMock.mockResolvedValue([{ ...group, limits_portal_visibility: false, service_request_scope: 'group' }]);
    await toggleMembers();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Restricted User 0415 from the group' }));

    const dialog = within(screen.getByTestId('visibility-group-remove-member-confirmation'));
    expect(dialog.getByText('Restricted User 0415 leaves this group. Restricted User 0415 and the other members no longer see each other’s service requests, unless another group shares them.')).toBeInTheDocument();
    expect(removeMemberMock).not.toHaveBeenCalled();
  });

  it('removes a member of a group that neither limits nor shares at once, and reports a refusal', async () => {
    getClientPortalVisibilityGroupsMock.mockResolvedValue([{ ...group, limits_portal_visibility: false }]);
    removeMemberMock.mockResolvedValue({ actionError: 'Contact not found.' });
    await toggleMembers();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Restricted User 0415 from the group' }));

    await waitFor(() => expect(toastMock).toHaveBeenCalledWith({
      variant: 'destructive', title: 'Failed to change the group’s members', description: 'Contact not found.',
    }));
    expect(getClientPortalVisibilityGroupsMock).toHaveBeenCalledTimes(1);
  });

  it('reloads and shows the success toast when delete succeeds', async () => {
    getClientPortalVisibilityGroupsMock
      .mockResolvedValueOnce([group])
      .mockResolvedValueOnce([]);
    deleteClientPortalVisibilityGroupMock.mockResolvedValue({ ok: true });

    render(<VisibilityGroupsSettings />);

    await waitFor(() => {
      expect(screen.getByText('Assigned Empty Group')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByTestId('visibility-group-delete-confirmation')).toBeInTheDocument();

    fireEvent.click(
      within(screen.getByTestId('visibility-group-delete-confirmation')).getByRole('button', { name: 'Delete' })
    );

    await waitFor(() => {
      expect(deleteClientPortalVisibilityGroupMock).toHaveBeenCalledWith('group-1', { confirmed: true });
    });

    await waitFor(() => {
      expect(screen.queryByText('Assigned Empty Group')).not.toBeInTheDocument();
    });

    expect(toastMock).toHaveBeenCalledWith({
      title: 'Contact group deleted',
    });
    expect(getClientPortalVisibilityGroupsMock).toHaveBeenCalledTimes(2);
  });
  it.each([
    ['contact', 'Contact', 'Own and reports'],
    ['group', 'Group', 'Group and reports'],
    ['client', 'Client', 'Entire company'],
  ] as const)('selects and summarizes service-request %s scope while retaining the other scopes', async (scope, option, summary) => {
    const saved = { ...group, ticket_scope: 'contact', asset_scope: 'client', project_scope: 'contact', service_request_scope: 'group' };
    getClientPortalVisibilityGroupsMock.mockResolvedValueOnce([saved]).mockResolvedValueOnce([saved])
      .mockResolvedValueOnce([{ ...saved, service_request_scope: scope }]);
    getClientPortalVisibilityGroupMock.mockResolvedValue(saved);
    createClientPortalVisibilityGroupMock.mockResolvedValue({ group_id: 'new' });
    updateClientPortalVisibilityGroupMock.mockResolvedValue(undefined);
    render(<VisibilityGroupsSettings />);
    const clientOption = await screen.findByRole('radio', { name: /clientSettings.visibilityGroups.scopeClient$/ });
    expect(clientOption).toBeChecked();
    const serviceRequestContact = screen.getByRole('radio', { name: /visibilityGroups.serviceRequestScopeContact$/ });
    expect(serviceRequestContact).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: /clientSettings.visibilityGroups.scopeContact$/ }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Private tickets' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }));
    await waitFor(() => expect(createClientPortalVisibilityGroupMock).toHaveBeenCalledWith(expect.objectContaining({
      ticketScope: 'contact', serviceRequestScope: 'contact',
    })));
    await waitFor(() => expect(clientOption).toBeChecked());
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(screen.getByRole('radio', { name: /visibilityGroups.serviceRequestScopeGroup$/ })).toBeChecked());
    fireEvent.click(screen.getByRole('radio', { name: `clientSettings.visibilityGroups.serviceRequestScope${option}` }));
    fireEvent.click(screen.getByRole('button', { name: 'Save group' }));
    await waitFor(() => expect(updateClientPortalVisibilityGroupMock).toHaveBeenCalledWith('group-1', expect.objectContaining({
      ticketScope: 'contact', assetScope: 'client', projectScope: 'contact', serviceRequestScope: scope,
    })));
    expect(await screen.findByText(new RegExp(`Service requests: ${summary} ·`))).toBeInTheDocument();
  });
});
