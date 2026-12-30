/* @vitest-environment jsdom */

/**
 * The drawer-only "Open full ticket in new tab" button is the first item of the header action row,
 * opens /msp/tickets/<id> in a new tab, and is absent on the full ticket page.
 * The title that appears on scroll shares that row and never changes its layout.
 *
 * TicketDetails is a ~4.8k-line container, so every child component, server action and context
 * hook is replaced with an inert stub (see `autoMock`); only the print button + dialog wiring and
 * the Reason derivation are real.
 */

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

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
vi.mock('@alga-psa/ui/components/Drawer', h.autoMock());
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
vi.mock('./TicketInfo', h.autoMock({ default: ({ titleRef, ticket }: any) => <h2 ref={titleRef}>{ticket.title}</h2> }));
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

/** Reports the card's title as scrolled away or back in view. */
let reportCardTitle: (isIntersecting: boolean) => void;

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
      reportCardTitle = (isIntersecting) => act(() => callback([{ isIntersecting }]));
    }
    observe() {}
    disconnect() {}
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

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

describe('TicketDetails sticky row title', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it.each([['page', false], ['drawer', true]])('on the %s: joins the row and changes nothing else in it', async (_where, isInDrawer) => {
    renderDetails({ isInDrawer });
    await waitFor(() => expect(document.getElementById('td-print-work-tag-button')).not.toBeNull());

    const title = screen.getByRole('heading', { level: 1, name: 'Screen is cracked' });
    const slot = title.parentElement!;
    const row = slot.parentElement!;
    // Between the ticket's own links and the actions, one line, no width of its own.
    expect(row.className).toContain('min-h-control');
    expect([...row.children].indexOf(slot)).toBe(1);
    expect(row.children).toHaveLength(3);
    expect(row.firstElementChild!.textContent).toContain('#T-42');
    expect(slot.className.split(' ')).toEqual(expect.arrayContaining(['min-w-0', 'flex-1']));
    expect(title.className.split(' ')).toContain('truncate');

    const shown = () => title.className.split(' ').some((name) => name.endsWith(':opacity-100'));
    /** The row without the title's own look: what the layout depends on. */
    const layout = () => {
      const copy = row.cloneNode(true) as HTMLElement;
      copy.querySelector('h1')!.removeAttribute('class');
      return copy.outerHTML;
    };
    const before = layout();
    expect(shown()).toBe(false);

    reportCardTitle(false);
    expect(shown()).toBe(true);
    expect(layout()).toBe(before);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);

    reportCardTitle(true);
    expect(shown()).toBe(false);
  });
});
