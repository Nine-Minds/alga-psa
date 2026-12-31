/**
 * @vitest-environment jsdom
 */
import '@testing-library/jest-dom/vitest';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Read, not imported: an import would make nx treat this package as depending on server.
const locale = JSON.parse(fs.readFileSync(
  path.resolve(__dirname, '../../../../../../server/public/locales/en/msp/clients.json'), 'utf8'));

const actions = vi.hoisted(() => ({
  listClientContactGroups: vi.fn(),
  getClientContactGroupOptions: vi.fn(),
  createClientContactGroup: vi.fn(),
  updateClientContactGroup: vi.fn(),
  getContactGroupDeleteImpact: vi.fn(),
  deleteClientContactGroup: vi.fn(),
  addContactToGroup: vi.fn(),
  removeContactFromGroup: vi.fn(),
  setClientDefaultContactGroup: vi.fn(),
}));
vi.mock('../../../actions/contactGroupActions', () => actions);

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('react-hot-toast', () => ({ default: toast }));

// The real English strings, so a missing key shows up as a raw key.
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options: Record<string, unknown> = {}) => {
    const lookup = (path: string) => path.split('.').reduce<any>((node, part) => node?.[part], locale);
    const text = lookup(key) ?? lookup(`${key}_${options.count === 1 ? 'one' : 'other'}`) ?? key;
    return String(text).replace(/\{\{(\w+)\}\}/g, (_match, name) => String(options[name] ?? ''));
  };
  return { useTranslation: () => ({ t }) };
});

