/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';

const useSearchParamsMock = vi.hoisted(() => vi.fn());
const useProductMock = vi.hoisted(() => vi.fn());
const getCurrentUserMock = vi.hoisted(() => vi.fn());
const isCalendarEnterpriseEditionMock = vi.hoisted(() => vi.fn());
const holderEquipmentSectionMock = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({
  useSearchParams: useSearchParamsMock,
}));

const listOwnMcpSubscriptions = vi.hoisted(() => vi.fn());
vi.mock('@/lib/actions/mcpSubscriptionActions', () => ({ listOwnMcpSubscriptions }));

vi.mock('@/context/ProductContext', () => ({
  useProduct: useProductMock,
}));

vi.mock('@alga-psa/integrations/lib/calendarAvailability', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/integrations/lib/calendarAvailability')>(
    '@alga-psa/integrations/lib/calendarAvailability',
  );
  return {
    ...actual,
    isCalendarEnterpriseEdition: isCalendarEnterpriseEditionMock,
  };
});

vi.mock('@alga-psa/assets/components/equipment/HolderEquipmentSection', () => ({
  HolderEquipmentSection: (props: Record<string, unknown>) => {
    holderEquipmentSectionMock(props);
    return (
      <div
        data-testid="holder-equipment-section"
        data-holder-kind={String(props.holderKind)}
        data-holder-id={String(props.holderId)}
      />
    );
  },
}));

vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({
  getCurrentUser: getCurrentUserMock,
}));

vi.mock('@alga-psa/users/actions/user-actions/userActions', () => ({
  updateUser: vi.fn(),
}));

vi.mock('@alga-psa/user-composition/hooks', () => ({
  useUserAvatar: () => ({ avatarUrl: null }),
  invalidateUserAvatar: vi.fn(),
}));

vi.mock('@alga-psa/notifications/components/settings/InternalNotificationPreferences', () => ({
  InternalNotificationPreferences: () => <div />,
}));

vi.mock('@alga-psa/notifications/components/settings/EmailNotificationPreferences', () => ({
  EmailNotificationPreferences: () => <div />,
}));

vi.mock('@alga-psa/users/components/settings/PasswordChangeForm', () => ({
  default: () => <div />,
}));

vi.mock('@alga-psa/users/components/profile/UserAvatarUpload', () => ({
  default: () => <div />,
}));

vi.mock('@alga-psa/ui/components/UserAvatar', () => ({
  default: () => <div />,
}));

vi.mock('@alga-psa/auth/components/settings/security/SessionManagement', () => ({
  default: () => <div />,
}));

vi.mock('@/components/settings/profile/ApiKeysSetup', () => ({
  default: () => <div data-testid="api-keys-setup" />,
}));

vi.mock('@/components/keyboard-shortcuts/KeyboardShortcutsPanel', () => ({
  default: () => <div />,
}));

vi.mock('@alga-psa/ui/components/TimezonePicker', () => ({
  default: () => <div />,
}));

vi.mock('@alga-psa/ui/components/LanguagePreference', () => ({
  LanguagePreference: () => <div />,
}));

