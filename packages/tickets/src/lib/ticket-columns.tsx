import React from 'react';
import Link from 'next/link';
import type { ColumnDefinition, ITicketListItem, ITicketCategory, TicketResponseState, ITag, IBoard } from '@alga-psa/types';
import { TagManager } from '@alga-psa/tags/components';
import type { TagSize } from '@alga-psa/ui/components/tags';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import UserAvatar from '@alga-psa/ui/components/UserAvatar';
import TeamAvatar from '@alga-psa/ui/components/TeamAvatar';
import EntityChip from '@alga-psa/ui/components/EntityChip';
import { ChevronDown, ChevronRight, Users } from 'lucide-react';
import { getUserTimeZone } from '@alga-psa/core';
import type { CountryDateFormat } from '@alga-psa/core/i18n/countryDateFormat';
import { ResponseStateBadge } from '@alga-psa/ui/components/tickets/ResponseStateBadge';
import type { SlaTimerStatus } from '@alga-psa/types';
import {
  TICKET_COLUMNS,
  resolveTicketColumnOrder,
  resolveTicketColumnVisibility,
  ticketColumnKeep,
  type TicketListColumnKey,
} from './ticketColumnCatalog';
import { formatTicketDateTime } from './ticketDateTimeFormat';
import {
  statusPillHue,
  formatDuePrimary,
  daysUntil,
  formatCategoryLabel,
} from './ticketListPresentation';

/**
 * Calculate SLA status from ticket data
 */
function calculateSlaStatus(ticket: ITicketListItem): {
  status: SlaTimerStatus;
  remainingMinutes: number | undefined;
  isPaused: boolean;
} | null {
  // No SLA if no policy assigned
  if (!ticket.sla_policy_id) {
    return null;
  }

  const now = new Date();
  const isPaused = ticket.sla_paused_at !== null && ticket.sla_paused_at !== undefined;

  // Check response SLA first (if not yet responded)
  if (!ticket.sla_response_at && ticket.sla_response_due_at) {
    const responseDue = new Date(ticket.sla_response_due_at);
    const remainingMs = responseDue.getTime() - now.getTime();
    const remainingMinutes = Math.round(remainingMs / 60000);

    if (isPaused) {
      return { status: 'paused', remainingMinutes, isPaused: true };
    }

    if (remainingMinutes < 0) {
      return { status: 'response_breached', remainingMinutes, isPaused: false };
    }

    // At risk if less than 20% time remaining (rough estimate)
    const totalMs = responseDue.getTime() - new Date(ticket.sla_started_at || ticket.entered_at || '').getTime();
    const elapsedPercent = totalMs > 0 ? ((totalMs - remainingMs) / totalMs) * 100 : 0;

    if (elapsedPercent >= 80) {
      return { status: 'at_risk', remainingMinutes, isPaused: false };
    }

    return { status: 'on_track', remainingMinutes, isPaused: false };
  }

  // Check resolution SLA (if not yet resolved)
  if (!ticket.sla_resolution_at && ticket.sla_resolution_due_at) {
    const resolutionDue = new Date(ticket.sla_resolution_due_at);
    const remainingMs = resolutionDue.getTime() - now.getTime();
    const remainingMinutes = Math.round(remainingMs / 60000);

    if (isPaused) {
      return { status: 'paused', remainingMinutes, isPaused: true };
    }

    if (remainingMinutes < 0) {
      return { status: 'resolution_breached', remainingMinutes, isPaused: false };
    }

    const totalMs = resolutionDue.getTime() - new Date(ticket.sla_started_at || ticket.entered_at || '').getTime();
    const elapsedPercent = totalMs > 0 ? ((totalMs - remainingMs) / totalMs) * 100 : 0;

    if (elapsedPercent >= 80) {
      return { status: 'at_risk', remainingMinutes, isPaused: false };
    }

    return { status: 'on_track', remainingMinutes, isPaused: false };
  }

  return null;
}

// Compact SLA status for the merged Due/SLA cell — the sole place SLA state is
// shown in the list. Derived from calculateSlaStatus; tone drives urgency color.
function slaMagnitude(minutes: number): string {
  const abs = Math.abs(minutes);
  if (abs >= 1440) return `${Math.round(abs / 1440)}d`;
  if (abs >= 60) return `${Math.round(abs / 60)}h`;
  return `${Math.max(1, abs)}m`;
}

