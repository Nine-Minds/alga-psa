/**
 * @vitest-environment jsdom
 *
 * T009 (MSP cases): the quick-add contact form follows the viewer's client scope and create rights.
 * A single-client restricted user gets that client fixed and required; an ordinary MSP user keeps the
 * optional, selectable field. Duplicate emails are reported generically unless the existing contact is
 * in scope, in which case it is offered.
 */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  addContact: vi.fn(),
  getContactFormContext: vi.fn(),
  findContactByEmailAddress: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: { defaultValue?: string; [k: string]: unknown }) => {
    let text = options?.defaultValue ?? key;
    for (const [name, value] of Object.entries(options ?? {})) {
      text = text.replace(`{{${name}}}`, String(value));
    }
    return text;
  };
  return { useTranslation: () => ({ t }) };
});
vi.mock('@alga-psa/clients/actions/contact-actions/contactActions', () => ({
  addContact: hoisted.addContact,
  listContactPhoneTypeSuggestions: vi.fn().mockResolvedValue([]),
}));
vi.mock('@alga-psa/clients/actions/contactFormContextActions', () => ({
  getContactFormContext: hoisted.getContactFormContext,
}));
vi.mock('@alga-psa/clients/actions/queryActions', () => ({
  findContactByEmailAddress: hoisted.findContactByEmailAddress,
}));
vi.mock('@alga-psa/clients/actions/clientPickerActions', () => ({
  searchClientsForPicker: vi.fn().mockResolvedValue({ clients: [], total: 0 }),
}));
vi.mock('@alga-psa/clients/actions/countryActions', () => ({
  getAllCountries: vi.fn().mockResolvedValue([]),
  getTenantDefaultCountry: vi.fn().mockResolvedValue(null),
}));
vi.mock('@alga-psa/tags/actions/tagActions', () => ({ createTagsForEntity: vi.fn().mockResolvedValue([]) }));
vi.mock('@alga-psa/tags/components/QuickAddTagPicker', () => ({ QuickAddTagPicker: () => null }));
vi.mock('../clients/QuickAddClient', () => ({ default: () => null }));
vi.mock('@alga-psa/ui', () => ({ useToast: () => ({ toast: hoisted.toast }) }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ children, footer, isOpen }: any) => (isOpen ? <div>{children}{footer}</div> : null),
  DialogContent: ({ children }: any) => <div>{children}</div>,
  DialogDescription: ({ children }: any) => <div>{children}</div>,
  DialogFooter: ({ children }: any) => <div>{children}</div>,
  DialogHeader: ({ children }: any) => <div>{children}</div>,
  DialogTitle: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, onValueChange, options }: any) => (
    <select id={id} aria-label={id} value={value} onChange={(event) => onValueChange(event.target.value)}>
      {(options ?? []).map((option: { value: string; label: string }) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: ({ id, onSelect, onAddNew, selectedClientId }: any) => (
    <div id={id} data-selected={selectedClientId ?? ''}>
      <button type="button" id="pick-acme" onClick={() => onSelect('acme')}>Pick Acme</button>
      {onAddNew && <button type="button" id="picker-add-new" onClick={onAddNew}>Add new client</button>}
    </div>
  ),
}));

import QuickAddContact from './QuickAddContact';

const IN_USE_KEY = 'msp/contacts:errors.contact.emailInUse';

function fillAndSubmit() {
  fireEvent.change(document.getElementById('quick-add-contact-name') as HTMLInputElement, { target: { value: 'Pat Hire' } });
  fireEvent.change(document.getElementById('quick-add-contact-email-primary-email') as HTMLInputElement, {
    target: { value: 'pat@acme.com' },
  });
  fireEvent.click(screen.getByRole('button', { name: /save$/i }));
}

beforeEach(() => {
  vi.clearAllMocks();
  hoisted.findContactByEmailAddress.mockResolvedValue(null);
});