// The searchable dropdown has its own tests; a native select keeps the choice explicit here.
vi.mock('@alga-psa/ui/components/SearchableSelect', () => ({
  default: ({ id, label, options, value, onChange }: any) => (
    <select id={id} aria-label={label} value={value} onChange={(event) => onChange(event.target.value)}>
      <option value="" />
      {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));

import ClientContactGroupsTab from './ClientContactGroupsTab';

const named = {
  group_id: 'g-named', name: 'Approvers', description: 'Sign off purchases', limits_portal_visibility: false,
  ticket_scope: 'client', asset_scope: 'client', project_scope: 'client', service_request_scope: 'contact', is_client_default: false, boards: [],
  members: [{ contact_name_id: 'c-dorothy', full_name: 'Dorothy Gale', email: 'dorothy@oz.test', is_inactive: false }],
};
const limited = {
  group_id: 'g-limited', name: 'Night shift', description: null, limits_portal_visibility: true,
  ticket_scope: 'contact', asset_scope: 'client', project_scope: 'client', service_request_scope: 'group', is_client_default: false,
  boards: [{ board_id: 'b-support', board_name: 'Support' }, { board_id: 'b-retired', board_name: 'Retired' }],
  members: [{ contact_name_id: 'c-tin', full_name: 'Tin Man', email: null, is_inactive: false }],
};
const contact = (id: string, full_name: string, ...group_ids: string[]) =>
  ({ contact_name_id: id, full_name, email: null, is_inactive: false, group_ids });

const byId = (id: string) => document.getElementById(id) as HTMLElement | null;
const click = (id: string) => fireEvent.click(byId(id)!);
const NO_TICKETS = 'This group shows its members no tickets in the client portal.';

async function renderTab() {
  render(<ClientContactGroupsTab clientId="client-1" />);
  await waitFor(() => expect(screen.queryByText('Loading...')).toBeNull());
}

beforeEach(() => {
  vi.clearAllMocks();
  actions.listClientContactGroups.mockResolvedValue({ canManage: true, groups: [named, limited] });
  actions.getClientContactGroupOptions.mockResolvedValue({
    boards: [{ board_id: 'b-support', board_name: 'Support' }, { board_id: 'b-hr', board_name: 'HR' }],
    contacts: [contact('c-dorothy', 'Dorothy Gale', 'g-named'), contact('c-tin', 'Tin Man', 'g-limited'), contact('c-toto', 'Toto')],
  });
  actions.createClientContactGroup.mockResolvedValue({ group_id: 'g-new' });
  actions.updateClientContactGroup.mockResolvedValue({ group_id: 'g-limited' });
  actions.deleteClientContactGroup.mockResolvedValue({ ok: true });
  actions.addContactToGroup.mockResolvedValue({ ok: true });
  actions.removeContactFromGroup.mockResolvedValue({ ok: true });
  actions.setClientDefaultContactGroup.mockResolvedValue({ group_id: 'g-named' });
});
afterEach(cleanup);

describe('ClientContactGroupsTab', () => {
  it('lists groups with members and says whether each limits the portal', async () => {
    await renderTab();

    expect(screen.getByText('Approvers')).toBeInTheDocument();
    expect(screen.getByText('1 member · Portal visibility: not limited')).toBeInTheDocument();
    expect(screen.getByText('1 member · Portal visibility: limited to 2 boards')).toBeInTheDocument();
    // Ticket, device and project scopes mean something only for the limiting group; service requests for both.
    expect(screen.getByText('Tickets: Own · Devices: All · Projects: All · Service requests: Group and reports · Support, Retired')).toBeInTheDocument();
    expect(screen.getByText('Service requests: Own and reports')).toBeInTheDocument();
    expect(screen.queryByText(/Dorothy Gale/)).toBeNull();
    click('client-contact-groups-members-toggle-g-named');
    expect(screen.getByText('Dorothy Gale')).toBeInTheDocument();
  });

  it('reads naturally for an MSP that does not use the client portal', async () => {
    actions.listClientContactGroups.mockResolvedValue({ canManage: true, groups: [] });
    await renderTab();

    expect(byId('client-contact-groups')!.textContent).toContain('No contact groups yet');
    expect(byId('client-contact-groups')!.textContent).not.toMatch(/portal/i);

    click('client-contact-groups-create-button');
    const dialog = screen.getByRole('dialog');
    byId('client-contact-groups-portal-section')!.remove();
    expect(dialog.textContent).not.toMatch(/portal/i);
  });

  it('creates a group that does not limit the portal unless asked', async () => {
    await renderTab();
    click('client-contact-groups-create-button');

    expect(screen.getByRole('switch', { name: 'Limit what members see in the client portal' })).not.toBeChecked();
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(screen.queryAllByRole('radio')).toHaveLength(3);
    expect(screen.getByRole('radio', { name: 'Own requests and reports' })).toBeChecked();
    expect(byId('client-contact-groups-form-save-button')).toBeEnabled();
    click('client-contact-groups-form-save-button');
    expect(screen.getByRole('textbox', { name: 'Group name' })).toHaveAccessibleDescription('common:form.missing.enterName');
    expect(actions.createClientContactGroup).not.toHaveBeenCalled();

    fireEvent.change(screen.getByRole('textbox', { name: 'Group name' }), { target: { value: ' Purchasing ' } });
    click('client-contact-groups-form-save-button');

    await waitFor(() => expect(actions.createClientContactGroup).toHaveBeenCalledWith('client-1', {
      name: 'Purchasing', description: null, limitsPortalVisibility: false, serviceRequestScope: 'contact',
    }));
    await waitFor(() => expect(actions.listClientContactGroups).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('switching the limit on shows boards and scopes, and warns until a board is selected', async () => {
    await renderTab();
    click('client-contact-groups-create-button');
    click('client-contact-groups-limit-portal-switch');

    expect(screen.getAllByRole('radio')).toHaveLength(9);
    expect(screen.getByText(NO_TICKETS)).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('HR'));
    expect(screen.queryByText(NO_TICKETS)).toBeNull();

    fireEvent.change(screen.getByRole('textbox', { name: 'Group name' }), { target: { value: 'HR only' } });
    click('client-contact-groups-form-save-button');
    await waitFor(() => expect(actions.createClientContactGroup).toHaveBeenCalledWith('client-1', {
      name: 'HR only', description: null, limitsPortalVisibility: true, boardIds: ['b-hr'],
      ticketScope: 'client', assetScope: 'client', projectScope: 'client', serviceRequestScope: 'contact',
    }));
  });

  it('edits a limiting group: keeps its inactive board, and says switching off widens access', async () => {
    await renderTab();
    click('client-contact-groups-edit-g-limited');

    expect(screen.getByLabelText('Retired')).toBeChecked();
    expect(screen.getByLabelText('HR')).not.toBeChecked();
    fireEvent.click(screen.getByLabelText('Retired'));
    fireEvent.click(screen.getByLabelText('Support'));
    expect(screen.getByText(new RegExp(`${NO_TICKETS} This affects 1 member\\.`))).toBeInTheDocument();

    click('client-contact-groups-limit-portal-switch');
    expect(screen.getByText('1 member sees all of this client’s tickets, devices and projects when you save, unless another group limits them.')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Contact group and reports' })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: 'Entire company' }));
    click('client-contact-groups-form-save-button');
    await waitFor(() => expect(actions.updateClientContactGroup).toHaveBeenCalledWith('g-limited', {
      name: 'Night shift', description: null, limitsPortalVisibility: false, serviceRequestScope: 'client',
    }));
  });

  it('keeps the form open with the server\'s reason when a save is refused', async () => {
    actions.createClientContactGroup.mockResolvedValue({ actionError: 'A contact group with these details already exists for this client.' });
    await renderTab();
    click('client-contact-groups-create-button');
    fireEvent.change(screen.getByRole('textbox', { name: 'Group name' }), { target: { value: 'Approvers' } });
    click('client-contact-groups-form-save-button');
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('A contact group with these details already exists for this client.'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('adds a contact straight away, whatever other groups it is in', async () => {
    await renderTab();
    click('client-contact-groups-members-toggle-g-named');
    const select = screen.getByLabelText('Add a contact');
    expect(within(select).queryByText('Dorothy Gale')).toBeNull();
    fireEvent.change(select, { target: { value: 'c-tin' } });
    click('client-contact-groups-add-member-button-g-named');

    await waitFor(() => expect(actions.addContactToGroup).toHaveBeenCalledWith('g-named', 'c-tin'));
    await waitFor(() => expect(actions.listClientContactGroups).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('removes a member at once, but asks first when that changes what they see in the portal', async () => {
    await renderTab();
    click('client-contact-groups-members-toggle-g-named');
    click('client-contact-groups-remove-member-g-named-c-dorothy');
    await waitFor(() => expect(actions.removeContactFromGroup).toHaveBeenCalledWith('g-named', 'c-dorothy'));
    await waitFor(() => expect(actions.listClientContactGroups).toHaveBeenCalledTimes(2));

    click('client-contact-groups-members-toggle-g-limited');
    click('client-contact-groups-remove-member-g-limited-c-tin');
    expect(await screen.findByText(/^Tin Man leaves this group\. If no other group limits them, .* Tin Man and the other members no longer see each other’s service requests/)).toBeInTheDocument();
    expect(actions.removeContactFromGroup).toHaveBeenCalledTimes(1);
    click('client-contact-groups-remove-member-dialog-confirm');
    await waitFor(() => expect(actions.removeContactFromGroup).toHaveBeenLastCalledWith('g-limited', 'c-tin'));
  });

  it('tells apart the remove buttons of one contact in two open groups', async () => {
    actions.listClientContactGroups.mockResolvedValue({
      canManage: true,
      groups: [named, { ...limited, limits_portal_visibility: false, service_request_scope: 'contact', members: named.members }],
    });
    await renderTab();
    click('client-contact-groups-members-toggle-g-named');
    click('client-contact-groups-members-toggle-g-limited');

    const ids = screen.getAllByRole('button', { name: /Dorothy Gale/ }).map((button) => button.id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    click('client-contact-groups-remove-member-g-limited-c-dorothy');
    await waitFor(() => expect(actions.removeContactFromGroup).toHaveBeenCalledWith('g-limited', 'c-dorothy'));
  });

  it('asks before removing a member of a group that only shares every request of the client', async () => {
    actions.listClientContactGroups.mockResolvedValue({ canManage: true, groups: [{ ...named, service_request_scope: 'client' }] });
    await renderTab();
    click('client-contact-groups-members-toggle-g-named');
    click('client-contact-groups-remove-member-g-named-c-dorothy');
    expect(await screen.findByText('Dorothy Gale leaves this group. Dorothy Gale then sees only their own service requests and those of their reports, unless another group shares more.')).toBeInTheDocument();
    expect(actions.removeContactFromGroup).not.toHaveBeenCalled();
  });

  it('names what a delete touches before running it', async () => {
    actions.getContactGroupDeleteImpact.mockResolvedValue({
      limitsPortalVisibility: true,
      serviceRequestScope: 'group',
      members: [{ contact_name_id: 'c-tin', full_name: 'Tin Man', email: null }],
      hiddenMemberCount: 0,
      serviceRequests: [
        { definition_id: 'd-1', name: 'New laptop', leftWithoutAudience: true },
        { definition_id: 'd-2', name: 'Password reset', leftWithoutAudience: false },
      ],
      ticketCount: 3,
    });
    await renderTab();
    click('client-contact-groups-delete-g-limited');

    expect(await screen.findByText('Delete “Night shift”?')).toBeInTheDocument();
    await waitFor(() => expect(byId('client-contact-groups-delete-members')).toHaveTextContent('Tin Man'));
    expect(byId('client-contact-groups-delete-portal-note')).toHaveTextContent('see all of this client’s tickets, devices and projects');
    expect(byId('client-contact-groups-delete-requests-note')).toHaveTextContent('Members no longer see each other’s service requests');
    expect(byId('client-contact-groups-delete-forms')).toHaveTextContent('New laptop (no longer offered to anyone)Password reset');
    expect(byId('client-contact-groups-delete-tickets')).toHaveTextContent('The group is removed from 3 tickets.');
    expect(actions.deleteClientContactGroup).not.toHaveBeenCalled();

    click('client-contact-groups-delete-dialog-confirm');
    await waitFor(() => expect(actions.deleteClientContactGroup).toHaveBeenCalledWith('g-limited', { confirmed: true }));
    await waitFor(() => expect(actions.listClientContactGroups).toHaveBeenCalledTimes(2));
  });

  it('counts the members the user may not see instead of calling the group unused', async () => {
    actions.getContactGroupDeleteImpact.mockResolvedValue({ limitsPortalVisibility: true, serviceRequestScope: 'client', members: [], hiddenMemberCount: 2, serviceRequests: [], ticketCount: 0 });
    await renderTab();
    click('client-contact-groups-delete-g-limited');

    await waitFor(() => expect(byId('client-contact-groups-delete-hidden-members'))
      .toHaveTextContent('2 contacts you don’t have access to are removed from the group.'));
    expect(byId('client-contact-groups-delete-members')).toBeNull();
    expect(byId('client-contact-groups-delete-portal-note')).toBeInTheDocument();
    expect(byId('client-contact-groups-delete-requests-note')).toHaveTextContent('Members then see only their own service requests');
    expect(screen.queryByText('Nothing uses this group.')).toBeNull();
  });

  it('does not call a group unused when only tickets carry it', async () => {
    actions.getContactGroupDeleteImpact.mockResolvedValue({ limitsPortalVisibility: false, serviceRequestScope: 'group', members: [], hiddenMemberCount: 0, serviceRequests: [], ticketCount: 1 });
    await renderTab();
    click('client-contact-groups-delete-g-named');
    await waitFor(() => expect(byId('client-contact-groups-delete-tickets')).toHaveTextContent('The group is removed from 1 ticket.'));
    expect(screen.queryByText('Nothing uses this group.')).toBeNull();
  });

  it('links every group to its tickets, open and closed', async () => {
    await renderTab();
    for (const group of [named, limited]) {
      const link = byId(`client-contact-groups-tickets-${group.group_id}`) as HTMLAnchorElement;
      const params = new URL(link.href).searchParams;
      expect(Object.fromEntries(params)).toEqual({
        where: `v1:contact_group_id:in:${group.group_id}`, statusId: 'all', boardFilterState: 'all', bundleView: 'individual',
      });
    }
  });

  it('does not mention the portal when deleting a group that never limited it', async () => {
    actions.getContactGroupDeleteImpact.mockResolvedValue({ limitsPortalVisibility: false, serviceRequestScope: 'contact', members: named.members, hiddenMemberCount: 0, serviceRequests: [], ticketCount: 0 });
    await renderTab();
    click('client-contact-groups-delete-g-named');
    await waitFor(() => expect(byId('client-contact-groups-delete-members')).toBeInTheDocument());
    expect(byId('client-contact-groups-delete-portal-note')).toBeNull();
    expect(byId('client-contact-groups-delete-requests-note')).toBeNull();
  });

  it('shows groups and members but no controls without permission to update contacts', async () => {
    actions.listClientContactGroups.mockResolvedValue({ canManage: false, groups: [named] });
    await renderTab();
    click('client-contact-groups-members-toggle-g-named');

    expect(screen.getByText('Dorothy Gale')).toBeInTheDocument();
    expect(screen.getAllByRole('button').map((button) => button.id)).toEqual(['client-contact-groups-members-toggle-g-named']);
    expect(screen.queryByLabelText('Add a contact')).toBeNull();
    expect(actions.getClientContactGroupOptions).not.toHaveBeenCalled();
  });

  describe('default group star', () => {
    const star = (id: string) => byId(`client-contact-groups-default-${id}`)!;
    const withDefault = (id: string | null) => [named, limited].map((group) => ({ ...group, is_client_default: group.group_id === id }));

    it('moves to the group that is clicked, and a second click removes it', async () => {
      const onChanged = vi.fn();
      actions.listClientContactGroups.mockResolvedValue({ canManage: true, groups: withDefault('g-limited') });
      render(<ClientContactGroupsTab clientId="client-1" onChanged={onChanged} />);
      await waitFor(() => expect(star('g-limited')).toHaveAttribute('aria-pressed', 'true'));
      expect(star('g-named')).toHaveAttribute('aria-pressed', 'false');
      expect(star('g-named')).toHaveAccessibleName('Default group for new tickets: Approvers');

      actions.listClientContactGroups.mockResolvedValue({ canManage: true, groups: withDefault('g-named') });
      click('client-contact-groups-default-g-named');
      await waitFor(() => expect(star('g-named')).toHaveAttribute('aria-pressed', 'true'));
      expect(actions.setClientDefaultContactGroup).toHaveBeenLastCalledWith('client-1', 'g-named');
      expect(star('g-limited')).toHaveAttribute('aria-pressed', 'false');
      expect(onChanged).toHaveBeenCalledTimes(1);

      click('client-contact-groups-default-g-named');
      await waitFor(() => expect(actions.setClientDefaultContactGroup).toHaveBeenLastCalledWith('client-1', null));
    });

    it('is only shown, on the default group, to people who may not edit the groups', async () => {
      actions.listClientContactGroups.mockResolvedValue({ canManage: false, groups: withDefault('g-named') });
      await renderTab();
      expect(screen.getByRole('img', { name: 'Default group for new tickets: Approvers' })).toBe(star('g-named'));
      expect(byId('client-contact-groups-default-g-limited')).toBeNull();
      fireEvent.click(star('g-named'));
      expect(actions.setClientDefaultContactGroup).not.toHaveBeenCalled();
    });

    it('says why a choice was refused and reads again when the details tab changed the default', async () => {
      actions.setClientDefaultContactGroup.mockResolvedValue({ actionError: 'This contact group no longer exists' });
      const { rerender } = render(<ClientContactGroupsTab clientId="client-1" revision={0} />);
      await waitFor(() => expect(star('g-named')).toBeInTheDocument());
      click('client-contact-groups-default-g-named');
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('This contact group no longer exists'));

      actions.listClientContactGroups.mockResolvedValue({ canManage: true, groups: withDefault('g-limited') });
      rerender(<ClientContactGroupsTab clientId="client-1" revision={1} />);
      await waitFor(() => expect(star('g-limited')).toHaveAttribute('aria-pressed', 'true'));
    });

    it('the delete question says that new tickets lose their group, and does not call the group unused', async () => {
      actions.getContactGroupDeleteImpact.mockResolvedValue({ limitsPortalVisibility: false, serviceRequestScope: 'contact', members: [], hiddenMemberCount: 0, serviceRequests: [], ticketCount: 0, isClientDefault: true });
      await renderTab();
      click('client-contact-groups-delete-g-named');
      await waitFor(() => expect(byId('client-contact-groups-delete-default')).toHaveTextContent('This is the client’s default group.'));
      expect(screen.queryByText('Nothing uses this group.')).toBeNull();
    });
  });

  it('shows the reason when the client cannot be read', async () => {
    actions.listClientContactGroups.mockResolvedValue({ actionError: 'The selected client is no longer valid' });
    await renderTab();
    expect(screen.getByText('The selected client is no longer valid')).toBeInTheDocument();
    expect(byId('client-contact-groups-create-button')).toBeNull();
  });
});
