/**
 * @vitest-environment jsdom
 *
 * alga-2026-0003313: the "Service request" Quick Create option (MSP submit on behalf) composes with
 * main's product Quick Create allowlists. PSA offers it to a default Technician; AlgaDesk and both
 * co-managed allowlists leave it out (/msp/service-requests is not_found for co_managed).
 */
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import Header from '../../../components/layout/Header';

const routerPush = vi.fn();
const signOut = vi.fn();
const themeToggleSpy = vi.fn();
let pathname = '/msp/tickets';
let translations: Record<string, string> = {};
let productCode: 'psa' | 'algadesk' | 'co_managed' = 'psa';
let surfaceKind: string | undefined;
let grantedKeys: string[] = [];
const TECHNICIAN_GRANTS = ['ticket:create', 'client:read', 'contact:read'];

const interpolate = (template: string, values: Record<string, unknown> = {}) =>
  template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_match, key) => String(values[key] ?? ''));

vi.mock('next/navigation', () => ({
  usePathname: () => pathname,
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({
    push: routerPush,
  }),
}));

vi.mock('next-auth/react', () => ({
  signOut: (...args: unknown[]) => signOut(...args),
}));

vi.mock('@alga-psa/ui/hooks', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@alga-psa/ui/hooks')),
  useFeatureFlag: () => ({ enabled: true, loading: false, error: null }),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  detectClientLocale: () => 'en',
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown> | string) => {
      const defaultValue = typeof options === 'string' ? options : String(options?.defaultValue ?? key);
      const template = translations[key] ?? defaultValue;
      return typeof options === 'object' && options
        ? interpolate(template, options)
        : template;
    },
  }),
}));

vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({
    children,
    onSelect,
    asChild,
    ...props
  }: {
    children: React.ReactNode;
    onSelect?: () => void;
    asChild?: boolean;
  }) => (asChild ? <>{children}</> : (
    <button type="button" onClick={onSelect} {...props}>
      {children}
    </button>
  )),
  DropdownMenuSeparator: () => <hr />,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({
    children,
    onClick,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" onClick={onClick} {...props}>
      {children}
    </button>
  ),
}));

vi.mock('@alga-psa/ui/components/ThemeToggle', () => ({
  ThemeToggle: ({
    labels,
  }: {
    labels?: {
      ariaLabel?: string;
      light?: string;
      dark?: string;
      system?: string;
      selected?: string;
    };
  }) => {
    themeToggleSpy(labels);
    return (
      <div>
        <span>{labels?.ariaLabel}</span>
        <span>{labels?.light}</span>
        <span>{labels?.dark}</span>
        <span>{labels?.system}</span>
        <span>{labels?.selected}</span>
      </div>
    );
  },
}));

vi.mock('@alga-psa/ui/components/UserAvatar', () => ({
  default: () => <div>User avatar</div>,
}));

vi.mock('@alga-psa/ui/components/ContactAvatar', () => ({
  default: () => <div>Contact avatar</div>,
}));

vi.mock('@alga-psa/notifications/components/NotificationBell', () => ({
  NotificationBell: () => <div>Notifications</div>,
}));

vi.mock('../../../components/layout/StopwatchHeaderIndicator', () => ({
  default: () => null,
}));

vi.mock('../../../components/layout/QuickCreateDialog', () => ({
  QuickCreateDialog: () => <div>Quick create dialog</div>,
}));

vi.mock('../../../components/layout/VendorSupportDialog', () => ({
  VendorSupportDialog: ({ isOpen }: { isOpen: boolean }) =>
    isOpen ? <div>Vendor support dialog</div> : null,
}));

vi.mock('../../../components/layout/TrialBanner', () => ({
  TrialBanner: () => <div>Trial banner</div>,
}));

vi.mock('../../../components/layout/PaymentFailedBanner', () => ({
  PaymentFailedBanner: () => <div>Payment failed banner</div>,
}));

vi.mock('../../../lib/auth/currentUserGrants', () => ({
  resolveCurrentUserGrants: vi.fn(async (keys: string[]) => keys.filter((key) => grantedKeys.includes(key))),
}));

vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({
  getCurrentUserPermissions: vi.fn().mockResolvedValue([]),
  getCurrentUser: vi.fn().mockResolvedValue({
    user_id: 'user-1',
    user_type: 'internal',
    first_name: 'Ada',
    last_name: 'Lovelace',
    tenant: 'Acme MSP',
  }),
}));

vi.mock('@alga-psa/user-composition/hooks', () => ({
  useUserAvatar: () => ({ avatarUrl: null }),
  useContactAvatar: () => ({ avatarUrl: null }),
}));

vi.mock('@alga-psa/auth/actions/permission-actions', () => ({
  checkAccountManagementPermission: vi.fn().mockResolvedValue(true),
}));

vi.mock('@alga-psa/licensing/actions/license-actions', () => ({
  isSelfHostLicensingAction: vi.fn().mockResolvedValue(false),
}));

vi.mock('@alga-psa/jobs/actions/job-actions', () => ({
  getQueueMetricsAction: vi.fn().mockResolvedValue({
    active: 3,
    queued: 5,
    failed: 1,
  }),
}));

vi.mock('@alga-psa/analytics/client', () => ({
  analytics: {
    capture: vi.fn(),
  },
}));

vi.mock('../../../context/ProductContext', () => ({
  useProduct: () => ({
    productCode,
    surfaceKind,
    isMisconfigured: false,
    isPsa: productCode === 'psa',
    isAlgaDesk: productCode === 'algadesk',
    isLoading: false,
  }),
}));

describe('Header Quick Create: Service request (submit on behalf)', () => {
  afterEach(() => cleanup());
  beforeEach(() => {
    productCode = 'psa';
    surfaceKind = undefined;
    grantedKeys = TECHNICIAN_GRANTS;
    translations = {
      'header.quickCreate.options.serviceRequest.label': 'Service request',
      'header.quickCreate.options.ticket.label': 'Ticket',
    };
  });

  const renderHeader = () => render(
    <Header sidebarOpen setSidebarOpen={vi.fn()} rightSidebarOpen={false} setRightSidebarOpen={vi.fn()} />,
  );

  it('offers Service request to a default Technician in the PSA product', async () => {
    renderHeader();
    expect(await screen.findByText('Service request')).toBeInTheDocument();
  });

  it('hides Service request in PSA when a submit permission is missing', async () => {
    grantedKeys = ['ticket:create', 'client:read'];
    renderHeader();
    await screen.findByText('Ticket');
    await waitFor(() => expect(screen.queryByText('Service request')).not.toBeInTheDocument());
  });

  it('hides Service request in AlgaDesk', async () => {
    productCode = 'algadesk';
    renderHeader();
    await screen.findByText('Ticket');
    expect(screen.queryByText('Service request')).not.toBeInTheDocument();
  });

  it('pins the co_managed decision: Service request is not in either co-managed allowlist', async () => {
    productCode = 'co_managed';
    renderHeader();
    await screen.findByText('Ticket');
    expect(screen.queryByText('Service request')).not.toBeInTheDocument();

    cleanup();
    surfaceKind = 'co_managed_seat';
    renderHeader();
    await screen.findByText('Ticket');
    expect(screen.queryByText('Service request')).not.toBeInTheDocument();
  });
});
