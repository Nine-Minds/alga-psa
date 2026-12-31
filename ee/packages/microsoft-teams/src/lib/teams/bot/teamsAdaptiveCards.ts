import type {
  ChatChannelEventKind,
  ChatTicketCardPayload,
} from '@alga-psa/shared/lib/notifications/chatChannelProvider';
import type { ChatTicketCardContext } from '../teamsPsaData';
import type { TeamsAllowedAction } from '../teamsShared';
import { TEAMS_DEFAULT_BRAND } from '../teamsBranding';

/**
 * Adaptive Card builders for Teams bot replies.
 *
 * Bot responses carry an Adaptive Card 1.5 attachment as the primary
 * rendering and keep the hero-card representation as a fallback for clients
 * or channels that reject adaptive content (the send path retries once with
 * the hero rendering on a 4xx card rejection).
 */

export const TEAMS_ADAPTIVE_CARD_CONTENT_TYPE = 'application/vnd.microsoft.card.adaptive';

export interface TeamsAdaptiveCardOpenUrlAction {
  type: 'Action.OpenUrl';
  title: string;
  url: string;
}

export interface TeamsAdaptiveCardSubmitAction {
  type: 'Action.Submit';
  title: string;
  data: Record<string, unknown>;
}

export interface TeamsAdaptiveCardShowCardContent {
  type: 'AdaptiveCard';
  $schema?: 'http://adaptivecards.io/schemas/adaptive-card.json';
  version: '1.5';
  body: Array<Record<string, unknown>>;
  actions?: TeamsAdaptiveCardAction[];
}

export interface TeamsAdaptiveCardShowCardAction {
  type: 'Action.ShowCard';
  title: string;
  card: TeamsAdaptiveCardShowCardContent;
}

export type TeamsAdaptiveCardAction =
  | TeamsAdaptiveCardOpenUrlAction
  | TeamsAdaptiveCardSubmitAction
  | TeamsAdaptiveCardShowCardAction;

export interface TeamsAdaptiveCardContent {
  type: 'AdaptiveCard';
  $schema: 'http://adaptivecards.io/schemas/adaptive-card.json';
  version: '1.5';
  msteams?: { width: 'Full' };
  body: Array<Record<string, unknown>>;
  actions?: TeamsAdaptiveCardAction[];
}

export interface TeamsAdaptiveCardAttachment {
  contentType: typeof TEAMS_ADAPTIVE_CARD_CONTENT_TYPE;
  content: TeamsAdaptiveCardContent;
}

export function buildAdaptiveOpenUrlAction(title: string, url: string): TeamsAdaptiveCardOpenUrlAction {
  return { type: 'Action.OpenUrl', title, url };
}

export function buildAdaptiveSubmitAction(
  title: string,
  data: Record<string, unknown>
): TeamsAdaptiveCardSubmitAction {
  return { type: 'Action.Submit', title, data };
}

export function buildAdaptiveShowCardAction(
  title: string,
  card: TeamsAdaptiveCardShowCardContent
): TeamsAdaptiveCardShowCardAction {
  return { type: 'Action.ShowCard', title, card };
}

/**
 * Action.Submit payload equivalent to a hero-card imBack button: Teams sends
 * the value back as a normal user message, so the deterministic command
 * parser handles it unchanged.
 */
export function buildAdaptiveImBackAction(title: string, value: string): TeamsAdaptiveCardSubmitAction {
  return buildAdaptiveSubmitAction(title, {
    msteams: { type: 'imBack', value },
  });
}

/** Action.Submit payload for inline bot card actions (assign, add note). */
export function buildBotCardActionSubmit(
  title: string,
  data: { actionId: string } & Record<string, unknown>
): TeamsAdaptiveCardSubmitAction {
  return buildAdaptiveSubmitAction(title, {
    command: 'bot_card_action',
    ...data,
  });
}

export function buildTeamsAdaptiveCard(params: {
  title: string;
  text: string;
  actions?: TeamsAdaptiveCardAction[];
}): TeamsAdaptiveCardAttachment {
  const body: Array<Record<string, unknown>> = [
    {
      type: 'TextBlock',
      text: params.title,
      weight: 'Bolder',
      size: 'Medium',
      wrap: true,
    },
  ];

  if (params.text) {
    body.push({
      type: 'TextBlock',
      text: params.text,
      wrap: true,
    });
  }

  return {
    contentType: TEAMS_ADAPTIVE_CARD_CONTENT_TYPE,
    content: {
      type: 'AdaptiveCard',
      $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
      version: '1.5',
      msteams: { width: 'Full' },
      body,
      ...(params.actions && params.actions.length > 0 ? { actions: params.actions } : {}),
    },
  };
}

