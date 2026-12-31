import React from 'react';
import { cache } from 'react';
import { getConsolidatedTicketData } from '@alga-psa/tickets/actions/optimizedTicketActions';
import { getCurrentUser, getCurrentUserPermissions } from '@alga-psa/user-composition/actions';
import { hasPermission } from '@alga-psa/auth/rbac';
import { Suspense } from 'react';
import { TicketDetailsSkeleton } from '@alga-psa/tickets/components/ticket/TicketDetailsSkeleton';
import { getSurveyTicketSummary } from '@alga-psa/surveys/actions/survey-actions/surveyDashboardActions';
import AssociatedAssets from '@/components/tickets/TicketAssociatedAssets';
import { TicketQuarantineBanner } from '@alga-psa/integrations/components/email/admin/TicketQuarantineBanner';
import MspTicketDetailsContainerClient from '@alga-psa/msp-composition/tickets/MspTicketDetailsContainerClient';

import { getTicketById } from '@alga-psa/tickets/actions/ticketActions';
import { getTicketTimelineEntries } from '@alga-psa/tickets/actions/ticketActivityActions';
import { getCommentsReactionsBatch } from '@alga-psa/tickets/actions/comment-actions/commentReactionActions';
import {
  getTicketBillingRollup,
  getTicketInteractions,
  getTicketScheduleEntries,
  getTicketSlaPolicyName,
} from '@alga-psa/tickets/actions/ticketBentoActions';
import { getTicketLayoutPreference } from '@alga-psa/tickets/actions/ticketLayoutPreference';
import { getTicketChecklistItems } from '@alga-psa/tickets/actions/checklists/ticketChecklistActions';
import { getTicketExternalLinks } from '@alga-psa/tickets/actions/externalLinks/externalLinkActions';
import { getTicketAutoCloseState } from '@alga-psa/tickets/actions/close-rules/closeRuleActions';
import { getTicketingDisplaySettings } from '@alga-psa/tickets/actions/ticketDisplaySettings';
import { listTicketMaterials } from '@alga-psa/tickets/actions/materialCatalogActions';
import { hasAdminSettingsViewAccess } from '@alga-psa/tickets/components/ticket/commentMetadataDebug';
import { hasChecklistTemplateApplyAccess, hasTicketUpdateAccess, hasTimeEntryCreateAccess, hasWorkflowManageAccess, type TicketScreenBootstrap } from '@alga-psa/tickets/lib/ticketScreenBootstrap';
import { getAdjacentTicketIds } from '@alga-psa/tickets/actions/optimizedTicketActions';
import { parseReturnFilters, DEFAULT_TICKET_LIST_FILTERS } from '@alga-psa/tickets/lib/ticketFilterUtils';
import { listEntityAssets } from '@alga-psa/assets/actions/assetActions';
import { unwrapAssetActionResult } from '@alga-psa/assets/actions/assetActionErrors';
import { getLinkedTasksForTicketAction } from '@alga-psa/projects/actions/projectTaskActions';
import { findTagsByEntityId, isTagActionError } from '@alga-psa/tags/actions';
import { getTeams, isTeamActionError } from '@alga-psa/teams/actions';
import { isActivityOnMyList } from '@alga-psa/user-activities/actions';
import { fetchTimeEntriesForTicket } from '@alga-psa/scheduling/actions/timeEntryTicketActions';
import { AIChatContextBoundary } from '@product/chat/context';
import { getCurrentTenantProduct } from '@/lib/productAccess';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { createTenantKnex, isCoManagedWorkspace } from '@alga-psa/db';
import { runGatedPreloads, gatedPreload } from '@alga-psa/tickets/lib/ticketPreloads';
import { TicketCapabilitiesProvider } from '@alga-psa/tickets/components/ticket/TicketCapabilitiesProvider';
import { getViewerTicketCapabilities } from '@/lib/tickets/ticketViewerCapabilities';
import { getWorkspaceReadOnly } from '@/lib/co-managed/workspaceReadOnly';
import { CoManagedLocalTicketDataSourceProvider } from '@/components/co-managed/CoManagedLocalTicketDataSourceProvider';
import { notFound } from 'next/navigation';
import type { Metadata } from 'next';

type StreamOf = NonNullable<TicketScreenBootstrap['streams']>;

