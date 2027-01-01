/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import Header from '../../../components/layout/Header';
import { useRecordCrumb, useTabCrumb } from '@alga-psa/ui/components/RecordCrumb';
import { QuickAskProvider } from '../../../components/layout/QuickAskContext';

const routerPush = vi.fn();
const signOut = vi.fn();
const themeToggleSpy = vi.fn();
let pathname = '/msp/tickets';
let search = '';
let translations: Record<string, string> = {};
let isAlgaDeskProduct = false;

const interpolate = (template: string, values: Record<string, unknown> = {}) =>
  template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_match, key) => String(values[key] ?? ''));

vi.mock('next/navigation', () => ({
  usePathname: () => pathname,
  useSearchParams: () => new URLSearchParams(search),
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
    onSelect?: (event: Event) => void;
    asChild?: boolean;
  }) => (asChild ? <>{children}</> : (
    <button type="button" onClick={(event) => onSelect?.(event.nativeEvent)} {...props}>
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
  resolveCurrentUserGrants: vi.fn().mockResolvedValue([]),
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
    productCode: isAlgaDeskProduct ? 'algadesk' : 'psa',
    isMisconfigured: false,
    isPsa: !isAlgaDeskProduct,
    isAlgaDesk: isAlgaDeskProduct,
    isLoading: false,
  }),
}));

