/**
 * @vitest-environment jsdom
 *
 * alga0002338: a full edit save from the quick-view bento layout is a
 * "changes saved" event, so it must fire onChangesSaved (the client Contacts
 * tab relies on it to drop a contact that moved to another client).
 */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ContactBentoLayout from './ContactBentoLayout';
import { ClientPickerSearchProvider } from '@alga-psa/ui/context/ClientPickerSearchContext';
import { ClientTagsProvider } from '@alga-psa/ui/context/ClientTagsContext';
import { DateFormatProvider } from '@alga-psa/ui/lib/dateFormat/useDateFormat';

const hoisted = vi.hoisted(() => ({
  openDrawer: vi.fn(),
  closeDrawer: vi.fn(),
  getClientById: vi.fn(),
  getContactPortalSummary: vi.fn(),
  updateContact: vi.fn(),
}));

// Stable references: the layout lists these in effect dependencies.
vi.mock('@alga-psa/ui', () => {
  const toast = vi.fn();
  const drawer = { openDrawer: hoisted.openDrawer, closeDrawer: hoisted.closeDrawer };
  const toastApi = { toast };
  return { useDrawer: () => drawer, useToast: () => toastApi };
});
vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => {
  const t = (key: string, options?: string | { defaultValue?: string }) =>
    typeof options === 'string' ? options : options?.defaultValue ?? key;
  const value = { t };
  return { ...await importOriginal<typeof import('@alga-psa/ui/lib/i18n/client')>(), useTranslation: () => value };
});
vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => {
  const value = { renderDocuments: () => null, getDocumentsByEntity: vi.fn() };
  return { useDocumentsCrossFeature: () => value };
});
vi.mock('@alga-psa/clients/actions', () => ({
  updateContact: hoisted.updateContact,
  getClientById: hoisted.getClientById,
  getContactPortalSummary: hoisted.getContactPortalSummary,
  getInteractionsForEntity: vi.fn().mockResolvedValue([]),
  getContactsByClient: vi.fn().mockResolvedValue([]),
  listInboundTicketDestinationOptions: vi.fn().mockResolvedValue([]),
  getAllCountries: vi.fn().mockResolvedValue([]),
  getTenantDefaultCountry: vi.fn().mockResolvedValue(null),
  listContactPhoneTypeSuggestions: vi.fn().mockResolvedValue([]),
}));
vi.mock('@alga-psa/auth/actions', () => ({
  checkCurrentUserPermission: vi.fn().mockResolvedValue(true),
}));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));
vi.mock('@alga-psa/tags/actions', () => ({
  findTagsByEntityIds: vi.fn().mockResolvedValue([]),
  isTagActionError: () => false,
}));
vi.mock('@alga-psa/tags/context', () => ({ useTags: () => ({ tags: [] }) }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/msp/contacts/contact-1',
}));
vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({
  usePageCreateShortcut: () => undefined,
  usePageSaveShortcut: () => undefined,
  usePanelSubmitShortcut: () => undefined,
}));
vi.mock('@alga-psa/ui/components/Dialog', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/ui/components/Dialog')>(),
  Dialog: ({ isOpen, children }: any) => isOpen ? <div>{children}</div> : null,
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('../../../context/ClientCrossFeatureContext', () => ({ useOptionalClientCrossFeature: () => null }));
vi.mock('../../interactions/QuickAddInteraction', () => ({ QuickAddInteraction: () => null }));
vi.mock('../../interactions/InteractionDetails', () => ({ default: () => null }));
vi.mock('../ContactPortalTab', () => ({
  ContactPortalTab: ({ onInvitationChanged }: any) => (
    <button onClick={() => onInvitationChanged?.()}>Complete invitation change</button>
  ),
}));
vi.mock('../ContactCredentialsSection', () => ({ ContactCredentialsSection: () => null }));
vi.mock('../ContactAvatarUpload', () => ({ default: () => null }));

const contact: any = {
  contact_name_id: 'contact-1',
  tenant: 'tenant-1',
  full_name: 'Brian Linscott',
  email: 'brian@example.com',
  client_id: 'triage-id',
  phone_numbers: [],
  additional_email_addresses: [],
  is_inactive: false,
};

const portalContact = {
  ...contact,
  contact_name_id: '7af77e5e-a84c-49af-861d-6379c0aba02e',
  full_name: 'Portal Review Contact',
};
const pendingSummary = {
  hasAccount: false,
  accountInactive: false,
  lastSignIn: null,
  invitedAt: null,
  invitationState: 'pending',
} as const;

function openPortalContactEditor() {
  const overview = render(
    <ContactBentoLayout
      contact={portalContact}
      clientName="Triage Co"
      canUpdateContact
      portalSummary={pendingSummary}
      userPermissions={{ canRead: true, canInvite: true, canUpdateRoles: false }}
    />,
  );
  fireEvent.click(overview.getAllByRole('button', { name: /edit contact/i })[0]);
  const drawer = render(
    <ClientTagsProvider value={{ fetchClientTags: async () => [], fetchClientTagOptions: async () => [] }}>
      <ClientPickerSearchProvider value={{ searchClients: async () => ({ clients: [], total: 0 }) }}>
        {hoisted.openDrawer.mock.calls[0][0]}
      </ClientPickerSearchProvider>
    </ClientTagsProvider>,
  );
  return within(drawer.container);
}

function addEmail(editor: ReturnType<typeof within>, makeDefault: boolean) {
  fireEvent.click(editor.getByRole('button', { name: 'Add email' }));
  const additional = within(editor.getByTestId(/-additional-row-0$/));
  fireEvent.change(additional.getByRole('textbox', { name: 'Email address' }), {
    target: { value: 'new-main@example.com' },
  });
  if (makeDefault) fireEvent.click(additional.getByRole('radio', { name: 'Default' }));
}

describe('ContactBentoLayout full edit save', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.getClientById.mockResolvedValue({ client_id: 'triage-id', client_name: 'Looked Up Co' });
    hoisted.updateContact.mockImplementation(async (input) => input);
  });

  it('refreshes both overview indicators after promoting a new main email and retaining the old one', async () => {
    hoisted.getContactPortalSummary.mockResolvedValue({ ...pendingSummary, invitationState: 'expired' });
    const editor = openPortalContactEditor();
    const manageButton = screen.getByRole('button', { name: 'Manage' });
    expect(screen.getByText('Invitation sent')).toBeInTheDocument();
    expect(screen.getByText('Portal · invited')).toBeInTheDocument();
    expect(hoisted.getContactPortalSummary).not.toHaveBeenCalled();

    addEmail(editor, true);
    fireEvent.click(editor.getByRole('button', { name: /save/i }));

    await waitFor(() => expect(hoisted.closeDrawer).toHaveBeenCalledTimes(1));
    expect(hoisted.updateContact).toHaveBeenCalledWith(expect.objectContaining({
      email: 'new-main@example.com',
      additional_email_addresses: [expect.objectContaining({ email_address: portalContact.email })],
    }));
    expect(await screen.findByText('Invitation expired')).toBeInTheDocument();
    expect(screen.getByText('Portal · invitation expired')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Manage' })).toBe(manageButton);
    expect(hoisted.getContactPortalSummary).toHaveBeenCalledExactlyOnceWith(portalContact.contact_name_id);
  });

  it('keeps the invitation pending without refreshing when only an additional address changes', async () => {
    const editor = openPortalContactEditor();
    addEmail(editor, false);
    fireEvent.click(editor.getByRole('button', { name: /save/i }));

    await waitFor(() => expect(hoisted.closeDrawer).toHaveBeenCalledTimes(1));
    expect(hoisted.updateContact).toHaveBeenCalledWith(expect.objectContaining({
      email: portalContact.email,
      additional_email_addresses: [expect.objectContaining({ email_address: 'new-main@example.com' })],
    }));
    expect(hoisted.getContactPortalSummary).not.toHaveBeenCalled();
    expect(screen.getByText('Invitation sent')).toBeInTheDocument();
    expect(screen.getByText('Portal · invited')).toBeInTheDocument();
  });

  it('keeps the invitation pending without refreshing when the main email save fails', async () => {
    hoisted.updateContact.mockResolvedValueOnce({ actionError: 'Email already exists' });
    const editor = openPortalContactEditor();
    addEmail(editor, true);
    fireEvent.click(editor.getByRole('button', { name: /save/i }));

    expect(await editor.findByText('Email already exists')).toBeInTheDocument();
    expect(hoisted.closeDrawer).not.toHaveBeenCalled();
    expect(hoisted.getContactPortalSummary).not.toHaveBeenCalled();
    expect(screen.getByText('Invitation sent')).toBeInTheDocument();
    expect(screen.getByText('Portal · invited')).toBeInTheDocument();
  });

  it('fires onChangesSaved and onContactUpdated when the edit drawer saves', () => {
    const onChangesSaved = vi.fn();
    const onContactUpdated = vi.fn();
    render(
      <ContactBentoLayout
        contact={contact}
        clientName="Triage Co"
        quickView
        canUpdateContact
        onChangesSaved={onChangesSaved}
        onContactUpdated={onContactUpdated}
      />,
    );

    fireEvent.click(screen.getAllByRole('button', { name: /edit contact/i })[0]);
    expect(hoisted.openDrawer).toHaveBeenCalledTimes(1);
    const drawerElement = hoisted.openDrawer.mock.calls[0][0] as React.ReactElement<any>;
    expect(onChangesSaved).not.toHaveBeenCalled();

    drawerElement.props.onSave({ ...contact, client_id: 'life-id' });

    expect(hoisted.closeDrawer).toHaveBeenCalledTimes(1);
    expect(onChangesSaved).toHaveBeenCalledTimes(1);
    expect(onContactUpdated).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['resend', 'expired', 'pending', 'Invitation sent', 'Portal · invited'],
    ['invite', 'none', 'pending', 'Invitation sent', 'Portal · invited'],
    ['revoke', 'pending', 'none', 'No access', 'No portal access'],
  ])('refreshes the full-page summary after %s without a parent callback', async (_action, before, after, status, chip) => {
    const summary = { hasAccount: false, lastSignIn: null, invitedAt: null, invitationState: before } as any;
    hoisted.getContactPortalSummary.mockResolvedValue({ ...summary, invitationState: after });
    render(<ContactBentoLayout contact={contact} clientName="Triage Co" portalSummary={summary} userPermissions={{ canRead: true, canInvite: true, canUpdateRoles: false }} />);

    fireEvent.click(screen.getByRole('button', { name: 'Manage' }));
    fireEvent.click(screen.getByRole('button', { name: 'Complete invitation change' }));

    expect(await screen.findByText(status)).toBeInTheDocument();
    expect(screen.getByText(chip)).toBeInTheDocument();
    expect(hoisted.getContactPortalSummary).toHaveBeenCalledWith('contact-1');
    expect(screen.queryByText('Invitation expired')).not.toBeInTheDocument();
  });

  it.each([false, true])('formats the refreshed resend date using the app country (quickView=%s)', async (quickView) => {
    const summary = { hasAccount: false, accountInactive: false, lastSignIn: null, invitedAt: '2026-11-01T12:00:00.000Z', invitationState: 'expired' } as const;
    hoisted.getContactPortalSummary.mockResolvedValue({
      ...summary, invitationState: 'pending', invitedAt: '2026-12-01T12:00:00.000Z',
    });
    render(
      <DateFormatProvider countryCode="DE">
        <ContactBentoLayout contact={contact} clientName="Triage Co" quickView={quickView} portalSummary={summary} userPermissions={{ canRead: true, canInvite: true, canUpdateRoles: false }} />
      </DateFormatProvider>,
    );
    expect(screen.getByText('Invited').nextElementSibling).toHaveTextContent('01.11.2026');
    fireEvent.click(screen.getByRole('button', { name: 'Manage' }));
    fireEvent.click(screen.getByRole('button', { name: 'Complete invitation change' }));
    await waitFor(() => expect(screen.getByText('Invited').nextElementSibling).toHaveTextContent('01.12.2026'));
    expect(hoisted.getContactPortalSummary).toHaveBeenCalledWith('contact-1');
  });

  it('also notifies the contacts list after an invitation change in quick view', async () => {
    const onChangesSaved = vi.fn();
    hoisted.getContactPortalSummary.mockResolvedValue({ hasAccount: false, invitationState: 'pending' });
    render(<ContactBentoLayout contact={contact} clientName="Triage Co" quickView onChangesSaved={onChangesSaved} userPermissions={{ canRead: true, canInvite: true, canUpdateRoles: false }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Manage' }));
    fireEvent.click(screen.getByRole('button', { name: 'Complete invitation change' }));
    expect(onChangesSaved).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Invitation sent')).toBeInTheDocument();
  });

  it('shows the supplied client name without a lookup', () => {
    render(<ContactBentoLayout contact={contact} clientName="Triage Co" quickView canUpdateContact />);
    expect(screen.getByText('Triage Co')).toBeInTheDocument();
    expect(hoisted.getClientById).not.toHaveBeenCalled();
  });

  it('resolves the client name by id when the caller supplies none, never loading a client list', async () => {
    render(<ContactBentoLayout contact={contact} quickView />);
    expect(await screen.findByText('Looked Up Co')).toBeInTheDocument();
    expect(hoisted.getClientById).toHaveBeenCalledTimes(1);
    expect(hoisted.getClientById).toHaveBeenCalledWith('triage-id');
  });

  it('re-resolves the name when a save moves the contact to another client', async () => {
    render(<ContactBentoLayout contact={contact} clientName="Triage Co" quickView canUpdateContact />);
    fireEvent.click(screen.getAllByRole('button', { name: /edit contact/i })[0]);
    const drawerElement = hoisted.openDrawer.mock.calls[0][0] as React.ReactElement<any>;
    hoisted.getClientById.mockResolvedValue({ client_id: 'life-id', client_name: 'Life Landscaping' });
    drawerElement.props.onSave({ ...contact, client_id: 'life-id' });
    await waitFor(() => expect(hoisted.getClientById).toHaveBeenCalledWith('life-id'));
    expect(await screen.findByText('Life Landscaping')).toBeInTheDocument();
    expect(screen.queryByText('Triage Co')).not.toBeInTheDocument();
  });
});