vi.mock('@alga-psa/user-composition/actions/localeActions', () => ({
  getUserLocaleAction: vi.fn().mockResolvedValue(null),
  updateUserLocaleAction: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock('@alga-psa/tenancy/actions/locale-actions/getInheritedLocale', () => ({
  getInheritedLocaleAction: vi.fn().mockResolvedValue({
    locale: 'en',
    source: 'system',
  }),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key;
  return {
    useTranslation: () => ({ t }),
    useFormatters: () => ({ formatDate: (date: string) => date }),
  };
});

import UserProfile from '@/components/settings/profile/UserProfile';
import { CO_MANAGED_SEAT_SURFACE } from '@shared/services/productSurfaceKinds';

const serverUrl = 'https://psa.example.com/api/mcp';

describe('UserProfile tab visibility and actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSearchParamsMock.mockReturnValue(new URLSearchParams('tab=equipment'));
    isCalendarEnterpriseEditionMock.mockReturnValue(true);
    getCurrentUserMock.mockResolvedValue({
      user_id: 'user-qa-123',
      tenant: 'tenant-123',
      first_name: 'QA',
      last_name: 'Tester',
      email: 'qa@emeraldcity.oz',
      user_type: 'internal',
      timezone: 'UTC',
      is_dashboard_onboarding_enabled: true,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('loads MCP data only when the user opens the tab and updates the profile URL', async () => {
    useProductMock.mockReturnValue({ isPsa: true, edition: 'enterprise', surfaceKind: null });
    useSearchParamsMock.mockReturnValue(new URLSearchParams());
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ data: [], serverUrl }));
    listOwnMcpSubscriptions.mockResolvedValue([]);
    const pushState = vi.spyOn(window.history, 'pushState').mockImplementation(() => {});
    render(<UserProfile />);
    const tab = await screen.findByRole('tab', { name: 'API & MCP' });
    expect(fetch).not.toHaveBeenCalled();
    expect(listOwnMcpSubscriptions).not.toHaveBeenCalled();
    await userEvent.setup().click(tab);
    expect(pushState).toHaveBeenCalledWith({}, '', '/msp/profile?tab=api-keys');
    expect(await screen.findByText('No connected clients.')).toBeInTheDocument();
    expect(listOwnMcpSubscriptions).toHaveBeenCalledTimes(1);
  });

  it('opens personal MCP connections without admin requests and refreshes subscriptions on disconnect', async () => {
    useProductMock.mockReturnValue({ isPsa: true, edition: 'enterprise', surfaceKind: null });
    useSearchParamsMock.mockReturnValue(new URLSearchParams('tab=api-keys'));
    const connection = {
      grantId: 'grant-1', clientName: 'My client', clientId: 'https://client.example.org', consentedAt: '2026-12-15',
    };
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ data: [connection], serverUrl }))
      .mockResolvedValueOnce(Response.json({ ok: true, revoked: 1 }))
      .mockResolvedValueOnce(Response.json({ data: [], serverUrl }));
    listOwnMcpSubscriptions.mockResolvedValueOnce([{
      webhookId: 'event-1', eventName: 'ticket.created', url: 'https://client.example.org/events', isActive: true,
    }]).mockResolvedValue([]);
    render(<UserProfile />);
    expect(await screen.findByRole('tab', { name: 'API & MCP' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByText('My client')).toBeInTheDocument();
    expect(await screen.findByText('ticket.created')).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Disconnect' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/deletes its event subscriptions/)).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(1);
    await user.click(within(dialog).getByRole('button', { name: 'Disconnect' }));
    expect(await screen.findByText('No connected clients.')).toBeInTheDocument();
    await waitFor(() => expect(listOwnMcpSubscriptions).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('ticket.created')).toBeNull();
    expect(fetch.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET'])).toEqual([
      ['/api/v1/mcp/connections', 'GET'],
      ['/api/v1/mcp/connections?grantId=grant-1', 'DELETE'],
      ['/api/v1/mcp/connections', 'GET'],
    ]);
  });

  it('shows connected clients above the API keys in the Enterprise PSA', async () => {
    useProductMock.mockReturnValue({ isPsa: true, edition: 'enterprise', surfaceKind: null });
    useSearchParamsMock.mockReturnValue(new URLSearchParams('tab=api-keys'));
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ data: [], serverUrl }));
    listOwnMcpSubscriptions.mockResolvedValue([]);
    render(<UserProfile />);
    expect(await screen.findByRole('tab', { name: 'API & MCP' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByText('No connected clients.')).toBeInTheDocument();
    expect(screen.getByText(serverUrl)).toBeInTheDocument();
    const clients = document.getElementById('mcp-connected-clients-card')!;
    const keys = screen.getByTestId('api-keys-setup');
    expect(clients.compareDocumentPosition(keys) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each([
    { isPsa: true, isAlgaDesk: false, edition: 'community' },
    { isPsa: false, isAlgaDesk: true, edition: 'enterprise' },
  ])('shows only the API keys outside the Enterprise PSA (%o)', async (product) => {
    useProductMock.mockReturnValue(product);
    useSearchParamsMock.mockReturnValue(new URLSearchParams('tab=api-keys'));
    const fetch = vi.spyOn(globalThis, 'fetch');
    render(<UserProfile />);
    expect(await screen.findByRole('tab', { name: 'API keys' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('tab', { name: 'API & MCP' })).toBeNull();
    expect(screen.getByTestId('api-keys-setup')).toBeInTheDocument();
    expect(document.getElementById('mcp-connected-clients-card')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(listOwnMcpSubscriptions).not.toHaveBeenCalled();
  });

  it('gives a seat technician neither the API keys nor the connected clients', async () => {
    useProductMock.mockReturnValue({ isPsa: true, edition: 'enterprise', surfaceKind: CO_MANAGED_SEAT_SURFACE });
    useSearchParamsMock.mockReturnValue(new URLSearchParams('tab=api-keys'));
    const fetch = vi.spyOn(globalThis, 'fetch');
    render(<UserProfile />);
    expect(await screen.findByRole('tab', { name: 'Profile' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('tab', { name: /^API/ })).toBeNull();
    expect(screen.queryByTestId('api-keys-setup')).toBeNull();
    expect(document.getElementById('mcp-connected-clients-card')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(listOwnMcpSubscriptions).not.toHaveBeenCalled();
  });

  it('falls back to Profile for the removed ?tab=mcp-connections', async () => {
    useProductMock.mockReturnValue({ isPsa: true, edition: 'enterprise', surfaceKind: null });
    useSearchParamsMock.mockReturnValue(new URLSearchParams('tab=mcp-connections'));
    render(<UserProfile />);
    expect(await screen.findByRole('tab', { name: 'Profile' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('tab', { name: 'MCP connections' })).toBeNull();
  });

  it('activates the read-only Equipment tab for an ordinary MSP user and omits the Save button', async () => {
    useProductMock.mockReturnValue({ isAlgaDesk: false, surfaceKind: null });

    render(<UserProfile />);

    await waitFor(() => {
      expect(screen.getByTestId('holder-equipment-section')).toBeInTheDocument();
    });

    expect(screen.getByRole('tab', { name: 'Equipment' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Calendar' })).toBeInTheDocument();
    expect(screen.getByTestId('holder-equipment-section')).toHaveAttribute('data-holder-kind', 'user');
    expect(screen.getByTestId('holder-equipment-section')).toHaveAttribute('data-holder-id', 'user-qa-123');
    expect(document.getElementById('save-button')).toBeNull();
  });

  it('shows Calendar only when calendar EE is enabled while keeping Equipment available for ordinary MSP users', async () => {
    isCalendarEnterpriseEditionMock.mockReturnValue(false);
    useProductMock.mockReturnValue({ isAlgaDesk: false, surfaceKind: null });

    render(<UserProfile />);

    await waitFor(() => {
      expect(screen.getByTestId('holder-equipment-section')).toBeInTheDocument();
    });

    expect(screen.queryByRole('tab', { name: 'Calendar' })).toBeNull();
    expect(screen.getByRole('tab', { name: 'Equipment' })).toHaveAttribute('aria-selected', 'true');
  });

  it('omits Equipment and falls back ?tab=equipment to Profile in AlgaDesk', async () => {
    useProductMock.mockReturnValue({ isAlgaDesk: true, surfaceKind: null });

    render(<UserProfile />);

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: 'Profile' })).toHaveAttribute('aria-selected', 'true');
    });

    expect(screen.queryByRole('tab', { name: 'Equipment' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Calendar' })).toBeNull();
    expect(screen.queryByTestId('holder-equipment-section')).toBeNull();
    expect(document.getElementById('save-button')).not.toBeNull();
  });

  it('omits Equipment and falls back ?tab=equipment to Profile for a co_managed_seat technician', async () => {
    useProductMock.mockReturnValue({ isAlgaDesk: false, surfaceKind: CO_MANAGED_SEAT_SURFACE });

    render(<UserProfile />);

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: 'Profile' })).toHaveAttribute('aria-selected', 'true');
    });

    expect(screen.queryByRole('tab', { name: 'Equipment' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Calendar' })).toBeNull();
    expect(screen.queryByTestId('holder-equipment-section')).toBeNull();
    expect(document.getElementById('save-button')).not.toBeNull();
  });
});
