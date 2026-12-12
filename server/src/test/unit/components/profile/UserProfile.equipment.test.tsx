/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const useSearchParamsMock = vi.hoisted(() => vi.fn());
const useProductMock = vi.hoisted(() => vi.fn());
const getCurrentUserMock = vi.hoisted(() => vi.fn());
const isCalendarEnterpriseEditionMock = vi.hoisted(() => vi.fn());
const holderEquipmentSectionMock = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({
  useSearchParams: useSearchParamsMock,
}));

vi.mock('next/dynamic', () => ({
  default: () => function DynamicStub() {
    return null;
  },
}));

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

vi.mock('@alga-psa/ui/components/CustomTabs', () => ({
  default: ({ tabs, defaultTab }: { tabs: Array<{ id: string; label: string; content: React.ReactNode }>; defaultTab: string }) => {
    const active = tabs.find((tab) => tab.id === defaultTab) ?? tabs[0];
    return (
      <div>
        <div role="tablist">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={tab.id === active?.id}
              data-tab-id={tab.id}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <div data-testid="active-tab-panel" data-active-tab={active?.id}>
          {active?.content}
        </div>
      </div>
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
  default: () => <div />,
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

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
  }),
}));

import UserProfile from '@/components/settings/profile/UserProfile';
import { CO_MANAGED_SEAT_SURFACE } from '@shared/services/productSurfaceKinds';

describe('UserProfile Equipment tab visibility & fallback behavior', () => {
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
      user_type: 'msp_user',
      timezone: 'UTC',
      is_dashboard_onboarding_enabled: true,
    });
  });

  afterEach(() => {
    cleanup();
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
      expect(screen.getByTestId('active-tab-panel')).toHaveAttribute('data-active-tab', 'profile');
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
      expect(screen.getByTestId('active-tab-panel')).toHaveAttribute('data-active-tab', 'profile');
    });

    expect(screen.queryByRole('tab', { name: 'Equipment' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Calendar' })).toBeNull();
    expect(screen.queryByTestId('holder-equipment-section')).toBeNull();
    expect(document.getElementById('save-button')).not.toBeNull();
  });
});