const getCachedTicket = cache((id: string) => getTicketById(id));

// Only a ticket id belongs in this segment. The sibling bulk-action modal routes are
// intercepted, and Next resolves that interception to a marker path
// ('/msp/tickets/(.)bulk-tags'); whenever the router hands that path to this dynamic
// route instead, the marker reached the ticket queries as an id and Postgres' uuid cast
// surfaced as "One of the selected ticket values is invalid. Please refresh and try
// again." — on what the user opened as a bulk dialog. A segment that cannot be a ticket
// id is a 404, not a database round trip.
const TICKET_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getActionErrorMessage(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const candidate = value as { actionError?: unknown; permissionError?: unknown };
  if (typeof candidate.permissionError === 'string') {
    return candidate.permissionError;
  }
  if (typeof candidate.actionError === 'string') {
    return candidate.actionError;
  }
  return null;
}

function isReturnedActionError(value: unknown): value is { actionError: string } | { permissionError: string } {
  return getActionErrorMessage(value) !== null;
}

export async function generateMetadata({ params }: TicketDetailsPageProps): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  try {
    const { id } = await params;
    if (!TICKET_ID_PATTERN.test(id)) {
      return { title: t('msp.tickets.detail.fallbackTitle', { defaultValue: 'Ticket details' }) };
    }
    const ticket = await getCachedTicket(id);
    if (ticket && 'ticket_number' in ticket) {
      return {
        title: t('msp.tickets.detail.title', {
          ticketNumber: ticket.ticket_number,
          ticketTitle: ticket.title,
          defaultValue: 'Ticket #{{ticketNumber}} - {{ticketTitle}}',
        }),
      };
    }
  } catch (error) {
    console.error('[generateMetadata] Failed to fetch ticket title:', error);
  }
  return { title: t('msp.tickets.detail.fallbackTitle', { defaultValue: 'Ticket details' }) };
}

