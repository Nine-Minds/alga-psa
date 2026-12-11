/**
 * @vitest-environment jsdom
 */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ContactDetailsView from './ContactDetailsView';

const hoisted = vi.hoisted(() => ({
  openDrawer: vi.fn(),
  goBack: vi.fn(),
  checkCurrentUserPermission: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
}));
vi.mock('@radix-ui/themes', () => ({
  Flex: ({ children }: any) => <div>{children}</div>,
  Text: ({ children }: any) => <span>{children}</span>,
  Heading: ({ children }: any) => <h2>{children}</h2>,
}));
vi.mock('@alga-psa/ui', () => ({
  useDrawer: () => ({ openDrawer: hoisted.openDrawer, goBack: hoisted.goBack }),
  useClientDrawer: () => null,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, variant, size, id, onClick, className }: any) => (
    <button
      id={id}
      type="button"
      data-variant={variant}
      data-size={size}
      onClick={onClick}
      className={className}
    >
      {children}
    </button>
  ),
}));
vi.mock('@alga-psa/ui/components/Badge', () => ({
  Badge: ({ children }: any) => <span>{children}</span>,
}));
vi.mock('@alga-psa/ui/components/PhoneText', () => ({
  PhoneText: ({ value }: any) => <span>{value}</span>,
}));
vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: any) => <div>{children}</div>,
  AlertDescription: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/ContactAvatar', () => ({
  default: () => <div data-testid="contact-avatar" />,
}));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: () => <div data-testid="client-picker" />,
}));
vi.mock('@alga-psa/ui/ui-reflection/ReflectionContainer', () => ({
  ReflectionContainer: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key;
  const value = { t };
  return { useTranslation: () => value };
});
vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => ({
  useDocumentsCrossFeature: () => ({ renderDocuments: () => null }),
}));
vi.mock('@alga-psa/tags/components', () => ({
  TagManager: () => null,
}));
vi.mock('@alga-psa/clients/actions', () => ({
  getClientById: vi.fn().mockResolvedValue({ client_id: 'client-1', client_name: 'Acme Corp' }),
  updateContact: vi.fn(),
  getContactsByClient: vi.fn().mockResolvedValue([]),
}));
vi.mock('@alga-psa/auth/actions', () => ({
  checkCurrentUserPermission: hoisted.checkCurrentUserPermission,
}));
vi.mock('../../lib/usersHelpers', () => ({
  getContactAvatarUrlActionAsync: vi.fn().mockResolvedValue(null),
}));
vi.mock('../interactions/QuickAddInteraction', () => ({
  QuickAddInteraction: () => null,
}));
vi.mock('../interactions/InteractionsFeed', () => ({
  default: () => null,
}));
vi.mock('../clients/ClientQuickView', () => ({
  default: () => null,
}));
vi.mock('./ContactDetailsEdit', () => ({
  default: () => null,
}));

const contact: any = {
  contact_name_id: 'contact-1',
  tenant: 'tenant-1',
  full_name: 'Grace Hopper',
  email: 'grace@example.com',
  client_id: 'client-1',
  phone_numbers: [],
  additional_email_addresses: [],
  locations: [],
  is_inactive: false,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-02T00:00:00.000Z',
};

describe('ContactDetailsView permissions and header button hierarchy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders Edit (default sm) and inline #edit-client-btn when contact:update is granted', async () => {
    hoisted.checkCurrentUserPermission.mockResolvedValue(true);

    render(
      <ContactDetailsView
        initialContact={contact}
        isInDrawer={false}
        clientReadOnly={false}
      />,
    );

    // Fail-closed before probe resolves
    expect(document.querySelector('#contact-details-edit-button')).toBeNull();
    expect(document.querySelector('#edit-client-btn')).toBeNull();

    await waitFor(() => {
      expect(document.querySelector('#contact-details-edit-button')).toBeInTheDocument();
    });

    const editBtn = document.querySelector('#contact-details-edit-button') as HTMLElement;
    expect(editBtn).toHaveAttribute('data-variant', 'default');
    expect(editBtn).toHaveAttribute('data-size', 'sm');

    const backBtn = document.querySelector('#contact-details-back-button') as HTMLElement;
    expect(backBtn).toHaveAttribute('data-variant', 'ghost');
    expect(backBtn).toHaveAttribute('data-size', 'sm');

    expect(document.querySelector('#edit-client-btn')).toBeInTheDocument();
  });

  it('keeps Back (ghost) and Go to contact (soft) in drawer mode while gating #edit-client-btn', async () => {
    hoisted.checkCurrentUserPermission.mockResolvedValue(true);

    render(
      <ContactDetailsView
        initialContact={contact}
        isInDrawer={true}
        clientReadOnly={false}
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('#edit-client-btn')).toBeInTheDocument();
    });

    expect(document.querySelector('#contact-details-edit-button')).toBeNull();

    const backBtn = document.querySelector('#contact-details-back-button') as HTMLElement;
    expect(backBtn).toHaveAttribute('data-variant', 'ghost');
    expect(backBtn).toHaveAttribute('data-size', 'sm');

    const goToContactBtn = document.querySelector('#contact-details-go-to-contact-button') as HTMLElement;
    expect(goToContactBtn).toHaveAttribute('data-variant', 'soft');
    expect(goToContactBtn).toHaveAttribute('data-size', 'sm');
    expect(screen.getByText('Go to contact')).toBeInTheDocument();
  });

  it('hides Edit and #edit-client-btn when contact:update is denied', async () => {
    hoisted.checkCurrentUserPermission.mockResolvedValue(false);

    render(
      <ContactDetailsView
        initialContact={contact}
        isInDrawer={false}
        clientReadOnly={false}
      />,
    );

    await waitFor(() => {
      expect(hoisted.checkCurrentUserPermission).toHaveBeenCalledWith('contact', 'update');
    });

    expect(document.querySelector('#contact-details-edit-button')).toBeNull();
    expect(document.querySelector('#edit-client-btn')).toBeNull();
  });

  it('fails closed when the permission probe rejects', async () => {
    hoisted.checkCurrentUserPermission.mockRejectedValue(new Error('permission check failed'));

    render(
      <ContactDetailsView
        initialContact={contact}
        isInDrawer={false}
        clientReadOnly={false}
      />,
    );

    await waitFor(() => {
      expect(hoisted.checkCurrentUserPermission).toHaveBeenCalledWith('contact', 'update');
    });

    expect(document.querySelector('#contact-details-edit-button')).toBeNull();
    expect(document.querySelector('#edit-client-btn')).toBeNull();
  });
});