function formatSlaCell(
  sla: { status: SlaTimerStatus; remainingMinutes: number | undefined; isPaused: boolean } | null,
  t: (key: string, fallback: string) => string
): { text: string; tone: 'over' | 'soon' | 'ok' } | null {
  if (!sla) return null;
  if (sla.status === 'response_breached' || sla.status === 'resolution_breached') {
    return { text: t('sla.cell.breached', 'SLA breached'), tone: 'over' };
  }
  if (sla.status === 'paused') return { text: t('sla.cell.paused', 'SLA paused'), tone: 'ok' };
  const mag = sla.remainingMinutes !== undefined ? slaMagnitude(sla.remainingMinutes) : null;
  const remaining = (magnitude: string) => t('sla.cell.remaining', '{{magnitude}} left').replace('{{magnitude}}', magnitude);
  if (sla.status === 'at_risk') return { text: mag ? remaining(mag) : t('sla.cell.atRisk', 'At risk'), tone: 'soon' };
  return { text: mag ? remaining(mag) : t('sla.cell.onTrack', 'On track'), tone: 'ok' };
}

type TicketListSettings = {
  columnVisibility?: Partial<Record<TicketListColumnKey, boolean>>;
  tagsInlineUnderTitle?: boolean;
};

/**
 * Kinds that are not reorderable. `fixed` (title) is the hero cell the row is
 * built around; `folded` columns are not standalone on screen at all; `tags`
 * renders inline under the title. Letting a stored order move any of them would
 * mean a saved view could express an arrangement the renderer cannot produce, so
 * they keep their existing special handling and the order applies to the rest.
 */
const REORDERABLE_COLUMN_KEYS: ReadonlySet<string> = new Set(
  TICKET_COLUMNS.filter((column) => column.kind === 'optional').map((column) => column.key)
);

type TicketingDisplaySettings = {
  showWeekday?: boolean;
  responseStateTrackingEnabled?: boolean;
  list?: TicketListSettings;
};

interface CreateTicketColumnsOptions {
  categories: ITicketCategory[];
  /**
   * R9 alias map (another board's copy of a standard category → the kept
   * representative in `categories`). Lets the category subtitle resolve a
   * ticket's own board-specific category id instead of reporting it unknown.
   */
  categoryAliases?: Readonly<Record<string, string>>;
  boards: IBoard[];
  displaySettings?: TicketingDisplaySettings;
  onTicketClick: (ticketId: string) => void;
  isTicketChanged?: (ticketId: string) => boolean;
  ticketTagsRef?: React.MutableRefObject<Record<string, ITag[]>>;
  onTagsChange?: (ticketId: string, tags: ITag[]) => void;
  tagSize?: TagSize;
  showTags?: boolean;
  /** Show the inline tags without add, remove or edit (the viewer cannot update tickets). */
  tagsReadOnly?: boolean;
  showClient?: boolean;
  onClientClick?: (clientId: string) => void;
  onContactClick?: (contactNameId: string) => void;
  /**
   * Authoritative status_id → is_closed map. Used to color the status pill
   * (closed = green) from the status definition instead of the per-ticket
   * is_closed flag, which can drift so two tickets sharing a status render
   * different colors. Falls back to the record flag when a status is absent.
   */
  statusIsClosedById?: Record<string, boolean>;
  /** Map of user IDs to avatar URLs for displaying in additional agents tooltip */
  additionalAgentAvatarUrls?: Record<string, string | null>;
  /** Map of team IDs to avatar URLs for displaying team badges */
  teamAvatarUrls?: Record<string, string | null>;
  isBundleExpanded?: (masterTicketId: string) => boolean;
  onToggleBundleExpanded?: (masterTicketId: string) => void;
  /** Translator bound to `features/tickets`. Required: a missing one shows the whole table in English. */
  t: (key: string, fallback: string) => string;
  /** App locale. Without it the Created column formats in the browser's. */
  locale?: string;
  /** Country date shape. Without it the Created column falls to the system default. */
  dateFormat?: CountryDateFormat;
  /**
   * On-screen order for the reorderable (optional) columns, resolved through
   * resolveTicketColumnOrder. Absent means catalog declaration order — the
   * behaviour before board-level view configuration existed.
   */
  columnOrder?: readonly string[];
}