describe('Header i18n wiring', () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    pathname = '/msp/tickets';
    search = '';
    routerPush.mockReset();
    signOut.mockReset();
    themeToggleSpy.mockReset();
    isAlgaDeskProduct = false;
    translations = {
      'header.quickAsk.ariaLabel': 'Demander a l IA pour ce workflow',
      'header.quickAsk.title': 'Demander IA',
      'header.quickAsk.shortcutHint': 'Ouvrir Quick Ask pour le workflow',
      'header.quickCreate.ariaLabel': 'Ouvrir creation rapide',
      'header.quickCreate.title': 'Creation rapide',
      'header.quickCreate.heading': 'Creer',
      'header.quickCreate.options.ticket.label': 'Ticket FR',
      'header.quickCreate.options.ticket.description': 'Creer un ticket d assistance',
      'header.quickCreate.options.client.label': 'Client FR',
      'header.quickCreate.options.client.description': 'Ajouter un client',
      'header.quickCreate.options.contact.label': 'Contact FR',
      'header.quickCreate.options.contact.description': 'Ajouter un contact',
      'header.quickCreate.options.project.label': 'Projet FR',
      'header.quickCreate.options.project.description': 'Demarrer un projet',
      'header.quickCreate.options.asset.label': 'Actif FR',
      'header.quickCreate.options.asset.description': 'Ajouter un appareil',
      'header.quickCreate.options.service.label': 'Service FR',
      'header.quickCreate.options.service.description': 'Ajouter un service facturable',
      'header.quickCreate.options.product.label': 'Produit FR',
      'header.quickCreate.options.product.description': 'Ajouter un produit au catalogue',
      'header.jobs.ariaLabel': 'Voir les taches en arriere-plan',
      'header.jobs.title': 'Taches en arriere-plan',
      'header.jobs.description': 'Suivre les importations et l automatisation.',
      'header.jobs.active': 'Taches actives',
      'header.jobs.queued': 'Taches en file',
      'header.jobs.failedLast24h': 'Echecs sur 24 h',
      'header.jobs.openJobCenter': 'Ouvrir le centre des taches',
      'header.breadcrumb.home': 'Accueil fil',
      'header.breadcrumb.dashboard': 'Tableau de bord FR',
      'nav.tickets': 'Tickets traduits',
      'nav.ticketsAll': 'Tous les tickets traduits',
      'header.tenantId.label': 'ID du locataire',
      'header.tenantId.copyAriaLabel': 'Copier l ID du locataire',
      'header.tenantId.copied': 'Copie',
      'header.themeToggle.ariaLabel': 'Basculer le theme',
      'header.themeToggle.light': 'Clair',
      'header.themeToggle.dark': 'Sombre',
      'header.themeToggle.system': 'Systeme',
      'header.themeToggle.selected': 'Selectionne',
      'header.userFallback': 'Utilisateur',
      'header.quickAccess': 'Acces rapide au profil et au compte.',
      'header.profile': 'Profil FR',
      'header.account': 'Compte FR',
      'header.signOut': 'Deconnexion FR',
      'header.resources.ariaLabel': 'Ressources et aide FR',
      'header.resources.title': 'Ressources FR',
      'header.resources.documentation': 'Documentation FR',
      'header.resources.support': 'Contacter assistance FR',
      'header.resources.submitTicket': 'Envoyer un ticket FR',
    };
  });

  it('T019-T023: quick create trigger, heading, and all option labels/descriptions are translated', async () => {
    render(
      <Header
        sidebarOpen={true}
        setSidebarOpen={vi.fn()}
        rightSidebarOpen={false}
        setRightSidebarOpen={vi.fn()}
      />
    );

    expect(screen.getByRole('button', { name: 'Ouvrir creation rapide' })).toBeInTheDocument();
    expect(screen.getByText('Creation rapide')).toBeInTheDocument();
    expect(screen.getByText('Creer')).toBeInTheDocument();
    expect(screen.getByText('Ticket FR')).toBeInTheDocument();
    expect(screen.getByText('Creer un ticket d assistance')).toBeInTheDocument();
    expect(screen.getByText('Client FR')).toBeInTheDocument();
    expect(screen.getByText('Ajouter un client')).toBeInTheDocument();
    expect(screen.getByText('Contact FR')).toBeInTheDocument();
    expect(screen.getByText('Ajouter un contact')).toBeInTheDocument();
    expect(screen.getByText('Projet FR')).toBeInTheDocument();
    expect(screen.getByText('Demarrer un projet')).toBeInTheDocument();
    expect(screen.getByText('Actif FR')).toBeInTheDocument();
    expect(screen.getByText('Ajouter un appareil')).toBeInTheDocument();
    expect(screen.getByText('Service FR')).toBeInTheDocument();
    expect(screen.getByText('Ajouter un service facturable')).toBeInTheDocument();
    expect(screen.getByText('Produit FR')).toBeInTheDocument();
    expect(screen.getByText('Ajouter un produit au catalogue')).toBeInTheDocument();
  });

  it('opens documentation and support in new tabs and the Nine Minds ticket dialog in place', async () => {
    render(
      <Header
        sidebarOpen={true}
        setSidebarOpen={vi.fn()}
        rightSidebarOpen={false}
        setRightSidebarOpen={vi.fn()}
      />
    );

    expect(screen.getByRole('button', { name: 'Ressources et aide FR' }))
      .toHaveAttribute('id', 'header-resources-menu-trigger');
    expect(screen.getByText('Ressources FR')).toBeInTheDocument();

    const documentation = screen.getByRole('link', { name: 'Documentation FR' });
    expect(documentation).toHaveAttribute('href', 'https://www.nineminds.com/documentation');
    expect(documentation).toHaveAttribute('target', '_blank');
    expect(documentation).toHaveAttribute('rel', 'noopener noreferrer');

    const support = screen.getByRole('link', { name: 'Contacter assistance FR' });
    expect(support).toHaveAttribute('href', 'https://www.nineminds.com/support');
    expect(support).toHaveAttribute('target', '_blank');
    expect(support).toHaveAttribute('rel', 'noopener noreferrer');

    const submitTicket = screen.getByRole('button', { name: 'Envoyer un ticket FR' });
    expect(submitTicket).toHaveAttribute('id', 'resources-submit-ticket-menu-item');
    expect(screen.queryByText('Vendor support dialog')).not.toBeInTheDocument();

    fireEvent.click(submitTicket);
    // The dialog's code loads on first open.
    expect(await screen.findByText('Vendor support dialog')).toBeInTheDocument();
  });

  it('shows the workflow Quick Ask trigger in the header when AI is available on workflow editor routes', () => {
    pathname = '/msp/workflow-editor/workflow-1';
    const openQuickAsk = vi.fn();

    render(
      <QuickAskProvider value={{ aiAssistantAvailable: true, openQuickAsk }}>
        <Header
          sidebarOpen={true}
          setSidebarOpen={vi.fn()}
          rightSidebarOpen={false}
          setRightSidebarOpen={vi.fn()}
        />
      </QuickAskProvider>
    );

    const askAi = screen.getByRole('button', { name: 'Demander a l IA pour ce workflow' });
    expect(askAi).toHaveAttribute('id', 'workflow-designer-ask-ai');
    expect(screen.getByText('Demander IA')).toBeInTheDocument();

    fireEvent.click(askAi);
    expect(openQuickAsk).toHaveBeenCalledTimes(1);
  });

  it('does not show the workflow Quick Ask trigger outside workflow editor routes', () => {
    render(
      <QuickAskProvider value={{ aiAssistantAvailable: true, openQuickAsk: vi.fn() }}>
        <Header
          sidebarOpen={true}
          setSidebarOpen={vi.fn()}
          rightSidebarOpen={false}
          setRightSidebarOpen={vi.fn()}
        />
      </QuickAskProvider>
    );

    expect(screen.queryByRole('button', { name: 'Demander a l IA pour ce workflow' })).not.toBeInTheDocument();
  });

  it('T024-T026: job activity indicator strings are translated', async () => {
    render(
      <Header
        sidebarOpen={true}
        setSidebarOpen={vi.fn()}
        rightSidebarOpen={false}
        setRightSidebarOpen={vi.fn()}
      />
    );

    expect(screen.getByRole('button', { name: 'Voir les taches en arriere-plan' })).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText('Taches en arriere-plan')).toBeInTheDocument();
    });

    expect(screen.getByText('Suivre les importations et l automatisation.')).toBeInTheDocument();
    expect(screen.getByText('Taches actives')).toBeInTheDocument();
    expect(screen.getByText('Taches en file')).toBeInTheDocument();
    expect(screen.getByText('Echecs sur 24 h')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ouvrir le centre des taches' })).toBeInTheDocument();
  });

  it('T027-T029: breadcrumb home label, translated nav name, and tenant ID menu block are localized', async () => {
    render(
      <Header
        sidebarOpen={true}
        setSidebarOpen={vi.fn()}
        rightSidebarOpen={false}
        setRightSidebarOpen={vi.fn()}
      />
    );

    expect(screen.getByRole('link', { name: 'Accueil fil' })).toBeInTheDocument();
    expect(screen.getByText('Tous les tickets traduits')).toBeInTheDocument();

    // Tenant ID is no longer in the header bar; it lives inside the avatar menu.
    const headerEl = screen.getByRole('banner');
    await waitFor(() => {
      expect(screen.getByText('ID du locataire')).toBeInTheDocument();
    });
    expect(screen.getByText('Acme MSP')).toHaveAttribute('title', 'Acme MSP');
    expect(screen.getAllByText('Acme MSP')).toHaveLength(1);
    expect(headerEl).toContainElement(screen.getByText('ID du locataire'));
    expect(screen.queryByLabelText('Locataire actif Acme MSP')).not.toBeInTheDocument();
  });

  it('copies the tenant ID and shows Copied feedback', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    render(
      <Header
        sidebarOpen={true}
        setSidebarOpen={vi.fn()}
        rightSidebarOpen={false}
        setRightSidebarOpen={vi.fn()}
      />
    );

    const button = await screen.findByRole('button', { name: 'Copier l ID du locataire' });
    expect(screen.queryByText('Copie')).not.toBeInTheDocument();
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByText('Copie')).toBeInTheDocument());
    expect(writeText).toHaveBeenCalledWith('Acme MSP');
  });

  it('copies the tenant ID on a plain-http origin without the Clipboard API', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    const execCommand = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });

    render(
      <Header
        sidebarOpen={true}
        setSidebarOpen={vi.fn()}
        rightSidebarOpen={false}
        setRightSidebarOpen={vi.fn()}
      />
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Copier l ID du locataire' }));
    await waitFor(() => expect(screen.getByText('Copie')).toBeInTheDocument());
    expect(execCommand).toHaveBeenCalledWith('copy');
  });

  it('links every breadcrumb except the current page', () => {
    const renderTrail = (path: string) => {
      cleanup();
      pathname = path;
      render(
        <Header
          sidebarOpen={true}
          setSidebarOpen={vi.fn()}
          rightSidebarOpen={false}
          setRightSidebarOpen={vi.fn()}
        />
      );
      const trail = screen.getByRole('navigation', { name: 'breadcrumbs.ariaLabel' });
      return {
        links: within(trail).getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')]),
        current: trail.querySelector('[aria-current="page"]')?.textContent ?? null,
      };
    };

    expect(renderTrail('/msp/tickets')).toEqual({
      links: [['Accueil fil', '/']],
      current: 'Tous les tickets traduits',
    });
    expect(renderTrail('/msp/tickets/ticket-1')).toEqual({
      links: [['Accueil fil', '/'], ['Tous les tickets traduits', '/msp/tickets']],
      current: null,
    });

    expect(renderTrail('/msp/knowledge-base').links).toEqual([['Accueil fil', '/'], ['Documents', '/msp/documents']]);
    // AlgaDesk has no All Documents page: the group lands on the open page, so it is not a link.
    isAlgaDeskProduct = true;
    expect(renderTrail('/msp/knowledge-base').links).toEqual([['Accueil fil', '/']]);
  });

  it.each([
    { selfHostLicensing: false, href: null },
    { selfHostLicensing: true, href: '/msp/licenses' },
  ])('links License on the purchase page only on self-host ($selfHostLicensing)', ({ selfHostLicensing, href }) => {
    pathname = '/msp/licenses/purchase';
    render(
      <Header
        selfHostLicensing={selfHostLicensing}
        sidebarOpen={true}
        setSidebarOpen={vi.fn()}
        rightSidebarOpen={false}
        setRightSidebarOpen={vi.fn()}
      />
    );

    const trail = screen.getByRole('navigation', { name: 'breadcrumbs.ariaLabel' });
    expect(within(trail).getByText('License').closest('a')?.getAttribute('href') ?? null).toBe(href);
  });

  it('puts the open record last and links the page it belongs to', () => {
    pathname = '/msp/co-managed/archive';
    const Page = () => { useRecordCrumb('Emerald City'); return null; };
    render(
      <>
        <Page />
        <Header
          sidebarOpen={true}
          setSidebarOpen={vi.fn()}
          rightSidebarOpen={false}
          setRightSidebarOpen={vi.fn()}
        />
      </>
    );

    expect(screen.getByRole('link', { name: 'Co-managed archive' })).toHaveAttribute('href', '/msp/co-managed/archive');
    expect(document.querySelector('[aria-current=\"page\"]')).toHaveTextContent('Emerald City');
  });

  it('names the screen and the tab the query string opens', () => {
    pathname = '/msp/settings';
    search = 'tab=ticketing&section=boards';
    const Page = () => { useTabCrumb('Boards'); return null; };
    render(
      <>
        <Page />
        <Header
          sidebarOpen={true}
          setSidebarOpen={vi.fn()}
          rightSidebarOpen={false}
          setRightSidebarOpen={vi.fn()}
        />
      </>
    );

    expect(screen.getByRole('link', { name: 'Ticketing' })).toHaveAttribute('href', '/msp/settings?tab=ticketing');
    expect(document.querySelector('[aria-current=\"page\"]')).toHaveTextContent('Boards');
  });

  it('T030: theme toggle labels are translated before being passed to the shared toggle', () => {
    render(
      <Header
        sidebarOpen={true}
        setSidebarOpen={vi.fn()}
        rightSidebarOpen={false}
        setRightSidebarOpen={vi.fn()}
      />
    );

    expect(screen.getByText('Basculer le theme')).toBeInTheDocument();
    expect(screen.getByText('Clair')).toBeInTheDocument();
    expect(screen.getByText('Sombre')).toBeInTheDocument();
    expect(screen.getByText('Systeme')).toBeInTheDocument();
    expect(screen.getByText('Selectionne')).toBeInTheDocument();
    expect(themeToggleSpy).toHaveBeenCalledWith({
      ariaLabel: 'Basculer le theme',
      light: 'Clair',
      dark: 'Sombre',
      system: 'Systeme',
      selected: 'Selectionne',
    });
  });
});
