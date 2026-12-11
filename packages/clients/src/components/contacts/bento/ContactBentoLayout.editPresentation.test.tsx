/**
 * @vitest-environment jsdom
 */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ContactBentoLayout from './ContactBentoLayout';

const hoisted = vi.hoisted(() => ({
  openDrawer: vi.fn(),
  closeDrawer: vi.fn(),
  updateContact: vi.fn(),
  checkCurrentUserPermission: vi.fn(),
  usePageCreateShortcut: vi.fn(),
  avatarProps: [] as Array<Record<string, any>>,
  backNavProps: [] as Array<Record<string, any>>,
  buttonCalls: [] as Array<Record<string, any>>,
}));

vi.mock('@alga-psa/ui', () => {
  const toast = vi.fn();
  const drawer = { openDrawer: hoisted.openDrawer, closeDrawer: hoisted.closeDrawer };
  const toastApi = { toast };
  return { useDrawer: () => drawer, useToast: () => toastApi };
});
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: { defaultValue?: string; [k: string]: unknown }) => {
    let text = options?.defaultValue ?? key;
    for (const [name, value] of Object.entries(options ?? {})) {
      if (name !== 'defaultValue') {
        text = text.replace(`{{${name}}}`, String(value));
      }
    }
    return text;
  };
  const value = { t };
  return {
    useTranslation: () => value,
    useFormatters: () => ({
      formatDate: (dateValue: string | Date) => new Date(dateValue).toISOString().slice(0, 10),
    }),
  };
});
vi.mock('@alga-psa/ui/components/BackNav', () => ({
  default: ({ children, ...props }: any) => {
    hoisted.backNavProps.push(props);
    return (
      <a
        data-testid="back-nav"
        data-variant={props.variant}
        data-size={props.size}
        href={props.href}
      >
        {children}
      </a>
    );
  },
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, variant, size, asChild, id, onClick, className, ...rest }: any) => {
    hoisted.buttonCalls.push({ id, variant, size, asChild, className });
    if (asChild && React.isValidElement(children)) {
      return React.cloneElement(children as React.ReactElement<any>, {
        id,
        'data-variant': variant,
        'data-size': size,
        className,
        ...rest,
      });
    }
    return (
      <button
        id={id}
        type={rest.type ?? 'button'}
        data-variant={variant}
        data-size={size}
        onClick={onClick}
        className={className}
        {...rest}
      >
        {children}
      </button>
    );
  },
}));
vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => {
  const value = { renderDocuments: () => null, getDocumentsByEntity: vi.fn() };
  return { useDocumentsCrossFeature: () => value };
});
vi.mock('@alga-psa/clients/actions', () => ({
  updateContact: hoisted.updateContact,
  getClientById: vi.fn().mockResolvedValue(null),
  getContactPortalSummary: vi.fn().mockResolvedValue(null),
  getInteractionsForEntity: vi.fn().mockResolvedValue([]),
}));
vi.mock('@alga-psa/auth/actions', () => ({
  checkCurrentUserPermission: hoisted.checkCurrentUserPermission,
}));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/msp/contacts/contact-1',
}));
vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({
  usePageCreateShortcut: (...args: any[]) => hoisted.usePageCreateShortcut(...args),
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children }: any) => (isOpen ? <div>{children}</div> : null),
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('../../../context/ClientCrossFeatureContext', () => ({ useOptionalClientCrossFeature: () => null }));
vi.mock('../../interactions/QuickAddInteraction', () => ({ QuickAddInteraction: () => null }));
vi.mock('../../interactions/InteractionDetails', () => ({ default: () => null }));
vi.mock('../ContactPortalTab', () => ({ ContactPortalTab: () => null }));
vi.mock('../ContactCredentialsSection', () => ({ ContactCredentialsSection: () => null }));
vi.mock('../ContactDetailsEdit', () => ({ default: () => null }));
vi.mock('../ContactAvatarUpload', () => ({
  default: (props: any) => {
    hoisted.avatarProps.push(props);
    return (
      <div
        data-testid="contact-avatar-upload"
        data-avatar-url={props.currentAvatarUrl ?? ''}
        data-can-modify={String(props.canModify)}
        data-size={props.size}
      >
        <button
          type="button"
          data-testid="trigger-avatar-upload-two-phase"
          onClick={() => {
            props.onAvatarUpdated?.(null);
            setTimeout(() => {
              props.onAvatarUpdated?.('https://cdn.example.com/avatar-new.png?t=123');
            }, 50);
          }}
        >
          Upload Avatar
        </button>
        <button
          type="button"
          data-testid="trigger-avatar-delete"
          onClick={() => props.onAvatarUpdated?.(null)}
        >
          Delete Avatar
        </button>
      </div>
    );
  },
}));