describe('QuickAddContact client scope', () => {
  it('ordinary MSP user: optional, selectable client field and the add-client button', async () => {
    hoisted.getContactFormContext.mockResolvedValue({ canCreateClient: true, fixedClient: null });
    render(<QuickAddContact isOpen onClose={vi.fn()} onContactAdded={vi.fn()} selectedClientId="acme" />);

    expect(await screen.findByText('Client (optional)')).toBeInTheDocument();
    await waitFor(() => expect(document.getElementById('picker-add-new')).toBeInTheDocument());
    expect(document.getElementById('quick-add-contact-client-fixed')).toBeNull();
    // A caller-supplied client still works.
    expect(document.getElementById('quick-add-contact-client')).toHaveAttribute('data-selected', 'acme');
  });

  it('hides add-client without client:create', async () => {
    hoisted.getContactFormContext.mockResolvedValue({ canCreateClient: false, fixedClient: null });
    render(<QuickAddContact isOpen onClose={vi.fn()} onContactAdded={vi.fn()} />);
    await waitFor(() => expect(hoisted.getContactFormContext).toHaveBeenCalled());
    await screen.findByText('Client (optional)');
    expect(document.getElementById('picker-add-new')).toBeNull();
  });

  it('single-client user: client preselected, fixed, required, sent on save, no add-client', async () => {
    hoisted.getContactFormContext.mockResolvedValue({
      canCreateClient: false,
      fixedClient: { client_id: 'acme', client_name: 'Acme Corp' },
    });
    hoisted.addContact.mockResolvedValue({ success: true, contact: { contact_name_id: 'c1', full_name: 'Pat Hire', tags: [] } });
    const onContactAdded = vi.fn();
    render(<QuickAddContact isOpen onClose={vi.fn()} onContactAdded={onContactAdded} />);

    const fixed = (await waitFor(() => {
      const el = document.getElementById('quick-add-contact-client-fixed') as HTMLInputElement;
      expect(el).toBeInTheDocument();
      return el;
    }));
    expect(fixed).toHaveValue('Acme Corp');
    expect(fixed).toHaveAttribute('readonly');
    expect(screen.getByText('Client')).toBeInTheDocument();
    expect(screen.queryByText('Client (optional)')).toBeNull();
    expect(document.getElementById('quick-add-contact-client')).toBeNull();
    expect(document.getElementById('picker-add-new')).toBeNull();

    fillAndSubmit();
    await waitFor(() => expect(hoisted.addContact).toHaveBeenCalledTimes(1));
    expect(hoisted.addContact.mock.calls[0]![0]).toMatchObject({ client_id: 'acme' });
  });

  it('shows only the generic message when save returns the in-use key', async () => {
    hoisted.getContactFormContext.mockResolvedValue({
      canCreateClient: false,
      fixedClient: { client_id: 'acme', client_name: 'Acme Corp' },
    });
    hoisted.addContact.mockResolvedValue({
      success: false,
      error: 'EMAIL_EXISTS: This email address is already in use',
      errorKey: IN_USE_KEY,
    });
    render(<QuickAddContact isOpen onClose={vi.fn()} onContactAdded={vi.fn()} />);
    await waitFor(() => expect(document.getElementById('quick-add-contact-client-fixed')).toBeInTheDocument());

    fillAndSubmit();

    expect(await screen.findByText('This email address is already in use.')).toBeInTheDocument();
    const link = await screen.findByRole('button', { name: 'Email address' });
    expect(link).toHaveAttribute('data-field-link');
    fireEvent.click(link);
    const address = document.getElementById('quick-add-contact-email-primary-email');
    expect(address).toHaveFocus();
    expect(address).toHaveAttribute('aria-required', 'true');
    expect(address).toHaveAttribute('aria-invalid', 'true');
    expect(hoisted.findContactByEmailAddress).not.toHaveBeenCalled();
    expect(document.getElementById('quick-add-contact-use-existing')).toBeNull();
  });

  it('links a missing additional address to its own input', async () => {
    hoisted.getContactFormContext.mockResolvedValue({ canCreateClient: true, fixedClient: null });
    render(<QuickAddContact isOpen onClose={vi.fn()} onContactAdded={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add email' }));
    fillAndSubmit();
    fireEvent.click(await screen.findByRole('button', { name: 'Email address' }));
    expect(document.getElementById('quick-add-contact-email-additional-email-0')).toHaveFocus();
    expect(hoisted.addContact).not.toHaveBeenCalled();
  });

  it('links a server collision to the submitted additional address without disclosing its holder', async () => {
    hoisted.getContactFormContext.mockResolvedValue({ canCreateClient: true, fixedClient: null });
    hoisted.addContact.mockResolvedValue({
      success: false,
      error: 'EMAIL_EXISTS: This email address is already in use.',
      errorKey: IN_USE_KEY,
      additionalEmailIndex: 1,
    });
    render(<QuickAddContact isOpen onClose={vi.fn()} onContactAdded={vi.fn()} />);
    const add = await screen.findByRole('button', { name: 'Add email' });
    fireEvent.click(add);
    fireEvent.change(document.getElementById('quick-add-contact-email-additional-email-0') as HTMLInputElement, {
      target: { value: 'unique@acme.com' },
    });
    fireEvent.click(add);
    const conflicting = document.getElementById('quick-add-contact-email-additional-email-1') as HTMLInputElement;
    fireEvent.change(conflicting, { target: { value: 'billing@acme.com' } });
    fillAndSubmit();

    expect(await screen.findByText('This email address is already in use.')).toBeInTheDocument();
    expect(screen.getByDisplayValue('pat@acme.com')).not.toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByDisplayValue('unique@acme.com')).not.toHaveAttribute('aria-invalid', 'true');
    expect(conflicting).toHaveAttribute('aria-invalid', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Email address' }));
    expect(conflicting).toHaveFocus();
    expect(hoisted.findContactByEmailAddress).not.toHaveBeenCalled();
    expect(document.getElementById('quick-add-contact-use-existing')).toBeNull();

    fireEvent.change(conflicting, { target: { value: 'corrected@acme.com' } });
    expect(conflicting).not.toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByText('This email address is already in use.')).toBeNull();
  });

  it('in-scope duplicate offers the existing contact; choosing it calls onContactAdded', async () => {
    hoisted.getContactFormContext.mockResolvedValue({ canCreateClient: true, fixedClient: null });
    const existing = { contact_name_id: 'c-existing', full_name: 'Pat Existing', tags: [] };
    hoisted.addContact.mockResolvedValue({
      success: false,
      error: 'EMAIL_EXISTS: A contact with this email address already exists in the system',
    });
    hoisted.findContactByEmailAddress.mockResolvedValue(existing);
    const onContactAdded = vi.fn();
    const onClose = vi.fn();
    render(<QuickAddContact isOpen onClose={onClose} onContactAdded={onContactAdded} />);
    await waitFor(() => expect(hoisted.getContactFormContext).toHaveBeenCalled());

    fillAndSubmit();

    const useExisting = await waitFor(() => {
      const el = document.getElementById('quick-add-contact-use-existing') as HTMLElement;
      expect(el).toBeInTheDocument();
      return el;
    });
    expect(hoisted.findContactByEmailAddress).toHaveBeenCalledWith('pat@acme.com');
    expect(screen.getByText('Existing contact: Pat Existing')).toBeInTheDocument();

    fireEvent.click(useExisting);
    expect(onContactAdded).toHaveBeenCalledWith(existing);
    expect(onClose).toHaveBeenCalled();
  });

  it('in-scope duplicate shows the save\'s sentence naming the holder and its client beside the offer', async () => {
    hoisted.getContactFormContext.mockResolvedValue({ canCreateClient: true, fixedClient: null });
    const existing = { contact_name_id: 'c-existing', full_name: 'Samuel Reyes', tags: [] };
    hoisted.addContact.mockResolvedValue({
      success: false,
      error: 'EMAIL_EXISTS: This email address already belongs to Samuel Reyes at Harbourfront Physio, an inactive contact. Reactivate that contact instead.',
    });
    hoisted.findContactByEmailAddress.mockResolvedValue(existing);
    render(<QuickAddContact isOpen onClose={vi.fn()} onContactAdded={vi.fn()} />);
    await waitFor(() => expect(hoisted.getContactFormContext).toHaveBeenCalled());

    fillAndSubmit();

    await waitFor(() => expect(document.getElementById('quick-add-contact-use-existing')).toBeInTheDocument());
    expect(document.getElementById('quick-add-contact-existing-conflict')).toHaveTextContent(
      'This email address already belongs to Samuel Reyes at Harbourfront Physio, an inactive contact. Reactivate that contact instead.'
    );
    expect(screen.getByText('Existing contact: Samuel Reyes')).toBeInTheDocument();
  });

  it('in-scope duplicate whose lookup finds nothing falls back to the generic message', async () => {
    hoisted.getContactFormContext.mockResolvedValue({ canCreateClient: true, fixedClient: null });
    hoisted.addContact.mockResolvedValue({
      success: false,
      error: 'EMAIL_EXISTS: A contact with this email address already exists in the system',
    });
    render(<QuickAddContact isOpen onClose={vi.fn()} onContactAdded={vi.fn()} />);
    await waitFor(() => expect(hoisted.getContactFormContext).toHaveBeenCalled());

    fillAndSubmit();

    expect(await screen.findByText('This email address is already in use.')).toBeInTheDocument();
    const link = await screen.findByRole('button', { name: 'Email address' });
    expect(link).toHaveAttribute('data-field-link');
    fireEvent.click(link);
    const address = document.getElementById('quick-add-contact-email-primary-email');
    expect(address).toHaveFocus();
    expect(address).toHaveAttribute('aria-required', 'true');
    expect(address).toHaveAttribute('aria-invalid', 'true');
    expect(document.getElementById('quick-add-contact-use-existing')).toBeNull();
  });
});