interface TicketDetailsPageProps {
  params: Promise<{
    id: string;
  }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

export default async function TicketDetailsPage({ params, searchParams }: TicketDetailsPageProps) {
  const resolvedParams = await params;
  const { id } = resolvedParams;
  if (!TICKET_ID_PATTERN.test(id)) {
    // Outside the try below on purpose: notFound() signals by throwing, and the catch
    // would render it as an error message instead of the not-found page.
    notFound();
  }
  const resolvedSearchParams = searchParams ? await searchParams : {};
  const returnFiltersParam = typeof resolvedSearchParams.returnFilters === 'string'
    ? resolvedSearchParams.returnFilters
    : null;
  const productCode = await getCurrentTenantProduct();
  const isAlgaDesk = productCode === 'algadesk';
  
  // Get current user for authorization
  const user = await getCurrentUser();
  if (!user) {
    const { t } = await getServerTranslation(undefined, 'common');
    return <div id="ticket-error-message">{t('pages.errors.userNotAuthenticatedError')}</div>;
  }

  try {
    // The viewer's capability set, derived once. It gates every preload below and is handed to the client
    // data source, so what the server reads and what the screen shows cannot disagree.
    const capabilities = await getViewerTicketCapabilities();

    // Gated reads the first paint awaits. A capability that is off never starts its loader.
    const firstPaintPreloads = runGatedPreloads(capabilities, {
      surveySummary: gatedPreload('survey', () => (isAlgaDesk ? Promise.resolve(null) : getSurveyTicketSummary(id)).catch((error) => {
        console.error('[TicketDetailsPage] Failed to load survey summary', error);
        return null;
      }), null),
    });

    // Everything the first paint needs, gathered in ONE parallel batch so the
    // client renders without any fetch-on-mount requests.
    const [
      ticketData,
      surveySummary,
      layoutPreference,
      checklistItems,
      externalLinks,
      autoCloseState,
      permissions,
      teams,
      displaySettings,
      tags,
      onMyActivityList,
      canCreateContact,
    ] = await Promise.all([
      getConsolidatedTicketData(id, capabilities),
      firstPaintPreloads.surveySummary,
      getTicketLayoutPreference().catch(() => null),
      getTicketChecklistItems(id).catch(() => null),
      getTicketExternalLinks(id).catch(() => null),
      getTicketAutoCloseState(id).catch(() => null),
      getCurrentUserPermissions().catch(() => null),
      getTeams().catch(() => null),
      getTicketingDisplaySettings().catch(() => null),
      findTagsByEntityId(id, 'ticket').catch(() => null),
      // The hero's personal "My group" chip (MSP only): answered here so it is on the first paint
      // rather than popping in above the hero form once a client check returns.
      isAlgaDesk ? Promise.resolve(null) : isActivityOnMyList('ticket', id).catch(() => null),
      // `contact:create` for the contact picker's "Add new": the same rbac check the contact create action
      // enforces, resolved in this batch so the button is on the first paint. null on error -> client fallback.
      hasPermission(user, 'contact', 'create').catch(() => null),
    ]);

    const ticketDataError = getActionErrorMessage(ticketData);
    if (ticketDataError) {
      return <div id="ticket-error-message">{ticketDataError}</div>;
    }
    const safeLayoutPreference = isReturnedActionError(layoutPreference) ? null : layoutPreference;
    const safeTeams = isTeamActionError(teams) ? null : teams;
    const safeTags = isTagActionError(tags) ? [] : tags;
    if (isTagActionError(tags)) {
      console.error('[TicketDetailsPage] Failed to load tags:', tags);
    }

    // Slower per-tile queries are STARTED here but not awaited: the promises
    // stream to the client where each tile resolves its own via React `use()`
    // behind a <Suspense> skeleton. Rejections are normalized server-side so a
    // failed tile degrades to its empty state instead of an error boundary.
    const commentIds = (ticketData.comments ?? [])
      .map((comment: { comment_id?: string | null }) => comment.comment_id)
      .filter((commentId: string | null | undefined): commentId is string => Boolean(commentId));
    // Gated streams: declared with the capability that backs each, started only when it is on.
    const streamPreloads = runGatedPreloads(capabilities, {
      scheduleEntries: gatedPreload('scheduling', () => (isAlgaDesk ? Promise.resolve([]) : getTicketScheduleEntries(id))
        .then((entries) => isReturnedActionError(entries) ? [] : entries)
        .catch(() => []), [] as Awaited<StreamOf['scheduleEntries']>),
      billingRollup: gatedPreload('billing', () => (isAlgaDesk ? Promise.resolve(null) : getTicketBillingRollup(id))
        .then((rollup) => isReturnedActionError(rollup) ? null : rollup)
        .catch(() => null), null as Awaited<StreamOf['billingRollup']>),
      materials: gatedPreload('materials', () => listTicketMaterials(id).catch(() => []),
        [] as Awaited<StreamOf['materials']>),
      interactions: gatedPreload('interactions', () => getTicketInteractions(id, { limit: 5 })
        .then((interactions) => isReturnedActionError(interactions) ? [] : interactions)
        .catch(() => []), [] as Awaited<StreamOf['interactions']>),
    });
    const bootstrap: TicketScreenBootstrap = {
      layoutPreference: safeLayoutPreference,
      checklistItems,
      externalLinks: isReturnedActionError(externalLinks) ? null : externalLinks,
      autoCloseState,
      canViewCommentMetadataDebug: permissions ? hasAdminSettingsViewAccess(permissions) : null,
      canManageWorkflows: permissions ? hasWorkflowManageAccess(permissions) : null,
      canUpdateTickets: permissions ? hasTicketUpdateAccess(permissions) : null,
      canCreateTimeEntries: permissions ? hasTimeEntryCreateAccess(permissions) : null,
      canCreateContact,
      canApplyChecklistTemplates: permissions ? hasChecklistTemplateApplyAccess(permissions) : null,
      teams: safeTeams,
      displaySettings,
      tags: safeTags,
      onMyActivityList: typeof onMyActivityList === 'boolean' ? onMyActivityList : null,
      streams: {
        timelineEntries: getTicketTimelineEntries(id, {
          order: 'asc',
          includeTimeEntries: true,
          includeAlerts: true,
          includeSlaEvents: true,
        })
          .then((entries) => isReturnedActionError(entries) ? [] : entries.filter((entry) => entry.type !== 'comment'))
          .catch(() => []),
        commentReactions: (commentIds.length
          ? getCommentsReactionsBatch(commentIds)
          : Promise.resolve({ reactions: {}, userNames: {} })
        ).catch(() => ({ reactions: {}, userNames: {} })),
        ...streamPreloads,
        slaPolicyName: (ticketData.ticket?.sla_policy_id
          ? getTicketSlaPolicyName(id).then((result) => isReturnedActionError(result) ? null : result.policyName ?? null)
          : Promise.resolve(null)
        ).catch(() => null),
        timeEntries: fetchTimeEntriesForTicket(id).catch(() => null),
        adjacentTickets: getAdjacentTicketIds(
          id,
          returnFiltersParam ? parseReturnFilters(returnFiltersParam) : DEFAULT_TICKET_LIST_FILTERS,
        ).catch(() => null),
      },
    };

    // Streams consumed OUTSIDE the TicketDetails tree (page-level slots).
    const associatedAssetsStream = listEntityAssets(id, 'ticket').then(unwrapAssetActionResult).catch(() => []);
    const linkedTasksStream = isAlgaDesk ? undefined : getLinkedTasksForTicketAction(id).catch(() => []);

    const associatedAssets =
      !isAlgaDesk && ticketData.ticket?.client_id && ticketData.ticket?.ticket_id ? (
        <Suspense fallback={<div id="associated-assets-skeleton" className="animate-pulse skeleton-fill h-32 rounded-lg"></div>}>
          <AssociatedAssets
            id="ticket-details-associated-assets"
            entityId={ticketData.ticket.ticket_id}
            entityType="ticket"
            clientId={ticketData.ticket.client_id}
            defaultBoardId={ticketData.ticket.board_id}
            initialAssets={associatedAssetsStream}
          />
        </Suspense>
      ) : null;
    
    // A co_managed workspace's own tickets get the audience-aware conversation; the check is
    // one cheap lookup that is false for every other tenant, which renders exactly as before.
    // An ended or lapsed workspace is read-only: the provider sets `screen.readOnly`, which freezes
    // every field and removes the pure-write actions (delete, duplicate, workflow, create-task).
    // Other entry points to the ticket detail (client/contact drawers) do not pass through here;
    // the write choke point still refuses writes there.
    const { knex: workspaceKnex } = await createTenantKnex(user.tenant);
    const coManaged = await isCoManagedWorkspace(workspaceKnex, user.tenant);
    const workspaceReadOnly = coManaged ? await getWorkspaceReadOnly() : false;
    const detailsClient = (
      <TicketCapabilitiesProvider capabilities={capabilities}>
      <MspTicketDetailsContainerClient
        ticketData={ticketData as any}
        surveySummary={surveySummary ?? null}
        associatedAssets={associatedAssets}
        isAlgaDeskMode={isAlgaDesk}
        bootstrap={bootstrap}
        linkedTasksStream={linkedTasksStream}
      />
      </TicketCapabilitiesProvider>
    );
    const detailsContent = (
      <div id="ticket-details-container" className="bg-[rgb(var(--color-app-ground))]">
        {/* MSP-side only (this route is /msp/*; the action also rejects client users). */}
        {!isAlgaDesk ? <TicketQuarantineBanner ticketId={id} /> : null}
        <Suspense fallback={<TicketDetailsSkeleton />}>
          {coManaged
            ? <CoManagedLocalTicketDataSourceProvider ticketId={id} readOnly={workspaceReadOnly}>{detailsClient}</CoManagedLocalTicketDataSourceProvider>
            : detailsClient}
        </Suspense>
      </div>
    );

    return isAlgaDesk ? detailsContent : (
      <AIChatContextBoundary
        value={{
          pathname: `/msp/tickets/${id}`,
          screen: {
            key: 'tickets.detail',
            label: 'Ticket Details',
          },
          record: {
            type: 'ticket',
            id,
          },
        }}
      >
        {detailsContent}
      </AIChatContextBoundary>
    );
  } catch (error) {
    console.error(`Error fetching ticket with id ${id}:`, error);
    const { t } = await getServerTranslation(undefined, 'common');
    return (
      <div id="ticket-error-message">
        {t('pages.errors.withMessage', {
          defaultValue: 'Error: {{message}}',
          message: error instanceof Error ? error.message : String(error),
        })}
      </div>
    );
  }
}

export const dynamic = "force-dynamic";
