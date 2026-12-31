/* @vitest-environment jsdom */

/**
 * The drawer-only "Open full ticket in new tab" button is the first item of the header action row,
 * opens /msp/tickets/<id> in a new tab, and is absent on the full ticket page.
 * On the page the row holds no title and scrolls away: the top bar names the ticket. In a drawer the
 * drawer's title bar holds the number and the buttons.
 *
 * TicketDetails is a ~4.8k-line container, so every child component, server action and context
 * hook is replaced with an inert stub (see `autoMock`); only the print button + dialog wiring and
 * the Reason derivation are real.
 */

import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { usePageCrumb } from '@alga-psa/ui/components/RecordCrumb';
import TicketDetails from './TicketDetails';

const h = vi.hoisted(() => {
  const NullComponent = () => null;
  // Module whose every export is an inert stub: Capitalised names -> null component, others -> async no-op.
  const autoMock = (overrides: Record<string, unknown> = {}) => () =>
    new Proxy(overrides, {
      has: () => true,
      get(target, key) {
        if (typeof key !== 'string') return undefined;
        if (key === 'then') return undefined;
        if (key in target) return target[key];
        if (key === '__esModule') return true;
        if (key === 'default' || /^[A-Z]/.test(key)) return NullComponent;
        return async () => undefined;
      },
    });
  return { autoMock, NullComponent };
});

// ---- the dialog under test ----
vi.mock('@alga-psa/ui/components', () => ({
  ResponseStateBadge: () => null,
  LabelPrintDialog: (props: any) => (
    <div
      data-testid="label-dialog"
      data-label-class={props.labelClass}
      data-ids={JSON.stringify(props.ids)}
      data-default-title={props.defaultTitle}
      data-default-detail={props.defaultDetail}
    />
  ),
}));

// ---- framework / context hooks ----
vi.mock('next/link', () => ({ default: ({ children }: any) => <a>{children}</a> }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/msp/tickets/t-1',
}));
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: null, status: 'unauthenticated' }) }));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() }, default: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: any) => String(typeof options === 'string' ? options : options?.defaultValue ?? key);
  const value = { t };
  const formatters = {
    formatDate: () => '', formatNumber: () => '', formatCurrency: () => '', formatRelativeTime: () => '',
    locale: 'en', dateFormat: 'MM/dd/yyyy',
  };
  return { useTranslation: () => value, useFormatters: () => formatters };
});
vi.mock('@alga-psa/ui', () => ({
  useDrawer: () => ({ openDrawer: vi.fn(), closeDrawer: vi.fn(), replaceDrawer: vi.fn() }),
}));
vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({ useCatalogShortcut: () => undefined }));
vi.mock('@alga-psa/ui/context', () => ({
  useStopwatch: () => ({ session: null, refresh: async () => undefined }),
  useSchedulingCallbacks: () => ({}),
}));
vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => ({
  useDocumentsCrossFeature: () => ({}),
}));
vi.mock('@alga-psa/tags/context', () => ({ useTags: () => ({ tags: [], addTag: vi.fn(), removeTag: vi.fn() }) }));
vi.mock('./TicketLiveProvider', () => ({
  useTicketLiveContext: () => ({
    enabled: false, reconnectVersion: 0, presence: [], connectionStatus: 'disconnected',
    lastRemoteUpdate: null, setEditingField: vi.fn(),
  }),
}));
vi.mock('../templates/useTicketTemplatePermissions', () => ({
  useTicketTemplatePermissions: () => ({ canCreate: false, canUse: false, canManage: false }),
}));