interface HeroCardButtonShape {
  type: 'openUrl' | 'imBack';
  title: string;
  value: string;
}

interface HeroCardContentShape {
  title: string;
  text: string;
  buttons?: HeroCardButtonShape[];
}

/** Convert a hero-card rendering into the equivalent Adaptive Card. */
export function buildAdaptiveCardFromHeroContent(content: HeroCardContentShape): TeamsAdaptiveCardAttachment {
  const actions = (content.buttons || []).map((button) =>
    button.type === 'openUrl'
      ? buildAdaptiveOpenUrlAction(button.title, button.value)
      : buildAdaptiveImBackAction(button.title, button.value)
  );

  return buildTeamsAdaptiveCard({
    title: content.title,
    text: content.text,
    actions,
  });
}

/**
 * Ticket card with inline actions: Assign to me / Add note execute through
 * the action registry via `bot_card_action` submits; Open is a deep link.
 */
export function buildTicketAdaptiveCard(params: {
  title: string;
  text: string;
  ticketId: string;
  idempotencyKey: string;
  openUrl?: string | null;
  canAssign: boolean;
  canAddNote: boolean;
}): TeamsAdaptiveCardAttachment {
  const actions: TeamsAdaptiveCardAction[] = [];

  if (params.canAssign) {
    actions.push(
      buildBotCardActionSubmit('Assign to me', {
        actionId: 'assign_ticket',
        ticketId: params.ticketId,
        idempotencyKey: params.idempotencyKey,
      })
    );
  }

  if (params.canAddNote) {
    actions.push(
      buildBotCardActionSubmit('Add note', {
        actionId: 'add_note',
        ticketId: params.ticketId,
      })
    );
  }

  if (params.openUrl) {
    actions.push(buildAdaptiveOpenUrlAction('Open', params.openUrl));
  }

  return buildTeamsAdaptiveCard({
    title: params.title,
    text: params.text,
    actions,
  });
}

export const DEFAULT_UNASSIGNED_ACKNOWLEDGMENT_HINT =
  'Unassigned — Claim or assign this ticket to acknowledge it and stop unassigned reminders.';

const MAX_DESCRIPTION_EXCERPT_LENGTH = 400;
const MAX_COMMENT_EXCERPT_LENGTH = 500;

export interface BuildProactiveTicketChannelCardParams {
  payload: ChatTicketCardPayload;
  context?: ChatTicketCardContext | null;
  allowedActions?: readonly TeamsAllowedAction[];
  openUrl?: string | null;
  idempotencyKey?: string;
  latestActivity?: string | null;
  /** The tenant's Teams app name. AlgaPSA when left out. */
  brandName?: string;
}

function normalizeNonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function truncateCardText(value: string, maxLength: number): string {
  const normalized = value.replace(/\r\n/g, '\n').trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

function resolveHttpUrl(candidate: string | null | undefined): string | null {
  const normalized = normalizeNonEmpty(candidate);
  if (!normalized) {
    return null;
  }
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function resolveEventBadge(eventKind: ChatChannelEventKind): {
  label: string;
  color: 'Accent' | 'Warning' | 'Attention';
} {
  switch (eventKind) {
    case 'ticket_created':
      return { label: 'New Ticket', color: 'Accent' };
    case 'status_entered':
      return { label: 'Status Changed', color: 'Accent' };
    case 'customer_reply':
      return { label: 'Customer Reply', color: 'Warning' };
    case 'unassigned_escalation':
      return { label: 'Unassigned Escalation', color: 'Attention' };
  }
}

/**
 * Build a proactive Adaptive Card v1.5 for ticket notifications posted into
 * Teams channels (and reusable for in-place refreshes / Bot DM cards).
 */
export function buildProactiveTicketChannelCard(
  params: BuildProactiveTicketChannelCardParams
): TeamsAdaptiveCardAttachment {
  const { payload, context } = params;
  const ctxTicket = context?.ticket ?? null;
  const payloadTicket = payload.ticket;

  const ticketId = normalizeNonEmpty(ctxTicket?.ticketId) ?? payloadTicket.ticketId;
  const ticketNumber =
    normalizeNonEmpty(ctxTicket?.ticketNumber) ??
    normalizeNonEmpty(payloadTicket.ticketNumber) ??
    'Ticket';
  const title =
    normalizeNonEmpty(ctxTicket?.title) ??
    normalizeNonEmpty(payloadTicket.title) ??
    'Untitled ticket';

  const clientName =
    normalizeNonEmpty(ctxTicket?.clientName) ?? normalizeNonEmpty(payloadTicket.clientName);
  const contactName =
    normalizeNonEmpty(ctxTicket?.contactName) ?? normalizeNonEmpty(payloadTicket.contactName);
  const priorityName =
    normalizeNonEmpty(ctxTicket?.priorityName) ?? normalizeNonEmpty(payloadTicket.priorityName);
  const boardName =
    normalizeNonEmpty(ctxTicket?.boardName) ?? normalizeNonEmpty(payloadTicket.boardName);
  const statusId =
    normalizeNonEmpty(ctxTicket?.statusId) ?? normalizeNonEmpty(payloadTicket.statusId);
  const statusName =
    normalizeNonEmpty(ctxTicket?.statusName) ?? normalizeNonEmpty(payloadTicket.statusName);
  const categoryName = normalizeNonEmpty(payloadTicket.categoryName);

  const assignedTo = ctxTicket
    ? normalizeNonEmpty(ctxTicket.assignedTo)
    : normalizeNonEmpty(payloadTicket.assignedTo);
  const assignedToName = ctxTicket
    ? normalizeNonEmpty(ctxTicket.assignedToName) ??
      (assignedTo && assignedTo === normalizeNonEmpty(payloadTicket.assignedTo)
        ? normalizeNonEmpty(payloadTicket.assignedToName)
        : null)
    : normalizeNonEmpty(payloadTicket.assignedToName);
  const isUnassigned = !assignedTo;

  const descriptionText =
    normalizeNonEmpty(ctxTicket?.description) ?? normalizeNonEmpty(payloadTicket.descriptionExcerpt);

  const boardStatuses = (
    context?.statuses && context.statuses.length > 0
      ? context.statuses.map((status) => ({
          id: normalizeNonEmpty(status.statusId) ?? '',
          name: normalizeNonEmpty(status.name) ?? '',
        }))
      : (payload.interactiveContext?.boardStatuses ?? []).map((status) => ({
          id: normalizeNonEmpty(status.id) ?? '',
          name: normalizeNonEmpty(status.name) ?? '',
        }))
  ).filter((status) => status.id.length > 0 && status.name.length > 0);

  const assignableTechnicians = (
    context?.assignableTechnicians && context.assignableTechnicians.length > 0
      ? context.assignableTechnicians.map((tech) => ({
          id: normalizeNonEmpty(tech.userId) ?? '',
          displayName: normalizeNonEmpty(tech.displayName) ?? '',
        }))
      : (payload.interactiveContext?.assignableTechnicians ?? []).map((tech) => ({
          id: normalizeNonEmpty(tech.id) ?? '',
          displayName: normalizeNonEmpty(tech.displayName) ?? '',
        }))
  ).filter((tech) => tech.id.length > 0 && tech.displayName.length > 0);

  const badge = resolveEventBadge(payload.eventKind);
  const body: Array<Record<string, unknown>> = [
    {
      type: 'TextBlock',
      text: badge.label,
      size: 'Small',
      weight: 'Bolder',
      color: badge.color,
      wrap: true,
    },
    {
      type: 'TextBlock',
      text: `${ticketNumber} — ${title}`,
      size: 'Medium',
      weight: 'Bolder',
      wrap: true,
      spacing: 'Small',
    },
    {
      type: 'Container',
      style: isUnassigned ? 'attention' : 'good',
      spacing: 'Small',
      items: [
        {
          type: 'TextBlock',
          text: isUnassigned
            ? normalizeNonEmpty(payload.acknowledgmentHint) ?? DEFAULT_UNASSIGNED_ACKNOWLEDGMENT_HINT
            : assignedToName
              ? `Assigned & acknowledged by ${assignedToName}`
              : 'Assigned & acknowledged',
          weight: 'Bolder',
          size: 'Small',
          wrap: true,
        },
      ],
    },
  ];

  const facts: Array<{ title: string; value: string }> = [];
  if (clientName) facts.push({ title: 'Client', value: clientName });
  if (contactName) facts.push({ title: 'Contact', value: contactName });
  if (priorityName) facts.push({ title: 'Priority', value: priorityName });
  if (boardName) facts.push({ title: 'Board', value: boardName });
  if (statusName) facts.push({ title: 'Status', value: statusName });
  facts.push({
    title: 'Assignee',
    value: assignedToName ?? (assignedTo ? 'Assigned' : 'Unassigned'),
  });
  if (categoryName) facts.push({ title: 'Category', value: categoryName });

  if (facts.length > 0) {
    body.push({
      type: 'FactSet',
      spacing: 'Small',
      facts,
    });
  }

  if (payload.escalation) {
    const { elapsedMinutes, thresholdMinutes, reminderCount, maxReminders } = payload.escalation;
    body.push({
      type: 'Container',
      style: 'warning',
      spacing: 'Small',
      items: [
        {
          type: 'TextBlock',
          text: `Unassigned for ${elapsedMinutes} min (threshold: ${thresholdMinutes} min) • Reminder ${reminderCount} of ${maxReminders}`,
          size: 'Small',
          weight: 'Bolder',
          wrap: true,
        },
      ],
    });
  }

  let renderedCommentText: string | null = null;
  if (payload.comment) {
    const author = normalizeNonEmpty(payload.comment.authorDisplayName) ?? 'Customer';
    const rawComment =
      normalizeNonEmpty(payload.comment.excerpt) ?? normalizeNonEmpty(payload.comment.body);
    if (rawComment) {
      renderedCommentText = truncateCardText(rawComment, MAX_COMMENT_EXCERPT_LENGTH);
      const commentHeader =
        payload.comment.authorType === 'client'
          ? `Customer reply from ${author}`
          : `Comment from ${author}`;
      body.push({
        type: 'Container',
        style: 'emphasis',
        spacing: 'Small',
        items: [
          {
            type: 'TextBlock',
            text: commentHeader,
            size: 'Small',
            weight: 'Bolder',
            wrap: true,
          },
          {
            type: 'TextBlock',
            text: renderedCommentText,
            wrap: true,
            spacing: 'None',
          },
        ],
      });
    }
  }

  if (descriptionText) {
    const truncatedDescription = truncateCardText(descriptionText, MAX_DESCRIPTION_EXCERPT_LENGTH);
    if (truncatedDescription !== renderedCommentText) {
      body.push({
        type: 'TextBlock',
        text: truncatedDescription,
        wrap: true,
        isSubtle: true,
        spacing: 'Small',
      });
    }
  }

  const latestActivity = normalizeNonEmpty(params.latestActivity);
  if (latestActivity) {
    body.push({
      type: 'TextBlock',
      text: latestActivity,
      size: 'Small',
      isSubtle: true,
      wrap: true,
      spacing: 'Small',
    });
  }

  const allowedSet = new Set<TeamsAllowedAction>(params.allowedActions ?? []);
  const baseIdempotencyKey =
    normalizeNonEmpty(params.idempotencyKey) ??
    normalizeNonEmpty(payload.dedupeKey) ??
    `ticket:${ticketId}`;
  const actions: TeamsAdaptiveCardAction[] = [];

  if (isUnassigned && allowedSet.has('assign_ticket')) {
    actions.push(
      buildBotCardActionSubmit('Claim & Acknowledge', {
        actionId: 'assign_ticket',
        ticketId,
        onlyIfUnassigned: true,
        claimSelf: true,
        idempotencyKey: `${baseIdempotencyKey}:claim`,
      })
    );
  }

  if (allowedSet.has('assign_ticket') && assignableTechnicians.length > 0) {
    const preselectedAssignee =
      assignedTo && assignableTechnicians.some((tech) => tech.id === assignedTo)
        ? assignedTo
        : undefined;
    actions.push(
      buildAdaptiveShowCardAction('Assign', {
        type: 'AdaptiveCard',
        version: '1.5',
        body: [
          {
            type: 'Input.ChoiceSet',
            id: 'assigneeId',
            label: 'Technician',
            style: 'compact',
            isRequired: true,
            errorMessage: 'Select a technician.',
            placeholder: 'Select a technician',
            ...(preselectedAssignee ? { value: preselectedAssignee } : {}),
            choices: assignableTechnicians.map((tech) => ({
              title: tech.displayName,
              value: tech.id,
            })),
          },
        ],
        actions: [
          buildBotCardActionSubmit(isUnassigned ? 'Assign & Acknowledge' : 'Assign', {
            actionId: 'assign_ticket',
            ticketId,
            idempotencyKey: `${baseIdempotencyKey}:assign`,
          }),
        ],
      })
    );
  }

  if (allowedSet.has('change_status') && boardStatuses.length > 0) {
    const preselectedStatus =
      statusId && boardStatuses.some((status) => status.id === statusId) ? statusId : undefined;
    actions.push(
      buildAdaptiveShowCardAction('Change Status', {
        type: 'AdaptiveCard',
        version: '1.5',
        body: [
          {
            type: 'Input.ChoiceSet',
            id: 'statusId',
            label: 'Status',
            style: 'compact',
            isRequired: true,
            errorMessage: 'Select a status.',
            placeholder: 'Select a status',
            ...(preselectedStatus ? { value: preselectedStatus } : {}),
            choices: boardStatuses.map((status) => ({
              title: status.name,
              value: status.id,
            })),
          },
        ],
        actions: [
          buildBotCardActionSubmit('Update Status', {
            actionId: 'change_status',
            ticketId,
            idempotencyKey: `${baseIdempotencyKey}:change_status`,
          }),
        ],
      })
    );
  }

  const canAddNote = allowedSet.has('add_note');
  const canReplyToContact = allowedSet.has('reply_to_contact');
  if (canAddNote || canReplyToContact) {
    const showCardTitle =
      canAddNote && canReplyToContact
        ? 'Add Note / Reply'
        : canAddNote
          ? 'Add Note'
          : 'Reply to Customer';
    const commentBody: Array<Record<string, unknown>> = [
      {
        type: 'Input.Text',
        id: 'commentText',
        label:
          canAddNote && canReplyToContact
            ? 'Message'
            : canAddNote
              ? 'Internal Note'
              : 'Customer Reply',
        isMultiline: true,
        isRequired: true,
        errorMessage: 'Enter a message before submitting.',
        placeholder:
          canAddNote && canReplyToContact
            ? 'Write an internal note or customer reply...'
            : canAddNote
              ? 'Write an internal note...'
              : 'Write a reply to the customer...',
      },
    ];

    if (canAddNote && canReplyToContact) {
      commentBody.push({
        type: 'Input.ChoiceSet',
        id: 'commentVisibility',
        label: 'Visibility',
        style: 'compact',
        isRequired: true,
        value: 'internal',
        choices: [
          { title: 'Internal Note', value: 'internal' },
          { title: 'Reply to Customer', value: 'public' },
        ],
      });
    }

    const submitTitle =
      canAddNote && canReplyToContact
        ? 'Post Comment'
        : canAddNote
          ? 'Add Note'
          : 'Send Reply';
    const submitData: { actionId: string } & Record<string, unknown> =
      canAddNote && canReplyToContact
        ? {
            actionId: 'add_note',
            ticketId,
            idempotencyKey: `${baseIdempotencyKey}:comment`,
          }
        : canAddNote
          ? {
              actionId: 'add_note',
              ticketId,
              commentVisibility: 'internal',
              idempotencyKey: `${baseIdempotencyKey}:comment`,
            }
          : {
              actionId: 'reply_to_contact',
              ticketId,
              commentVisibility: 'public',
              idempotencyKey: `${baseIdempotencyKey}:comment`,
            };

    actions.push(
      buildAdaptiveShowCardAction(showCardTitle, {
        type: 'AdaptiveCard',
        version: '1.5',
        body: commentBody,
        actions: [buildBotCardActionSubmit(submitTitle, submitData)],
      })
    );
  }

  const resolvedOpenUrl = resolveHttpUrl(params.openUrl) ?? resolveHttpUrl(payloadTicket.url);
  if (resolvedOpenUrl) {
    actions.push(buildAdaptiveOpenUrlAction(`Open in ${params.brandName ?? TEAMS_DEFAULT_BRAND.appName}`, resolvedOpenUrl));
  }

  return {
    contentType: TEAMS_ADAPTIVE_CARD_CONTENT_TYPE,
    content: {
      type: 'AdaptiveCard',
      $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
      version: '1.5',
      msteams: { width: 'Full' },
      body,
      ...(actions.length > 0 ? { actions } : {}),
    },
  };
}