export function createTicketColumns(options: CreateTicketColumnsOptions): ColumnDefinition<ITicketListItem>[] {
  const {
    categories,
    categoryAliases,
    boards: _boards,
    displaySettings,
    onTicketClick,
    isTicketChanged,
    ticketTagsRef,
    onTagsChange,
    tagSize = 'md',
    showTags = true,
    tagsReadOnly = false,
    showClient = true,
    onClientClick,
    onContactClick,
    statusIsClosedById = {},
    additionalAgentAvatarUrls = {},
    teamAvatarUrls = {},
    isBundleExpanded,
    onToggleBundleExpanded,
    t,
    locale = 'en',
    dateFormat,
    columnOrder,
  } = options;

  // Visibility + defaults come from the shared ticket-column catalog. Optional
  // columns honor the tenant's stored choice; folded columns are not standalone
  // here: ticket number and category render inside the Title cell, the contact
  // group inside the Contact cell.
  const columnVisibility = resolveTicketColumnVisibility(displaySettings?.list?.columnVisibility);

  const showInlineTagsInTitle = columnVisibility.tags && showTags;
  const showWeekday = displaySettings?.showWeekday ?? false;

  // Internal (MSP) response-state wording for the status-cell badge.
  const responseLabels = {
    awaitingClient: t('responseState.awaitingClient', 'Awaiting client'),
    awaitingInternal: t('responseState.awaitingInternal', 'Awaiting internal'),
    awaitingClientTooltip: t('responseState.awaitingClientTooltip', 'Waiting for client to respond'),
    awaitingInternalTooltip: t('responseState.awaitingInternalTooltip', 'Client has responded, waiting for internal action'),
  };

  // Ticket number and category always fold into the "Ticket" hero cell; the flat
  // per-column layout lives only in the export path (see ticketColumnCatalog).
  const showTicketNumberSubtitle = true;
  const showCategorySubtitle = true;

  const columns: Array<{ key: string; col: ColumnDefinition<ITicketListItem> }> = [];

  // Title — the "Ticket" hero cell: bold title with the mono ticket number and
  // category folded underneath when those columns aren't shown separately.
  columns.push({
    key: 'title',
    col: {
      title: t('fields.title', 'Title'),
      dataIndex: 'title',
      width: showInlineTagsInTitle ? '26%' : '24%',
      render: (value: string, record: ITicketListItem) => {
        const isBundleMaster = !record.master_ticket_id && (record.bundle_child_count ?? 0) > 0;
        const showBundleToggle = showTicketNumberSubtitle && isBundleMaster && !!onToggleBundleExpanded;
        const categoryLabel = formatCategoryLabel(record, categories, categoryAliases);
        return (
          <div className="flex items-start gap-2 overflow-hidden">
            {showBundleToggle && (
              <button
                type="button"
                className="mt-0.5 inline-flex items-center justify-center rounded hover:bg-gray-100 dark:hover:bg-gray-800 relative z-10"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onToggleBundleExpanded!(record.ticket_id as string);
                }}
                aria-label={t('bundle.toggleChildren', 'Toggle bundle children')}
              >
                {isBundleExpanded && isBundleExpanded(record.ticket_id as string) ? (
                  <ChevronDown className="h-4 w-4 text-gray-600" />
                ) : (
                  <ChevronRight className="h-4 w-4 text-gray-600" />
                )}
              </button>
            )}
            <div className="flex flex-col gap-0.5 overflow-hidden">
              <div className="flex min-w-0 items-center gap-2">
              <Link
                href={`/msp/tickets/${record.ticket_id}`}
                prefetch={false}
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey) return;
                  e.preventDefault();
                  e.stopPropagation();
                  onTicketClick(record.ticket_id as string);
                }}
                className="block truncate font-semibold text-[rgb(var(--color-text-900))] hover:text-[rgb(var(--color-primary-700))]"
              >
                {value}
              </Link>
              {record.ticket_id && isTicketChanged?.(record.ticket_id) && <span className="chip-primary shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium">{t('live.updatedBadge', 'Updated')}</span>}
              </div>
              {(showTicketNumberSubtitle || showCategorySubtitle) && (
                <div className="flex items-center gap-1.5 overflow-hidden text-[11px] leading-tight text-[rgb(var(--color-text-500))]">
                  {showTicketNumberSubtitle && (
                    <Link
                      href={`/msp/tickets/${record.ticket_id}`}
                      prefetch={false}
                      onClick={(e) => {
                        if (e.metaKey || e.ctrlKey) return;
                        e.preventDefault();
                        e.stopPropagation();
                        onTicketClick(record.ticket_id as string);
                      }}
                      className="shrink-0 font-mono text-[11px] text-[rgb(var(--color-text-400))] hover:text-[rgb(var(--color-primary-600))]"
                    >
                      {record.ticket_number}
                    </Link>
                  )}
                  {showTicketNumberSubtitle && showCategorySubtitle && (
                    <span className="text-[rgb(var(--color-text-300))]">·</span>
                  )}
                  {showCategorySubtitle && <span className="truncate">{categoryLabel}</span>}
                </div>
              )}
              {showTicketNumberSubtitle && record.master_ticket_id && (
                <span
                  className="w-fit rounded px-2 py-0.5 text-[11px] font-medium"
                  style={{ color: 'rgb(var(--color-primary-700))', backgroundColor: 'rgb(var(--color-primary-100))' }}
                >
                  {t('bundle.bundledTo', 'Bundled → {{ticketNumber}}').replace('{{ticketNumber}}', record.bundle_master_ticket_number || t('bundle.master', 'Master'))}
                </span>
              )}
              {showTicketNumberSubtitle && isBundleMaster && (
                <span
                  className="w-fit rounded px-2 py-0.5 text-[11px] font-medium"
                  style={{ color: 'rgb(var(--color-secondary-700))', backgroundColor: 'rgb(var(--color-secondary-100))' }}
                >
                  {t('bundle.masterCount', 'Bundle · {{childCount}}').replace('{{childCount}}', String(record.bundle_child_count))}
                </span>
              )}
              {showTicketNumberSubtitle &&
                isBundleMaster &&
                record.is_closed &&
                (record.bundle_open_child_count ?? 0) > 0 && (
                  <span
                    id={`ticket-bundle-open-children-badge-${record.ticket_id}`}
                    className="w-fit rounded bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800"
                  >
                    {record.bundle_open_child_count} {t('bundle.openChildrenShort', 'open')}
                  </span>
                )}
              {showInlineTagsInTitle && ticketTagsRef && onTagsChange && record.ticket_id && (ticketTagsRef.current[record.ticket_id]?.length ?? 0) > 0 && (
                <div onClick={(e) => e.stopPropagation()}>
                  <TagManager
                    entityId={record.ticket_id}
                    entityType="ticket"
                    initialTags={ticketTagsRef.current[record.ticket_id] || []}
                    onTagsChange={(tags) => onTagsChange(record.ticket_id!, tags)}
                    readOnly={tagsReadOnly}
                    size={tagSize}
                  />
                </div>
              )}
            </div>
          </div>
        );
      },
    }
  });

  // Status (with response state badge)
  if (columnVisibility.status) {
    columns.push({
      key: 'status',
      col: {
        title: t('fields.status', 'Status'),
        dataIndex: 'status_name',
        width: '12%',
        render: (value: string, record: ITicketListItem) => {
          // Get response_state from the record - it may be on the record if fetched
          const responseState = (record as any).response_state as TicketResponseState | undefined;
          const showResponseState = displaySettings?.responseStateTrackingEnabled !== false;
          // Color from the status definition (consistent per status), not the
          // per-ticket is_closed flag, which can drift across rows sharing a status.
          const statusId = record.status_id ?? '';
          const closed = statusId in statusIsClosedById
            ? statusIsClosedById[statusId]
            : !!(record as { is_closed?: boolean }).is_closed;
          const hue = statusPillHue(value || '', closed);
          return (
            <div className="@container flex items-center gap-1.5 whitespace-nowrap">
              <span
                className="inline-flex min-w-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium text-[rgb(var(--color-text-700))]"
                style={{ backgroundColor: `rgb(${hue} / 0.14)`, borderColor: `rgb(${hue} / 0.30)` }}
              >
                <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: `rgb(${hue})` }} />
                <span className="overflow-hidden text-ellipsis">{value || t('fields.noStatus', 'No status')}</span>
              </span>
              {/* Response state degrades with the column width: full label → icon
                  → hidden. Thresholds are container queries on the status cell. */}
              {showResponseState && responseState && (
                <span className="ml-auto flex shrink-0 items-center">
                  <ResponseStateBadge
                    responseState={responseState}
                    variant="badge"
                    size="sm"
                    labels={responseLabels}
                    className="hidden @[184px]:inline-flex"
                  />
                  <ResponseStateBadge
                    responseState={responseState}
                    variant="text"
                    size="sm"
                    labels={responseLabels}
                    className="hidden @[112px]:inline-flex @[184px]:hidden"
                  />
                </span>
              )}
            </div>
          );
        },
      }
    });
  }

  // Priority
  if (columnVisibility.priority) {
    columns.push({
      key: 'priority',
      col: {
        title: t('fields.priority', 'Priority'),
        dataIndex: 'priority_name',
        width: '7%',
        render: (value: string, record: ITicketListItem) => {
          // All tickets now use the unified priority system with priority_name and priority_color.
          // Candidate #1 renders priority as a colored bar + label for at-a-glance scanning.
          return (
            <div className="flex items-center gap-2">
              <span
                className="h-3.5 w-[3px] shrink-0 rounded-full"
                style={{ backgroundColor: record.priority_color || '#94a3b8' }}
              />
              <span className="font-medium text-[rgb(var(--color-text-700))]">{value || t('fields.noPriority', 'No priority')}</span>
            </div>
          );
        },
      }
    });
  }

  // Board
  if (columnVisibility.board) {
    columns.push({
      key: 'board',
      col: {
        title: t('fields.board', 'Board'),
        dataIndex: 'board_name',
        width: '8%',
        render: (value: string) => value ? (
          <span className="inline-block rounded-md bg-[rgb(var(--color-border-100))] px-2 py-0.5 text-[11px] font-medium text-[rgb(var(--color-text-600))]">
            {value}
          </span>
        ) : <span className="text-[rgb(var(--color-text-400))]">-</span>,
      }
    });
  }

  // Client
  if (columnVisibility.client && showClient) {
    columns.push({
      key: 'client',
      col: {
        title: t('fields.client', 'Client'),
        dataIndex: 'client_name',
        // Fixed px floor for the avatar + 6ch name + two tag badges (see the Contact column note).
        width: '200px',
        render: (value: string, record: ITicketListItem) => {
          const multiClient = !record.master_ticket_id && (record.bundle_child_count ?? 0) > 0 && (record.bundle_distinct_client_count ?? 0) > 1;
          return (
            <EntityChip
              kind="client"
              id={record.client_id || value}
              name={value}
              imageUrl={record.client_logo_url ?? null}
              tags={record.client_tags}
              maxBadges={2}
              emptyLabel={t('fields.noClient', 'No client')}
              onClick={onClientClick && record.client_id ? () => onClientClick(record.client_id!) : undefined}
              extra={multiClient ? (
                <span
                  className="w-fit shrink-0 rounded px-2 py-0.5 text-[11px] font-medium"
                  style={{ color: 'rgb(var(--color-accent-700))', backgroundColor: 'rgb(var(--color-accent-100))' }}
                >
                  {t('fields.multipleClients', 'Multiple clients')}
                </span>
              ) : null}
            />
          );
        },
      }
    });
  }

  // Contact
  if (columnVisibility.contact) {
    columns.push({
      key: 'contact',
      col: {
        title: t('fields.contact', 'Contact'),
        dataIndex: 'contact_name',
        // LEVERAGE: friction datatable-min-width — `minWidth` is only a shrink floor (percent widths
        // are already raised to the ~161px "natural" size), so it cannot reserve room for the
        // avatar + 6ch name + two tag badges. A fixed px width is the only way to set a floor.
        width: '200px',
        render: (value: string | null, record: ITicketListItem) => {
          const contact = (
            <EntityChip
              kind="contact"
              id={record.contact_name_id || value}
              name={value}
              imageUrl={record.contact_avatar_url ?? null}
              tags={record.contact_tags}
              maxBadges={2}
              onClick={onContactClick && record.contact_name_id ? () => onContactClick(record.contact_name_id!) : undefined}
            />
          );
          const group = record.contact_group_name;
          if (!group) return contact;
          const groupLabel = t('fields.contactGroup', 'Contact group');
          return (
            <div className="flex flex-col items-start gap-0.5 overflow-hidden">
              {/* A ticket can have a group and no contact; the group then stands alone. */}
              {value ? contact : null}
              <span
                className="flex max-w-full items-center gap-1 text-[11px] leading-tight text-[rgb(var(--color-text-500))]"
                title={`${groupLabel}: ${group}`}
              >
                <Users className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="sr-only">{groupLabel}: </span>
                <span className="truncate">{group}</span>
              </span>
            </div>
          );
        },
      }
    });
  }

  // Location (off by default; the catalog is the single source for that).
  if (columnVisibility.location) {
    columns.push({
      key: 'location',
      col: {
        title: t('fields.location', 'Location'),
        dataIndex: 'ticket_location_name',
        width: '10%',
        render: (value: string | null) => (
          <span className="text-gray-700 truncate">{value || ''}</span>
        ),
      },
    });
  }

  // Assigned To
  if (columnVisibility.assigned_to) {
    columns.push({
      key: 'assigned_to',
      col: {
        title: t('fields.assignedTo', 'Assigned to'),
        dataIndex: 'assigned_to_name',
        width: '8%',
        render: (value: string | null, record: ITicketListItem) => {
          const additionalCount = record.additional_agent_count || 0;
          const additionalAgents = record.additional_agents || [];
          return (
            <span className="text-gray-700 flex items-center gap-2">
              {value ? (
                <UserAvatar
                  userId={record.assigned_to || value}
                  userName={value}
                  avatarUrl={additionalAgentAvatarUrls[record.assigned_to ?? ''] ?? null}
                  size="xs"
                />
              ) : (
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-dashed border-[rgb(var(--color-border-400))] text-xs text-[rgb(var(--color-text-400))]">
                  +
                </span>
              )}
              <span className="truncate">{value || t('filters.unassigned', 'Unassigned')}</span>
              {record.assigned_team_id && record.assigned_team_name && (
                <Tooltip content={record.assigned_team_name}>
                  <span className="inline-flex items-center cursor-help">
                    <TeamAvatar
                      teamId={record.assigned_team_id}
                      teamName={record.assigned_team_name}
                      avatarUrl={teamAvatarUrls[record.assigned_team_id] ?? null}
                      size="xs"
                    />
                  </span>
                </Tooltip>
              )}
              {additionalCount > 0 && (
                <Tooltip
                  content={
                    <div className="text-xs space-y-1.5">
                      <div className="font-medium text-gray-300 mb-1">{t('info.additionalAgentsTooltip', 'Additional agents:')}</div>
                      {additionalAgents.map((agent, i) => (
                        <div key={i} className="flex items-center gap-2">
                          <UserAvatar
                            userId={agent.user_id}
                            userName={agent.name}
                            avatarUrl={additionalAgentAvatarUrls[agent.user_id] ?? null}
                            size="xs"
                          />
                          <span>{agent.name}</span>
                        </div>
                      ))}
                    </div>
                  }
                >
                  <span
                    className="px-1.5 py-0.5 text-xs font-medium rounded-full cursor-help"
                    style={{
                      color: 'rgb(var(--color-primary-500))',
                      backgroundColor: 'rgb(var(--color-primary-50))'
                    }}
                  >
                    +{additionalCount}
                  </span>
                </Tooltip>
              )}
            </span>
          );
        },
      }
    });
  }

  // Due Date
  if (columnVisibility.due_date) {
    columns.push({
      key: 'due_date',
      col: {
        title: `${t('fields.dueDate', 'Due date')} / ${t('fields.sla', 'SLA')}`,
        dataIndex: 'due_date',
        width: '9%',
        render: (value: string | null, record: ITicketListItem) => {
          const now = new Date();
          const sla = formatSlaCell(calculateSlaStatus(record), t);
          const dueDate = value ? new Date(value) : null;

          const toneClass = (tone: 'over' | 'soon' | 'ok' | 'muted'): string =>
            tone === 'over' ? 'text-red-600 dark:text-red-400 font-medium'
              : tone === 'soon' ? 'text-orange-600 dark:text-orange-400'
                : 'text-[rgb(var(--color-text-400))]';

          // Secondary line: live SLA state when the ticket has an SLA policy;
          // otherwise a relative "in N days" hint for future dates (overdue / today /
          // tomorrow are already explicit in the primary label — no redundant line).
          let secondary: { text: string; tone: 'over' | 'soon' | 'ok' | 'muted' } | null = null;
          if (sla) {
            secondary = { text: sla.text, tone: sla.tone };
          } else if (dueDate && dueDate.getTime() >= now.getTime()) {
            const d = daysUntil(dueDate, now);
            if (d >= 2) secondary = { text: t('fields.dueInDays', 'in {{count}} days').replace('{{count}}', String(d)), tone: 'muted' };
          }

          // Primary date colour: SLA urgency wins, then due-date urgency.
          let primaryClass = 'text-[rgb(var(--color-text-700))]';
          if (sla?.tone === 'over') primaryClass = 'text-red-600 dark:text-red-400';
          else if (sla?.tone === 'soon') primaryClass = 'text-orange-600 dark:text-orange-400';
          else if (dueDate) {
            const hoursUntilDue = (dueDate.getTime() - now.getTime()) / (1000 * 60 * 60);
            if (hoursUntilDue < 0) primaryClass = 'text-red-600 dark:text-red-400';
            else if (hoursUntilDue <= 24) primaryClass = 'text-orange-600 dark:text-orange-400';
          }

          let primaryText: string;
          if (dueDate) {
            primaryText = formatDuePrimary(dueDate, now);
          } else {
            // No due date — still surface SLA below it if present.
            if (!secondary) {
              return <div className="text-sm text-[rgb(var(--color-text-400))]">{t('fields.noDueDate', 'No due date')}</div>;
            }
            primaryText = t('fields.noDueDate', 'No due date');
          }

          return (
            <div className="flex flex-col leading-tight">
              <span className={dueDate ? `text-sm font-medium ${primaryClass}` : 'text-sm text-[rgb(var(--color-text-400))]'}>{primaryText}</span>
              {secondary && <span className={`text-[11px] ${toneClass(secondary.tone)}`}>{secondary.text}</span>}
            </div>
          );
        },
      }
    });
  }

  // Created
  if (columnVisibility.created) {
    columns.push({
      key: 'created',
      col: {
        title: t('fields.created', 'Created'),
        dataIndex: 'entered_at',
        width: '10%',
        render: (value: string | null) => (
          <div className="text-sm text-gray-500">
            {value ? formatTicketDateTime(value, locale, getUserTimeZone(), dateFormat, showWeekday) : '-'}
          </div>
        ),
      }
    });
  }

  // Created By
  if (columnVisibility.created_by) {
    columns.push({
      key: 'created_by',
      col: {
        title: t('fields.createdBy', 'Created by'),
        dataIndex: 'entered_by_name',
        width: '6%',
      }
    });
  }

  // Last Activity (newest of the ticket's own timestamps and its latest comment)
  if (columnVisibility.last_activity) {
    columns.push({
      key: 'last_activity',
      col: {
        title: t('fields.lastActivity', 'Last activity'),
        dataIndex: 'latest_activity_at',
        width: '10%',
        render: (value: string | null, record: ITicketListItem) => {
          const actor = record.latest_activity_actor;
          const actorLabel = !actor
            ? null
            : actor.kind === 'system'
              ? t('conversation.systemAuthor', 'System')
              : actor.name
                ? t('fields.byName', 'by {{name}}').replace('{{name}}', actor.name)
                : null;
          return (
            <div className="flex flex-col leading-tight">
              <span className="text-sm text-gray-500">
                {value ? formatTicketDateTime(value, locale, getUserTimeZone(), dateFormat, showWeekday) : '-'}
              </span>
              {actorLabel && (
                <span
                  className="text-[11px] text-[rgb(var(--color-text-400))]"
                  data-testid="last-activity-actor"
                >
                  {actorLabel}
                </span>
              )}
            </div>
          );
        },
      }
    });
  }

  // Apply the stored order to the reorderable columns only, leaving every other
  // kind exactly where the builder put it. Sorting the whole array would let a
  // stored order drag the title cell out of first position.
  if (columnOrder && columnOrder.length > 0) {
    const rank = new Map<string, number>();
    resolveTicketColumnOrder(columnOrder).forEach((key, index) => rank.set(key, index));

    const reorderableSlots = columns
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) => REORDERABLE_COLUMN_KEYS.has(entry.key));

    const sorted = reorderableSlots
      .map(({ entry }) => entry)
      .sort((a, b) => (rank.get(a.key) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.key) ?? Number.MAX_SAFE_INTEGER));

    reorderableSlots.forEach(({ index }, position) => {
      columns[index] = sorted[position];
    });
  }

  return columns.map(({ key, col }) => ({ ...col, keep: ticketColumnKeep(key, columnOrder) }));
}