// ---- UI primitives that need providers ----
vi.mock('@alga-psa/ui/ui-reflection/ReflectionContainer', () => ({
  ReflectionContainer: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, variant: _v, size: _s, ...props }: any) => <button {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: any) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: any) => <>{children}</>,
  DropdownMenuContent: ({ children }: any) => <div>{children}</div>,
  // Print work tag is a More-menu item; render items as clickable buttons.
  DropdownMenuItem: ({ children, onSelect, id }: any) => (
    <button type="button" id={id} onClick={() => onSelect?.()}>{children}</button>
  ),
  DropdownMenuSeparator: () => <hr />,
}));
vi.mock('@alga-psa/ui/components/Dialog', h.autoMock());
vi.mock('@alga-psa/ui/components/Drawer', h.autoMock({
  DrawerHeader: ({ title, badges, actions }: any) => <header><h2>{title}</h2>{badges}<div>{actions}</div></header>,
}));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', h.autoMock());
vi.mock('@alga-psa/ui/components/DeleteEntityDialog', h.autoMock());
vi.mock('@alga-psa/ui/components/TextArea', h.autoMock());
vi.mock('@alga-psa/ui/components/Input', h.autoMock());
vi.mock('@alga-psa/ui/components/CustomSelect', h.autoMock());
vi.mock('@alga-psa/ui/components/Label', h.autoMock());
vi.mock('@alga-psa/ui/components/BackNav', h.autoMock());
vi.mock('@alga-psa/ui/presence/PresenceBar', h.autoMock());
vi.mock('@alga-psa/ui/editor', h.autoMock());
vi.mock('@alga-psa/ui/editor/hasEditorContent', h.autoMock({ hasEditorContent: () => false }));

// ---- other packages ----
vi.mock('@alga-psa/tags/components', h.autoMock());
vi.mock('@alga-psa/tags/actions', h.autoMock({ findTagsByEntityId: async () => [], isTagActionError: () => false }));
vi.mock('@alga-psa/auth/lib/preCheckDeletion', h.autoMock());
vi.mock('@alga-psa/user-composition/actions', h.autoMock({ getCurrentUserPermissions: async () => [] }));
vi.mock('@alga-psa/reference-data/actions', h.autoMock({ getTicketStatuses: async () => [], getAllPriorities: async () => [] }));
vi.mock('@alga-psa/teams/actions', h.autoMock({ isTeamActionError: () => false }));
vi.mock('@alga-psa/formatting/blocknoteUtils', h.autoMock());
vi.mock('@blocknote/core', () => ({}));

// ---- sibling server actions ----
vi.mock('../../actions/ticketDisplaySettings', h.autoMock());
vi.mock('../../actions/board-actions/boardActions', h.autoMock());
vi.mock('../../actions/comment-actions/commentActions', h.autoMock({ findCommentsByTicketId: async () => [] }));
vi.mock('../../actions/comment-actions/clipboardImageDraftActions', h.autoMock());
vi.mock('../../actions/clientLookupActions', h.autoMock());
vi.mock('../../actions/optimizedTicketActions', h.autoMock());
vi.mock('../../actions/ticketActions', h.autoMock());
vi.mock('../../actions/close-rules/closeRuleActions', h.autoMock());
vi.mock('../../actions/checklists/ticketChecklistActions', h.autoMock({ getTicketChecklistItems: async () => [] }));
vi.mock('../../actions/ticketBundleActions', h.autoMock());
vi.mock('../../actions/ticketResourceActions', h.autoMock({ getTicketResources: async () => [] }));
vi.mock('../../actions/teamAssignmentActions', h.autoMock());
vi.mock('../../actions/ticketLayoutPreference', h.autoMock({ getTicketLayoutPreference: async () => 'stacked' }));
vi.mock('../../actions/recurringTicketActions', h.autoMock());