const baseContact: any = {
  contact_name_id: 'contact-1',
  tenant: 'tenant-1',
  full_name: 'Ada Lovelace',
  email: 'ada@example.com',
  role: 'Chief Mathematician',
  client_id: 'client-1',
  avatarUrl: 'https://cdn.example.com/ada.png',
  phone_numbers: [],
  additional_email_addresses: [],
  locations: [],
  notes: 'Initial note',
  is_inactive: false,
  created_at: '2026-01-15T10:00:00.000Z',
};

describe('ContactBentoLayout edit presentation and fail-closed permissions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.avatarProps.length = 0;
    hoisted.backNavProps.length = 0;
    hoisted.buttonCalls.length = 0;
    hoisted.checkCurrentUserPermission.mockResolvedValue(false);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders two-tier hero header hierarchy on full page when authorized', () => {
    render(
      <ContactBentoLayout
        contact={baseContact}
        clientName="Analytical Engines"
        submitServiceRequestHref="/msp/service-requests/new?contactId=contact-1"
        canUpdateContact={true}
      />,
    );

    // Tier 1: BackNav ghost sm
    const backNav = screen.getByTestId('back-nav');
    expect(backNav).toHaveAttribute('href', '/msp/contacts');
    expect(backNav).toHaveAttribute('data-variant', 'ghost');
    expect(backNav).toHaveAttribute('data-size', 'sm');
    expect(backNav).toHaveTextContent('Back to Contacts');

    // Tier 2 left cluster: ContactAvatarUpload -> vertical divider -> h1 + Edit contact
    const avatar = screen.getByTestId('contact-avatar-upload');
    expect(avatar).toHaveAttribute('data-can-modify', 'true');
    expect(avatar).toHaveAttribute('data-size', 'md');
    expect(avatar).toHaveAttribute('data-avatar-url', 'https://cdn.example.com/ada.png');

    const divider = avatar.nextElementSibling as HTMLElement | null;
    expect(divider).not.toBeNull();
    expect(divider).toHaveAttribute('aria-hidden', 'true');
    expect(divider?.className).toContain('w-px');

    const identityCluster = avatar.parentElement as HTMLElement;
    expect(identityCluster.className).toContain('flex-wrap');
    const nameBlock = divider?.nextElementSibling as HTMLElement | null;
    expect(nameBlock?.className).toContain('min-w-[min(100%,14rem)]');

    const heading = screen.getByRole('heading', { level: 1, name: 'Ada Lovelace' });
    expect(heading).toHaveAttribute('title', 'Ada Lovelace');
    expect(heading.className).toContain('truncate');

    const editButton = document.querySelector('#contact-bento-edit-contact') as HTMLElement;
    expect(editButton).toBeInTheDocument();
    expect(editButton).toHaveAttribute('data-variant', 'default');
    expect(editButton).toHaveAttribute('data-size', 'sm');
    expect(editButton).toHaveTextContent('Edit contact');

    // Tier 2 right cluster: Submit service request ghost sm inside data-contact-header-actions
    const actionsContainer = document.querySelector('[data-contact-header-actions]');
    expect(actionsContainer).toBeInTheDocument();
    const submitSrButton = document.querySelector('#contact-bento-submit-service-request') as HTMLElement;
    expect(submitSrButton).toBeInTheDocument();
    expect(submitSrButton).toHaveAttribute('data-variant', 'ghost');
    expect(submitSrButton).toHaveAttribute('data-size', 'sm');
    expect(actionsContainer).toContainElement(submitSrButton);

    // Page shortcut enabled
    expect(hoisted.usePageCreateShortcut).toHaveBeenCalledWith(expect.any(Function), { enabled: true });
  });

  it('omits BackNav, preserves avatar upload and Edit contact, and adds pr-8 clearance in quickView', () => {
    render(
      <ContactBentoLayout
        contact={baseContact}
        clientName="Analytical Engines"
        quickView
        canUpdateContact={true}
      />,
    );

    expect(screen.queryByTestId('back-nav')).not.toBeInTheDocument();
    expect(screen.getByTestId('contact-avatar-upload')).toHaveAttribute('data-can-modify', 'true');
    expect(document.querySelector('#contact-bento-edit-contact')).toBeInTheDocument();

    const heroTile = document.querySelector('#contact-bento-hero') as HTMLElement;
    expect(heroTile.querySelector('.pr-8')).toBeInTheDocument();
  });

  it('preserves avatarUrl when saving contact details from ContactDetailsEdit without avatarUrl in response', () => {
    const onChangesSaved = vi.fn();
    const onContactUpdated = vi.fn();

    render(
      <ContactBentoLayout
        contact={baseContact}
        clientName="Analytical Engines"
        canUpdateContact={true}
        onChangesSaved={onChangesSaved}
        onContactUpdated={onContactUpdated}
      />,
    );

    fireEvent.click(document.querySelector('#contact-bento-edit-contact') as HTMLElement);
    expect(hoisted.openDrawer).toHaveBeenCalledTimes(1);

    const drawerElement = hoisted.openDrawer.mock.calls[0][0] as React.ReactElement<any>;
    const { avatarUrl: _omitted, ...updatedWithoutAvatar } = baseContact;

    act(() => {
      drawerElement.props.onSave({
        ...updatedWithoutAvatar,
        full_name: 'Augusta Ada King',
      });
    });

    expect(screen.getByRole('heading', { level: 1, name: 'Augusta Ada King' })).toBeInTheDocument();
    expect(screen.getByTestId('contact-avatar-upload')).toHaveAttribute(
      'data-avatar-url',
      'https://cdn.example.com/ada.png',
    );
    expect(onChangesSaved).toHaveBeenCalledTimes(1);
    expect(onContactUpdated).toHaveBeenCalledTimes(1);
  });

  it('preserves avatarUrl when saving inline role and inline notes edits', async () => {
    const { avatarUrl: _omitted, ...withoutAvatar } = baseContact;
    hoisted.updateContact
      .mockResolvedValueOnce({ ...withoutAvatar, role: 'Principal Architect' })
      .mockResolvedValueOnce({ ...withoutAvatar, role: 'Principal Architect', notes: 'Updated note text' });

    render(
      <ContactBentoLayout
        contact={baseContact}
        clientName="Analytical Engines"
        canUpdateContact={true}
      />,
    );

    // Inline role edit
    fireEvent.click(document.querySelector('#contact-bento-role-edit') as HTMLElement);
    const roleInput = document.querySelector('#contact-bento-role-input') as HTMLInputElement;
    fireEvent.change(roleInput, { target: { value: 'Principal Architect' } });
    fireEvent.keyDown(roleInput, { key: 'Enter' });

    await waitFor(() => {
      expect(document.querySelector('#contact-bento-role-edit')).toHaveTextContent('Principal Architect');
    });
    expect(screen.getByTestId('contact-avatar-upload')).toHaveAttribute(
      'data-avatar-url',
      'https://cdn.example.com/ada.png',
    );

    // Inline notes edit
    fireEvent.click(document.querySelector('#contact-bento-notes-edit') as HTMLElement);
    const notesArea = document.querySelector('#contact-bento-notes-textarea') as HTMLTextAreaElement;
    fireEvent.change(notesArea, { target: { value: 'Updated note text' } });
    fireEvent.click(document.querySelector('#contact-bento-notes-save') as HTMLElement);

    await waitFor(() => {
      expect(screen.getByText('Updated note text')).toBeInTheDocument();
    });
    expect(screen.getByTestId('contact-avatar-upload')).toHaveAttribute(
      'data-avatar-url',
      'https://cdn.example.com/ada.png',
    );
  });

  it('updates avatar in place and notifies parent callbacks once across two-phase upload and confirmed delete', () => {
    vi.useFakeTimers();
    const onChangesSaved = vi.fn();
    const onContactUpdated = vi.fn();

    render(
      <ContactBentoLayout
        contact={baseContact}
        clientName="Analytical Engines"
        canUpdateContact={true}
        onChangesSaved={onChangesSaved}
        onContactUpdated={onContactUpdated}
      />,
    );

    // Two-phase upload: null at t=0, timestamped URL at t=50ms
    fireEvent.click(screen.getByTestId('trigger-avatar-upload-two-phase'));
    expect(onChangesSaved).not.toHaveBeenCalled();
    expect(onContactUpdated).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(50);
    });

    expect(screen.getByTestId('contact-avatar-upload')).toHaveAttribute(
      'data-avatar-url',
      'https://cdn.example.com/avatar-new.png?t=123',
    );
    expect(onChangesSaved).toHaveBeenCalledTimes(1);
    expect(onContactUpdated).toHaveBeenCalledTimes(1);

    // Advance past debounce window to ensure no duplicate callback fires
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(onChangesSaved).toHaveBeenCalledTimes(1);
    expect(onContactUpdated).toHaveBeenCalledTimes(1);

    // Confirmed delete: null with no subsequent URL
    fireEvent.click(screen.getByTestId('trigger-avatar-delete'));
    expect(screen.getByTestId('contact-avatar-upload')).toHaveAttribute('data-avatar-url', '');
    expect(onChangesSaved).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(onChangesSaved).toHaveBeenCalledTimes(2);
    expect(onContactUpdated).toHaveBeenCalledTimes(2);
  });

  it('hides all contact-mutating surfaces fail-closed when canUpdateContact is false', () => {
    render(
      <ContactBentoLayout
        contact={{
          ...baseContact,
          email: '',
          phone_numbers: [],
          locations: [],
          notes: 'Read-only note content',
        }}
        clientName="Analytical Engines"
        canUpdateContact={false}
      />,
    );

    expect(document.querySelector('#contact-bento-edit-contact')).toBeNull();
    expect(screen.getByTestId('contact-avatar-upload')).toHaveAttribute('data-can-modify', 'false');
    expect(hoisted.usePageCreateShortcut).toHaveBeenCalledWith(expect.any(Function), { enabled: false });

    // Role rendered as non-interactive text
    expect(document.querySelector('#contact-bento-role-edit')).toBeNull();
    expect(screen.getByText('Chief Mathematician').tagName).toBe('SPAN');

    // Reach tile add controls hidden; empty labels remain
    expect(document.querySelector('#contact-bento-reach-add')).toBeNull();
    expect(document.querySelector('#contact-bento-email-empty')).toBeInTheDocument();
    expect(document.querySelector('#contact-bento-email-add')).toBeNull();
    expect(document.querySelector('#contact-bento-phone-empty')).toBeInTheDocument();
    expect(document.querySelector('#contact-bento-phone-add')).toBeNull();

    // Locations tile add controls hidden; empty label remains
    expect(document.querySelector('#contact-bento-locations-add')).toBeNull();
    expect(document.querySelector('#contact-bento-locations-empty')).toBeInTheDocument();
    expect(document.querySelector('#contact-bento-locations-add-first')).toBeNull();

    // Notes tile edit control hidden; read-only notes remain
    expect(document.querySelector('#contact-bento-notes-edit')).toBeNull();
    expect(screen.getByText('Read-only note content')).toBeInTheDocument();
  });

  it('omits Add role and Add notes when unauthorized and keeps notes_document_id link visible', () => {
    const { unmount } = render(
      <ContactBentoLayout
        contact={{
          ...baseContact,
          role: '',
          notes: '',
          notes_document_id: null,
        }}
        clientName="Analytical Engines"
        canUpdateContact={false}
      />,
    );

    expect(screen.queryByText('Add role')).not.toBeInTheDocument();
    expect(document.querySelector('#contact-bento-role-edit')).toBeNull();
    expect(document.querySelector('#contact-bento-notes-empty')).toBeInTheDocument();
    expect(document.querySelector('#contact-bento-notes-add')).toBeNull();

    unmount();

    render(
      <ContactBentoLayout
        contact={{
          ...baseContact,
          role: '',
          notes: '',
          notes_document_id: 'doc-99',
        }}
        clientName="Analytical Engines"
        canUpdateContact={false}
      />,
    );

    expect(screen.getByRole('link', { name: /open note document/i })).toHaveAttribute('href', '/msp/documents/doc-99');
  });

  it('fails closed while the permission probe is still pending when canUpdateContact is omitted', () => {
    hoisted.checkCurrentUserPermission.mockReturnValue(new Promise<boolean>(() => {}));

    render(
      <ContactBentoLayout
        contact={baseContact}
        clientName="Analytical Engines"
      />,
    );

    expect(hoisted.checkCurrentUserPermission).toHaveBeenCalledWith('contact', 'update');
    expect(document.querySelector('#contact-bento-edit-contact')).toBeNull();
    expect(screen.getByTestId('contact-avatar-upload')).toHaveAttribute('data-can-modify', 'false');
    expect(document.querySelector('#contact-bento-reach-add')).toBeNull();
    expect(document.querySelector('#contact-bento-locations-add')).toBeNull();
    expect(document.querySelector('#contact-bento-notes-edit')).toBeNull();
  });
});
