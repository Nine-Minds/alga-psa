import type {
  IAggregatedReaction,
  ITag,
  ITeam,
  ITicketMaterial,
  TicketTimeEntriesSummary,
} from '@alga-psa/types';
import type { TicketTimelineEntry } from '@alga-psa/shared/lib/ticketActivity';
import type { ActionMessageError, ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type {
  TicketBillingRollup,
  TicketInteractionSummary,
  TicketScheduleEntrySummary,
} from '../actions/ticketBentoActions';
import type { ITicketChecklistItem } from '../actions/checklists/ticketChecklistActions';
import type { ITicketExternalLinkView } from '../actions/externalLinks/externalLinkActions';
import type { ITicketAutoCloseState } from '../actions/close-rules/closeRuleActions';
import type { TicketDetailLayout } from '../actions/ticketLayoutPreference';
import type { AdjacentTicketData } from '../components/ticket/TicketNavigation';

export interface TicketReactionsBootstrap {
  reactions: Record<string, IAggregatedReaction[]>;
  userNames: Record<string, string>;
}

/**
 * Server-gathered startup payload for the ticket details screen. Everything
 * here rides the initial RSC response so the client renders with ZERO
 * fetch-on-mount requests.
 *
 * Two tiers:
 * - Resolved values shape the first paint (layout choice, checklist, …) and
 *   are awaited in the page alongside the consolidated ticket bundle.
 * - `streams` are server-started promises that are NOT awaited by the page;
 *   client tiles resolve them via React `use()` inside <Suspense> boundaries,
 *   so slower queries stream in behind their skeleton fallbacks.
 *
 * Every field is optional-by-null so legacy callers (drawers, tests, client
 * portal) that render TicketDetails without a bootstrap keep the old
 * fetch-on-mount behavior.
 */
export interface TicketScreenBootstrap {
  layoutPreference: { layout: TicketDetailLayout; timelineOrder: 'asc' | 'desc' } | null;
  checklistItems: ITicketChecklistItem[] | null;
  externalLinks: ITicketExternalLinkView[] | null;
  autoCloseState: ITicketAutoCloseState | null;
  canViewCommentMetadataDebug: boolean | null;
  /** `workflow:manage`/`workflow:admin`: shows More -> Create workflow from ticket. Absent/null falls back to a client fetch. */
  canManageWorkflows?: boolean | null;
  /** `ticket:update`: shows the bundle Make master action. Absent/null falls back to a client fetch. */
  canUpdateTickets?: boolean | null;
  /** `contact:create`: shows "Add new" in the contact picker on the first paint. Absent/null falls back to a client check. */
  canCreateContact?: boolean | null;
  /** `ticket_settings:update`: shows the checklist's Apply template picker. Absent/null falls back to a client fetch. */
  canApplyChecklistTemplates?: boolean | null;
  /** `time_entry:create`: shows the comment composer's "Log time". Absent/null falls back to a client fetch. */
  canCreateTimeEntries?: boolean | null;
  teams: ITeam[] | null;
  displaySettings: { showWeekday?: boolean; responseStateTrackingEnabled?: boolean; defaultReplyInternal?: boolean } | null;
  tags: ITag[] | null;
  /**
   * Is the ticket on the viewer's own activities list (the personal "My group" chip)? Resolved for the
   * first paint so the chip does not pop in above the hero form. Absent/null: the control checks on mount.
   */
  onMyActivityList?: boolean | null;
  streams: {
    /** Non-comment timeline entries (system/time/alert lanes). */
    timelineEntries: Promise<TicketTimelineEntry[]>;
    /** Reactions for the ticket's comments (decoration: resolved in an effect, never suspends). */
    commentReactions: Promise<TicketReactionsBootstrap>;
    scheduleEntries: Promise<TicketScheduleEntrySummary[]>;
    interactions: Promise<TicketInteractionSummary[]>;
    billingRollup: Promise<TicketBillingRollup | null>;
    /** SLA policy display name (decoration: resolved in an effect). */
    slaPolicyName: Promise<string | null>;
    /** Shared by TimeLoggedSummary and TicketTimeEntries — one query, two consumers. */
    timeEntries: Promise<TicketTimeEntriesSummary | null>;
    materials: Promise<ITicketMaterial[] | ActionMessageError | ActionPermissionError>;
    /** Prev/next pager data, computed server-side with the request's returnFilters. */
    adjacentTickets: Promise<AdjacentTicketData | null>;
  } | null;
}

/** `ticket:update` right; the server action re-checks. */
export function hasTicketUpdateAccess(permissions: readonly string[]): boolean {
  return permissions.includes('ticket:update');
}

/** Applying a checklist template by hand (`ticket_settings:update`); the server action re-checks. */
export function hasChecklistTemplateApplyAccess(permissions: readonly string[]): boolean {
  return permissions.includes('ticket_settings:update');
}

/** Logging time (`time_entry:create`); the server action re-checks. */
export function hasTimeEntryCreateAccess(permissions: readonly string[]): boolean {
  return permissions.includes('time_entry:create');
}

/** Workflow authoring rights (`workflow:manage` or `workflow:admin`); the server action re-checks. */
export function hasWorkflowManageAccess(permissions: readonly string[]): boolean {
  return permissions.includes('workflow:manage') || permissions.includes('workflow:admin');
}