// ---- sibling components ----
vi.mock('./TicketInfo', h.autoMock({ default: ({ ticket }: any) => <h1>{ticket.title}</h1> }));
vi.mock('./TicketNotificationSuppressionControl', h.autoMock());
vi.mock('./TicketProperties', h.autoMock());
vi.mock('./TicketDocumentsSection', h.autoMock());
vi.mock('./TicketCredentialsSection', h.autoMock());
vi.mock('./TicketExternalLinksSection', h.autoMock());
vi.mock('./TicketEmailNotifications', h.autoMock());
vi.mock('./TicketConversation', h.autoMock());
vi.mock('./TicketActivityTimeline', h.autoMock());
vi.mock('./TicketChecklistSection', h.autoMock({ summarizeChecklist: () => ({ total: 0, done: 0 }) }));
vi.mock('./AgentScheduleDrawer', h.autoMock());
vi.mock('./TicketNavigation', h.autoMock());
vi.mock('./bento/LayoutToggle', h.autoMock());
vi.mock('./bento/TicketBentoLayout', h.autoMock());
vi.mock('../TicketOriginBadge', h.autoMock());
vi.mock('../BundleStatusPropagationDialog', h.autoMock());
vi.mock('./ClosedMasterChoiceFields', h.autoMock());
vi.mock('./TicketResolutionDialog', h.autoMock());

function renderDetails(props: Record<string, unknown> = {}) {
  const ticket = { ticket_id: 'ticket-42', ticket_number: 'T-42', title: 'Screen is cracked', tenant: 'tenant-1' } as any;
  return render(
    <TicketDetails id="td" initialTicket={ticket} initialCategories={[]} currentUser={{ id: 'u1' } as any} {...props} />,
  );
}

describe('TicketDetails drawer popout button', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it('in the drawer: renders first in the header action row with the full-ticket label', async () => {
    renderDetails({ isInDrawer: true });
    const button = await waitFor(() => {
      const el = document.getElementById('ticket-popout-button');
      if (!el) throw new Error('popout button not rendered');
      return el;
    });
    expect(screen.getByTestId('ticket-popout-button')).toBe(button);
    expect(button.textContent).toBe('Open full ticket in new tab');
    expect(button.getAttribute('aria-label')).toBe('Open full ticket in new tab');
    expect(button.className).toContain('shrink-0');
    expect(button.className).toContain('whitespace-nowrap');
    expect(button.parentElement?.firstElementChild).toBe(button);
  });

  it('clicking it opens /msp/tickets/<id> in a new tab', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    renderDetails({ isInDrawer: true });
    const button = await screen.findByTestId('ticket-popout-button');
    await userEvent.click(button);
    expect(open).toHaveBeenCalledWith('/msp/tickets/ticket-42', '_blank');
  });

  it('on the full ticket page: the button is absent', async () => {
    renderDetails({ isInDrawer: false });
    await waitFor(() => expect(document.getElementById('td-print-work-tag-button')).not.toBeNull());
    expect(document.getElementById('ticket-popout-button')).toBeNull();
    expect(screen.queryByTestId('ticket-popout-button')).toBeNull();
  });
});

describe('TicketDetails first row', () => {
  afterEach(() => { cleanup(); });

  it('on the page: scrolls away and does not repeat the title', async () => {
    renderDetails({ isInDrawer: false });
    await waitFor(() => expect(document.getElementById('td-print-work-tag-button')).not.toBeNull());

    // The title stands in the card alone, as the one heading of the page.
    const title = screen.getByText('Screen is cracked');
    expect(title.tagName).toBe('H1');
    const row = document.getElementById('td-print-work-tag-button')!.closest('.pb-page-head')!;
    expect(row.contains(title)).toBe(false);
    expect(row.className).not.toContain('sticky');
  });

  it('in a drawer: is the title bar of the drawer, with the number and without the title', async () => {
    renderDetails({ isInDrawer: true });
    await waitFor(() => expect(document.getElementById('td-print-work-tag-button')).not.toBeNull());

    const bar = document.getElementById('td-print-work-tag-button')!.closest('header')!;
    expect(bar.querySelector('h2')!.textContent).toBe('#T-42');
    expect(bar.contains(screen.getByText('Screen is cracked'))).toBe(false);
    expect(document.querySelector('.pb-page-head')).toBeNull();
  });

  it('names the ticket in the top bar by its number and its title', () => {
    const TopBar = () => <output>{JSON.stringify(usePageCrumb())}</output>;
    render(<TopBar />);
    renderDetails();
    expect(JSON.parse(document.querySelector('output')!.textContent!)).toMatchObject({ number: 'T-42', record: 'Screen is cracked' });
  });
});
