/* @vitest-environment jsdom */

/**
 * Client-scoped assets follow the live ticket: after the client is changed, `renderAssociatedAssets`
 * is called again with the new client id. (Harness copied from the drawerPopout test.)
 *
 * The drawer-only "Open full ticket in new tab" button is the first item of the header action row,
 * opens /msp/tickets/<id> in a new tab, and is absent on the full ticket page.
 *
 * TicketDetails is a ~4.8k-line container, so every child component, server action and context
 * hook is replaced with an inert stub (see `autoMock`); only the print button + dialog wiring and
 * the Reason derivation are real.
 */

import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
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
vi.mock('../../actions/clientLookupActions', h.autoMock({ getClientById: async () => ({ client_id: 'client-new' }), getContactsByClient: async () => [], getClientLocations: async () => [] }));
vi.mock('../../actions/optimizedTicketActions', h.autoMock());
vi.mock('../../actions/ticketActions', h.autoMock({ updateTicket: async () => 'success', getTicketById: async () => ({ ticket_id: 'ticket-42', client_id: 'client-new', board_id: 'board-1', tenant: 'tenant-1' }) }));
vi.mock('../../actions/close-rules/closeRuleActions', h.autoMock());
vi.mock('../../actions/checklists/ticketChecklistActions', h.autoMock({ getTicketChecklistItems: async () => [] }));
vi.mock('../../actions/ticketBundleActions', h.autoMock());
vi.mock('../../actions/ticketResourceActions', h.autoMock({ getTicketResources: async () => [] }));
vi.mock('../../actions/teamAssignmentActions', h.autoMock());
vi.mock('../../actions/ticketLayoutPreference', h.autoMock({ getTicketLayoutPreference: async () => 'stacked' }));
vi.mock('../../actions/recurringTicketActions', h.autoMock());

// ---- sibling components ----
vi.mock('./TicketInfo', h.autoMock());
vi.mock('./TicketNotificationSuppressionControl', h.autoMock());
vi.mock('./TicketProperties', h.autoMock({ default: (props: any) => (<button id="change-client" onClick={() => props.onChangeClient?.('client-new')}>change</button>) }));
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
vi.mock('./bento/TicketBentoLayout', h.autoMock({ TicketBentoLayout: (props: any) => (<button id="change-client" onClick={() => props.onChangeClient?.('client-new')}>change</button>) }));
vi.mock('../TicketOriginBadge', h.autoMock());
vi.mock('../BundleStatusPropagationDialog', h.autoMock());
vi.mock('./ClosedMasterChoiceFields', h.autoMock());
vi.mock('./TicketResolutionDialog', h.autoMock());


function renderDetails(props: Record<string, unknown> = {}) {
  const ticket = { ticket_id: 'ticket-42', ticket_number: 'T-42', title: 'Screen is cracked', tenant: 'tenant-1', client_id: 'client-old', board_id: 'board-1' } as any;
  return render(
    <TicketDetails id="td" initialTicket={ticket} initialCategories={[]} currentUser={{ id: 'u1' } as any} {...props} />,
  );
}

describe('TicketDetails renderAssociatedAssets', () => {
  afterEach(() => { cleanup(); });

  it('is called with the live client id, and again with the new one after the client changes', async () => {
    const renderAssociatedAssets = vi.fn(({ clientId }: any) => <div data-testid="assets" data-client={clientId} />);
    renderDetails({ renderAssociatedAssets, associatedAssets: <div data-testid="static-assets" /> });

    expect((await screen.findByTestId('assets')).getAttribute('data-client')).toBe('client-old');
    expect(renderAssociatedAssets).toHaveBeenCalledWith({ ticketId: 'ticket-42', clientId: 'client-old', boardId: 'board-1' });
    expect(screen.queryByTestId('static-assets')).toBeNull();

    await userEvent.click(document.getElementById('change-client')!);
    await waitFor(() => expect(screen.getByTestId('assets').getAttribute('data-client')).toBe('client-new'));
    expect(renderAssociatedAssets).toHaveBeenLastCalledWith({ ticketId: 'ticket-42', clientId: 'client-new', boardId: 'board-1' });
  });

  it('renders nothing when the ticket has no client', async () => {
    const renderAssociatedAssets = vi.fn(() => <div data-testid="assets" />);
    renderDetails({
      renderAssociatedAssets,
      initialTicket: { ticket_id: 'ticket-42', ticket_number: 'T-42', title: 'x', tenant: 'tenant-1', client_id: null } as any,
    });
    await waitFor(() => expect(document.getElementById('td-print-work-tag-button')).not.toBeNull());
    expect(renderAssociatedAssets).not.toHaveBeenCalled();
    expect(screen.queryByTestId('assets')).toBeNull();
  });

  it('falls back to the static associatedAssets node when no render prop is given', async () => {
    renderDetails({ associatedAssets: <div data-testid="static-assets" /> });
    expect(await screen.findByTestId('static-assets')).toBeTruthy();
  });
});
