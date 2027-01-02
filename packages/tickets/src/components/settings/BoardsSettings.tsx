'use client'


import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { checkCurrentUserPermissions } from '@alga-psa/auth/actions/permissionActions';
import BackNav from '@alga-psa/ui/components/BackNav';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { MoreVertical, HelpCircle, ChevronDown, AlertTriangle, CheckCircle2, Settings2, Users, ListChecks, Mail, Zap, Clock, Inbox, Star, LayoutGrid, EyeOff, Bell } from "lucide-react";
import { IBoard, ITeam, ITicketCategory, CategoryType, PriorityType, IPriority, IUser, DeletionValidationResult, DeletionDependency, isSenderActionFailure, type SenderActionFailure } from '@alga-psa/types';
import {
  getAllBoards,
  getBoardListStats,
  createBoard,
  updateBoard,
  deleteBoard,
  clearBoardDefaultView,
  getBoardTypeSwitchSummary,
  switchBoardType,
} from '@alga-psa/tickets/actions/board-actions/boardActions';
import BoardHeader from '../BoardHeader';
import { TICKET_COLUMNS, resolveTicketColumnVisibility, type TicketListColumnKey } from '@alga-psa/tickets/lib';
import {
  getBoardTicketStatuses,
} from '@alga-psa/tickets/actions/board-actions/boardTicketStatusActions';
import {
  getBoardCloseRules,
  upsertBoardCloseRules,
  getBoardAutoCloseRules,
  createBoardAutoCloseRule,
  updateBoardAutoCloseRule,
  deleteBoardAutoCloseRule,
} from '../../actions/close-rules/closeRuleActions';
import type { IBoardAutoCloseRule } from '../../actions/close-rules/closeRuleActions';
import {
  getBoardNotificationSettings,
  listAvailableChatNotificationChannelsAction,
  saveBoardNotificationSettings,
} from '../../actions/board-actions/boardNotificationActions';
import type { ChatChannelProviderListResult } from '@alga-psa/shared/lib/notifications/chatChannelProvider';
import { getTicketCategoriesByBoard } from '../../actions/ticketCategoryActions';
import type { BoardListStats } from '../../actions/board-actions/boardActions';
import type { BoardTypeSwitchSummary } from '../../services/boardLifecycle';
import { CLOSE_RULE_REQUIRED_FIELDS, CLOSE_RULE_REQUIRED_FIELD_LABELS } from '@alga-psa/tickets/lib';
import { getAvailableReferenceData, importReferenceData, checkImportConflicts, ImportConflict } from '@alga-psa/reference-data/actions/referenceDataActions';
import { getAllPriorities } from '@alga-psa/reference-data/actions/priorityActions';
import { getAllUsers } from '@alga-psa/user-composition/actions/userQueryActions';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions/avatarActions';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import UserAndTeamPicker from '@alga-psa/ui/components/UserAndTeamPicker';
import MultiUserPicker from '@alga-psa/ui/components/MultiUserPicker';
import UserAvatar from '@alga-psa/ui/components/UserAvatar';
import TeamAvatar from '@alga-psa/ui/components/TeamAvatar';
import { getTeams } from '@alga-psa/teams/actions/team-actions/teamActions';
import { getTeamAvatarUrlsBatchAction } from '@alga-psa/teams/actions/team-actions/avatarActions';
import { isTeamActionError } from '@alga-psa/teams/actions/team-actions/teamActionErrors';
import { toast } from 'react-hot-toast';
import { invalidateReferenceList } from '@alga-psa/ui/lib/referenceData';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Label } from '@alga-psa/ui/components/Label';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { DeleteEntityDialog } from '@alga-psa/ui';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Switch } from '@alga-psa/ui/components/Switch';
import {
  EmailConversationReopenSetting,
  useEmailConversationReopenAvailability,
} from '@enterprise/components/settings/boards/EmailConversationReopenSetting';
import ViewSwitcher from '@alga-psa/ui/components/ViewSwitcher';
import CustomSelect, { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { SettingsList, SettingsRow, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import type { ColumnDefinition } from '@alga-psa/types';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@alga-psa/ui/components/DropdownMenu';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Radio } from '@alga-psa/ui/components/RadioGroup';
import { Badge } from '@alga-psa/ui/components/Badge';
import { DEFAULT_BOARD_STOPWATCH_ENABLED, resolveBoardStopwatchEnabled } from '../../lib/boardLiveTicketTimer';
import { filterPrioritiesForBoard, priorityFitsBoardKind } from '../../lib/boardDefaultPriority';
import {
  BoardNotificationRuleCard,
  createEmptyNotificationRule,
  ESCALATION_DEFAULT_MAX_REMINDERS,
  isValidEscalationMaxReminders,
  validateEditableNotificationRule,
  type EditableNotificationRule,
} from './BoardNotificationRuleCard';

type TicketStatusSeedMode = 'copy_existing' | 'create_inline';

const isReturnedActionError = (value: unknown): value is ActionMessageError | ActionPermissionError =>
  isActionMessageError(value) || isActionPermissionError(value);

type ManagedTicketStatus = {
  status_id?: string;
  temp_id: string;
  name: string;
  is_closed: boolean;
  is_default: boolean;
  order_number: number;
  color?: string | null;
  icon?: string | null;
  portal_selectable: boolean;
};

function createManagedTicketStatus(index: number): ManagedTicketStatus {
  return {
    temp_id: `inline-status-${Date.now()}-${index}`,
    name: index === 0 ? 'New' : '',
    is_closed: false,
    is_default: index === 0,
    order_number: (index + 1) * 10,
    color: null,
    icon: null,
    portal_selectable: true,
  };
}

interface CloseRulesFormState {
  require_resolution_comment: boolean;
  require_time_entry: boolean;
  require_checklist_complete: boolean;
  require_no_open_children: boolean;
  required_fields: string[];
  is_enabled: boolean;
}

function createEmptyCloseRulesForm(): CloseRulesFormState {
  return {
    require_resolution_comment: false,
    require_time_entry: false,
    require_checklist_complete: false,
    require_no_open_children: false,
    required_fields: [],
    is_enabled: true,
  };
}

interface EditableAutoCloseRule {
  temp_id: string;
  rule_id?: string;
  trigger_status_id: string;
  inactivity_days: number;
  warning_days_before: number | null;
  close_to_status_id: string;
  is_enabled: boolean;
  suppress_contact_notifications: boolean;
  suppress_internal_notifications: boolean;
}

function createEmptyAutoCloseRule(index: number): EditableAutoCloseRule {
  return {
    temp_id: `auto-close-rule-${Date.now()}-${index}`,
    trigger_status_id: '',
    inactivity_days: 7,
    warning_days_before: null,
    close_to_status_id: '',
    is_enabled: true,
    suppress_contact_notifications: false,
    suppress_internal_notifications: false,
  };
}

function mapBoardStatusesToManagedStatuses(
  statuses: Array<{
    status_id?: string;
    name: string;
    is_closed: boolean;
    is_default?: boolean;
    order_number?: number;
    color?: string | null;
    icon?: string | null;
    portal_selectable?: boolean;
  }>
): ManagedTicketStatus[] {
  return statuses.map((status, index) => ({
    status_id: status.status_id,
    temp_id: status.status_id || `board-status-${Date.now()}-${index}`,
    name: status.name,
    is_closed: status.is_closed,
    is_default: Boolean(status.is_default),
    order_number: status.order_number || ((index + 1) * 10),
    color: status.color || null,
    icon: status.icon || null,
    portal_selectable: status.portal_selectable ?? true,
  }));
}

function normalizeManagedTicketStatuses(statuses: ManagedTicketStatus[]) {
  return statuses
    .map((status, index) => ({
      status_id: status.status_id,
      name: status.name.trim(),
      is_closed: status.is_closed,
      is_default: status.is_default,
      order_number: (index + 1) * 10,
      color: status.color || null,
      icon: status.icon || null,
      portal_selectable: status.portal_selectable,
    }))
    .filter((status) => status.name.length > 0);
}

// Maps the status ids the editor held before create (source-board ids in copy mode) onto the
// freshly created board's statuses. createBoard recreates statuses from the submitted list with
// new ids, preserving name and order (index * 10), so match by normalized name first (names are
// validated unique) and fall back to position in the submitted list.
function buildStatusIdRemap(
  submitted: Array<{ status_id?: string; name: string }>,
  created: Array<{ status_id?: string; name: string; order_number?: number }>
): Map<string, string> {
  const normalize = (name: string) => name.trim().toLowerCase();
  const createdByName = new Map<string, string>();
  for (const status of created) {
    if (status.status_id) createdByName.set(normalize(status.name), status.status_id);
  }
  const createdByPosition = [...created].sort((a, b) => (a.order_number ?? 0) - (b.order_number ?? 0));
  const remap = new Map<string, string>();
  submitted.forEach((status, index) => {
    if (!status.status_id) return;
    const match = createdByName.get(normalize(status.name)) ?? createdByPosition[index]?.status_id;
    if (match) remap.set(status.status_id, match);
  });
  return remap;
}

type ManagedTicketStatusValidationCode =
  | 'STATUS_REQUIRED'
  | 'DUPLICATE_STATUS_NAME'
  | 'INVALID_OPEN_DEFAULT';

function getManagedTicketStatusValidationError(
  statuses: ManagedTicketStatus[]
): ManagedTicketStatusValidationCode | null {
  const normalizedStatuses = normalizeManagedTicketStatuses(statuses);

  if (normalizedStatuses.length === 0) {
    return 'STATUS_REQUIRED';
  }

  const duplicateName = normalizedStatuses.find((status, index) =>
    normalizedStatuses.findIndex((candidate) => candidate.name.toLowerCase() === status.name.toLowerCase()) !== index
  );
  if (duplicateName) {
    return 'DUPLICATE_STATUS_NAME';
  }

  const openDefaultStatuses = normalizedStatuses.filter((status) => status.is_default && !status.is_closed);
  if (openDefaultStatuses.length !== 1 || normalizedStatuses.some((status) => status.is_default && status.is_closed)) {
    return 'INVALID_OPEN_DEFAULT';
  }

  return null;
}

/**
 * One line describing what a board's stored view actually does, e.g.
 * "Open only \u00b7 sorted by Due date \u00b7 6 columns \u00b7 density 40".
 *
 * The explicit "Default for everyone" for a NULL document matters: an empty
 * summary would read as "this board has no view", which is indistinguishable to
 * a reader from "this board's view is empty". Inheriting is a decision, and the
 * summary says so.
 */
/** i18next `t` with interpolation options, as the rest of this screen uses it. */
type TranslateWithOptions = (key: string, options?: Record<string, unknown>) => string;

function describeBoardSavedView(
  // The stored document as it comes off the row: structurally typed and not
  // catalog-keyed, because a document written by an older (or newer) version
  // must still be describable rather than un-typeable.
  view: NonNullable<IBoard['list_view_settings']> | null | undefined,
  t: TranslateWithOptions,
  tTickets: TranslateWithOptions
): string {
  const inherits = () =>
    t('ticketing.boards.appearance.inheritsTenant', { defaultValue: 'Default for everyone' });

  if (!view) {
    return inherits();
  }

  const parts: string[] = [];
  const filters = (view.filters ?? {}) as Record<string, unknown>;

  if (filters.showOpenOnly === true) {
    parts.push(t('ticketing.boards.appearance.summary.openOnly', { defaultValue: 'Open only' }));
  }
  if (typeof filters.sortBy === 'string') {
    // The stored sort key is a dataIndex ('due_date'), not something to show a
    // user. Route it through the column catalog so the summary names the column
    // the way the list header does, in the reader's language.
    const column = TICKET_COLUMNS.find((c) => c.dataIndex === filters.sortBy);
    const fieldLabel = column
      ? tTickets(column.labelKey, { defaultValue: column.label })
      : (filters.sortBy as string);
    const direction = filters.sortDirection === 'asc' ? '\u2191' : '\u2193';
    parts.push(
      `${t('ticketing.boards.appearance.summary.sortedBy', { defaultValue: 'sorted by {{field}}', field: fieldLabel })} ${direction}`
    );
  }
  if (view.columnVisibility) {
    const stored = view.columnVisibility as Partial<Record<TicketListColumnKey, boolean>>;
    const visibility = resolveTicketColumnVisibility(stored);
    // A folded column shows inside another cell, whatever an older view stored for it.
    const visible = TICKET_COLUMNS.filter((column) => column.kind !== 'folded' && visibility[column.id]).length;
    parts.push(
      // `columns`, not `count`: `count` is reserved by i18next for plural
      // resolution, and we have declared no plural forms for this key.
      t('ticketing.boards.appearance.summary.columns', { defaultValue: '{{columns}} columns', columns: visible })
    );
  }
  if (typeof view.densityLevel === 'number') {
    parts.push(
      t('ticketing.boards.appearance.summary.density', { defaultValue: 'density {{level}}', level: view.densityLevel })
    );
  }

  return parts.length > 0 ? parts.join(' \u00b7 ') : inherits();
}

const TICKET_STATUS_VALIDATION_KEYS: Record<ManagedTicketStatusValidationCode, string> = {
  STATUS_REQUIRED: 'ticketing.boards.messages.error.statusRequired',
  DUPLICATE_STATUS_NAME: 'ticketing.boards.messages.error.duplicateStatusName',
  INVALID_OPEN_DEFAULT: 'ticketing.boards.messages.error.invalidOpenDefault'
};

interface EditorSectionProps {
  id: string;
  title: string;
  description?: string;
  icon?: React.ReactNode;
  open: boolean;
  dirty: boolean;
  onToggle: () => void;
  onSave: () => void;
  saveLabel: string;
  unsavedLabel: string;
  saveDisabled?: boolean;
  error?: string;
  required?: boolean;
  requiredLabel?: string;
  children: React.ReactNode;
}

const EditorAccordionSection: React.FC<EditorSectionProps> = ({
  id, title, description, icon, open, dirty, onToggle, onSave, saveLabel, unsavedLabel, saveDisabled, error, required, requiredLabel, children,
}) => (
  <section className={`overflow-hidden rounded-lg border bg-white ${error ? 'border-red-300' : 'border-gray-200'}`}>
    <div className={`flex items-center gap-toolbar p-tile ${open ? 'border-b border-gray-100' : ''}`}>
      <button id={`board-editor-section-${id}`} type="button" onClick={onToggle} className="flex flex-1 items-center gap-toolbar text-left">
        <ChevronDown className={`h-4 w-4 text-gray-400 transition-transform ${open ? '' : '-rotate-90'}`} />
        {icon && <span className="text-primary-500">{icon}</span>}
        <div>
          <div className="flex items-center gap-toolbar">
            <h4 className="text-sm font-semibold text-gray-900">
              {title}
              {required && <span className="ml-toolbar text-red-500" aria-hidden="true">*</span>}
            </h4>
            {required && (
              <Badge className="border-red-200 bg-red-50 text-red-600">
                {requiredLabel}
              </Badge>
            )}
            {dirty && (
              <span className="inline-flex items-center gap-toolbar text-xs font-medium text-amber-600">
                <AlertTriangle className="h-3 w-3" />{unsavedLabel}
              </span>
            )}
          </div>
          {description && <p className="text-xs text-gray-500">{description}</p>}
        </div>
      </button>
      {dirty && (
        <Button id={`save-board-section-${id}`} size="sm" onClick={onSave} disabled={saveDisabled}>
          {saveLabel}
        </Button>
      )}
    </div>
    {open && (
      <div className="p-tile">
        {error && (
          <Alert variant="destructive" className="mb-block">
            <AlertDescription data-testid={`board-editor-section-error-${id}`}>{error}</AlertDescription>
          </Alert>
        )}
        {children}
      </div>
    )}
  </section>
);

/* ---- Boards list presentational helpers (tickets-style rich rows) ---- */
const BOARD_PILL_TONES = {
  gray: 'bg-gray-100 text-gray-700 border-gray-200',
  green: 'bg-green-50 text-green-700 border-green-200',
  amber: 'bg-amber-50 text-amber-700 border-amber-200',
  blue: 'bg-sky-50 text-sky-700 border-sky-200',
  violet: 'bg-violet-50 text-violet-700 border-violet-200',
  indigo: 'bg-indigo-50 text-indigo-700 border-indigo-200',
} as const;
const ListPill: React.FC<{ tone?: keyof typeof BOARD_PILL_TONES; children: React.ReactNode }> = ({ tone = 'gray', children }) => (
  <Badge className={BOARD_PILL_TONES[tone]}>{children}</Badge>
);
const BoardLoadBar: React.FC<{ open: number; total: number }> = ({ open, total }) => {
  const pct = total === 0 ? 0 : Math.round((open / total) * 100);
  return (
    <div className="min-w-[150px]">
      <div className="flex items-baseline gap-toolbar">
        <span className="text-sm font-semibold text-gray-900">{open}</span>
        <span className="text-xs text-gray-400">/ {total}</span>
      </div>
      <div className="mt-fact h-1.5 w-full overflow-hidden rounded-full bg-gray-100">
        <div className="h-full rounded-full bg-primary-500" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
};

// Editor accordion: rendered top-to-bottom in this order. Only the first
// section (General) is expanded when the editor opens; the rest start collapsed.
const EDITOR_SECTION_IDS = ['general', 'assignment', 'notifications', 'inbound', 'close', 'automation', 'statuses', 'display'] as const;
const collapsedExceptFirstSection = (): Set<string> => new Set<string>(EDITOR_SECTION_IDS.slice(1));
// When creating a board, also expand 'statuses' up front — ticket statuses are
// required and otherwise hidden inside a collapsed section.
const collapsedForCreate = (): Set<string> =>
  new Set<string>(EDITOR_SECTION_IDS.filter((id) => id !== 'general' && id !== 'statuses'));

// Minimal SLA policy shape this component renders. Injected by the host so the
// tickets package doesn't import the sla feature package directly
// (see custom-rules/no-feature-to-feature-imports).
interface BoardSlaPolicyOption {
  sla_policy_id: string;
  policy_name: string;
  is_default?: boolean;
}

interface BoardEmailSender {
  sender_id: string;
  email_address: string;
  display_name?: string | null;
  verification_status: string;
}

interface BoardEmailSenderRoute {
  route_type: string;
  board_id?: string | null;
  sender_id?: string | null;
  display_name?: string | null;
}

interface BoardEmailSenderRouteInput {
  routeType: 'board';
  boardId: string;
  senderId?: string | null;
  displayName?: string | null;
}

// deleteBoard returns raw `counts` keyed by what it touched. These map those
// keys onto translated, count-aware labels; anything unmapped keeps the
// previous de-underscored fallback.
const BOARD_DELETE_COUNT_LABEL_KEYS: Record<string, string> = {
  categories: 'ticketing.boards.deleteDependencies.categories',
  statuses: 'ticketing.boards.deleteDependencies.statuses',
  auto_close_rules: 'ticketing.boards.deleteDependencies.autoCloseRules',
  notification_rules: 'ticketing.boards.deleteDependencies.notificationRules',
  portal_visibility_assignments: 'ticketing.boards.deleteDependencies.portalVisibility',
  email_sender_routes: 'ticketing.boards.deleteDependencies.emailSenderRoutes',
  ticket_templates: 'ticketing.boards.deleteDependencies.ticketTemplates',
  recurring_ticket_definitions: 'ticketing.boards.deleteDependencies.recurringTickets',
  checklist_template_apply_rules: 'ticketing.boards.deleteDependencies.checklistRules',
  canned_responses: 'ticketing.boards.deleteDependencies.cannedResponses',
};

// Blocking codes whose server message has a translated counterpart.
const BOARD_DELETE_BLOCKING_MESSAGE_KEYS: Record<string, string> = {
  BOARD_HAS_EMAIL_SENDER_ROUTE: 'ticketing.boards.messages.error.hasEmailSenderRoute',
  BOARD_REFERENCED_BY_AUTOMATIONS: 'ticketing.boards.messages.error.referencedByAutomations',
};

interface BoardsSettingsProps {
  /** Hide SLA configuration in AlgaDesk edition. Passed by the host page from useProduct(). */
  isAlgaDesk?: boolean;
  /** Loads SLA policies for the board picker. Injected by the host (server can import @alga-psa/sla). */
  getSlaPolicies?: () => Promise<BoardSlaPolicyOption[]>;
  /** Email sender actions are injected by the host to keep tickets independent of integrations. */
  listEmailSenders?: () => Promise<{ senders: BoardEmailSender[]; routes: BoardEmailSenderRoute[] }>;
  listSelectableSenders?: (input: { mailClass: 'ticket'; ignoreBoardRoute: true; boardName?: string }) => Promise<{ effectiveSenderAddress: string; effectiveSenderDisplayName: string }>;
  setEmailSenderRoute?: (input: BoardEmailSenderRouteInput) => Promise<{ success: true } | SenderActionFailure>;
  clearEmailSenderRoute?: (input: Pick<BoardEmailSenderRouteInput, 'routeType' | 'boardId'>) => Promise<{ success: true } | SenderActionFailure>;
}

const BoardsSettings: React.FC<BoardsSettingsProps> = ({ isAlgaDesk = false, getSlaPolicies, listEmailSenders, listSelectableSenders, setEmailSenderRoute, clearEmailSenderRoute }) => {
  const { t } = useTranslation('msp/settings');
  // BoardHeader is a ticket-list component and asks for dashboard.boardHeader.*
  // and bulk.move.unnamedBoard, which live in features/tickets. Handing it this
  // screen's msp/settings `t` would resolve nothing and silently render every
  // label in English in every locale.
  const { t: tTickets } = useTranslation('features/tickets');
  const createEmptyFormData = () => ({
    board_name: '',
    description: '',
    display_order: 0,
    is_inactive: false,
    is_default: false,
    category_type: 'custom' as CategoryType,
    priority_type: 'custom' as PriorityType,
    is_itil_compliant: false,
    default_assigned_to: '',
    default_assigned_team_id: '',
    default_priority_id: '',
    manager_user_id: '',
    sla_policy_id: '',
    inbound_reply_reopen_enabled: false,
    inbound_reply_reopen_email_conversations_enabled: false,
    inbound_reply_reopen_cutoff_hours: 168,
    inbound_reply_reopen_status_id: '',
    inbound_reply_ai_ack_suppression_enabled: false,
    enable_live_ticket_timer: DEFAULT_BOARD_STOPWATCH_ENABLED,
    client_portal_visible: true,
    use_client_default_contact_group: true,
    is_pinned: true,
    status_seed_mode: 'copy_existing' as TicketStatusSeedMode,
    copy_ticket_statuses_from_board_id: '',
    ticket_statuses: [] as ManagedTicketStatus[],
  });
  const [boards, setBoards] = useState<IBoard[]>([]);
  // UI gating only: the board server actions enforce ticket_settings:<action> themselves.
  // All false until the batch resolves (and on failure) so a control never flashes in
  // for a user who cannot use it.
  const [boardPermissions, setBoardPermissions] = useState({ create: false, update: false, delete: false });
  useEffect(() => {
    let cancelled = false;
    const actions = ['create', 'update', 'delete'] as const;
    checkCurrentUserPermissions(actions.map((action) => ({ resource: 'ticket_settings', action })))
      .then((results) => {
        if (cancelled) return;
        const granted = (action: string) => results.some((r) => r.action === action && r.granted);
        setBoardPermissions({ create: granted('create'), update: granted('update'), delete: granted('delete') });
      })
      .catch(() => { /* stay hidden; the server remains the boundary */ });
    return () => { cancelled = true; };
  }, []);
  const [users, setUsers] = useState<IUser[]>([]);
  const [teams, setTeams] = useState<ITeam[]>([]);
  // Avatar URLs for the default agents/teams shown in the boards list, keyed by
  // user/team id. Resolved via the same batch actions the pickers use so the
  // list renders real avatars (with the shared initials/hue fallback) instead
  // of a bespoke palette.
  const [listUserAvatarUrls, setListUserAvatarUrls] = useState<Record<string, string | null>>({});
  const [listTeamAvatarUrls, setListTeamAvatarUrls] = useState<Record<string, string | null>>({});
  const [priorities, setPriorities] = useState<IPriority[]>([]);
  const [slaPolicies, setSlaPolicies] = useState<BoardSlaPolicyOption[]>([]);
  const [boardStats, setBoardStats] = useState<Record<string, BoardListStats>>({});
  // The names and figures in the list load after the boards; the table takes its column widths when both are in.
  const [boardStatsLoaded, setBoardStatsLoaded] = useState(false);
  const [boardNamesLoaded, setBoardNamesLoaded] = useState(false);
  // Held here because the table is unmounted while the board editor is open.
  const list = useListController({
    id: 'boards',
    search: { placeholder: t('ticketing.boards.searchPlaceholder', 'Search boards…') },
    filters: [],
    address: { prefix: 'boards.' },
    rows: boards,
    match: (board, { search }) => {
      const term = search.trim().toLowerCase();
      return (board.board_name || '').toLowerCase().includes(term) || (board.description || '').toLowerCase().includes(term);
    },
  });
  const [error, setError] = useState<string | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  // Per-section validation errors shown inside the relevant accordion section,
  // so the message appears where the offending field is (not just a top banner).
  const [sectionErrors, setSectionErrors] = useState<Record<string, string>>({});
  const [deleteDialog, setDeleteDialog] = useState<{
    isOpen: boolean;
    boardId: string;
    boardName: string;
    confirmForce?: boolean;
    confirmCleanupItil?: boolean;
    message?: string;
    /** What the confirmed delete will remove, as returned by deleteBoard. */
    counts?: Record<string, number>;
    blockingError?: {
      code: string;
      message: string;
      counts?: Record<string, number>;
      descriptions?: Record<string, string>;
    };
  }>({
    isOpen: false,
    boardId: '',
    boardName: ''
  });

  // "3 ticket statuses" / "1 auto-close rule" — the count is rendered by the
  // caller, so the label itself is only pluralized, never interpolated.
  const countLabel = useCallback((key: string, count: number): string => {
    const labelKey = BOARD_DELETE_COUNT_LABEL_KEYS[key];
    if (labelKey) {
      return t(labelKey, { count });
    }
    return count === 1 ? key.replace(/_/g, ' ') : `${key.replace(/_/g, ' ')}s`;
  }, [t]);

  const deleteValidation = useMemo<DeletionValidationResult | null>(() => {
    if (!deleteDialog.isOpen) {
      return null;
    }

    if (deleteDialog.blockingError) {
      const dependencies: DeletionDependency[] = deleteDialog.blockingError.counts
        ? Object.entries(deleteDialog.blockingError.counts).map(([key, count]) => ({
            type: key,
            count,
            label: countLabel(key, count),
            description: deleteDialog.blockingError?.descriptions?.[key]
          }))
        : [];

      return {
        canDelete: false,
        code: 'DEPENDENCIES_EXIST',
        message: deleteDialog.blockingError.message,
        dependencies,
        alternatives: []
      };
    }

    return {
      canDelete: true,
      dependencies: [],
      alternatives: []
    };
  }, [deleteDialog, countLabel]);

  // Everything the confirmed delete takes down with the board, in the order
  // deleteBoard reported it.
  const deleteRemovalItems = useMemo(() => (
    Object.entries(deleteDialog.counts ?? {}).map(([key, count]) => ({
      key,
      text: `${count} ${countLabel(key, count)}`
    }))
  ), [deleteDialog.counts, countLabel]);

  // State for Add/Edit Dialog
  const [showAddEditDialog, setShowAddEditDialog] = useState(false);
  const emailConversationReopenAvailable = useEmailConversationReopenAvailability(showAddEditDialog);
  const [editingBoard, setEditingBoard] = useState<IBoard | null>(null);
  const [formData, setFormData] = useState(createEmptyFormData);
  const [ticketSenderOptions, setTicketSenderOptions] = useState<Array<{ value: string; label: string }>>([]);
  const [ticketSenderId, setTicketSenderId] = useState('');
  const [ticketSenderName, setTicketSenderName] = useState('');
  const [ticketDefaultAddress, setTicketDefaultAddress] = useState('');
  const [ticketSenderSaving, setTicketSenderSaving] = useState(false);
  const [isLoadingBoardStatuses, setIsLoadingBoardStatuses] = useState(false);
  // Tracks the close-rules / auto-close fetch on edit so the dirty baseline is
  // captured only after those values land (otherwise both sections show as dirty on open).
  const [isLoadingCloseRules, setIsLoadingCloseRules] = useState(false);
  const [closeRulesForm, setCloseRulesForm] = useState<CloseRulesFormState>(createEmptyCloseRulesForm);
  const [autoCloseRulesForm, setAutoCloseRulesForm] = useState<EditableAutoCloseRule[]>([]);
  const [removedAutoCloseRuleIds, setRemovedAutoCloseRuleIds] = useState<string[]>([]);
  const [notificationRules, setNotificationRules] = useState<EditableNotificationRule[]>([]);
  // Free-text entries the chip input rejected, keyed by rule temp_id. Not persisted; any entry blocks save.
  const [invalidNotificationEmails, setInvalidNotificationEmails] = useState<Record<string, string[]>>({});
  const [defaultWatcherUserIds, setDefaultWatcherUserIds] = useState<string[]>([]);
  const [boardCategories, setBoardCategories] = useState<ITicketCategory[]>([]);
  const [chatChannelProviders, setChatChannelProviders] = useState<ChatChannelProviderListResult[]>([]);
  const [isLoadingChatChannelProviders, setIsLoadingChatChannelProviders] = useState(false);
  const chatChannelProvidersRequestRef = useRef(0);
  // Accordion editor: per-section collapse state + dirty tracking against an on-open baseline
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(collapsedExceptFirstSection);
  const [formSnapshot, setFormSnapshot] = useState<Record<string, string> | null>(null);

  useEffect(() => {
    let active = true;
    if (!editingBoard?.board_id || !listEmailSenders) {
      setTicketSenderOptions([]);
      setTicketSenderId('');
      setTicketSenderName('');
      setTicketDefaultAddress('');
      return;
    }
    void Promise.all([
      listEmailSenders(),
      listSelectableSenders?.({ mailClass: 'ticket', ignoreBoardRoute: true, boardName: editingBoard.board_name }),
    ]).then(([{ senders, routes }, ticketDefault]) => {
      if (!active) return;
      setTicketSenderOptions(senders.filter((sender: any) => sender.verification_status === 'verified').map((sender: any) => ({ value: sender.sender_id, label: sender.email_address })));
      const route = routes.find((item: any) => item.route_type === 'board' && item.board_id === editingBoard.board_id);
      setTicketSenderId(route?.sender_id ?? '');
      setTicketSenderName(route?.display_name ?? '');
      const ticketRoute = routes.find((item: any) => item.route_type === 'mail_class' && item.mail_class === 'ticket')
        ?? routes.find((item: any) => item.route_type === 'default');
      const fallbackSender = senders.find((sender: any) => sender.sender_id === ticketRoute?.sender_id);
      const defaultAddress = ticketDefault?.effectiveSenderAddress ?? fallbackSender?.email_address ?? '';
      const defaultName = ticketDefault?.effectiveSenderDisplayName ?? fallbackSender?.display_name ?? editingBoard.board_name;
      setTicketDefaultAddress(defaultName ? `${defaultAddress} · ${defaultName}` : defaultAddress);
    }).catch((error) => toast.error(error instanceof Error ? error.message : t('ticketing.boards.messages.error.loadSendersFailed')));
    return () => { active = false; };
  }, [editingBoard?.board_id, listEmailSenders, listSelectableSenders]);

  const saveTicketSenderRoute = async () => {
    if (!editingBoard?.board_id || !setEmailSenderRoute || !clearEmailSenderRoute) return;
    setTicketSenderSaving(true);
    try {
      const result = !ticketSenderId && !ticketSenderName.trim()
        ? await clearEmailSenderRoute({ routeType: 'board', boardId: editingBoard.board_id })
        : await setEmailSenderRoute({ routeType: 'board', boardId: editingBoard.board_id, senderId: ticketSenderId || null, displayName: ticketSenderName });
      if (isSenderActionFailure(result)) {
        toast.error(result.error);
        return;
      }
      toast.success(t('ticketing.boards.emailSender.saved', 'Sender saved'));
    } catch (error) {
      const code = (error as any)?.code ?? (error as any)?.cause?.code;
      const message = error instanceof Error ? error.message : String(error);
      toast.error(code === '23505' || /unique constraint|duplicate key|already exists/i.test(message)
        ? t('ticketing.boards.emailSender.duplicateRoute', 'That sender route already exists.')
        : t('ticketing.boards.emailSender.saveFailed', 'Could not save sender routing. Please try again.'));
    } finally {
      setTicketSenderSaving(false);
    }
  };
  
  // State for Import Dialog
  const [showImportDialog, setShowImportDialog] = useState(false);
  const [availableReferenceBoards, setAvailableReferenceBoards] = useState<any[]>([]);

  // State for ITIL Info Modal
  const [showItilInfoModal, setShowItilInfoModal] = useState(false);
  // F119: changing an existing board's kind is its own action, with a summary of what will no
  // longer fit. Nothing on the board is rewritten by it (D3/D6), so the summary is a warning list.
  const [boardTypeSwitch, setBoardTypeSwitch] = useState<{
    kind: 'custom' | 'itil';
    summary: BoardTypeSwitchSummary | null;
    loading: boolean;
    error: string | null;
    switching: boolean;
  } | null>(null);
  const [selectedImportBoards, setSelectedImportBoards] = useState<string[]>([]);
  const [importBoardItilSettings, setImportBoardItilSettings] = useState<Record<string, boolean>>({});
  const [importConflicts, setImportConflicts] = useState<ImportConflict[]>([]);
  const [conflictResolutions, setConflictResolutions] = useState<Record<string, { action: 'skip' | 'rename' | 'reorder', newName?: string, newOrder?: number }>>({});

  useEffect(() => {
    fetchBoards();
    fetchPriorities();
    void Promise.all([fetchUsers(), fetchSlaPolicies(), fetchTeams()]).then(() => setBoardNamesLoaded(true));
  }, []);

  // Resolve avatar URLs for the default agents/teams referenced by the boards
  // list. Tenant is carried on the loaded users/teams (same source the pickers
  // use). Runs whenever the set of boards/users/teams changes.
  useEffect(() => {
    const tenant = users[0]?.tenant || teams[0]?.tenant;
    if (!tenant) return;

    const userIds = Array.from(
      new Set(boards.map((b) => b.default_assigned_to).filter((id): id is string => !!id))
    );
    const teamIds = Array.from(
      new Set(boards.map((b) => b.default_assigned_team_id).filter((id): id is string => !!id))
    );

    if (userIds.length > 0) {
      getUserAvatarUrlsBatchAction(userIds, tenant)
        .then((map) => setListUserAvatarUrls((prev) => ({ ...prev, ...Object.fromEntries(map) })))
        .catch((err) => console.error('Error fetching board agent avatars:', err));
    }
    if (teamIds.length > 0) {
      getTeamAvatarUrlsBatchAction(teamIds, tenant)
        .then((map) => setListTeamAvatarUrls((prev) => ({ ...prev, ...Object.fromEntries(map) })))
        .catch((err) => console.error('Error fetching board team avatars:', err));
    }
  }, [boards, users, teams]);

  const fetchBoardStats = async () => {
    try {
      setBoardStats(await getBoardListStats());
    } catch (statsError) {
      console.error('Error fetching board stats:', statsError);
    } finally {
      setBoardStatsLoaded(true);
    }
  };

  // Prevent saving a mismatched default priority or priority filters when toggling ITIL compliance on new boards.
  useEffect(() => {
    if (editingBoard) return;
    const effectivePriorityType: PriorityType = formData.is_itil_compliant ? 'itil' : 'custom';
    const allowedPriorityIds = new Set(
      filterPrioritiesForBoard(
        priorities.filter((p) => p.item_type === 'ticket'),
        effectivePriorityType
      ).map((p) => p.priority_id)
    );

    if (formData.default_priority_id) {
      const match = priorities.find(p => p.priority_id === formData.default_priority_id);
      if (!match || !priorityFitsBoardKind(match, effectivePriorityType)) {
        setFormData(prev => ({ ...prev, default_priority_id: '' }));
      }
    }

    setNotificationRules((prev) => {
      const hasMismatch = prev.some((rule) =>
        rule.filter_priority_ids.some((id) => !allowedPriorityIds.has(id))
      );
      if (!hasMismatch) return prev;
      return prev.map((rule) => ({
        ...rule,
        filter_priority_ids: rule.filter_priority_ids.filter((id) => allowedPriorityIds.has(id)),
      }));
    });
  }, [editingBoard, formData.default_priority_id, formData.is_itil_compliant, priorities]);

  const boardPriorityOptions = useMemo(() => {
    const effectivePriorityType: PriorityType = editingBoard
      ? formData.priority_type
      : (formData.is_itil_compliant ? 'itil' : 'custom');
    return filterPrioritiesForBoard(
      priorities.filter((p) => p.item_type === 'ticket'),
      effectivePriorityType
    )
      .slice()
      .sort((a, b) => (a.order_number - b.order_number) || a.priority_name.localeCompare(b.priority_name));
  }, [editingBoard, formData.priority_type, formData.is_itil_compliant, priorities]);

  /**
   * The board's stored default priority is of the other family (or gone): such boards exist, and
   * the picker filters to the family, so without this the field looks empty for no reason. Only
   * for an existing board and only while the admin has not picked another value.
   */
  const storedDefaultPriorityMismatch = useMemo(() => {
    const stored = editingBoard?.default_priority_id;
    if (!stored || formData.default_priority_id !== stored) return false;
    const match = priorities.find((priority) => priority.priority_id === stored);
    return !match || !priorityFitsBoardKind(match, formData.priority_type);
  }, [editingBoard, formData.default_priority_id, formData.priority_type, priorities]);

  const fetchBoards = async () => {
    try {
      const allBoards = await getAllBoards(true);
      setBoards(allBoards);
      void fetchBoardStats();
    } catch (error) {
      console.error('Error fetching boards:', error);
      setError(t('ticketing.boards.messages.error.fetchFailed'));
    }
  };

  // Board and ticket-status changes (statuses are board-scoped and saved with the board) also feed
  // the shared reference-list cache behind the User Activities filters.
  const refreshBoardsAfterChange = async () => {
    invalidateReferenceList(['boards', 'ticketStatuses']);
    await fetchBoards();
  };

  const fetchUsers = async () => {
    try {
      // Fetch only active internal users for the default assigned agent picker
      const allUsers = await getAllUsers(false, 'internal');
      setUsers(allUsers);
    } catch (error) {
      console.error('Error fetching users:', error);
    }
  };

  const fetchTeams = async () => {
    try {
      const allTeams = await getTeams();
      if (isTeamActionError(allTeams)) {
        console.warn('Cannot load teams for board settings:', allTeams);
        setTeams([]);
        return;
      }
      setTeams(allTeams);
    } catch (error) {
      console.error('Error fetching teams:', error);
    }
  };

  const fetchPriorities = async () => {
    try {
      const allPriorities = await getAllPriorities('ticket');
      setPriorities(allPriorities || []);
    } catch (error) {
      console.error('Error fetching priorities:', error);
      setPriorities([]);
    }
  };

  const fetchSlaPolicies = async () => {
    if (!getSlaPolicies) {
      return;
    }
    try {
      const policies = await getSlaPolicies();
      setSlaPolicies(policies);
    } catch (error) {
      console.error('Error fetching SLA policies:', error);
    }
  };

  const loadManagedTicketStatusesFromBoard = async (boardId: string) => {
    setIsLoadingBoardStatuses(true);

    try {
      const boardStatuses = await getBoardTicketStatuses(boardId);
      if (isReturnedActionError(boardStatuses)) {
        setDialogError(getErrorMessage(boardStatuses));
        return;
      }
      setFormData((prev) => ({
        ...prev,
        ticket_statuses: mapBoardStatusesToManagedStatuses(boardStatuses),
      }));
    } catch (loadError) {
      console.error('Error loading board ticket statuses:', loadError);
      setDialogError(loadError instanceof Error ? loadError.message : t('ticketing.boards.messages.error.fetchStatusesFailed'));
    } finally {
      setIsLoadingBoardStatuses(false);
    }
  };

  const loadChatChannelProviders = useCallback(async () => {
    const requestId = ++chatChannelProvidersRequestRef.current;
    setIsLoadingChatChannelProviders(true);
    try {
      const result = await listAvailableChatNotificationChannelsAction();
      if (chatChannelProvidersRequestRef.current !== requestId) return;
      if (Array.isArray(result)) {
        setChatChannelProviders(result);
      } else {
        setChatChannelProviders([]);
      }
    } catch (loadError) {
      if (chatChannelProvidersRequestRef.current !== requestId) return;
      console.error('Error loading chat notification channels:', loadError);
      setChatChannelProviders([]);
    } finally {
      if (chatChannelProvidersRequestRef.current === requestId) {
        setIsLoadingChatChannelProviders(false);
      }
    }
  }, []);

  // Loads a board's persisted editor data (ticket statuses + close/auto-close rules)
  // and toggles the loading flags. Used on edit-open and again after an in-place save,
  // so the dirty baseline reflects what is actually stored (and re-saving doesn't
  // duplicate auto-close rules or re-delete already-removed ones).
  const reloadBoardEditorData = async (board: IBoard) => {
    setIsLoadingBoardStatuses(true);
    setIsLoadingCloseRules(true);
    setRemovedAutoCloseRuleIds([]);

    await loadManagedTicketStatusesFromBoard(board.board_id!);

    try {
      const [closeRules, autoRules] = await Promise.all([
        getBoardCloseRules(board.board_id!),
        getBoardAutoCloseRules(board.board_id!),
      ]);
      setCloseRulesForm({
        require_resolution_comment: closeRules.require_resolution_comment,
        require_time_entry: closeRules.require_time_entry,
        require_checklist_complete: closeRules.require_checklist_complete,
        require_no_open_children: closeRules.require_no_open_children,
        required_fields: closeRules.required_fields,
        is_enabled: closeRules.is_enabled,
      });
      setAutoCloseRulesForm(
        autoRules.map((rule: IBoardAutoCloseRule) => ({
          temp_id: rule.rule_id,
          rule_id: rule.rule_id,
          trigger_status_id: rule.trigger_status_id,
          inactivity_days: rule.inactivity_days,
          warning_days_before: rule.warning_days_before,
          close_to_status_id: rule.close_to_status_id,
          is_enabled: rule.is_enabled,
          suppress_contact_notifications: rule.suppress_contact_notifications ?? false,
          suppress_internal_notifications: rule.suppress_internal_notifications ?? false,
        }))
      );
    } catch (loadError) {
      console.error('Error loading board close rules:', loadError);
      setDialogError(loadError instanceof Error ? loadError.message : t('ticketing.boards.closeRules.messages.fetchFailed'));
    }

    try {
      const [notificationResult, categoryResult] = await Promise.allSettled([
        getBoardNotificationSettings(board.board_id!),
        getTicketCategoriesByBoard(board.board_id!),
        loadChatChannelProviders(),
      ]);

      if (notificationResult.status === 'fulfilled') {
        const notificationSettings = notificationResult.value;
        if (isReturnedActionError(notificationSettings)) {
          setDialogError(getErrorMessage(notificationSettings));
        } else {
          setNotificationRules(
            notificationSettings.rules.map((rule) => {
              const escalationEnabled =
                rule.unassigned_escalation_minutes !== null &&
                rule.unassigned_escalation_minutes !== undefined;
              return {
                temp_id: rule.rule_id,
                rule_id: rule.rule_id,
                notify_on_create: rule.notify_on_create,
                notify_on_unassigned_client_reply: rule.notify_on_unassigned_client_reply ?? false,
                notify_on_customer_reply: rule.notify_on_customer_reply ?? false,
                only_when_unassigned: rule.only_when_unassigned ?? false,
                exclude_automated_alerts: rule.exclude_automated_alerts ?? false,
                filter_priority_ids: rule.filter_priority_ids ?? [],
                filter_category_ids: rule.filter_category_ids ?? [],
                filter_ticket_origins: rule.filter_ticket_origins ?? [],
                deliver_email: rule.deliver_email ?? true,
                deliver_in_app: rule.deliver_in_app ?? true,
                escalation_enabled: escalationEnabled,
                unassigned_escalation_minutes: escalationEnabled
                  ? (rule.unassigned_escalation_minutes ?? null)
                  : null,
                escalation_repeat_minutes: escalationEnabled
                  ? (rule.escalation_repeat_minutes ?? null)
                  : null,
                escalation_max_reminders: rule.escalation_max_reminders ?? ESCALATION_DEFAULT_MAX_REMINDERS,
                status_ids: rule.status_ids ?? [],
                user_ids: rule.user_ids ?? [],
                team_ids: rule.team_ids ?? [],
                email_addresses: rule.email_addresses ?? [],
                chat_channels: rule.chat_channels ?? [],
                is_enabled: rule.is_enabled,
              };
            })
          );
          setDefaultWatcherUserIds(notificationSettings.default_watcher_user_ids);
        }
      } else {
        console.error('Error loading board notification settings:', notificationResult.reason);
        setDialogError(
          notificationResult.reason instanceof Error
            ? notificationResult.reason.message
            : t('ticketing.boards.editor.sections.notificationsFetchFailed', 'Failed to load notification settings')
        );
      }

      if (categoryResult.status === 'fulfilled') {
        const categoryData = categoryResult.value;
        if (categoryData && !isReturnedActionError(categoryData)) {
          const categories = Array.isArray(categoryData)
            ? categoryData
            : Array.isArray(categoryData.categories)
              ? categoryData.categories
              : [];
          setBoardCategories(categories);
        } else {
          setBoardCategories([]);
        }
      } else {
        console.error('Error loading board categories:', categoryResult.reason);
        setBoardCategories([]);
      }
    } finally {
      setIsLoadingCloseRules(false);
    }
  };

  const startEditing = async (board: IBoard) => {
    setEditingBoard(board);
    setFormData({
      ...createEmptyFormData(),
      board_name: board.board_name || '',
      description: board.description || '',
      display_order: board.display_order || 0,
      is_inactive: board.is_inactive,
      is_default: board.is_default ?? false,
      category_type: board.category_type || 'custom',
      priority_type: board.priority_type || 'custom',
      is_itil_compliant: board.category_type === 'itil' && board.priority_type === 'itil',
      default_assigned_to: board.default_assigned_to || '',
      default_assigned_team_id: board.default_assigned_team_id || '',
      default_priority_id: board.default_priority_id || '',
      manager_user_id: board.manager_user_id || '',
      sla_policy_id: board.sla_policy_id || '',
      inbound_reply_reopen_enabled: board.inbound_reply_reopen_enabled ?? false,
      inbound_reply_reopen_email_conversations_enabled: board.inbound_reply_reopen_email_conversations_enabled ?? false,
      inbound_reply_reopen_cutoff_hours: board.inbound_reply_reopen_cutoff_hours ?? 168,
      inbound_reply_reopen_status_id: board.inbound_reply_reopen_status_id || '',
      inbound_reply_ai_ack_suppression_enabled: board.inbound_reply_ai_ack_suppression_enabled ?? false,
      enable_live_ticket_timer: resolveBoardStopwatchEnabled(board.enable_live_ticket_timer),
      client_portal_visible: board.client_portal_visible ?? true,
      use_client_default_contact_group: board.use_client_default_contact_group ?? true,
      is_pinned: board.is_pinned ?? false,
      ticket_statuses: [],
    });
    setShowAddEditDialog(true);
    setError(null);
    setDialogError(null);
    setCollapsedSections(collapsedExceptFirstSection());
    setCloseRulesForm(createEmptyCloseRulesForm());
    setAutoCloseRulesForm([]);
    setNotificationRules([]);
    setInvalidNotificationEmails({});
    setDefaultWatcherUserIds([]);
    setBoardCategories([]);
    setChatChannelProviders([]);

    await reloadBoardEditorData(board);
  };

  const updateManagedTicketStatus = (tempId: string, updates: Partial<ManagedTicketStatus>) => {
    setFormData((prev) => ({
      ...prev,
      ticket_statuses: prev.ticket_statuses.map((status) =>
        status.temp_id === tempId ? { ...status, ...updates } : status
      ),
    }));
  };

  const setManagedDefaultStatus = (tempId: string) => {
    setFormData((prev) => ({
      ...prev,
      ticket_statuses: prev.ticket_statuses.map((status) => ({
        ...status,
        is_default: status.temp_id === tempId,
      })),
    }));
  };

  const addManagedTicketStatus = () => {
    setFormData((prev) => ({
      ...prev,
      ticket_statuses: [
        ...prev.ticket_statuses,
        createManagedTicketStatus(prev.ticket_statuses.length),
      ],
    }));
  };

  const removeManagedTicketStatus = (tempId: string) => {
    setFormData((prev) => {
      const remainingStatuses = prev.ticket_statuses.filter((status) => status.temp_id !== tempId);
      if (remainingStatuses.length > 0 && !remainingStatuses.some((status) => status.is_default)) {
        remainingStatuses[0] = { ...remainingStatuses[0], is_default: true };
      }

      return {
        ...prev,
        ticket_statuses: remainingStatuses.map((status, index) => ({
          ...status,
          order_number: (index + 1) * 10,
        })),
      };
    });
  };

  const moveManagedTicketStatus = (tempId: string, direction: 'up' | 'down') => {
    setFormData((prev) => {
      const currentIndex = prev.ticket_statuses.findIndex((status) => status.temp_id === tempId);
      if (currentIndex === -1) {
        return prev;
      }

      const targetIndex = direction === 'up' ? currentIndex - 1 : currentIndex + 1;
      if (targetIndex < 0 || targetIndex >= prev.ticket_statuses.length) {
        return prev;
      }

      const nextStatuses = [...prev.ticket_statuses];
      const [movedStatus] = nextStatuses.splice(currentIndex, 1);
      nextStatuses.splice(targetIndex, 0, movedStatus);

      return {
        ...prev,
        ticket_statuses: nextStatuses.map((status, index) => ({
          ...status,
          order_number: (index + 1) * 10,
        })),
      };
    });
  };

  const handleDeleteBoard = async (force = false, cleanupItil = false) => {
    try {
      const result = await deleteBoard(deleteDialog.boardId, force, cleanupItil, Boolean(deleteDialog.confirmCleanupItil));

      if (result.success) {
        const messages = [result.messageKey
          ? t(result.messageKey, result.messageParams)
          : result.message || t('ticketing.boards.messages.success.deleted')];
        if (result.itilCleanup?.prioritiesDeleted) {
          messages.push(t('ticketing.boards.messages.success.itilPrioritiesDeleted', { count: result.itilCleanup.prioritiesDeleted }));
        }
        if (result.itilCleanup?.prioritiesRetained) {
          messages.push(t('ticketing.boards.messages.success.itilPrioritiesRetained'));
        }
        toast.success(messages.join(' '));
        setDeleteDialog({ isOpen: false, boardId: '', boardName: '' });
        await refreshBoardsAfterChange();
        return;
      }

      // Handle different error codes
      switch (result.code) {
        case 'BOARD_HAS_CATEGORIES':
        case 'BOARD_HAS_STATUSES':
          // Show confirmation dialog to force delete everything listed in counts
          setDeleteDialog({
            ...deleteDialog,
            confirmForce: true,
            confirmCleanupItil: false,
            message: result.message,
            counts: result.counts,
            blockingError: undefined
          });
          break;
        case 'LAST_ITIL_BOARD':
          // Show confirmation dialog for ITIL cleanup
          setDeleteDialog({
            ...deleteDialog,
            confirmForce: deleteDialog.confirmForce || false,
            confirmCleanupItil: true,
            message: result.message,
            blockingError: undefined
          });
          break;
        case 'BOARD_HAS_TICKETS':
        case 'BOARD_IS_DEFAULT':
        case 'BOARD_USED_IN_EMAIL_ROUTING':
        case 'BOARD_IN_CO_MANAGEMENT':
        case 'BOARD_HAS_EMAIL_SENDER_ROUTE':
        case 'BOARD_REFERENCED_BY_AUTOMATIONS':
          // Blocking errors - show in dialog, not toast
          setDeleteDialog({
            ...deleteDialog,
            blockingError: {
              code: result.code || 'UNKNOWN',
              message: BOARD_DELETE_BLOCKING_MESSAGE_KEYS[result.code]
                ? t(BOARD_DELETE_BLOCKING_MESSAGE_KEYS[result.code])
                : (result.message || t('ticketing.boards.messages.error.cannotDelete')),
              counts: result.counts,
              descriptions: result.descriptions
            }
          });
          break;
        case 'NOT_FOUND':
        case 'NO_TENANT':
        default:
          // Fatal errors - show toast and close dialog
          toast.error(result.message || t('ticketing.boards.messages.error.deleteFailed'));
          setDeleteDialog({ isOpen: false, boardId: '', boardName: '' });
          break;
      }
    } catch (error) {
      handleError(error, t('ticketing.boards.messages.error.deleteFailed'));
      setDeleteDialog({ isOpen: false, boardId: '', boardName: '' });
    }
  };

  const shouldManageTicketStatuses =
    Boolean(editingBoard) ||
    formData.status_seed_mode === 'create_inline' ||
    (formData.status_seed_mode === 'copy_existing' && Boolean(formData.copy_ticket_statuses_from_board_id));
  const ticketStatusValidationError = useMemo(() => (
    shouldManageTicketStatuses ? getManagedTicketStatusValidationError(formData.ticket_statuses) : null
  ), [formData.ticket_statuses, shouldManageTicketStatuses]);

  const trimmedBoardName = formData.board_name.trim();
  const isDuplicateBoardName = useMemo(() => {
    if (!trimmedBoardName) return false;
    const target = trimmedBoardName.toLowerCase();
    return boards.some((board) =>
      board.board_id !== editingBoard?.board_id &&
      (board.board_name || '').trim().toLowerCase() === target
    );
  }, [boards, editingBoard, trimmedBoardName]);

  // Surface a validation failure inside its accordion section: record the message,
  // make sure the section is expanded, and scroll it into view. Pass no message to
  // just expand + scroll to a section whose field already renders its own inline error.
  const failInSection = (sectionId: string, message?: string) => {
    setSectionErrors(message ? { [sectionId]: message } : {});
    setCollapsedSections((prev) => {
      if (!prev.has(sectionId)) return prev;
      const next = new Set(prev);
      next.delete(sectionId);
      return next;
    });
    if (typeof window !== 'undefined') {
      window.setTimeout(() => {
        const el = document.getElementById(`board-editor-section-${sectionId}`);
        if (el && typeof el.scrollIntoView === 'function') {
          el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }, 0);
    }
  };

  const persistNotificationSettings = (boardId: string, rulesToSave: EditableNotificationRule[] = notificationRules) =>
    saveBoardNotificationSettings(boardId, {
      rules: rulesToSave.map((rule) => {
        const validMaxReminders = isValidEscalationMaxReminders(rule.escalation_max_reminders)
          ? rule.escalation_max_reminders
          : ESCALATION_DEFAULT_MAX_REMINDERS;
        return {
          rule_id: rule.rule_id,
          notify_on_create: rule.notify_on_create,
          notify_on_unassigned_client_reply: rule.notify_on_unassigned_client_reply,
          notify_on_customer_reply: rule.notify_on_customer_reply,
          only_when_unassigned: rule.only_when_unassigned,
          exclude_automated_alerts: rule.exclude_automated_alerts,
          filter_priority_ids: rule.filter_priority_ids,
          filter_category_ids: rule.filter_category_ids,
          filter_ticket_origins: rule.filter_ticket_origins,
          deliver_email: rule.deliver_email,
          deliver_in_app: rule.deliver_in_app,
          unassigned_escalation_minutes: rule.escalation_enabled ? rule.unassigned_escalation_minutes : null,
          escalation_repeat_minutes: rule.escalation_enabled ? rule.escalation_repeat_minutes : null,
          escalation_max_reminders: rule.escalation_enabled
            ? (rule.escalation_max_reminders ?? ESCALATION_DEFAULT_MAX_REMINDERS)
            : validMaxReminders,
          status_ids: rule.status_ids,
          user_ids: rule.user_ids,
          team_ids: rule.team_ids,
          email_addresses: rule.email_addresses,
          chat_channels: rule.chat_channels,
          is_enabled: rule.is_enabled,
        };
      }),
      default_watcher_user_ids: defaultWatcherUserIds,
    });

  const handleSaveBoard = async () => {
    try {
      setDialogError(null);
      setSectionErrors({});

      if (!formData.board_name.trim()) {
        failInSection('general', t('ticketing.boards.messages.error.nameRequired'));
        return;
      }

      if (isDuplicateBoardName) {
        // The board-name field already renders an inline duplicate error; just reveal it.
        failInSection('general');
        return;
      }

      // For new boards, set category_type and priority_type based on ITIL compliance. An existing
      // board's kinds are changed only by the type switch (F119), so an ordinary save does not
      // carry them: an editor opened before another admin switched the type cannot switch it back.
      const categoryType = formData.is_itil_compliant ? 'itil' : 'custom';
      const priorityType = formData.is_itil_compliant ? 'itil' : 'custom';
      const isCreatingBoard = !editingBoard;
      const shouldPersistManagedStatuses = isCreatingBoard && shouldManageTicketStatuses;
      const normalizedTicketStatuses = normalizeManagedTicketStatuses(formData.ticket_statuses);
      const shouldRequireStatusCopySource =
        isCreatingBoard &&
        formData.status_seed_mode === 'copy_existing';

      if (shouldRequireStatusCopySource && !formData.copy_ticket_statuses_from_board_id) {
        failInSection('statuses', t('ticketing.boards.messages.error.selectBoardToCopy'));
        return;
      }

      if (shouldManageTicketStatuses && ticketStatusValidationError) {
        // The statuses section already renders an inline validation error; just reveal it.
        failInSection('statuses');
        return;
      }

      for (const rule of notificationRules) {
        const ruleError = validateEditableNotificationRule(rule, invalidNotificationEmails[rule.temp_id] ?? []);
        if (ruleError) {
          let message: string;
          switch (ruleError) {
            case 'notificationsEscalationThresholdInvalid':
              message = t(
                'ticketing.boards.editor.sections.notificationsEscalationThresholdInvalid',
                'Unassigned escalation threshold must be a whole number between 5 and 10080 minutes.'
              );
              break;
            case 'notificationsEscalationRepeatInvalid':
              message = t(
                'ticketing.boards.editor.sections.notificationsEscalationRepeatInvalid',
                'Escalation repeat interval must be blank or a whole number between 5 and 10080 minutes.'
              );
              break;
            case 'notificationsEscalationMaxRemindersInvalid':
              message = t(
                'ticketing.boards.editor.sections.notificationsEscalationMaxRemindersInvalid',
                'Escalation max reminders must be a whole number between 1 and 20.'
              );
              break;
            case 'notificationsTriggerRequired':
              message = t(
                'ticketing.boards.editor.sections.notificationsTriggerRequired',
                'Each notification rule needs at least one trigger: ticket creation, customer reply, a client reply on an unassigned ticket, a status, or unassigned escalation.'
              );
              break;
            case 'notificationsEmailInvalid':
              message = t(
                'ticketing.boards.editor.sections.notificationsEmailInvalid',
                'Fix or remove the invalid email addresses in the notification rules.'
              );
              break;
            case 'notificationsRecipientRequired':
              message = t(
                'ticketing.boards.editor.sections.notificationsRecipientRequired',
                'Each notification rule needs at least one user, team, email address, or chat channel to notify.'
              );
              break;
            case 'notificationsDeliveryPathRequired':
              message = t(
                'ticketing.boards.editor.sections.notificationsDeliveryPathRequired',
                'Each notification rule needs an active delivery channel for its recipients (enable Email or In-app & mobile push, or add a chat channel).'
              );
              break;
          }
          failInSection('notifications', message);
          return;
        }
      }

      if (editingBoard) {
        for (const rule of autoCloseRulesForm) {
          if (!rule.trigger_status_id || !rule.close_to_status_id) {
            failInSection('automation', t('ticketing.boards.closeRules.messages.autoCloseStatusRequired'));
            return;
          }
          if (!Number.isInteger(rule.inactivity_days) || rule.inactivity_days < 1) {
            failInSection('automation', t('ticketing.boards.closeRules.messages.autoCloseDaysInvalid'));
            return;
          }
          if (
            rule.warning_days_before !== null &&
            (!Number.isInteger(rule.warning_days_before) ||
              rule.warning_days_before < 1 ||
              rule.warning_days_before >= rule.inactivity_days)
          ) {
            failInSection('automation', t('ticketing.boards.closeRules.messages.autoCloseWarningInvalid'));
            return;
          }
          if (rule.suppress_internal_notifications && !rule.suppress_contact_notifications) {
            failInSection('automation', t('ticketing.boards.closeRules.messages.autoCloseSuppressionInvalid'));
            return;
          }
        }
      }

      if (editingBoard) {
        const updatedBoard = await updateBoard(editingBoard.board_id!, {
          board_name: formData.board_name,
          description: formData.description,
          display_order: formData.display_order,
          is_inactive: formData.is_inactive,
          is_default: formData.is_default,
          default_assigned_to: formData.default_assigned_to || null,
          default_assigned_team_id: formData.default_assigned_team_id || null,
          default_priority_id: formData.default_priority_id || null,
          manager_user_id: formData.manager_user_id || null,
          sla_policy_id: formData.sla_policy_id || null,
          inbound_reply_reopen_enabled: formData.inbound_reply_reopen_enabled,
          ...(emailConversationReopenAvailable && {
            inbound_reply_reopen_email_conversations_enabled: formData.inbound_reply_reopen_email_conversations_enabled,
          }),
          inbound_reply_reopen_cutoff_hours: Math.max(1, Number(formData.inbound_reply_reopen_cutoff_hours) || 168),
          inbound_reply_reopen_status_id: formData.inbound_reply_reopen_status_id || null,
          inbound_reply_ai_ack_suppression_enabled: formData.inbound_reply_ai_ack_suppression_enabled,
          enable_live_ticket_timer: formData.enable_live_ticket_timer,
          client_portal_visible: formData.client_portal_visible,
          use_client_default_contact_group: formData.use_client_default_contact_group,
          is_pinned: formData.is_pinned,
          ticket_statuses: normalizedTicketStatuses,
        });
        if (isReturnedActionError(updatedBoard)) {
          setDialogError(getErrorMessage(updatedBoard));
          return;
        }

        const closeRulesResult = await upsertBoardCloseRules(editingBoard.board_id!, closeRulesForm);
        if (isReturnedActionError(closeRulesResult)) {
          failInSection('automation', getErrorMessage(closeRulesResult));
          return;
        }

        for (const ruleId of removedAutoCloseRuleIds) {
          const deleteRuleResult = await deleteBoardAutoCloseRule(ruleId);
          if (isReturnedActionError(deleteRuleResult)) {
            failInSection('automation', getErrorMessage(deleteRuleResult));
            return;
          }
        }
        for (const rule of autoCloseRulesForm) {
          const payload = {
            trigger_status_id: rule.trigger_status_id,
            inactivity_days: rule.inactivity_days,
            warning_days_before: rule.warning_days_before,
            close_to_status_id: rule.close_to_status_id,
            is_enabled: rule.is_enabled,
            suppress_contact_notifications: rule.suppress_contact_notifications,
            suppress_internal_notifications: rule.suppress_internal_notifications,
          };
          if (rule.rule_id) {
            const updateRuleResult = await updateBoardAutoCloseRule(rule.rule_id, payload);
            if (isReturnedActionError(updateRuleResult)) {
              failInSection('automation', getErrorMessage(updateRuleResult));
              return;
            }
          } else {
            const createRuleResult = await createBoardAutoCloseRule(editingBoard.board_id!, payload);
            if (isReturnedActionError(createRuleResult)) {
              failInSection('automation', getErrorMessage(createRuleResult));
              return;
            }
          }
        }

        // Only when the notifications section changed: re-saving untouched settings would
        // re-validate stored users that may have been deactivated since, and fail every
        // unrelated board save.
        if (isSectionDirty('notifications')) {
          const notificationResult = await persistNotificationSettings(editingBoard.board_id!);
          if (isReturnedActionError(notificationResult)) {
            failInSection('notifications', getErrorMessage(notificationResult));
            return;
          }
        }

        toast.success(t('ticketing.boards.messages.success.updated'));

        // Stay in the editor after saving. Reflect the saved name in the header,
        // refresh the list/stats, then re-baseline the dirty state from what was
        // actually persisted so the unsaved indicators clear without navigating away.
        setEditingBoard((prev) => (prev ? { ...prev, board_name: formData.board_name, description: formData.description } : prev));
        await refreshBoardsAfterChange();
        setFormSnapshot(null);
        await reloadBoardEditorData(editingBoard);
        return;
      } else {
        const createdBoard = await createBoard({
          board_name: formData.board_name,
          description: formData.description,
          display_order: formData.display_order,
          is_inactive: formData.is_inactive,
          is_default: formData.is_default,
          category_type: categoryType,
          priority_type: priorityType,
          default_assigned_to: formData.default_assigned_to || null,
          default_assigned_team_id: formData.default_assigned_team_id || null,
          default_priority_id: formData.default_priority_id || null,
          manager_user_id: formData.manager_user_id || null,
          sla_policy_id: formData.sla_policy_id || null,
          inbound_reply_reopen_enabled: formData.inbound_reply_reopen_enabled,
          ...(emailConversationReopenAvailable && {
            inbound_reply_reopen_email_conversations_enabled: formData.inbound_reply_reopen_email_conversations_enabled,
          }),
          inbound_reply_reopen_cutoff_hours: Math.max(1, Number(formData.inbound_reply_reopen_cutoff_hours) || 168),
          // The copied/inline statuses are (re)created server-side with fresh ids, so any
          // status id chosen here would dangle to another board. Reopen falls back to the
          // default open status; the specific status can be set after the board exists.
          inbound_reply_reopen_status_id: null,
          inbound_reply_ai_ack_suppression_enabled: formData.inbound_reply_ai_ack_suppression_enabled,
          enable_live_ticket_timer: formData.enable_live_ticket_timer,
          client_portal_visible: formData.client_portal_visible,
          use_client_default_contact_group: formData.use_client_default_contact_group,
          // The pin toggle renders during creation too, so it has to be sent:
          // createBoard defaults is_pinned to true, which would silently ignore
          // an admin turning it off on the way in.
          is_pinned: formData.is_pinned,
          copy_ticket_statuses_from_board_id: formData.status_seed_mode === 'copy_existing'
            ? (formData.copy_ticket_statuses_from_board_id || null)
            : null,
          ticket_statuses: shouldPersistManagedStatuses ? normalizedTicketStatuses : undefined,
        });
        if (isReturnedActionError(createdBoard)) {
          setDialogError(getErrorMessage(createdBoard));
          return;
        }

        // The board exists now, so its notification settings can be saved.
        if (notificationRules.length > 0 || defaultWatcherUserIds.length > 0) {
          // The board is already created: on any failure keep editing it (so a retry updates
          // instead of creating a duplicate) and reload what is actually persisted, which also
          // drops copy/seed mode and the source-board status ids from the form and rules.
          const recoverIntoCreatedBoard = async (message: string) => {
            setEditingBoard(createdBoard);
            setFormData((prev) => ({
              ...prev,
              status_seed_mode: 'copy_existing' as TicketStatusSeedMode,
              copy_ticket_statuses_from_board_id: '',
            }));
            setFormSnapshot(null);
            await refreshBoardsAfterChange();
            await reloadBoardEditorData(createdBoard);
            failInSection('notifications', message);
          };

          try {
            // Rule status ids were picked from the editor's statuses (the source board's ids in
            // copy mode); createBoard recreated them with fresh ids, so remap to the new board.
            let rulesToSave = notificationRules;
            if (notificationRules.some((rule) => rule.status_ids.length > 0)) {
              const createdStatuses = await getBoardTicketStatuses(createdBoard.board_id!);
              if (isReturnedActionError(createdStatuses)) {
                await recoverIntoCreatedBoard(getErrorMessage(createdStatuses));
                return;
              }
              const remap = buildStatusIdRemap(normalizedTicketStatuses, createdStatuses);
              const unmatched = notificationRules.some((rule) =>
                rule.status_ids.some((id) => !remap.has(id))
              );
              if (unmatched) {
                // Never silently drop a status trigger: surface it so the rule can be re-added.
                await recoverIntoCreatedBoard(
                  t(
                    'ticketing.boards.editor.sections.notificationsStatusRemapFailed',
                    'The board was created, but a notification rule status could not be matched to the new board. Re-add the notification rules.'
                  )
                );
                return;
              }
              rulesToSave = notificationRules.map((rule) => ({
                ...rule,
                status_ids: rule.status_ids.map((id) => remap.get(id)!),
              }));
            }

            const notificationResult = await persistNotificationSettings(createdBoard.board_id!, rulesToSave);
            if (isReturnedActionError(notificationResult)) {
              await recoverIntoCreatedBoard(getErrorMessage(notificationResult));
              return;
            }
          } catch (postCreateError) {
            console.error('Error saving notification settings for new board:', postCreateError);
            await recoverIntoCreatedBoard(
              postCreateError instanceof Error ? postCreateError.message : t('ticketing.boards.messages.error.saveFailed')
            );
            return;
          }
        }
        toast.success(t('ticketing.boards.messages.success.created'));
      }

      setShowAddEditDialog(false);
      setEditingBoard(null);
      setFormData(createEmptyFormData());
      await refreshBoardsAfterChange();
    } catch (error) {
      console.error('Error saving board:', error);
      setDialogError(error instanceof Error ? error.message : t('ticketing.boards.messages.error.saveFailed'));
    }
  };

  const handleImport = async () => {
    try {
      // Get the reference boards data first
      const referenceBoards = availableReferenceBoards.filter(board =>
        selectedImportBoards.includes(board.id)
      );

      // Separate ITIL and non-ITIL boards
      const itilBoards = referenceBoards.filter(board =>
        importBoardItilSettings[board.id]
      );
      const regularBoards = referenceBoards.filter(board =>
        !importBoardItilSettings[board.id]
      );

      const allResults: any = { imported: [], skipped: [] };

      // Import regular boards using the existing process
      if (regularBoards.length > 0) {
        const regularBoardIds = regularBoards.map(c => c.id);
        let regularResult;

        if (importConflicts.length > 0) {
          const regularConflicts = Object.fromEntries(
            Object.entries(conflictResolutions).filter(([id]) => regularBoardIds.includes(id))
          );
          regularResult = await importReferenceData('boards', regularBoardIds, undefined, regularConflicts);
        } else {
          const conflicts = await checkImportConflicts('boards', regularBoardIds);
          if (conflicts.length > 0) {
            setImportConflicts(conflicts);
            return;
          }
          regularResult = await importReferenceData('boards', regularBoardIds);
        }

        if (isReturnedActionError(regularResult)) {
          throw new Error(getErrorMessage(regularResult));
        }

        if (regularResult?.imported) allResults.imported.push(...regularResult.imported);
        if (regularResult?.skipped) allResults.skipped.push(...regularResult.skipped);
      }

      // Create ITIL boards manually using the createBoard API
      for (const board of itilBoards) {
        try {
          const resolution = conflictResolutions[board.id];
          const boardName = resolution?.newName || board.board_name;
          const displayOrder = resolution?.newOrder || board.display_order;

          const createdBoard = await createBoard({
            board_name: boardName,
            description: board.description || '',
            display_order: displayOrder,
            is_inactive: board.is_inactive || false,
            category_type: 'itil',
            priority_type: 'itil',
            enable_live_ticket_timer: DEFAULT_BOARD_STOPWATCH_ENABLED,
          });
          if (isReturnedActionError(createdBoard)) {
            allResults.skipped.push({
              name: board.board_name,
              reason: getErrorMessage(createdBoard)
            });
            continue;
          }

          allResults.imported.push({
            board_name: boardName,
            reference_id: board.id
          });
        } catch (createError) {
          console.error(`Failed to create ITIL board ${board.board_name}:`, createError);
          allResults.skipped.push({
            name: board.board_name,
            reason: 'Failed to create as ITIL board'
          });
        }
      }

      toast.success(t('ticketing.boards.messages.success.imported'));
      setShowImportDialog(false);
      setSelectedImportBoards([]);
      setImportBoardItilSettings({});
      setImportConflicts([]);
      setConflictResolutions({});
      await refreshBoardsAfterChange();
    } catch (error) {
      handleError(error, t('ticketing.boards.messages.error.importFailed'));
    }
  };

  const openBoardTypeSwitch = async (board: IBoard) => {
    const kind: 'custom' | 'itil' =
      board.category_type === 'itil' && board.priority_type === 'itil' ? 'custom' : 'itil';
    setBoardTypeSwitch({ kind, summary: null, loading: true, error: null, switching: false });
    const result = await getBoardTypeSwitchSummary(board.board_id as string, kind);
    if (isActionMessageError(result) || isActionPermissionError(result)) {
      setBoardTypeSwitch({ kind, summary: null, loading: false, error: getErrorMessage(result), switching: false });
      return;
    }
    setBoardTypeSwitch({ kind, summary: result as BoardTypeSwitchSummary, loading: false, error: null, switching: false });
  };

  const confirmBoardTypeSwitch = async () => {
    if (!boardTypeSwitch?.summary) return;
    setBoardTypeSwitch({ ...boardTypeSwitch, switching: true });
    const result = await switchBoardType(boardTypeSwitch.summary.boardId, boardTypeSwitch.kind);
    if (isActionMessageError(result) || isActionPermissionError(result)) {
      setBoardTypeSwitch({ ...boardTypeSwitch, switching: false, error: getErrorMessage(result) });
      return;
    }
    setBoardTypeSwitch(null);
    const updated = result as IBoard;
    setFormData((previous) => ({
      ...previous,
      category_type: updated.category_type as PriorityType,
      priority_type: updated.priority_type as PriorityType,
      default_priority_id: updated.default_priority_id ?? '',
      is_itil_compliant: updated.category_type === 'itil' && updated.priority_type === 'itil',
    }));
    setEditingBoard(updated);
    await fetchBoards();
    // The switch is already stored, so the editor must hold the board as it now is: drop the
    // on-open baseline and take it again from the switched board, the way saving does. Otherwise
    // the kind and the default priority the switch wrote read as unsaved edits.
    setFormSnapshot(null);
    await reloadBoardEditorData(updated);
  };

  const closeEditor = () => {
    setShowAddEditDialog(false);
    setEditingBoard(null);
    setFormData(createEmptyFormData());
    setDialogError(null);
    setSectionErrors({});
    setIsLoadingBoardStatuses(false);
    setIsLoadingCloseRules(false);
    setNotificationRules([]);
    setInvalidNotificationEmails({});
    setDefaultWatcherUserIds([]);
    setBoardCategories([]);
    chatChannelProvidersRequestRef.current += 1;
    setChatChannelProviders([]);
    setIsLoadingChatChannelProviders(false);
    setCollapsedSections(collapsedExceptFirstSection());
    setFormSnapshot(null);
  };

  // Per-section serialization used to detect unsaved changes against the on-open baseline.
  const serializeSections = (): Record<string, string> => ({
    general: JSON.stringify({
      board_name: formData.board_name,
      description: formData.description,
      display_order: formData.display_order,
      is_inactive: formData.is_inactive,
      is_default: formData.is_default,
    }),
    assignment: JSON.stringify({
      default_assigned_to: formData.default_assigned_to,
      default_assigned_team_id: formData.default_assigned_team_id,
      sla_policy_id: formData.sla_policy_id,
      manager_user_id: formData.manager_user_id,
    }),
    statuses: JSON.stringify({
      default_priority_id: formData.default_priority_id,
      status_seed_mode: formData.status_seed_mode,
      copy_ticket_statuses_from_board_id: formData.copy_ticket_statuses_from_board_id,
      ticket_statuses: formData.ticket_statuses,
    }),
    notifications: JSON.stringify({ rules: notificationRules, watchers: defaultWatcherUserIds }),
    close: JSON.stringify(closeRulesForm),
    automation: JSON.stringify({ rules: autoCloseRulesForm, removed: removedAutoCloseRuleIds }),
    inbound: JSON.stringify({
      enabled: formData.inbound_reply_reopen_enabled,
      emailConversations: formData.inbound_reply_reopen_email_conversations_enabled,
      cutoff: formData.inbound_reply_reopen_cutoff_hours,
      status: formData.inbound_reply_reopen_status_id,
      suppress: formData.inbound_reply_ai_ack_suppression_enabled,
    }),
    display: JSON.stringify({
      enable_live_ticket_timer: formData.enable_live_ticket_timer,
      client_portal_visible: formData.client_portal_visible,
      use_client_default_contact_group: formData.use_client_default_contact_group,
      is_itil_compliant: formData.is_itil_compliant,
    }),
    appearance: JSON.stringify({
      is_pinned: formData.is_pinned,
    }),
  });

  // Capture the baseline once, after the editor opens and any async status load settles.
  useEffect(() => {
    if (!showAddEditDialog) {
      if (formSnapshot) setFormSnapshot(null);
      return;
    }
    if (isLoadingBoardStatuses || isLoadingCloseRules || formSnapshot) return;
    setFormSnapshot(serializeSections());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showAddEditDialog, isLoadingBoardStatuses, isLoadingCloseRules, formSnapshot]);

  const currentSections = serializeSections();
  const isSectionDirty = (id: string) => !!formSnapshot && formSnapshot[id] !== currentSections[id];
  const dirtyCount = formSnapshot
    ? Object.keys(currentSections).filter((id) => formSnapshot[id] !== currentSections[id]).length
    : 0;
  const anyDirty = dirtyCount > 0;
  const toggleSection = (id: string) =>
    setCollapsedSections((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });

  const saveDisabled =
    isLoadingBoardStatuses ||
    isLoadingCloseRules ||
    !formSnapshot ||
    !trimmedBoardName ||
    isDuplicateBoardName ||
    (shouldManageTicketStatuses && Boolean(ticketStatusValidationError)) ||
    (!editingBoard &&
      formData.status_seed_mode === 'copy_existing' &&
      !formData.copy_ticket_statuses_from_board_id);

  // Columns for the boards DataTable. Derived per-board values (stats, assignee,
  // SLA) are resolved inside each render from the component-scope lookups. Only
  // the Name column is sortable; the composite/derived columns opt out so the
  // list keeps its fetched (display_order) ordering. Each non-scalar column uses
  // an array dataIndex purely to get a unique column id.
  const boardColumns: ColumnDefinition<IBoard>[] = [
    {
      title: t('ticketing.boards.table.name'),
      dataIndex: 'board_name',
      kind: 'name',
      render: (_value: string, board: IBoard) => {
        const isItil = board.category_type === 'itil' && board.priority_type === 'itil';
        return (
          <div id={`board-row-${board.board_id}`} className="flex items-start gap-toolbar">
            <span className="mt-title flex h-control w-control items-center justify-center rounded-md bg-gray-100 text-gray-500">
              <Inbox className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-toolbar">
                <span className="font-medium text-gray-900">{board.board_name}</span>
                {board.is_default && <Star className="h-3.5 w-3.5 fill-amber-400 text-amber-400" />}
                {isItil && <ListPill tone="violet">ITIL</ListPill>}
                {board.is_inactive && <ListPill tone="gray">{t('ticketing.boards.statusLabels.inactive')}</ListPill>}
                {board.client_portal_visible === false && <ListPill tone="gray"><EyeOff className="h-3 w-3" />{t('ticketing.boards.statusLabels.hiddenFromPortal')}</ListPill>}
              </div>
              {board.description && <p className="truncate text-xs text-gray-500">{board.description}</p>}
            </div>
          </div>
        );
      },
    },
    {
      title: t('ticketing.boards.table.defaultAgent'),
      dataIndex: 'default_assigned_to',
      kind: 'person',
      keep: 1,
      sortable: false,
      render: (_value: string, board: IBoard) => {
        const team = board.default_assigned_team_id ? teams.find((tm) => tm.team_id === board.default_assigned_team_id) : null;
        const agent = board.default_assigned_to ? users.find((u) => u.user_id === board.default_assigned_to) : null;
        const assigneeName = team ? team.team_name : agent ? `${agent.first_name} ${agent.last_name}` : null;
        if (!assigneeName) return <span className="text-xs text-gray-400">—</span>;
        return (
          <div className="flex items-center gap-toolbar">
            {team ? (
              <TeamAvatar
                teamId={team.team_id}
                teamName={team.team_name}
                avatarUrl={listTeamAvatarUrls[team.team_id] ?? null}
                size="xs"
              />
            ) : agent ? (
              <UserAvatar
                userId={agent.user_id}
                userName={assigneeName}
                avatarUrl={listUserAvatarUrls[agent.user_id] ?? null}
                size="xs"
              />
            ) : null}
            <span className="text-gray-700">{assigneeName}</span>
          </div>
        );
      },
    },
    {
      title: t('ticketing.boards.fields.slaPolicy.label', 'SLA policy'),
      dataIndex: 'sla_policy_id',
      kind: 'status',
      keep: 3,
      sortable: false,
      render: (_value: string, board: IBoard) => {
        const sla = board.sla_policy_id ? slaPolicies.find((s) => s.sla_policy_id === board.sla_policy_id) : null;
        return sla ? <ListPill tone="green">{sla.policy_name}</ListPill> : <span className="text-xs text-gray-400">—</span>;
      },
    },
    {
      title: t('ticketing.boards.table.statuses', 'Statuses'),
      dataIndex: ['board_id', 'statusCount'],
      kind: 'number',
      keep: 4,
      sortable: false,
      render: (_value: unknown, board: IBoard) => {
        const stats = boardStats[board.board_id || ''];
        return (
          <span className="inline-flex items-center gap-toolbar text-gray-700">
            <ListChecks className="h-3.5 w-3.5 text-gray-400" />{stats?.statusCount ?? 0}
          </span>
        );
      },
    },
    {
      title: t('ticketing.boards.table.ticketLoad', 'Ticket load'),
      dataIndex: ['board_id', 'ticketLoad'],
      kind: 'status',
      keep: 2,
      sortable: false,
      render: (_value: unknown, board: IBoard) => {
        const stats = boardStats[board.board_id || ''];
        return <BoardLoadBar open={stats?.openTicketCount ?? 0} total={stats?.ticketCount ?? 0} />;
      },
    },
    {
      title: t('ticketing.boards.editor.sections.automation', 'Automation'),
      dataIndex: ['board_id', 'automation'],
      kind: 'status',
      keep: 5,
      sortable: false,
      render: (_value: unknown, board: IBoard) => {
        const stats = boardStats[board.board_id || ''];
        const hasAutomation = stats?.closeRulesEnabled || (stats?.autoCloseRuleCount ?? 0) > 0 || board.inbound_reply_reopen_enabled;
        if (!hasAutomation) return <span className="text-xs text-gray-400">—</span>;
        return (
          <div className="flex flex-wrap gap-toolbar">
            {stats?.closeRulesEnabled && <ListPill tone="blue"><ListChecks className="h-3 w-3" />{t('ticketing.boards.editor.sections.close', 'Close rules')}</ListPill>}
            {(stats?.autoCloseRuleCount ?? 0) > 0 && <ListPill tone="violet"><Zap className="h-3 w-3" />{stats?.autoCloseRuleCount}</ListPill>}
            {board.inbound_reply_reopen_enabled && <ListPill tone="amber"><Mail className="h-3 w-3" />{t('ticketing.boards.editor.reopenBadge', 'reopen')}</ListPill>}
          </div>
        );
      },
    },
    {
      title: '',
      dataIndex: 'actions',
      kind: 'actions',
      sortable: false,
      render: (_value: unknown, board: IBoard) => {
        const canDelete = boardPermissions.delete && !board.is_default;
        if (!boardPermissions.update && !canDelete) return null;
        return (
        <div className="text-right">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button id={`board-actions-menu-${board.board_id}`} variant="ghost" size="icon-xs">
                <MoreVertical className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {boardPermissions.update && (
                <DropdownMenuItem onClick={() => startEditing(board)}>
                  {t('ticketing.boards.actions.edit')}
                </DropdownMenuItem>
              )}
              {canDelete && (
                <DropdownMenuItem
                  onClick={() => setDeleteDialog({ isOpen: true, boardId: board.board_id || '', boardName: board.board_name || '' })}
                  className="text-destructive"
                >
                  {t('ticketing.boards.actions.delete')}
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        );
      }
    },
  ];

  return (
    <>
      {!showAddEditDialog && (
      <SettingsSection
        wide
        title={t('ticketing.boards.title')}
        description={t('ticketing.boards.alert')}
      >
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <SettingsList>
          <ListFilterToolbar
            controller={list}
            end={(
              <>
                <ListPill tone="indigo">{boards.filter((b) => !b.is_inactive).length} {t('ticketing.boards.statusLabels.active')}</ListPill>
                <ListPill tone="gray">{boards.filter((b) => b.is_inactive).length} {t('ticketing.boards.statusLabels.inactive')}</ListPill>
              </>
            )}
          />

          {/* Rich board table — shared DataTable (consistent with the other settings tabs). */}
          <DataTable
            id="boards-settings-table"
            columns={boardColumns}
            pagination={true}
            {...list.table}
            cellsLoading={!boardStatsLoaded || !boardNamesLoaded}
            onRowClick={boardPermissions.update ? (board) => startEditing(board) : undefined}
            rowClassName={(board) => (board.is_inactive ? 'opacity-60' : '')}
          />
        </SettingsList>
        {list.rows.length === 0 && (
          <p className="text-center text-sm text-gray-400">
            {t('ticketing.boards.empty', 'No boards found.')}
          </p>
        )}
        {boardPermissions.create && (
        <SettingsRow>
          <CreateButton
            id="add-board-button"
            onClick={() => {
              setEditingBoard(null);
              setDialogError(null);
              setFormData(() => {
                const nextFormData = createEmptyFormData();
                if (boards.length === 0) {
                  return {
                    ...nextFormData,
                    status_seed_mode: 'create_inline' as TicketStatusSeedMode,
                    ticket_statuses: [createManagedTicketStatus(0)],
                  };
                }
                return nextFormData;
              });
              setCollapsedSections(collapsedForCreate());
              setNotificationRules([]);
              setInvalidNotificationEmails({});
              setDefaultWatcherUserIds([]);
              setBoardCategories([]);
              setChatChannelProviders([]);
              setShowAddEditDialog(true);
              setIsLoadingBoardStatuses(false);
              setIsLoadingCloseRules(false);
              void loadChatChannelProviders();
            }}
            label={t('ticketing.boards.actions.addBoard')}
          />
          <Button
            id="import-boards-button"
            variant="outline"
            onClick={async () => {
              try {
                const available = await getAvailableReferenceData('boards');
                setAvailableReferenceBoards(available || []);
                setSelectedImportBoards([]);
                setShowImportDialog(true);
              } catch (importError) {
                handleError(importError, t('ticketing.boards.messages.error.fetchAvailableFailed'));
              }
            }}
          >
            {t('ticketing.boards.actions.importStandard')}
          </Button>
        </SettingsRow>
        )}
      </SettingsSection>
      )}

      <DeleteEntityDialog
        id="delete-board-dialog"
        isOpen={deleteDialog.isOpen && !deleteDialog.confirmForce && !deleteDialog.confirmCleanupItil}
        onClose={() => setDeleteDialog({ isOpen: false, boardId: '', boardName: '' })}
        onConfirmDelete={() => handleDeleteBoard(false, false)}
        entityName={deleteDialog.boardName || 'board'}
        validationResult={deleteValidation}
        isValidating={false}
        isDeleting={false}
      />

      <ConfirmationDialog
        id="board-change-type-dialog"
        isOpen={!!boardTypeSwitch}
        onClose={() => setBoardTypeSwitch(null)}
        onConfirm={confirmBoardTypeSwitch}
        isConfirming={boardTypeSwitch?.switching === true}
        title={t('ticketing.boards.dialog.changeBoardTypeTitle')}
        confirmLabel={t('ticketing.boards.dialog.changeBoardTypeConfirm')}
        message={
          boardTypeSwitch?.loading
            ? t('ticketing.boards.dialog.changeBoardTypeLoading')
            : boardTypeSwitch?.error
              ? boardTypeSwitch.error
              : boardTypeSwitch?.summary
                ? (
                  <div className="space-y-head" id="board-change-type-summary">
                    <p>
                      {t(
                        boardTypeSwitch.kind === 'itil'
                          ? 'ticketing.boards.dialog.changeBoardTypeToItil'
                          : 'ticketing.boards.dialog.changeBoardTypeToCustom',
                        { board: boardTypeSwitch.summary.boardName }
                      )}
                    </p>
                    <p>{t('ticketing.boards.dialog.changeBoardTypeKeeps')}</p>
                    <ul className="list-disc pl-indent">
                      <li>{t('ticketing.boards.dialog.changeBoardTypeTickets', { count: boardTypeSwitch.summary.openTickets })}</li>
                      <li>{t('ticketing.boards.dialog.changeBoardTypeInboundDefaults', { count: boardTypeSwitch.summary.inboundDefaults })}</li>
                      <li>{t('ticketing.boards.dialog.changeBoardTypeTemplates', { count: boardTypeSwitch.summary.templates })}</li>
                      <li>{t('ticketing.boards.dialog.changeBoardTypeSchedules', { count: boardTypeSwitch.summary.schedules })}</li>
                    </ul>
                    <p id="board-change-type-sla">
                      {boardTypeSwitch.summary.sla.state === 'none'
                        ? t('ticketing.boards.dialog.changeBoardTypeSlaNone')
                        : boardTypeSwitch.summary.sla.state === 'no-targets'
                          ? t('ticketing.boards.dialog.changeBoardTypeSlaNoTargets', {
                              policy: boardTypeSwitch.summary.sla.policyName ?? '',
                            })
                          : t('ticketing.boards.dialog.changeBoardTypeSlaOk', {
                              policy: boardTypeSwitch.summary.sla.policyName ?? '',
                            })}
                    </p>
                  </div>
                )
                : ''
        }
      />

      <ConfirmationDialog
        isOpen={deleteDialog.isOpen && !!(deleteDialog.confirmForce || deleteDialog.confirmCleanupItil)}
        onClose={() => setDeleteDialog({ isOpen: false, boardId: '', boardName: '' })}
        onConfirm={() => {
          if (deleteDialog.confirmCleanupItil) {
            // User confirmed ITIL cleanup
            handleDeleteBoard(deleteDialog.confirmForce || false, true);
          } else {
            handleDeleteBoard(deleteDialog.confirmForce || false, false);
          }
        }}
        title={
          deleteDialog.confirmCleanupItil
            ? t('ticketing.boards.dialog.cleanupItilTitle')
            : t('ticketing.boards.dialog.deleteBoardTitle')
        }
        message={
          deleteDialog.confirmCleanupItil
            ? `${deleteDialog.message}\n\n${t('ticketing.boards.dialog.cleanupItilMessage')}`
            : deleteRemovalItems.length > 0
              ? (
                <div className="space-y-head">
                  <p>{t('ticketing.boards.dialog.removesIntro')}</p>
                  <ul className="list-disc pl-indent">
                    {deleteRemovalItems.map((item) => (
                      <li key={item.key}>{item.text}</li>
                    ))}
                  </ul>
                  <p>{t('ticketing.boards.dialog.deleteBoardMessage')}</p>
                </div>
              )
              : `${deleteDialog.message} ${t('ticketing.boards.dialog.deleteBoardMessage')}`
        }
        confirmLabel={
          deleteDialog.confirmCleanupItil
            ? t('ticketing.boards.dialog.deleteAndCleanup')
            : t('ticketing.boards.dialog.deleteAll')
        }
        thirdButtonLabel={deleteDialog.confirmCleanupItil && !deleteDialog.blockingError ? t('ticketing.boards.dialog.deleteOnly') : undefined}
        onCancel={deleteDialog.confirmCleanupItil && !deleteDialog.blockingError ? () => {
          // Skip ITIL cleanup but still delete the board
          handleDeleteBoard(deleteDialog.confirmForce || false, false);
        } : undefined}
      />

      {/* Dedicated board editor (in-view; replaces the boards list while open) */}
      {showAddEditDialog && (
      <div>
        <div className="mb-page-head flex items-center gap-toolbar">
          <BackNav id="board-editor-back" onBack={closeEditor} backTo="boards" />
          <h3 className="text-lg font-semibold text-gray-800">
            {editingBoard ? editingBoard.board_name : t('ticketing.boards.dialog.addBoard')}
          </h3>
          {dirtyCount > 0 && (
            <Badge className="border-amber-200 bg-amber-50 text-amber-700">
              {dirtyCount} {t('ticketing.boards.editor.unsaved', 'Unsaved')}
            </Badge>
          )}
        </div>

        {dialogError && (
          <Alert variant="destructive" className="mb-block">
            <AlertDescription>{dialogError}</AlertDescription>
          </Alert>
        )}
        {anyDirty && (
          <Alert variant="warning" className="mb-block">
            <AlertDescription>
              {t('ticketing.boards.editor.unsavedBanner', 'You have unsaved changes. Click "Save changes" to apply them.')}
            </AlertDescription>
          </Alert>
        )}

        <div className="space-y-block pb-empty">
          <EditorAccordionSection
            id="general"
            error={sectionErrors['general']}
            title={t('ticketing.boards.editor.sections.general', 'General')}
            description={t('ticketing.boards.editor.sections.generalHelp', 'Name, description, visibility and default')}
            icon={<Settings2 className="h-4 w-4" />}
            open={!collapsedSections.has('general')}
            dirty={isSectionDirty('general')}
            onToggle={() => toggleSection('general')}
            onSave={handleSaveBoard}
            saveLabel={t('common:actions.saveChanges')}
            unsavedLabel={t('ticketing.boards.editor.unsaved', 'Unsaved')}
            saveDisabled={saveDisabled}
          >
          <div className="space-y-field">
            <div>
              <Label htmlFor="board_name" required>{t('ticketing.boards.fields.boardName.label')}</Label>
              <Input
                id="board_name"
                value={formData.board_name}
                onChange={(e) => setFormData({ ...formData, board_name: e.target.value })}
                placeholder={t('ticketing.boards.fields.boardName.placeholder')}
              />
              {isDuplicateBoardName && (
                <p className="text-sm text-red-600 mt-help" data-testid="board-name-duplicate-error">
                  {t('ticketing.boards.messages.error.nameAlreadyExists')}
                </p>
              )}
            </div>
            <div>
              <Label htmlFor="description">{t('ticketing.boards.fields.description.label')}</Label>
              <Input
                id="description"
                value={formData.description}
                onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                placeholder={t('ticketing.boards.fields.description.placeholder')}
              />
            </div>
            <div>
              <Label htmlFor="display_order">{t('ticketing.boards.fields.displayOrder.label')}</Label>
              <NumericInput
                id="display_order"
                maxDecimals={0}
                value={formData.display_order}
                onChange={(value) => setFormData({ ...formData, display_order: value ?? 0 })}
              />
              <p className="text-xs text-muted-foreground mt-help">
                {t('ticketing.boards.fields.displayOrder.help')}
              </p>
            </div>
            <div className="flex items-center justify-between">
              <Label htmlFor="is_inactive">{t('ticketing.boards.fields.inactive')}</Label>
              <Switch
                id="is_inactive"
                checked={formData.is_inactive}
                onCheckedChange={(checked) => setFormData({ ...formData, is_inactive: checked })}
              />
            </div>
            <div className="flex items-center justify-between gap-block rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] p-inset">
              <div>
                <Label htmlFor="is_default">{t('ticketing.boards.fields.defaultBoard.label', 'Default board for client portal tickets')}</Label>
                <p className="text-xs text-muted-foreground mt-fact">
                  {t('ticketing.boards.fields.defaultBoard.help', 'New tickets submitted from the client portal land on this board. Only one board can be the default.')}
                </p>
              </div>
              <Switch
                id="is_default"
                checked={formData.is_default}
                onCheckedChange={(checked) => setFormData({ ...formData, is_default: checked })}
              />
            </div>
          </div>
          </EditorAccordionSection>

          {/* Appearance & defaults. Deliberately contains NO filter controls:
              the board's view is arranged on the real ticket list and saved from
              View, so duplicating the list's filter surface in a settings form
              would create a second place for the same concept to drift. The
              weight of this feature belongs in the shared resolver, not here. */}
          <EditorAccordionSection
            id="appearance"
            error={sectionErrors['appearance']}
            title={t('ticketing.boards.editor.sections.appearance', 'Appearance & defaults')}
            description={t('ticketing.boards.editor.sections.appearanceHelp', 'Tab pinning and the board\'s default list view')}
            icon={<LayoutGrid className="h-4 w-4" />}
            open={!collapsedSections.has('appearance')}
            dirty={isSectionDirty('appearance')}
            onToggle={() => toggleSection('appearance')}
            onSave={handleSaveBoard}
            saveLabel={t('common:actions.saveChanges')}
            unsavedLabel={t('ticketing.boards.editor.unsaved', 'Unsaved')}
            saveDisabled={saveDisabled}
          >
          <div className="space-y-field">
            <div className="flex items-center justify-between gap-block rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] p-inset">
              <div>
                <Label htmlFor="is_pinned">
                  {t('ticketing.boards.appearance.pinLabel', 'Pin to the tickets screen')}
                </Label>
                <p className="text-xs text-muted-foreground mt-fact">
                  {t(
                    'ticketing.boards.appearance.pinHelp',
                    'Pinned boards get a permanent tab on the tickets screen. Unpinned boards stay reachable from All tickets and the board filter.'
                  )}
                </p>
              </div>
              <Switch
                id="is_pinned"
                checked={formData.is_pinned}
                onCheckedChange={(checked) => setFormData({ ...formData, is_pinned: checked })}
              />
            </div>

            {editingBoard && (
              <>
                <div>
                  <Label>{t('ticketing.boards.appearance.preview', 'Preview')}</Label>
                  <div className="mt-fact overflow-hidden rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))]">
                    {/* Reuses BoardHeader at reduced scale rather than
                        re-implementing the layout, so the preview cannot drift
                        from the real header. The rows are placeholder bars, not
                        live tickets: this is a shape preview, and fetching a
                        board's tickets inside a settings accordion is not worth
                        the round trip. */}
                    <BoardHeader
                      id="board-appearance-preview"
                      compact
                      board={{ ...editingBoard, board_name: formData.board_name, description: formData.description }}
                      stats={boardStats[editingBoard.board_id!] ?? null}
                      identity={{
                        boardId: editingBoard.board_id!,
                        managerUserId: formData.manager_user_id || null,
                        managerName: users.find((u) => u.user_id === formData.manager_user_id)
                          ? `${users.find((u) => u.user_id === formData.manager_user_id)!.first_name ?? ''} ${users.find((u) => u.user_id === formData.manager_user_id)!.last_name ?? ''}`.trim()
                          : null,
                        slaPolicyId: formData.sla_policy_id || null,
                        slaPolicyName:
                          slaPolicies.find((policy) => policy.sla_policy_id === formData.sla_policy_id)?.policy_name ?? null,
                      }}
                      t={tTickets as (key: string, fallback: string) => string}
                    />
                    <div className="space-y-fact px-inset-x py-list-row">
                      {[0, 1, 2].map((row) => (
                        <div key={row} className="flex items-center gap-toolbar">
                          <div className="h-2 flex-1 rounded bg-[rgb(var(--color-border-100))]" />
                          <div className="h-2 w-12 rounded bg-[rgb(var(--color-border-100))]" />
                          <div className="h-2 w-12 rounded bg-[rgb(var(--color-border-100))]" />
                        </div>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="rounded-md border border-[rgb(var(--color-border-200))] p-inset">
                  <Label>{t('ticketing.boards.appearance.savedView', 'Saved view')}</Label>
                  <p className="mt-fact text-xs text-muted-foreground">
                    {describeBoardSavedView(
                      editingBoard.list_view_settings ?? null,
                      t as TranslateWithOptions,
                      tTickets as TranslateWithOptions
                    )}
                  </p>
                  <p className="mt-head text-xs text-muted-foreground">
                    {t(
                      'ticketing.boards.appearance.arrangeNote',
                      "Arrange this board's view on the board itself, then open the view button there and choose \"Save as this board's default\"."
                    )}
                  </p>
                  <div className="mt-block flex flex-wrap gap-toolbar">
                    {/* A real link, not a router.push: this jumps to a different
                        area of the app, and a link is what lets it be opened in
                        a new tab, middle-clicked, or copied. */}
                    <Button id="board-appearance-open" variant="outline" size="sm" asChild>
                      <a href={`/msp/tickets?boardId=${editingBoard.board_id}`}>
                        {t('ticketing.boards.appearance.openBoard', 'Open this board')}
                      </a>
                    </Button>
                    <Button
                      id="board-appearance-reset"
                      variant="outline"
                      size="sm"
                      disabled={!editingBoard.list_view_settings}
                      onClick={async () => {
                        const result = await clearBoardDefaultView(editingBoard.board_id!);
                        if (isReturnedActionError(result)) {
                          failInSection('appearance', getErrorMessage(result));
                          return;
                        }
                        setEditingBoard({ ...editingBoard, list_view_settings: null });
                        await fetchBoards();
                      }}
                    >
                      {t('ticketing.boards.appearance.resetToTenant', 'Reset this board to the default for everyone')}
                    </Button>
                  </div>
                </div>
              </>
            )}
          </div>
          </EditorAccordionSection>

          <EditorAccordionSection
            id="assignment"
            error={sectionErrors['assignment']}
            title={t('ticketing.boards.editor.sections.assignment', 'Assignment & SLA')}
            description={t('ticketing.boards.editor.sections.assignmentHelp', 'Default routing, SLA and board manager')}
            icon={<Users className="h-4 w-4" />}
            open={!collapsedSections.has('assignment')}
            dirty={isSectionDirty('assignment')}
            onToggle={() => toggleSection('assignment')}
            onSave={handleSaveBoard}
            saveLabel={t('common:actions.saveChanges')}
            unsavedLabel={t('ticketing.boards.editor.unsaved', 'Unsaved')}
            saveDisabled={saveDisabled}
          >
          <div className="space-y-field">
            <div>
              <Label htmlFor="default-assigned-agent-picker">{t('ticketing.boards.fields.defaultAssignedAgent.label')}</Label>
              <UserAndTeamPicker
                id="default-assigned-agent-picker"
                value={formData.default_assigned_to}
                onValueChange={(value) => setFormData({ ...formData, default_assigned_to: value, default_assigned_team_id: '' })}
                onTeamSelect={(teamId) => {
                  const team = teams.find(t => t.team_id === teamId);
                  setFormData({
                    ...formData,
                    default_assigned_team_id: teamId,
                    default_assigned_to: team?.manager_id || ''
                  });
                }}
                users={users}
                teams={teams}
                getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
                getTeamAvatarUrlsBatch={getTeamAvatarUrlsBatchAction}
                placeholder={t('ticketing.boards.fields.defaultAssignedAgent.placeholder')}
                buttonWidth="full"
                labelStyle="none"
              />
              <p className="text-xs text-muted-foreground mt-help">
                {t('ticketing.boards.fields.defaultAssignedAgent.help')}
              </p>
            </div>
            {!isAlgaDesk && (
              <div>
                <Label htmlFor="sla-policy-picker">{t('ticketing.boards.fields.slaPolicy.label')}</Label>
                <CustomSelect
                  id="sla-policy-picker"
                  value={formData.sla_policy_id}
                  onValueChange={(value) => setFormData({ ...formData, sla_policy_id: value })}
                  options={[
                    { value: '', label: t('ticketing.boards.fields.slaPolicy.none') },
                    ...slaPolicies.map((policy): SelectOption => ({
                      value: policy.sla_policy_id,
                      label: policy.is_default
                        ? t('ticketing.boards.fields.slaPolicy.defaultOption', { name: policy.policy_name })
                        : policy.policy_name
                    }))
                  ]}
                  placeholder={t('ticketing.boards.fields.slaPolicy.placeholder')}
                />
                <p className="text-xs text-muted-foreground mt-help">
                  {t('ticketing.boards.fields.slaPolicy.help')}
                </p>
              </div>
            )}
            <div>
              <Label htmlFor="board-manager-picker">{t('ticketing.boards.fields.boardManager.label')}</Label>
              <UserPicker
                id="board-manager-picker"
                value={formData.manager_user_id}
                onValueChange={(value) => setFormData({ ...formData, manager_user_id: value })}
                users={users}
                userTypeFilter="internal"
                getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
                placeholder={t('ticketing.boards.fields.boardManager.placeholder')}
                buttonWidth="full"
                labelStyle="none"
              />
              <p className="text-xs text-muted-foreground mt-help">
                {t('ticketing.boards.fields.boardManager.help')}
              </p>
            </div>
          </div>
          </EditorAccordionSection>

          <EditorAccordionSection
            id="notifications"
            error={sectionErrors['notifications']}
            title={t('ticketing.boards.editor.sections.notifications', 'Notifications')}
            description={t('ticketing.boards.editor.sections.notificationsHelp', 'Notify technicians about new tickets, status changes and client replies on unassigned tickets, and set default watchers')}
            icon={<Bell className="h-4 w-4" />}
            open={!collapsedSections.has('notifications')}
            dirty={isSectionDirty('notifications')}
            onToggle={() => toggleSection('notifications')}
            onSave={handleSaveBoard}
            saveLabel={t('common:actions.saveChanges')}
            unsavedLabel={t('ticketing.boards.editor.unsaved', 'Unsaved')}
            saveDisabled={saveDisabled}
          >
          <div className="space-y-field">
            <div className="flex items-center justify-between">
              <div>
                <Label>{t('ticketing.boards.editor.sections.notificationsRulesLabel', 'Notification rules')}</Label>
                <p className="text-xs text-muted-foreground mt-fact">
                  {t('ticketing.boards.editor.sections.notificationsRulesHelp', 'Recipients get one notification per event. They are not added as watchers.')}
                </p>
              </div>
              <CreateButton
                id="add-board-notification-rule-button"
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  setNotificationRules((prev) => [...prev, createEmptyNotificationRule(prev.length)])
                }
                label={t('ticketing.boards.editor.sections.notificationsAddRule', 'Add rule')}
              />
            </div>

            {notificationRules.map((rule, index) => {
              const boardStatuses = formData.ticket_statuses.filter(
                (status): status is ManagedTicketStatus & { status_id: string } => Boolean(status.status_id)
              );
              const updateRule = (updates: Partial<EditableNotificationRule>) =>
                setNotificationRules((prev) =>
                  prev.map((r) => (r.temp_id === rule.temp_id ? { ...r, ...updates } : r))
                );
              return (
                <BoardNotificationRuleCard
                  key={rule.temp_id}
                  rule={rule}
                  index={index}
                  hasSavedBoard={Boolean(editingBoard?.board_id)}
                  boardStatuses={boardStatuses}
                  boardPriorities={boardPriorityOptions}
                  allPriorities={priorities}
                  boardCategories={boardCategories}
                  users={users}
                  teams={teams}
                  chatChannelProviders={chatChannelProviders}
                  isLoadingChatChannelProviders={isLoadingChatChannelProviders}
                  invalidEmails={invalidNotificationEmails[rule.temp_id] ?? []}
                  getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
                  getTeamAvatarUrlsBatch={getTeamAvatarUrlsBatchAction}
                  onUpdate={updateRule}
                  onRemove={() => {
                    setNotificationRules((prev) => prev.filter((r) => r.temp_id !== rule.temp_id));
                    setInvalidNotificationEmails((prev) => {
                      if (!(rule.temp_id in prev)) return prev;
                      const next = { ...prev };
                      delete next[rule.temp_id];
                      return next;
                    });
                  }}
                  onInvalidEmailsChange={(entries) =>
                    setInvalidNotificationEmails((prev) => ({ ...prev, [rule.temp_id]: entries }))
                  }
                />
              );
            })}

            <div>
              <Label htmlFor="board-default-watchers-picker">
                {t('ticketing.boards.editor.sections.notificationsDefaultWatchers', 'Default watchers')}
              </Label>
              <MultiUserPicker
                id="board-default-watchers-picker"
                values={defaultWatcherUserIds}
                onValuesChange={setDefaultWatcherUserIds}
                users={users}
                getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
                placeholder={t('ticketing.boards.editor.sections.notificationsDefaultWatchersPlaceholder', 'Select users...')}
              />
              <p className="text-xs text-muted-foreground mt-help">
                {t('ticketing.boards.editor.sections.notificationsDefaultWatchersHelp', 'Added to the watch list of every new ticket on this board, and notified of every later update.')}
              </p>
            </div>
          </div>
          </EditorAccordionSection>

          <EditorAccordionSection
            id="inbound"
            error={sectionErrors['inbound']}
            title={t('ticketing.boards.editor.sections.inbound', 'Email & inbound replies')}
            description={t('ticketing.boards.editor.sections.inboundHelp', 'Reopen tickets when clients reply by email')}
            icon={<Mail className="h-4 w-4" />}
            open={!collapsedSections.has('inbound')}
            dirty={isSectionDirty('inbound')}
            onToggle={() => toggleSection('inbound')}
            onSave={handleSaveBoard}
            saveLabel={t('common:actions.saveChanges')}
            unsavedLabel={t('ticketing.boards.editor.unsaved', 'Unsaved')}
            saveDisabled={saveDisabled}
          >
            <div className="space-y-field">
              <div className="flex items-center justify-between">
                <div>
                  <Label htmlFor="inbound_reply_reopen_enabled">{t('ticketing.boards.fields.inboundReplyReopen.enabledLabel')}</Label>
                  <p className="text-xs text-muted-foreground mt-fact">
                    {t('ticketing.boards.fields.inboundReplyReopen.enabledHelp')}
                  </p>
                </div>
                <Switch
                  id="inbound_reply_reopen_enabled"
                  checked={formData.inbound_reply_reopen_enabled}
                  onCheckedChange={(checked) =>
                    setFormData({ ...formData, inbound_reply_reopen_enabled: checked })
                  }
                />
              </div>

              {emailConversationReopenAvailable && (
                <EmailConversationReopenSetting
                  checked={formData.inbound_reply_reopen_email_conversations_enabled}
                  disabled={!formData.inbound_reply_reopen_enabled}
                  onCheckedChange={(checked) => setFormData((previous) => ({
                    ...previous,
                    inbound_reply_reopen_email_conversations_enabled: checked,
                  }))}
                />
              )}

              <div>
                <Label htmlFor="inbound_reply_reopen_cutoff_hours">{t('ticketing.boards.fields.inboundReplyReopen.cutoffHoursLabel')}</Label>
                <NumericInput
                  id="inbound_reply_reopen_cutoff_hours"
                  maxDecimals={0}
                  min={1}
                  value={formData.inbound_reply_reopen_cutoff_hours}
                  onChange={(value) => setFormData({ ...formData, inbound_reply_reopen_cutoff_hours: value ?? 168 })}
                  disabled={!formData.inbound_reply_reopen_enabled}
                />
                <p className="text-xs text-muted-foreground mt-help">
                  {t('ticketing.boards.fields.inboundReplyReopen.cutoffHoursHelp')}
                </p>
              </div>

              {/* Reopen status references this board's own statuses, which only have
                  persisted ids once the board exists. Offer it on edit only; new boards
                  fall back to the default open status until they're created. */}
              {editingBoard && (
              <div>
                <Label htmlFor="inbound_reply_reopen_status_id">{t('ticketing.boards.fields.inboundReplyReopen.statusLabel')}</Label>
                <CustomSelect
                  id="inbound_reply_reopen_status_id"
                  value={formData.inbound_reply_reopen_status_id}
                  onValueChange={(value) =>
                    setFormData({
                      ...formData,
                      inbound_reply_reopen_status_id: value,
                    })
                  }
                  options={[
                    { value: '', label: t('ticketing.boards.fields.inboundReplyReopen.statusUseDefault') },
                    ...normalizeManagedTicketStatuses(formData.ticket_statuses)
                      .filter((status) => !status.is_closed)
                      .map((status): SelectOption => ({
                        value: status.status_id || '',
                        label: status.name,
                      }))
                      .filter((option) => option.value),
                  ]}
                  placeholder={t('ticketing.boards.fields.inboundReplyReopen.statusPlaceholder')}
                  disabled={!formData.inbound_reply_reopen_enabled}
                />
              </div>
              )}

              {editingBoard && listEmailSenders && setEmailSenderRoute && clearEmailSenderRoute && (
                <div className="space-y-head border-t border-border pt-block">
                  <Label htmlFor="board-ticket-email-sender">{t('ticketing.boards.emailSender.label', 'Outbound sender')}</Label>
                  <p className="text-xs text-muted-foreground">{t('ticketing.boards.emailSender.inboundWarning', 'This sender is used for outbound ticket email. Inbound mail settings are unchanged.')}</p>
                  <CustomSelect
                    id="board-ticket-email-sender"
                    value={ticketSenderId}
                    onValueChange={setTicketSenderId}
                    options={[{ value: '', label: t('ticketing.boards.emailSender.useDefault', 'Use ticket default') + (ticketDefaultAddress ? ` (${ticketDefaultAddress})` : '') }, ...ticketSenderOptions]}
                  />
                  <Label htmlFor="board-ticket-email-sender-name">{t('ticketing.boards.emailSender.displayName', 'Display name')}</Label>
                  <Input id="board-ticket-email-sender-name" value={ticketSenderName} onChange={(event) => setTicketSenderName(event.target.value)} />
                  <Button id="board-ticket-email-sender-save" type="button" variant="outline" disabled={ticketSenderSaving} onClick={() => void saveTicketSenderRoute()}>
                    {ticketSenderSaving ? t('common:actions.saving') : t('ticketing.boards.emailSender.save', 'Save sender')}
                  </Button>
                </div>
              )}

              <div className="flex items-center justify-between">
                <div>
                  <Label htmlFor="inbound_reply_ai_ack_suppression_enabled">{t('ticketing.boards.fields.inboundReplyReopen.suppressAiLabel')}</Label>
                  <p className="text-xs text-muted-foreground mt-fact">
                    {t('ticketing.boards.fields.inboundReplyReopen.suppressAiHelp')}
                  </p>
                </div>
                <Switch
                  id="inbound_reply_ai_ack_suppression_enabled"
                  checked={formData.inbound_reply_ai_ack_suppression_enabled}
                  onCheckedChange={(checked) =>
                    setFormData({ ...formData, inbound_reply_ai_ack_suppression_enabled: checked })
                  }
                  disabled={!formData.inbound_reply_reopen_enabled}
                />
              </div>
            </div>
          </EditorAccordionSection>

            {editingBoard && (
              <EditorAccordionSection
                id="close"
            error={sectionErrors['close']}
                title={t('ticketing.boards.editor.sections.close', 'Close rules')}
                description={t('ticketing.boards.editor.sections.closeHelp', 'Requirements before a ticket can be closed')}
                icon={<CheckCircle2 className="h-4 w-4" />}
                open={!collapsedSections.has('close')}
                dirty={isSectionDirty('close')}
                onToggle={() => toggleSection('close')}
                onSave={handleSaveBoard}
                saveLabel={t('common:actions.saveChanges')}
                unsavedLabel={t('ticketing.boards.editor.unsaved', 'Unsaved')}
                saveDisabled={saveDisabled}
              >
              <div className="space-y-field">
                <div className="flex items-center justify-between">
                  <div>
                    <Label htmlFor="close-rules-enabled">{t('ticketing.boards.closeRules.enabledLabel')}</Label>
                    <p className="text-xs text-muted-foreground mt-fact">
                      {t('ticketing.boards.closeRules.enabledHelp')}
                    </p>
                  </div>
                  <Switch
                    id="close-rules-enabled"
                    checked={closeRulesForm.is_enabled}
                    onCheckedChange={(checked) =>
                      setCloseRulesForm({ ...closeRulesForm, is_enabled: checked })
                    }
                  />
                </div>

                {([
                  ['require_resolution_comment', 'requireResolutionComment'],
                  ['require_time_entry', 'requireTimeEntry'],
                  ['require_checklist_complete', 'requireChecklistComplete'],
                  ['require_no_open_children', 'requireNoOpenChildren'],
                ] as const).map(([field, key]) => (
                  <div key={field} className="flex items-center justify-between">
                    <div>
                      <Label htmlFor={`close-rule-${field}`}>{t(`ticketing.boards.closeRules.${key}Label`)}</Label>
                      <p className="text-xs text-muted-foreground mt-fact">
                        {t(`ticketing.boards.closeRules.${key}Help`)}
                      </p>
                    </div>
                    <Switch
                      id={`close-rule-${field}`}
                      checked={closeRulesForm[field]}
                      onCheckedChange={(checked) =>
                        setCloseRulesForm({ ...closeRulesForm, [field]: checked })
                      }
                      disabled={!closeRulesForm.is_enabled}
                    />
                  </div>
                ))}

                <div>
                  <Label>{t('ticketing.boards.closeRules.requiredFieldsLabel')}</Label>
                  <p className="text-xs text-muted-foreground mt-fact mb-head">
                    {t('ticketing.boards.closeRules.requiredFieldsHelp')}
                  </p>
                  <div className="grid grid-cols-2 gap-field">
                    {CLOSE_RULE_REQUIRED_FIELDS.map((field) => (
                      <div key={field} className="flex items-center gap-toolbar">
                        <Checkbox
                          id={`close-rule-required-${field}`}
                          checked={closeRulesForm.required_fields.includes(field)}
                          disabled={!closeRulesForm.is_enabled}
                          onChange={(event) => {
                            const checked = (event.target as HTMLInputElement).checked;
                            setCloseRulesForm((prev) => ({
                              ...prev,
                              required_fields: checked
                                ? [...prev.required_fields, field]
                                : prev.required_fields.filter((f) => f !== field),
                            }));
                          }}
                        />
                        <Label htmlFor={`close-rule-required-${field}`}>
                          {CLOSE_RULE_REQUIRED_FIELD_LABELS[field]}
                        </Label>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
              </EditorAccordionSection>
            )}

            {editingBoard && (
              <EditorAccordionSection
                id="automation"
            error={sectionErrors['automation']}
                title={t('ticketing.boards.editor.sections.automation', 'Automation')}
                description={t('ticketing.boards.editor.sections.automationHelp', 'Auto-close stale tickets after inactivity')}
                icon={<Zap className="h-4 w-4" />}
                open={!collapsedSections.has('automation')}
                dirty={isSectionDirty('automation')}
                onToggle={() => toggleSection('automation')}
                onSave={handleSaveBoard}
                saveLabel={t('common:actions.saveChanges')}
                unsavedLabel={t('ticketing.boards.editor.unsaved', 'Unsaved')}
                saveDisabled={saveDisabled}
              >
              <div className="space-y-field">
                <div className="flex items-center justify-between">
                  <div>
                    <Label>{t('ticketing.boards.closeRules.autoCloseLabel')}</Label>
                    <p className="text-xs text-muted-foreground mt-fact">
                      {t('ticketing.boards.closeRules.autoCloseHelp')}
                    </p>
                  </div>
                  <CreateButton
                    id="add-auto-close-rule-button"
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      setAutoCloseRulesForm((prev) => [...prev, createEmptyAutoCloseRule(prev.length)])
                    }
                    label={t('ticketing.boards.closeRules.addAutoCloseRule')}
                  />
                </div>

                {autoCloseRulesForm.map((rule, index) => {
                  const managedStatuses = normalizeManagedTicketStatuses(formData.ticket_statuses);
                  const openStatusOptions = managedStatuses
                    .filter((status) => !status.is_closed && status.status_id)
                    .map((status): SelectOption => ({ value: status.status_id || '', label: status.name }));
                  const closedStatusOptions = managedStatuses
                    .filter((status) => status.is_closed && status.status_id)
                    .map((status): SelectOption => ({ value: status.status_id || '', label: status.name }));
                  const updateRule = (updates: Partial<EditableAutoCloseRule>) =>
                    setAutoCloseRulesForm((prev) =>
                      prev.map((r) => (r.temp_id === rule.temp_id ? { ...r, ...updates } : r))
                    );

                  return (
                    <div key={rule.temp_id} className="space-y-field rounded-md border border-gray-100 bg-gray-50 p-inset">
                      <div className="grid grid-cols-2 gap-field">
                        <div>
                          <Label htmlFor={`auto-close-trigger-${index}`}>{t('ticketing.boards.closeRules.triggerStatusLabel')}</Label>
                          <CustomSelect
                            id={`auto-close-trigger-${index}`}
                            value={rule.trigger_status_id}
                            onValueChange={(value) => updateRule({ trigger_status_id: value })}
                            options={openStatusOptions}
                            placeholder={t('ticketing.boards.closeRules.triggerStatusPlaceholder')}
                          />
                        </div>
                        <div>
                          <Label htmlFor={`auto-close-target-${index}`}>{t('ticketing.boards.closeRules.targetStatusLabel')}</Label>
                          <CustomSelect
                            id={`auto-close-target-${index}`}
                            value={rule.close_to_status_id}
                            onValueChange={(value) => updateRule({ close_to_status_id: value })}
                            options={closedStatusOptions}
                            placeholder={t('ticketing.boards.closeRules.targetStatusPlaceholder')}
                          />
                        </div>
                        <div>
                          <Label htmlFor={`auto-close-days-${index}`}>{t('ticketing.boards.closeRules.inactivityDaysLabel')}</Label>
                          <NumericInput
                            id={`auto-close-days-${index}`}
                            maxDecimals={0}
                            min={1}
                            value={rule.inactivity_days}
                            onChange={(value) => updateRule({ inactivity_days: value ?? 1 })}
                          />
                        </div>
                        <div>
                          <Label htmlFor={`auto-close-warning-${index}`}>{t('ticketing.boards.closeRules.warningDaysLabel')}</Label>
                          <NumericInput
                            id={`auto-close-warning-${index}`}
                            maxDecimals={0}
                            min={1}
                            value={rule.warning_days_before}
                            placeholder={t('ticketing.boards.closeRules.warningDaysPlaceholder')}
                            onChange={(value) => updateRule({ warning_days_before: value ?? null })}
                          />
                        </div>
                      </div>
                      <div className="space-y-field rounded-md border border-gray-200 bg-white p-inset">
                        <div className="flex items-start gap-toolbar">
                          <Checkbox
                            id={`auto-close-suppress-contact-${index}`}
                            checked={rule.suppress_contact_notifications}
                            onChange={(e) => {
                              const checked = (e.target as HTMLInputElement).checked;
                              updateRule({
                                suppress_contact_notifications: checked,
                                suppress_internal_notifications: checked ? rule.suppress_internal_notifications : false,
                              });
                            }}
                          />
                          <div>
                            <Label htmlFor={`auto-close-suppress-contact-${index}`}>
                              {t('ticketing.boards.closeRules.suppressContactNotificationsLabel')}
                            </Label>
                            <p className="text-xs text-muted-foreground">
                              {t('ticketing.boards.closeRules.suppressContactNotificationsHelp')}
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-toolbar pl-indent">
                          <Checkbox
                            id={`auto-close-suppress-internal-${index}`}
                            checked={rule.suppress_internal_notifications}
                            disabled={!rule.suppress_contact_notifications}
                            onChange={(e) =>
                              updateRule({
                                suppress_internal_notifications: rule.suppress_contact_notifications
                                  ? (e.target as HTMLInputElement).checked
                                  : false,
                              })
                            }
                          />
                          <Label htmlFor={`auto-close-suppress-internal-${index}`}>
                            {t('ticketing.boards.closeRules.suppressInternalNotificationsLabel')}
                          </Label>
                        </div>
                      </div>
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-toolbar">
                          <Switch
                            id={`auto-close-enabled-${index}`}
                            checked={rule.is_enabled}
                            onCheckedChange={(checked) => updateRule({ is_enabled: checked })}
                          />
                          <Label htmlFor={`auto-close-enabled-${index}`}>
                            {t('ticketing.boards.closeRules.ruleEnabledLabel')}
                          </Label>
                        </div>
                        <Button
                          id={`remove-auto-close-rule-${index}`}
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            if (rule.rule_id) {
                              setRemovedAutoCloseRuleIds((prev) => [...prev, rule.rule_id!]);
                            }
                            setAutoCloseRulesForm((prev) => prev.filter((r) => r.temp_id !== rule.temp_id));
                          }}
                        >
                          {t('ticketing.boards.closeRules.removeRule')}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
              </EditorAccordionSection>
            )}

          <EditorAccordionSection
            id="statuses"
            error={sectionErrors['statuses']}
            required={!editingBoard}
            requiredLabel={t('ticketing.boards.editor.required', 'Required')}
            title={t('ticketing.boards.editor.sections.statuses', 'Priorities & statuses')}
            description={t('ticketing.boards.editor.sections.statusesHelp', 'Default priority and the ticket statuses for this board')}
            icon={<ListChecks className="h-4 w-4" />}
            open={!collapsedSections.has('statuses')}
            dirty={isSectionDirty('statuses')}
            onToggle={() => toggleSection('statuses')}
            onSave={handleSaveBoard}
            saveLabel={t('common:actions.saveChanges')}
            unsavedLabel={t('ticketing.boards.editor.unsaved', 'Unsaved')}
            saveDisabled={saveDisabled}
          >
          <div className="space-y-field">
            <div>
              <Label htmlFor="default-priority-select">{t('ticketing.boards.fields.defaultPriority.label')}</Label>
              <CustomSelect
                id="default-priority-select"
                label=""
                value={formData.default_priority_id}
                onValueChange={(value) => setFormData({ ...formData, default_priority_id: value })}
                options={((): SelectOption[] => {
                  const effectivePriorityType: PriorityType = editingBoard
                    ? formData.priority_type
                    : (formData.is_itil_compliant ? 'itil' : 'custom');

                  const allowed = filterPrioritiesForBoard(
                    priorities.filter(p => p.item_type === 'ticket'),
                    effectivePriorityType
                  );

                  return [
                    { value: '', label: t('ticketing.boards.fields.defaultPriority.none') },
                    ...allowed
                      .slice()
                      .sort((a, b) => (a.order_number - b.order_number) || a.priority_name.localeCompare(b.priority_name))
                      .map(p => ({ value: p.priority_id, label: p.priority_name }))
                  ];
                })()}
                placeholder={t('ticketing.boards.fields.defaultPriority.placeholder')}
                data-automation-id="board-default-priority-select"
              />
              <p className="text-xs text-muted-foreground mt-help">
                {t('ticketing.boards.fields.defaultPriority.help')}
              </p>
              {/* A board whose stored default is of the other family still saves every other edit
                  (R5/D3), so the admin is told why the picker looks empty and can choose one that
                  fits — the way a stored inbound default that no longer fits its board is badged. */}
              {storedDefaultPriorityMismatch && (
                <p id="board-default-priority-mismatch-warning" className="text-xs text-warning mt-fact">
                  {t('ticketing.boards.fields.defaultPriority.mismatch')}
                </p>
              )}
            </div>

            {!editingBoard && (
              <div>
                <Label required>{t('ticketing.boards.fields.ticketStatusSetup.label')}</Label>
                <ViewSwitcher
                  currentView={formData.status_seed_mode}
                  onChange={(value) => {
                    if (value !== 'copy_existing' && value !== 'create_inline') {
                      return;
                    }
                    const nextMode = value as TicketStatusSeedMode;
                    setFormData((prev) => ({
                      ...prev,
                      status_seed_mode: nextMode,
                      ticket_statuses: nextMode === 'create_inline' && prev.ticket_statuses.length === 0
                        ? [createManagedTicketStatus(0)]
                        : prev.ticket_statuses,
                    }));
                  }}
                  options={[
                    { value: 'copy_existing', label: t('ticketing.boards.fields.ticketStatusSetup.copyExisting'), id: 'ticket-status-seed-mode-copy-existing' },
                    { value: 'create_inline', label: t('ticketing.boards.fields.ticketStatusSetup.createInline'), id: 'ticket-status-seed-mode-create-inline' },
                  ]}
                  aria-label={t('ticketing.boards.fields.ticketStatusSetup.label')}
                  className="mt-head w-fit"
                />
                <p className="text-xs text-muted-foreground mt-fact">
                  {t('ticketing.boards.fields.ticketStatusSetup.help')}
                </p>
              </div>
            )}

            {!editingBoard && formData.status_seed_mode === 'copy_existing' && (
              <div>
                <Label htmlFor="copy-ticket-statuses-select" required>{t('ticketing.boards.fields.copyTicketStatuses.label')}</Label>
                <CustomSelect
                  id="copy-ticket-statuses-select"
                  value={formData.copy_ticket_statuses_from_board_id}
                  onValueChange={async (value) => {
                    setError(null);
                    setFormData((prev) => ({
                      ...prev,
                      copy_ticket_statuses_from_board_id: value,
                      ticket_statuses: value ? prev.ticket_statuses : [],
                    }));

                    if (!value) {
                      return;
                    }

                    await loadManagedTicketStatusesFromBoard(value);
                  }}
                  options={[
                    { value: '', label: boards.length > 0 ? t('ticketing.boards.fields.copyTicketStatuses.selectSource') : t('ticketing.boards.fields.copyTicketStatuses.noSourceAvailable') },
                    ...boards
                      .slice()
                      .sort((a, b) => (a.display_order || 0) - (b.display_order || 0) || (a.board_name || '').localeCompare(b.board_name || ''))
                      .map((board): SelectOption => ({
                        value: board.board_id || '',
                        label: board.board_name || t('ticketing.boards.fields.copyTicketStatuses.unnamedBoard')
                      }))
                  ]}
                  placeholder={t('ticketing.boards.fields.copyTicketStatuses.selectSource')}
                  disabled={boards.length === 0}
                />
                <p className="text-xs text-muted-foreground mt-help">
                  {t('ticketing.boards.fields.copyTicketStatuses.help')}
                </p>
              </div>
            )}

            {shouldManageTicketStatuses && (
              <div className="space-y-field rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] p-tile">
                <div>
                  <Label>
                    {editingBoard
                      ? t('ticketing.boards.fields.ticketStatuses.labelEditing')
                      : formData.status_seed_mode === 'copy_existing'
                        ? t('ticketing.boards.fields.ticketStatuses.labelCopied')
                        : t('ticketing.boards.fields.ticketStatuses.labelInline')}
                  </Label>
                  <p className="text-xs text-muted-foreground mt-fact">
                    {editingBoard
                      ? t('ticketing.boards.fields.ticketStatuses.helpEditing')
                      : formData.status_seed_mode === 'copy_existing'
                        ? t('ticketing.boards.fields.ticketStatuses.helpCopied')
                        : t('ticketing.boards.fields.ticketStatuses.helpInline')}
                  </p>
                </div>

                {isLoadingBoardStatuses ? (
                  <p className="text-sm text-muted-foreground">{t('ticketing.boards.fields.ticketStatuses.loading')}</p>
                ) : formData.ticket_statuses.map((status, index) => (
                  <div key={status.temp_id} className="flex flex-col gap-field rounded-md border border-gray-200 p-inset md:flex-row md:flex-wrap md:items-center">
                    <div className="md:flex-1 md:min-w-[14rem]">
                      <Label htmlFor={`inline-ticket-status-name-${index}`}>{t('ticketing.boards.fields.ticketStatuses.statusName')}</Label>
                      <Input
                        id={`inline-ticket-status-name-${index}`}
                        value={status.name}
                        onChange={(event) => updateManagedTicketStatus(status.temp_id, { name: event.target.value })}
                        placeholder={t('ticketing.boards.fields.ticketStatuses.statusName')}
                      />
                    </div>
                    <div className="flex items-center gap-toolbar">
                      <Label htmlFor={`inline-ticket-status-closed-${index}`}>{t('ticketing.boards.fields.ticketStatuses.closed')}</Label>
                      <Switch
                        id={`inline-ticket-status-closed-${index}`}
                        checked={status.is_closed}
                        onCheckedChange={(checked) => updateManagedTicketStatus(status.temp_id, { is_closed: checked })}
                      />
                    </div>
                    <div className="flex items-center gap-toolbar">
                      <Label htmlFor={`inline-ticket-status-default-${index}`}>{t('ticketing.boards.fields.ticketStatuses.default')}</Label>
                      <Switch
                        id={`inline-ticket-status-default-${index}`}
                        checked={status.is_default}
                        onCheckedChange={(checked) => {
                          if (checked) {
                            setManagedDefaultStatus(status.temp_id);
                          }
                        }}
                      />
                    </div>
                    <div className="flex items-center gap-toolbar">
                      <Label htmlFor={`inline-ticket-status-portal-selectable-${index}`}>{t('ticketing.boards.fields.ticketStatuses.portalSelectable')}</Label>
                      <Switch
                        id={`inline-ticket-status-portal-selectable-${index}`}
                        checked={status.portal_selectable}
                        onCheckedChange={(checked) => updateManagedTicketStatus(status.temp_id, { portal_selectable: checked })}
                      />
                    </div>
                    <div className="flex gap-toolbar md:ml-auto">
                      <Button
                        id={`move-inline-ticket-status-up-${index}`}
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => moveManagedTicketStatus(status.temp_id, 'up')}
                        disabled={index === 0}
                      >
                        {t('ticketing.boards.actions.up')}
                      </Button>
                      <Button
                        id={`move-inline-ticket-status-down-${index}`}
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => moveManagedTicketStatus(status.temp_id, 'down')}
                        disabled={index === formData.ticket_statuses.length - 1}
                      >
                        {t('ticketing.boards.actions.down')}
                      </Button>
                      <Button
                        id={`remove-inline-ticket-status-${index}`}
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => removeManagedTicketStatus(status.temp_id)}
                        disabled={formData.ticket_statuses.length === 1}
                      >
                        {t('ticketing.boards.actions.remove')}
                      </Button>
                    </div>
                  </div>
                ))}

                {!isLoadingBoardStatuses && (
                  <div className="flex justify-start">
                    <CreateButton
                      id="add-inline-ticket-status-button"
                      type="button"
                      variant="outline"
                      onClick={addManagedTicketStatus}
                      label={t('ticketing.boards.actions.addStatus')}
                    />
                  </div>
                )}

                {ticketStatusValidationError && !isLoadingBoardStatuses && (
                  <p className="text-sm text-red-600" data-testid="ticket-status-validation-error">
                    {t(TICKET_STATUS_VALIDATION_KEYS[ticketStatusValidationError])}
                  </p>
                )}
              </div>
            )}
          </div>
          </EditorAccordionSection>

          <EditorAccordionSection
            id="display"
            error={sectionErrors['display']}
            title={t('ticketing.boards.editor.sections.display', 'Display & behaviour')}
            description={t('ticketing.boards.editor.sections.displayHelp', 'Stopwatch and board type')}
            icon={<Clock className="h-4 w-4" />}
            open={!collapsedSections.has('display')}
            dirty={isSectionDirty('display')}
            onToggle={() => toggleSection('display')}
            onSave={handleSaveBoard}
            saveLabel={t('common:actions.saveChanges')}
            unsavedLabel={t('ticketing.boards.editor.unsaved', 'Unsaved')}
            saveDisabled={saveDisabled}
          >
            <div className="space-y-field">

              <div className="flex items-center justify-between">
                <div>
                  <Label htmlFor="enable_live_ticket_timer">{t('ticketing.boards.fields.liveTimer.label')}</Label>
                  <p className="text-xs text-muted-foreground mt-fact">
                    {t('ticketing.boards.fields.liveTimer.help')}
                  </p>
                </div>
                <Switch
                  id="enable_live_ticket_timer"
                  checked={formData.enable_live_ticket_timer}
                  onCheckedChange={(checked) => setFormData({ ...formData, enable_live_ticket_timer: checked })}
                />
              </div>

              <div className="flex items-center justify-between">
                <div>
                  <Label htmlFor="client_portal_visible">{t('ticketing.boards.fields.clientPortalVisible.label')}</Label>
                  <p className="text-xs text-muted-foreground mt-fact">
                    {t('ticketing.boards.fields.clientPortalVisible.help')}
                  </p>
                </div>
                <Switch
                  id="client_portal_visible"
                  checked={formData.client_portal_visible}
                  onCheckedChange={(checked) => setFormData({ ...formData, client_portal_visible: checked })}
                />
              </div>

              <div className="flex items-center justify-between gap-block">
                <div>
                  <Label htmlFor="board-use-client-default-contact-group">{t('ticketing.boards.fields.clientDefaultContactGroup.label')}</Label>
                  <p className="text-xs text-muted-foreground mt-fact">
                    {t('ticketing.boards.fields.clientDefaultContactGroup.help')}
                  </p>
                </div>
                <Switch
                  id="board-use-client-default-contact-group"
                  checked={formData.use_client_default_contact_group}
                  onCheckedChange={(checked) => setFormData({ ...formData, use_client_default_contact_group: checked })}
                />
              </div>

              {/* ITIL Configuration - Only show for new boards */}
              {!editingBoard && (
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-toolbar">
                    <Label htmlFor="is_itil_compliant">{t('ticketing.boards.fields.itilCompliant')}</Label>
                    <button
                      type="button"
                      onClick={() => setShowItilInfoModal(true)}
                      className="text-gray-400 hover:text-gray-600 transition-colors"
                      title={t('ticketing.boards.itilInfo.tooltip')}
                    >
                      <HelpCircle className="w-4 h-4" />
                    </button>
                  </div>
                  <Switch
                    id="is_itil_compliant"
                    checked={formData.is_itil_compliant}
                    onCheckedChange={(checked) => setFormData({ ...formData, is_itil_compliant: checked })}
                  />
                </div>
              )}

              {/* An existing board's kind is changed through its own action, not by editing a
                  field: the switch has consequences the admin is shown first (F119). A legacy
                  board whose two kinds differ shows both, read-only. */}
              {editingBoard && (
                <div className="flex items-start justify-between gap-block">
                  <div className="flex-1">
                    <div className="flex items-center gap-toolbar">
                      <Label>{t('ticketing.boards.fields.boardType.label')}</Label>
                      <button
                        id="board-type-help-button"
                        type="button"
                        onClick={() => setShowItilInfoModal(true)}
                        className="text-muted-foreground hover:text-foreground transition-colors"
                        title={t('ticketing.boards.itilInfo.tooltip')}
                      >
                        <HelpCircle className="w-4 h-4" />
                      </button>
                    </div>
                    <p id="board-type-current" className="text-xs text-muted-foreground mt-fact">
                      {formData.category_type === formData.priority_type
                        ? t(
                            formData.priority_type === 'itil'
                              ? 'ticketing.boards.fields.boardType.itil'
                              : 'ticketing.boards.fields.boardType.custom'
                          )
                        : t('ticketing.boards.fields.boardType.mixed', {
                            categories: t(
                              formData.category_type === 'itil'
                                ? 'ticketing.boards.fields.boardType.itil'
                                : 'ticketing.boards.fields.boardType.custom'
                            ),
                            priorities: t(
                              formData.priority_type === 'itil'
                                ? 'ticketing.boards.fields.boardType.itil'
                                : 'ticketing.boards.fields.boardType.custom'
                            ),
                          })}
                    </p>
                  </div>
                  <Button
                    id="board-change-type-button"
                    variant="outline"
                    size="sm"
                    onClick={() => void openBoardTypeSwitch(editingBoard)}
                  >
                    {t('ticketing.boards.actions.changeBoardType')}
                  </Button>
                </div>
              )}
            </div>
          </EditorAccordionSection>
        </div>

        {/* Sticky whole-board save bar */}
        <div className="sticky bottom-0 -mx-page-edge border-t border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-page-edge py-tile-y">
          <div className="flex items-center justify-between gap-toolbar">
            <p className="flex items-center gap-toolbar text-xs text-gray-500">
              {anyDirty ? (
                <><AlertTriangle className="h-3.5 w-3.5 text-amber-500" />{t('ticketing.boards.editor.unsavedShort', 'Unsaved changes')}</>
              ) : (
                <><CheckCircle2 className="h-3.5 w-3.5 text-green-500" />{t('ticketing.boards.editor.allSaved', 'All changes saved')}</>
              )}
            </p>
            <div className="flex gap-toolbar">
              <Button id="cancel-board-dialog" variant="outline" onClick={closeEditor}>
                {t('ticketing.boards.actions.cancel')}
              </Button>
              <Button id="save-board-button" onClick={handleSaveBoard} disabled={saveDisabled}>
                <span className={anyDirty ? 'font-bold' : ''}>
                  {editingBoard
                    ? (anyDirty
                        ? `${t('common:actions.saveChanges')} *`
                        : t('common:actions.saveChanges'))
                    : t('ticketing.boards.actions.create')}
                </span>
              </Button>
            </div>
          </div>
        </div>
      </div>
      )}

      {/* Import Dialog */}
      <Dialog
        isOpen={showImportDialog && importConflicts.length === 0}
        onClose={() => {
          setShowImportDialog(false);
          setSelectedImportBoards([]);
        }}
        title={t('ticketing.boards.dialog.importTitle')}
        footer={(
          <div className="flex justify-end space-x-toolbar">
            <Button
              id="cancel-import-dialog"
              variant="outline"
              onClick={() => {
                setShowImportDialog(false);
                setSelectedImportBoards([]);
                setImportBoardItilSettings({});
              }}
            >
              {t('ticketing.boards.actions.cancel')}
            </Button>
            <Button
              id="import-selected-boards"
              onClick={handleImport}
              disabled={selectedImportBoards.length === 0}
            >
              {t('ticketing.boards.actions.importSelected')}
            </Button>
          </div>
        )}
      >
        <DialogContent>
          <div className="space-y-block">
            {!availableReferenceBoards || availableReferenceBoards.length === 0 ? (
              <p className="text-muted-foreground">{t('ticketing.boards.dialog.importEmpty')}</p>
            ) : (
              <>
                <p className="text-sm text-muted-foreground">
                  {t('ticketing.boards.dialog.importDescription')}
                </p>
                <div className="border rounded-md">
                  <div className="flex items-center space-x-toolbar p-inset bg-muted/50 font-medium text-sm border-b">
                    <div className="w-8">
                      <Checkbox
                        id="select-all-boards"
                        checked={availableReferenceBoards.length > 0 && selectedImportBoards.length === availableReferenceBoards.length}
                        onChange={(e) => {
                          if ((e.target as HTMLInputElement).checked) {
                            setSelectedImportBoards(availableReferenceBoards.map(ch => ch.id));
                          } else {
                            setSelectedImportBoards([]);
                          }
                        }}
                      />
                    </div>
                    <div className="flex-1">{t('ticketing.boards.table.name')}</div>
                    <div className="flex-1">{t('ticketing.boards.table.description')}</div>
                    <div className="w-20 text-center">{t('ticketing.boards.importTable.active')}</div>
                    <div className="w-20 text-center">{t('ticketing.boards.table.default')}</div>
                    <div className="w-24 text-center">
                      <div className="flex items-center justify-center gap-toolbar">
                        ITIL
                        <button
                          type="button"
                          onClick={() => setShowItilInfoModal(true)}
                          className="text-gray-400 hover:text-gray-600 transition-colors"
                          title={t('ticketing.boards.itilInfo.tooltip')}
                        >
                          <HelpCircle className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                    <div className="w-16 text-center">{t('ticketing.boards.table.order')}</div>
                  </div>
                  <div className="max-h-[300px] overflow-y-auto">
                    {availableReferenceBoards.map((board) => (
                      <div 
                        key={board.id} 
                        className="flex items-center space-x-toolbar p-inset hover:bg-muted/30 border-b"
                      >
                        <div className="w-8">
                          <Checkbox
                            id={`import-board-${board.id}`}
                            checked={selectedImportBoards.includes(board.id)}
                            onChange={(e) => {
                              if ((e.target as HTMLInputElement).checked) {
                                setSelectedImportBoards([...selectedImportBoards, board.id]);
                              } else {
                                setSelectedImportBoards(selectedImportBoards.filter(id => id !== board.id));
                              }
                            }}
                          />
                        </div>
                        <div className="flex-1">{board.board_name}</div>
                        <div className="flex-1 text-sm text-muted-foreground">
                          {board.description || '-'}
                        </div>
                        <div className="w-20 text-center">
                          <Switch
                            checked={!board.is_inactive}
                            disabled
                            className="data-[state=checked]:bg-primary-500"
                          />
                        </div>
                        <div className="w-20 text-center">
                          <Switch
                            checked={board.is_default || false}
                            disabled
                            className="data-[state=checked]:bg-primary-500"
                          />
                        </div>
                        <div className="w-24 text-center">
                          <Switch
                            checked={importBoardItilSettings[board.id] || false}
                            onCheckedChange={(checked) => {
                              setImportBoardItilSettings(prev => ({
                                ...prev,
                                [board.id]: checked
                              }));
                            }}
                            className="data-[state=checked]:bg-blue-500"
                          />
                        </div>
                        <div className="w-16 text-center text-sm text-muted-foreground">
                          {board.display_order}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* Conflict Resolution Dialog */}
      <Dialog
        isOpen={importConflicts.length > 0}
        onClose={() => {
          setImportConflicts([]);
          setConflictResolutions({});
        }}
        title={t('ticketing.boards.dialog.conflictsTitle')}
        footer={(
          <div className="flex justify-end space-x-toolbar">
            <Button
              id="cancel-conflict-dialog"
              variant="outline"
              onClick={() => {
                setImportConflicts([]);
                setConflictResolutions({});
              }}
            >
              {t('ticketing.boards.actions.cancel')}
            </Button>
            <Button id="import-with-resolutions" onClick={handleImport}>
              {t('ticketing.boards.dialog.importWithResolutions')}
            </Button>
          </div>
        )}
      >
        <DialogContent>
          <div className="space-y-block">
            <p className="text-sm text-muted-foreground">
              {t('ticketing.boards.dialog.conflictsDescription')}
            </p>
            <div className="space-y-block max-h-[400px] overflow-y-auto">
              {importConflicts.map((conflict) => {
                const itemId = conflict.referenceItem.id;
                const resolution = conflictResolutions[itemId];
                
                return (
                  <div key={itemId} className="border rounded-lg p-tile space-y-block">
                    <div className="font-medium">{conflict.referenceItem.board_name}</div>
                    
                    {conflict.conflictType === 'name' && (
                      <div className="space-y-head">
                        <p className="text-sm text-muted-foreground">
                          {t('ticketing.boards.dialog.nameConflict')}
                        </p>
                        <div className="space-y-field">
                          <label className="flex items-center space-x-toolbar">
                            <Radio
                              id={`conflict-${itemId}-skip`}
                              name={`conflict-${itemId}`}
                              checked={resolution?.action === 'skip'}
                              onChange={() => setConflictResolutions({
                                ...conflictResolutions,
                                [itemId]: { action: 'skip' }
                              })}
                            />
                            <span>{t('ticketing.boards.dialog.skipItem')}</span>
                          </label>
                          <label className="flex items-center space-x-toolbar">
                            <Radio
                              id={`conflict-${itemId}-rename`}
                              name={`conflict-${itemId}`}
                              checked={resolution?.action === 'rename'}
                              onChange={() => setConflictResolutions({
                                ...conflictResolutions,
                                [itemId]: { action: 'rename', newName: conflict.referenceItem.board_name + ' (2)' }
                              })}
                            />
                            <span>{t('ticketing.boards.dialog.importNewName')}</span>
                          </label>
                          {resolution?.action === 'rename' && (
                            <Input
                              value={resolution.newName || ''}
                              onChange={(e) => setConflictResolutions({
                                ...conflictResolutions,
                                [itemId]: { ...resolution, newName: e.target.value }
                              })}
                              className="ml-indent"
                            />
                          )}
                        </div>
                      </div>
                    )}
                    
                    {conflict.conflictType === 'order' && (
                      <div className="space-y-head">
                        <p className="text-sm text-muted-foreground">
                          {t('ticketing.boards.dialog.orderConflict', { order: conflict.referenceItem.display_order })}
                        </p>
                        <label className="flex items-center space-x-toolbar">
                          <Radio
                            id={`conflict-${itemId}-reorder`}
                            name={`conflict-${itemId}`}
                            checked={resolution?.action === 'reorder'}
                            onChange={() => setConflictResolutions({
                              ...conflictResolutions,
                              [itemId]: { action: 'reorder', newOrder: conflict.suggestedOrder }
                            })}
                          />
                          <span>{t('ticketing.boards.dialog.importWithOrder', { order: conflict.suggestedOrder })}</span>
                        </label>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* ITIL Information Modal */}
      <Dialog
        isOpen={showItilInfoModal}
        onClose={() => setShowItilInfoModal(false)}
        title={t('ticketing.boards.itilInfo.title')}
        footer={(
          <div className="flex justify-end space-x-toolbar">
            <Button id="close-itil-info" onClick={() => setShowItilInfoModal(false)}>
              {t('ticketing.boards.actions.close')}
            </Button>
          </div>
        )}
      >
        <DialogContent className="max-w-4xl">
          <div className="space-y-block">
            {/* ITIL Categories Section */}
            <div>
              <h3 className="text-lg font-semibold text-gray-800 mb-head">{t('ticketing.boards.itilInfo.categoriesTitle')}</h3>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-block">

                {/* Hardware */}
                <div className="border rounded-lg p-tile">
                  <h4 className="font-medium text-blue-800 mb-head">{t('ticketing.boards.itilInfo.categories.hardware')}</h4>
                  <ul className="text-sm text-gray-600 space-y-fact">
                    <li>• {t('ticketing.boards.itilInfo.subcategories.server')}</li>
                    <li>• {t('ticketing.boards.itilInfo.subcategories.desktopLaptop')}</li>
                    <li>• {t('ticketing.boards.itilInfo.subcategories.networkEquipment')}</li>
                    <li>• {t('ticketing.boards.itilInfo.subcategories.printer')}</li>
                    <li>• {t('ticketing.boards.itilInfo.subcategories.storage')}</li>
                    <li>• {t('ticketing.boards.itilInfo.subcategories.mobileDevice')}</li>
                  </ul>
                </div>

                {/* Software */}
                <div className="border rounded-lg p-tile">
                  <h4 className="font-medium text-blue-800 mb-head">{t('ticketing.boards.itilInfo.categories.software')}</h4>
                  <ul className="text-sm text-gray-600 space-y-fact">
                    <li>• {t('ticketing.boards.itilInfo.subcategories.operatingSystem')}</li>
                    <li>• {t('ticketing.boards.itilInfo.subcategories.businessApplication')}</li>
                    <li>• {t('ticketing.boards.itilInfo.subcategories.database')}</li>
                    <li>• {t('ticketing.boards.itilInfo.subcategories.emailCollaboration')}</li>
                    <li>• {t('ticketing.boards.itilInfo.subcategories.securitySoftware')}</li>
                    <li>• {t('ticketing.boards.itilInfo.subcategories.customApplication')}</li>
                  </ul>
                </div>

                {/* Network */}
                <div className="border rounded-lg p-tile">
                  <h4 className="font-medium text-blue-800 mb-head">{t('ticketing.boards.itilInfo.categories.network')}</h4>
                  <ul className="text-sm text-gray-600 space-y-fact">
                    <li>• {t('ticketing.boards.itilInfo.subcategories.connectivity')}</li>
                    <li>• {t('ticketing.boards.itilInfo.subcategories.vpn')}</li>
                    <li>• {t('ticketing.boards.itilInfo.subcategories.wiFi')}</li>
                    <li>• {t('ticketing.boards.itilInfo.subcategories.internetAccess')}</li>
                    <li>• {t('ticketing.boards.itilInfo.subcategories.lanWan')}</li>
                    <li>• {t('ticketing.boards.itilInfo.subcategories.firewall')}</li>
                  </ul>
                </div>

                {/* Security */}
                <div className="border rounded-lg p-tile">
                  <h4 className="font-medium text-blue-800 mb-head">{t('ticketing.boards.itilInfo.categories.security')}</h4>
                  <ul className="text-sm text-gray-600 space-y-fact">
                    <li>• {t('ticketing.boards.itilInfo.subcategories.malwareVirus')}</li>
                    <li>• {t('ticketing.boards.itilInfo.subcategories.unauthorizedAccess')}</li>
                    <li>• {t('ticketing.boards.itilInfo.subcategories.dataBreach')}</li>
                    <li>• {t('ticketing.boards.itilInfo.subcategories.phishingSpam')}</li>
                    <li>• {t('ticketing.boards.itilInfo.subcategories.policyViolation')}</li>
                    <li>• {t('ticketing.boards.itilInfo.subcategories.accountLockout')}</li>
                  </ul>
                </div>

                {/* Service Request */}
                <div className="border rounded-lg p-tile md:col-span-2">
                  <h4 className="font-medium text-blue-800 mb-head">{t('ticketing.boards.itilInfo.categories.serviceRequest')}</h4>
                  <div className="grid grid-cols-2 gap-block">
                    <ul className="text-sm text-gray-600 space-y-fact">
                      <li>• {t('ticketing.boards.itilInfo.subcategories.accessRequest')}</li>
                      <li>• {t('ticketing.boards.itilInfo.subcategories.newUserSetup')}</li>
                      <li>• {t('ticketing.boards.itilInfo.subcategories.softwareInstallation')}</li>
                    </ul>
                    <ul className="text-sm text-gray-600 space-y-fact">
                      <li>• {t('ticketing.boards.itilInfo.subcategories.equipmentRequest')}</li>
                      <li>• {t('ticketing.boards.itilInfo.subcategories.informationRequest')}</li>
                      <li>• {t('ticketing.boards.itilInfo.subcategories.changeRequest')}</li>
                    </ul>
                  </div>
                </div>
              </div>
            </div>

            {/* ITIL Priority Matrix Section */}
            <div>
              <h3 className="text-lg font-semibold text-gray-800 mb-head">{t('ticketing.boards.itilInfo.priorityMatrixTitle')}</h3>
              <div className="overflow-x-auto">
                <table className="min-w-full text-xs border border-gray-500/30">
                  <thead>
                    <tr>
                      <th className="px-cell-x py-list-row text-left text-gray-600 border-b border-r bg-gray-500/10"></th>
                      <th className="px-cell-x py-list-row text-center text-gray-600 border-b bg-gray-500/10">{t('ticketing.boards.itilInfo.priorityMatrix.urgencyHeaderLine1.high')}<br/>{t('ticketing.boards.itilInfo.priorityMatrix.urgencyHeaderLine2.high')}</th>
                      <th className="px-cell-x py-list-row text-center text-gray-600 border-b bg-gray-500/10">{t('ticketing.boards.itilInfo.priorityMatrix.urgencyHeaderLine1.mediumHigh')}<br/>{t('ticketing.boards.itilInfo.priorityMatrix.urgencyHeaderLine2.mediumHigh')}</th>
                      <th className="px-cell-x py-list-row text-center text-gray-600 border-b bg-gray-500/10">{t('ticketing.boards.itilInfo.priorityMatrix.urgencyHeaderLine1.medium')}<br/>{t('ticketing.boards.itilInfo.priorityMatrix.urgencyHeaderLine2.medium')}</th>
                      <th className="px-cell-x py-list-row text-center text-gray-600 border-b bg-gray-500/10">{t('ticketing.boards.itilInfo.priorityMatrix.urgencyHeaderLine1.mediumLow')}<br/>{t('ticketing.boards.itilInfo.priorityMatrix.urgencyHeaderLine2.mediumLow')}</th>
                      <th className="px-cell-x py-list-row text-center text-gray-600 border-b bg-gray-500/10">{t('ticketing.boards.itilInfo.priorityMatrix.urgencyHeaderLine1.low')}<br/>{t('ticketing.boards.itilInfo.priorityMatrix.urgencyHeaderLine2.low')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td className="px-cell-x py-list-row text-gray-600 border-r font-medium bg-gray-500/10">{t('ticketing.boards.itilInfo.priorityMatrix.impact.high')}</td>
                      <td className="px-cell-x py-list-row text-center bg-red-500/15 text-red-600 font-semibold border border-red-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.critical')}</td>
                      <td className="px-cell-x py-list-row text-center bg-orange-500/15 text-orange-600 font-semibold border border-orange-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.high')}</td>
                      <td className="px-cell-x py-list-row text-center bg-orange-500/15 text-orange-600 font-semibold border border-orange-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.high')}</td>
                      <td className="px-cell-x py-list-row text-center bg-yellow-500/15 text-yellow-600 font-semibold border border-yellow-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.medium')}</td>
                      <td className="px-cell-x py-list-row text-center bg-yellow-500/15 text-yellow-600 font-semibold border border-yellow-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.medium')}</td>
                    </tr>
                    <tr>
                      <td className="px-cell-x py-list-row text-gray-600 border-r font-medium bg-gray-500/10">{t('ticketing.boards.itilInfo.priorityMatrix.impact.mediumHigh')}</td>
                      <td className="px-cell-x py-list-row text-center bg-orange-500/15 text-orange-600 font-semibold border border-orange-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.high')}</td>
                      <td className="px-cell-x py-list-row text-center bg-orange-500/15 text-orange-600 font-semibold border border-orange-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.high')}</td>
                      <td className="px-cell-x py-list-row text-center bg-yellow-500/15 text-yellow-600 font-semibold border border-yellow-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.medium')}</td>
                      <td className="px-cell-x py-list-row text-center bg-yellow-500/15 text-yellow-600 font-semibold border border-yellow-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.medium')}</td>
                      <td className="px-cell-x py-list-row text-center bg-blue-500/15 text-blue-600 font-semibold border border-blue-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.low')}</td>
                    </tr>
                    <tr>
                      <td className="px-cell-x py-list-row text-gray-600 border-r font-medium bg-gray-500/10">{t('ticketing.boards.itilInfo.priorityMatrix.impact.medium')}</td>
                      <td className="px-cell-x py-list-row text-center bg-orange-500/15 text-orange-600 font-semibold border border-orange-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.high')}</td>
                      <td className="px-cell-x py-list-row text-center bg-yellow-500/15 text-yellow-600 font-semibold border border-yellow-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.medium')}</td>
                      <td className="px-cell-x py-list-row text-center bg-yellow-500/15 text-yellow-600 font-semibold border border-yellow-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.medium')}</td>
                      <td className="px-cell-x py-list-row text-center bg-blue-500/15 text-blue-600 font-semibold border border-blue-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.low')}</td>
                      <td className="px-cell-x py-list-row text-center bg-blue-500/15 text-blue-600 font-semibold border border-blue-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.low')}</td>
                    </tr>
                    <tr>
                      <td className="px-cell-x py-list-row text-gray-600 border-r font-medium bg-gray-500/10">{t('ticketing.boards.itilInfo.priorityMatrix.impact.mediumLow')}</td>
                      <td className="px-cell-x py-list-row text-center bg-yellow-500/15 text-yellow-600 font-semibold border border-yellow-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.medium')}</td>
                      <td className="px-cell-x py-list-row text-center bg-yellow-500/15 text-yellow-600 font-semibold border border-yellow-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.medium')}</td>
                      <td className="px-cell-x py-list-row text-center bg-blue-500/15 text-blue-600 font-semibold border border-blue-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.low')}</td>
                      <td className="px-cell-x py-list-row text-center bg-blue-500/15 text-blue-600 font-semibold border border-blue-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.low')}</td>
                      <td className="px-cell-x py-list-row text-center bg-gray-500/15 text-gray-600 font-semibold border border-gray-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.planning')}</td>
                    </tr>
                    <tr>
                      <td className="px-cell-x py-list-row text-gray-600 border-r font-medium bg-gray-500/10">{t('ticketing.boards.itilInfo.priorityMatrix.impact.low')}</td>
                      <td className="px-cell-x py-list-row text-center bg-yellow-500/15 text-yellow-600 font-semibold border border-yellow-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.medium')}</td>
                      <td className="px-cell-x py-list-row text-center bg-blue-500/15 text-blue-600 font-semibold border border-blue-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.low')}</td>
                      <td className="px-cell-x py-list-row text-center bg-blue-500/15 text-blue-600 font-semibold border border-blue-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.low')}</td>
                      <td className="px-cell-x py-list-row text-center bg-gray-500/15 text-gray-600 font-semibold border border-gray-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.planning')}</td>
                      <td className="px-cell-x py-list-row text-center bg-gray-500/15 text-gray-600 font-semibold border border-gray-500/20">{t('ticketing.boards.itilInfo.priorityMatrix.priority.planning')}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <div className="mt-block text-sm text-gray-600 space-y-fact">
                <p>{t('ticketing.boards.itilInfo.impactDescription')}</p>
                <p>{t('ticketing.boards.itilInfo.urgencyDescription')}</p>
                <p>{t('ticketing.boards.itilInfo.priorityDescription')}</p>
              </div>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
};

export default BoardsSettings;
