import { resolveWorkflowTags, workflowTagSchema } from '../workflowTagValues';
import { mainStreamCommentSql } from '../../../../lib/commentAudience';
import { z } from 'zod';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { authorizeAssetsForAction, createAssetReadContext } from '@alga-psa/authorization/assetReadAuthorization';
import { getActionRegistryV2, type ActionContext } from '../../registries/actionRegistry';
import { getWorkflowEmailProvider } from '../../registries/workflowEmailRegistry';
import { TicketModel } from '../../../../models/ticketModel';
import {
  captureTicketTransitionSnapshot,
  publishTicketTransitionsAfterCommit,
} from '../../../../lib/tickets/ticketLifecycleEvents';
import { restrictTicketCallDocuments } from '../../../../lib/ticketCallArtifacts';
import { loadTicketRecurringProvenance } from '../../../../lib/tickets/ticketRecurringProvenance';
import { TagModel } from '../../../../models/tagModel';
import { replaceTagsOnEntity } from '../../../../services/tags/applyTagChanges';
import { createTicketWithSideEffects } from '../../../../services/tickets/createTicketWithSideEffects';
import { findValidClientDefaultContactId } from '../../../../models/clientDefaultContact';
import { auditCloseRulesBypassIfGated } from '../../../../lib/ticketCloseRules';
import { TICKET_ACTIVITY_ACTOR, TICKET_ACTIVITY_SOURCE, applyTicketPatch } from '../../../../lib/ticketActivity';
import { addChecklistItemsToTicket, applyChecklistTemplateToTicket, type AddChecklistItemInput } from '../../../../lib/ticketChecklists';
import {
  uuidSchema,
  isoDateTimeSchema,
  attachmentSourceSchema,
  actionProvidedKey,
  requirePermission,
  writeRunAudit,
  throwActionError,
  rethrowAsStandardError,
  parseJsonMaybe,
  buildBlockNoteWithMentions,
  attachDocumentToTicket,
  type TenantTxContext,
} from './shared';
import { admitWorkflowTagWrite } from './shared';
import { registerAuthorizedTicketAction, redactWorkflowTicket, workflowTicketFieldHidden } from './ticketAuthorization';
import { getCurrentTicketAdditionalUserIds } from './userRecipients';
import { assertHumanWorkAssignee } from '../../../../lib/humanWork/assertHumanWorkAssignee';
import {
  WORKFLOW_COMMENT_VISIBILITY_LABELS,
  withWorkflowExplicitChoice,
  withWorkflowJsonSchemaMetadata,
  withWorkflowPicker,
  withWorkflowNotFoundPolicy,
} from '@alga-psa/event-schemas';
import {
  TICKET_LINK_ENTITY_TYPES,
  TICKET_LINK_DEFAULT_LIMIT,
  TICKET_LINK_MAX_LIMIT,
  TicketLinkError,
  linkTicketEntity,
  listTicketLinks,
} from '../../../../services/tickets/ticketLinks';
import { orderTicketCommentsNewestFirst, whereCustomerAuthoredComment } from './ticketComments';

/**
 * A comment's visibility. The runtime still defaults to public when it's left out (existing
 * workflows keep their behavior), but the designer asks the author to choose: a public comment is
 * shown to the customer, so it should never be picked for them.
 */
const commentVisibilityChoice = () =>
  withWorkflowExplicitChoice(
    z.enum(['public', 'internal']).default('public'),
    'Who can see this comment',
    'Who can see this comment?',
    WORKFLOW_COMMENT_VISIBILITY_LABELS
  );

/**
 * One-off Cc/Bcc on a workflow-authored comment. Same shape and designer
 * editor as `email.send`'s recipient lists, so a literal list and an
 * expression resolving to a list both work.
 */
const commentEmailRecipientListSchema = (label: 'Cc' | 'Bcc') =>
  withWorkflowJsonSchemaMetadata(
    z.array(z.object({ email: z.string().email(), name: z.string().optional() })).optional(),
    `Optional ${label} recipients for this comment's email only (public comments)`,
    { 'x-workflow-editor': { kind: 'custom', custom: { component: 'email-recipients' } } }
  );

/**
 * Marker publisher: TicketModel.createComment only needs a non-inbound
 * publisher to persist the TICKET_COMMENT_ADDED publication intent in the same
 * transaction. The after-commit dispatcher then delivers it like any other
 * comment event, so no method on it is ever called here.
 */
const workflowCommentEventPublisher = {
  publishTicketCreated: async () => undefined,
  publishTicketUpdated: async () => undefined,
  publishTicketClosed: async () => undefined,
  publishCommentCreated: async () => undefined,
  publishTicketAssigned: async () => undefined,
} as unknown as import('@alga-psa/types').IEventPublisher;

const workflowTicketAssignmentPrimaryTypeSchema = z.enum(['user', 'team', 'queue']);

type WorkflowTicketAssignmentInput = {
  primary?: {
    type?: z.infer<typeof workflowTicketAssignmentPrimaryTypeSchema>;
    id?: string;
  } | null;
  additional_user_ids?: string[];
};

type WorkflowTicketResolvedAdditionalUser = {
  userId: string;
  role: 'support' | 'team_member';
};

type WorkflowTicketResolvedAssignment = {
  primary: WorkflowTicketAssignmentInput['primary'];
  assignedTo: string | null;
  assignedTeamId: string | null;
  additionalUsers: WorkflowTicketResolvedAdditionalUser[];
};

const buildWorkflowTicketAssignmentPrimarySchema = (typeDependencyPath: string) =>
  z.object({
    type: workflowTicketAssignmentPrimaryTypeSchema.describe('Primary assignment type'),
    id: withWorkflowPicker(
      uuidSchema,
      'Primary assignment target id',
      'user-or-team',
      [typeDependencyPath]
    )
  }).describe('Primary assignment target');

const buildWorkflowTicketAssignmentSchema = ({
  dependencyPrefix,
  requirePrimary = false,
}: {
  dependencyPrefix: string;
  requirePrimary?: boolean;
}) => {
  const primarySchema = buildWorkflowTicketAssignmentPrimarySchema(`${dependencyPrefix}.primary.type`);

  return z.object({
    primary: requirePrimary ? primarySchema : primarySchema.nullable().default(null),
    additional_user_ids: withWorkflowPicker(
      z.array(uuidSchema).default([]),
      'Additional assigned MSP user ids',
      'user'
    )
  }).superRefine((assignment, refinementCtx) => {
    if (!assignment.primary && assignment.additional_user_ids.length > 0) {
      refinementCtx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['additional_user_ids'],
        message: 'additional_user_ids requires a primary assignment'
      });
    }
  });
};

// The designer edits assignment with one picker (user or team) instead of nested primary/type/id fields.
const withTicketAssignmentEditor = <T extends z.ZodTypeAny>(schema: T, description: string): T =>
  withWorkflowJsonSchemaMetadata(schema, description, {
    'x-workflow-editor': { kind: 'custom', custom: { component: 'ticket-assignment' } },
  });

const uniqueStrings = (values: string[]): string[] => Array.from(new Set(values));

const toIsoOrNull = (value: unknown): string | null => {
  if (value === null || value === undefined || value === '') return null;
  const date = new Date(value as string | Date);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

function tenantScopedTable(
  tx: Pick<TenantTxContext, 'tenantId' | 'trx'>,
  table: string
): Knex.QueryBuilder {
  return tenantDb(tx.trx, tx.tenantId).table(table);
}

const resolveWorkflowTicketAssignment = async (
  tx: { tenantId: string; trx: any },
  ctx: any,
  assignment: WorkflowTicketAssignmentInput | null | undefined,
  options: {
    requirePrimary?: boolean;
  } = {}
): Promise<WorkflowTicketResolvedAssignment> => {
  const primary = assignment?.primary ?? null;
  const explicitAdditionalUserIds = uniqueStrings(assignment?.additional_user_ids ?? []);

  if (!primary?.type || !primary?.id) {
    if (options.requirePrimary) {
      throwActionError(ctx, {
        category: 'ValidationError',
        code: 'VALIDATION_ERROR',
        message: 'assignment.primary is required'
      });
    }

    return {
      primary: null,
      assignedTo: null,
      assignedTeamId: null,
      additionalUsers: []
    };
  }

  let assignedTo: string | null = null;
  let assignedTeamId: string | null = null;
  const implicitAdditionalUsers: WorkflowTicketResolvedAdditionalUser[] = [];

  if (primary.type === 'user') {
    const user = await tenantScopedTable(tx, 'users')
      .where({
        user_id: primary.id,
        user_type: 'internal',
        is_inactive: false,
      })
      .first();

    if (!user) {
      throwActionError(ctx, {
        category: 'ValidationError',
        code: 'VALIDATION_ERROR',
        message: 'Primary assigned user not found or inactive',
        details: { user_id: primary.id }
      });
    }

    assignedTo = primary.id;
  } else if (primary.type === 'team') {
    const team = await tenantScopedTable(tx, 'teams')
      .where('team_id', primary.id)
      .first();

    if (!team) {
      throwActionError(ctx, {
        category: 'ActionError',
        code: 'NOT_FOUND',
        message: 'Team not found',
        details: { team_id: primary.id }
      });
    }

    if (!team.manager_id) {
      throwActionError(ctx, {
        category: 'ValidationError',
        code: 'VALIDATION_ERROR',
        message: 'Team lead not found',
        details: { team_id: primary.id }
      });
    }

    const manager = await tenantScopedTable(tx, 'users')
      .where({
        user_id: team.manager_id,
        user_type: 'internal',
        is_inactive: false,
      })
      .first();

    if (!manager) {
      throwActionError(ctx, {
        category: 'ValidationError',
        code: 'VALIDATION_ERROR',
        message: 'Team lead is inactive or not found',
        details: { team_id: primary.id, manager_id: team.manager_id }
      });
    }

    assignedTo = team.manager_id;
    assignedTeamId = team.team_id;

    const db = tenantDb(tx.trx, tx.tenantId);
    const teamMembersQuery = db.table('team_members');
    db.tenantJoin(teamMembersQuery, 'users', 'team_members.user_id', 'users.user_id');
    const teamMembers = await teamMembersQuery
      .where('team_members.team_id', primary.id)
      .andWhere('users.user_type', 'internal')
      .andWhere('users.is_inactive', false)
      .select('team_members.user_id as user_id') as Array<{ user_id: string }>;

    implicitAdditionalUsers.push(
      ...teamMembers
        .map((member: { user_id: string }) => member.user_id)
        .filter((userId: string) => userId && userId !== assignedTo)
        .map((userId: string) => ({ userId, role: 'team_member' as const }))
    );
  } else {
    const member = await tenantScopedTable(tx, 'team_members')
      .where('team_id', primary.id)
      .orderBy('created_at', 'asc')
      .first();

    if (!member?.user_id) {
      throwActionError(ctx, {
        category: 'ActionError',
        code: 'NOT_FOUND',
        message: 'Queue has no members',
        details: { queue_id: primary.id }
      });
    }

    const resolvedUser = await tenantScopedTable(tx, 'users')
      .where({
        user_id: member.user_id,
        user_type: 'internal',
        is_inactive: false,
      })
      .first();

    if (!resolvedUser) {
      throwActionError(ctx, {
        category: 'ValidationError',
        code: 'VALIDATION_ERROR',
        message: 'Queue resolved to an inactive or missing user',
        details: { queue_id: primary.id, user_id: member.user_id }
      });
    }

    assignedTo = member.user_id;
  }

  const validExplicitUsers = explicitAdditionalUserIds.length > 0
    ? await tenantScopedTable(tx, 'users')
        .where({ user_type: 'internal', is_inactive: false })
        .whereIn('user_id', explicitAdditionalUserIds)
        .select('user_id')
    : [];

  const validExplicitUserIds = new Set(
    validExplicitUsers.map((user: { user_id: string }) => user.user_id)
  );
  const missingExplicitUserIds = explicitAdditionalUserIds.filter(
    (userId) => !validExplicitUserIds.has(userId)
  );

  if (missingExplicitUserIds.length > 0) {
    throwActionError(ctx, {
      category: 'ValidationError',
      code: 'VALIDATION_ERROR',
      message: 'One or more additional assigned users are invalid or inactive',
      details: { invalid_user_ids: missingExplicitUserIds }
    });
  }

  const additionalUsersById = new Map<string, WorkflowTicketResolvedAdditionalUser>();

  for (const additionalUser of implicitAdditionalUsers) {
    additionalUsersById.set(additionalUser.userId, additionalUser);
  }

  for (const userId of explicitAdditionalUserIds) {
    if (!additionalUsersById.has(userId)) {
      additionalUsersById.set(userId, {
        userId,
        role: 'support'
      });
    }
  }

  if (assignedTo) {
    additionalUsersById.delete(assignedTo);
  }

  return {
    primary,
    assignedTo,
    assignedTeamId,
    additionalUsers: Array.from(additionalUsersById.values())
  };
};

const reconcileWorkflowTicketAdditionalUsers = async (
  tx: { tenantId: string; trx: any },
  ticketId: string,
  assignedTo: string | null,
  additionalUsers: WorkflowTicketResolvedAdditionalUser[]
): Promise<void> => {
  // Human-work guard (R5.3): additional agents and the primary must be active internal users.
  await assertHumanWorkAssignee(tx.trx, tx.tenantId, [assignedTo, ...additionalUsers.map((u) => u.userId)], {
    kind: 'ticket',
    ticketId,
  });

  await tenantScopedTable(tx, 'ticket_resources')
    .where('ticket_id', ticketId)
    .delete();

  if (!assignedTo || additionalUsers.length === 0) {
    return;
  }

  await tenantScopedTable(tx, 'ticket_resources').insert(
    additionalUsers.map((additionalUser) => ({
      tenant: tx.tenantId,
      ticket_id: ticketId,
      assigned_to: assignedTo,
      additional_user_id: additionalUser.userId,
      role: additionalUser.role,
      assigned_at: new Date()
    }))
  );
};

const normalizeTicketTags = (tags: string[] | undefined): string[] => {
  if (!Array.isArray(tags)) return [];

  const seen = new Set<string>();
  const normalized: string[] = [];

  tags.forEach((tag) => {
    const trimmed = tag.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    normalized.push(trimmed);
  });

  return normalized;
};

// Keep the workflow patch surface separate from persisted ticket columns. In
// particular, keys under `attributes` are data and can never become SQL columns.
const WORKFLOW_TICKET_UPDATABLE_COLUMNS = new Set([
  'title', 'status_id', 'priority_id', 'assigned_to', 'assigned_team_id',
  'category_id', 'subcategory_id', 'location_id', 'contact_group_id', 'due_date', 'attributes', 'updated_by'
]);

function workflowTicketColumnPatch<T extends Record<string, unknown>>(patch: T): T {
  if (Object.keys(patch).some(column => !WORKFLOW_TICKET_UPDATABLE_COLUMNS.has(column))) {
    throw new Error('Unsupported workflow ticket update column');
  }
  return patch;
}

const WORKFLOW_TICKET_PATCH_FIELDS = new Set([
  'status_id', 'priority_id', 'assignment', 'title', 'category_id', 'subcategory_id',
  'location_id', 'contact_group_id', 'due_date', 'tags', 'custom_fields', 'attributes'
]);

function workflowTicketAssignmentScope(assignment: WorkflowTicketAssignmentInput) {
  const additionalUserIds = assignment.additional_user_ids ?? [];
  return {
    assignedUserIds: [
      ...(assignment.primary?.type === 'user' && assignment.primary.id ? [assignment.primary.id] : []),
      ...additionalUserIds,
    ],
    teamIds: assignment.primary?.type === 'team' && assignment.primary.id ? [assignment.primary.id] : []
  };
}

/**
 * The rule every way of attaching an asset to a ticket shares, applied to `tickets.link_entities` for an asset:
 * the acting user is internal, may read the asset at record level (an unreadable asset answers as not found, the
 * same as a missing one) and the asset belongs to the ticket's client. A missing ticket or asset is left to
 * linkTicketEntity, which reports it.
 */
async function assertWorkflowAssetLinkAllowed(
  ctx: ActionContext,
  tx: Pick<TenantTxContext, 'tenantId' | 'trx' | 'actorUserId'>,
  ticketId: string,
  assetId: string
): Promise<void> {
  const db = tenantDb(tx.trx, tx.tenantId);
  const actor = await db.table('users').where({ user_id: tx.actorUserId }).first('user_type');
  if (actor?.user_type !== 'internal') {
    throwActionError(ctx, { category: 'ActionError', code: 'FORBIDDEN', message: 'Permission denied: Cannot link assets to tickets' });
  }
  const ticket = await db.table('tickets').where({ ticket_id: ticketId }).first('client_id');
  const asset = await db.table('assets').where({ asset_id: assetId }).first('asset_id', 'client_id');
  if (!ticket || !asset) return;

  const readContext = await createAssetReadContext(tx.trx, tx.tenantId, {
    user_id: tx.actorUserId,
    user_type: 'internal',
  });
  const [decision] = await authorizeAssetsForAction(tx.trx, tx.tenantId, readContext, [asset], 'read');
  if (!decision.allowed) {
    throwActionError(ctx, { category: 'ActionError', code: 'NOT_FOUND', message: 'Asset not found' });
  }
  if (!ticket.client_id || !asset.client_id || ticket.client_id !== asset.client_id) {
    throwActionError(ctx, { category: 'ActionError', code: 'VALIDATION_ERROR', message: 'Asset does not belong to the ticket\'s client' });
  }
}


export function registerTicketActions(): void {
  const registry = getActionRegistryV2();

  // ---------------------------------------------------------------------------
  // A01 — tickets.create
  // ---------------------------------------------------------------------------
  registerAuthorizedTicketAction(registry, {
    id: 'tickets.create',
    authority: {
      operation: 'create',
      fields: input => [
        'title', 'description', 'client_id', 'board_id',
        ...(input.contact_id || input.use_client_default_contact ? ['contact_id'] : []),
        ...(input.contact_group_id || input.use_client_default_contact_group ? ['contact_group_id'] : []),
        ...(input.location_id ? ['location_id'] : []),
        // createTicketWithSideEffects supplies the board's default when omitted.
        // The default is still persisted and later returned, so it is always a write.
        'status_id',
        ...(input.priority_id ? ['priority_id'] : []),
        ...(input.assignment ? ['assignment'] : []),
        ...(input.category_id ? ['category_id'] : []),
        ...(input.subcategory_id ? ['subcategory_id'] : []),
        ...(input.tags?.length ? ['tags'] : []),
        ...(input.custom_fields ? ['custom_fields'] : []),
        ...(input.attributes
          ? Object.keys(input.attributes).length
            ? Object.keys(input.attributes).map(field => `attributes.${field}`)
            : ['attributes']
          : []),
        ...(input.initial_comment ? ['comments'] : []),
        ...(input.attachments?.length ? ['attachments'] : []),
      ],
      // ticket_number and entered_at are returned as ticket_number and created_at.
      readFields: () => ['status_id', 'priority_id', 'ticket_number', 'entered_at'],
      target: input => ({ prospective: {
        clientId: input.client_id, boardId: input.board_id,
        ...workflowTicketAssignmentScope(input.assignment ?? {})
      } })
    },
    version: 1,
    inputSchema: z.object({
      client_id: withWorkflowPicker(uuidSchema, 'Client id', 'client'),
      contact_id: withWorkflowPicker(
        uuidSchema.nullable().optional(),
        'Optional contact id',
        'contact',
        ['client_id']
      ),
      use_client_default_contact: z.boolean().default(false)
        .describe("Use the client's default contact when no contact is set (skipped when the client has none)"),
      contact_group_id: withWorkflowPicker(
        uuidSchema.nullable().optional(),
        'Optional contact group of the client the ticket is shared with, in addition to the contact',
        'contact-group',
        ['client_id']
      ),
      use_client_default_contact_group: z.boolean().default(false)
        .describe("Share the ticket with the client's default contact group when no group is set (skipped when the client has none or the board does not share with it)"),
      title: z.string().min(1).describe('Ticket subject/title'),
      description: z.string().default('').describe('Ticket description/body'),
      board_id: withWorkflowPicker(uuidSchema, 'Board id', 'board'),
      location_id: withWorkflowPicker(
        uuidSchema.nullable().optional(),
        'Optional location id',
        'client-location',
        ['client_id']
      ),
      status_id: withWorkflowPicker(
        uuidSchema.optional(),
        'Status id',
        'ticket-status',
        ['board_id']
      ),
      // R3: a board's priorities are one family, so the picker narrows by the chosen board.
      priority_id: withWorkflowPicker(uuidSchema, 'Priority id', 'ticket-priority', ['board_id']),
      assignment: withTicketAssignmentEditor(
        buildWorkflowTicketAssignmentSchema({ dependencyPrefix: 'assignment' }).optional(),
        'Ticket assignment configuration'
      ),
      category_id: withWorkflowPicker(
        uuidSchema.nullable().optional(),
        'Category id',
        'ticket-category',
        ['board_id']
      ),
      subcategory_id: withWorkflowPicker(
        uuidSchema.nullable().optional(),
        'Subcategory id',
        'ticket-subcategory',
        ['board_id', 'category_id']
      ),
      tags: z.array(workflowTagSchema).optional().describe('Optional tags (applied to ticket tags and mirrored into ticket attributes)'),
      custom_fields: z.record(z.string(), z.unknown()).optional().describe('Optional custom fields (stored in ticket attributes)'),
      attributes: z.record(z.string(), z.unknown()).optional().describe('Additional attributes (merged into ticket.attributes)'),
      initial_comment: z.object({
        body: z.string().min(1).describe('Initial comment body'),
        visibility: commentVisibilityChoice()
      }).optional().describe('Optional initial comment'),
      attachments: z.array(z.object({
        source: attachmentSourceSchema,
        filename: z.string().optional(),
        visibility: z.enum(['public', 'internal']).optional()
      })).optional().describe('Optional attachments (documents)'),
      notify: z.object({
        internal: z.boolean().default(true)
          .describe('Notify the assignee or dispatch team (in-app and email) that the ticket was created'),
        contact: withWorkflowExplicitChoice(
          z.boolean().default(false),
          'Email and notify the customer that the ticket was created',
          'Should the customer be told this ticket was created?'
        ),
      }).optional().describe('Who is notified that this ticket was created. SLA, search, webhooks and event-triggered workflows always run.'),
      idempotency_key: z.string().optional().describe('Optional external idempotency key')
    }),
    outputSchema: z.object({
      ticket_id: withWorkflowPicker(uuidSchema, 'Ticket id', 'ticket'),
      ticket_number: z.string(),
      url: z.string().nullable(),
      created_at: isoDateTimeSchema,
      status_id: withWorkflowPicker(uuidSchema, 'Status id', 'ticket-status'),
      priority_id: withWorkflowPicker(uuidSchema, 'Priority id', 'ticket-priority')
    }),
    sideEffectful: true,
    idempotency: { mode: 'actionProvided', key: actionProvidedKey },
    ui: {
      label: 'Create Ticket',
      category: 'Business Operations',
      description: 'Create a ticket in AlgaPSA'
    },
    examples: {
      minimal: {
        client_id: '00000000-0000-0000-0000-000000000000',
        title: 'Printer not working',
        description: 'The office printer is jammed.',
        board_id: '00000000-0000-0000-0000-000000000000',
        status_id: '00000000-0000-0000-0000-000000000000',
        priority_id: '00000000-0000-0000-0000-000000000000'
      }
    },
    handler: async (input, ctx, tx) => {
      const mergedAttributes: Record<string, any> = {
        ...(input.attributes ?? {})
      };
      const selection = await resolveWorkflowTags(tx.trx, tx.tenantId, 'ticket', input.tags ?? [], true);
      const normalizedTags = normalizeTicketTags(selection.texts);
      const tagLabels = [...new Set([...normalizedTags, ...selection.definitions.map((tag) => tag.tag_text)])];
      if (tagLabels.length) mergedAttributes.tags = tagLabels;
      if (input.custom_fields) mergedAttributes.custom_fields = input.custom_fields;

      if (input.status_id) {
        const status = await tenantScopedTable(tx, 'statuses')
          .where({
            status_id: input.status_id,
            status_type: 'ticket',
            board_id: input.board_id
          })
          .first();

        if (!status) {
          throwActionError(ctx, {
            category: 'ValidationError',
            code: 'VALIDATION_ERROR',
            message: 'Invalid status_id for selected board'
          });
        }
      }

      const resolvedAssignment = await resolveWorkflowTicketAssignment(
        tx,
        ctx,
        input.assignment,
      );

      // An explicit contact always wins over the client's default.
      const contactId = input.contact_id
        ?? (input.use_client_default_contact
          ? await findValidClientDefaultContactId(tx.trx, tx.tenantId, input.client_id)
          : null);

      let created: { ticketId: string; ticketNumber: string };
      try {
        created = await createTicketWithSideEffects(tx.trx, tx.tenantId, {
          actor: {
            type: 'workflow',
            userId: tx.actorUserId,
            runId: ctx.runId,
            workflowId: tx.workflowId,
            lineage: tx.lineage,
          },
          ticket: {
            title: input.title,
            description: input.description ?? '',
            client_id: input.client_id,
            contact_id: contactId ?? undefined,
            // Undefined asks for the client's default, null for none: an author opts in.
            contact_group_id: input.contact_group_id
              ?? (input.use_client_default_contact_group ? undefined : null),
            board_id: input.board_id,
            location_id: input.location_id ?? undefined,
            status_id: input.status_id,
            priority_id: input.priority_id,
            assigned_to: resolvedAssignment.assignedTo ?? undefined,
            category_id: input.category_id ?? undefined,
            subcategory_id: input.subcategory_id ?? undefined,
            source: 'workflow',
            attributes: mergedAttributes,
          },
          // The service adds the team's members; the workflow passes only the
          // explicit `support` agents, which keeps the resolved set unchanged.
          teamId: resolvedAssignment.assignedTeamId,
          additionalAgentIds: resolvedAssignment.additionalUsers
            .filter((user) => user.role === 'support')
            .map((user) => user.userId),
          tags: normalizedTags,
          tagDefinitionIds: selection.definitions.map((tag) => tag.tag_id),
          // Absent `notify` keeps today's behaviour: no customer email. Internal
          // notifications are on unless the author turns them off.
          notificationSuppression: {
            suppressInternalNotifications: input.notify?.internal === false,
            suppressContactNotifications: input.notify?.contact !== true,
          },
          // D7/R6: an automation never loses a ticket. A priority of the family the board does not
          // use becomes the board's default (R7), and a category that is not the board's is
          // dropped — a standard category held for another ITIL board is translated first (R2).
          boardFieldPolicy: 'fallback',
        });
      } catch (error) {
        rethrowAsStandardError(ctx, error);
      }

      const createdTicket = await tenantScopedTable(tx, 'tickets')
        .where({ ticket_id: created.ticketId })
        .first();
      if (!createdTicket) {
        throwActionError(ctx, { category: 'ActionError', code: 'INTERNAL_ERROR', message: 'Created ticket could not be reloaded' });
      }

      if (input.initial_comment?.body) {
        try {
          await TicketModel.createComment(
            {
              ticket_id: created.ticketId,
              content: input.initial_comment.body,
              is_internal: input.initial_comment.visibility === 'internal',
              is_resolution: false,
              author_type: 'system',
              author_id: tx.actorUserId,
              metadata: { source: 'workflow', run_id: ctx.runId, step_path: ctx.stepPath }
            },
            tx.tenantId,
            tx.trx,
            undefined,
            undefined,
            tx.actorUserId
          );
        } catch (error) {
          rethrowAsStandardError(ctx, error);
        }
      }

      if (input.attachments?.length) {
        for (const attachment of input.attachments) {
          await attachDocumentToTicket(ctx, tx, created.ticketId, {
            source: attachment.source,
            filename: attachment.filename ?? null,
            visibility: attachment.visibility
          });
        }
      }

      await writeRunAudit(ctx, tx, {
        operation: 'workflow_action:tickets.create',
        changedData: { ticket_id: created.ticketId, ticket_number: created.ticketNumber },
        details: { action_id: 'tickets.create', action_version: 1, ticket_id: created.ticketId }
      });

      return {
        ticket_id: created.ticketId,
        ticket_number: created.ticketNumber,
        url: null,
        created_at: new Date(createdTicket.entered_at).toISOString(),
        status_id: createdTicket.status_id,
        // The create runs with `boardFieldPolicy: 'fallback'`, so a priority of the family the
        // board does not use became the board's default (R7). A later step must branch on the
        // priority the ticket has, not the one that was asked for.
        priority_id: createdTicket.priority_id
      };
    }
  });

  // ---------------------------------------------------------------------------
  // A02 — tickets.add_comment
  // ---------------------------------------------------------------------------
  registerAuthorizedTicketAction(registry, {
    id: 'tickets.add_comment',
    authority: { operation: 'update', fields: input => ['comments', ...(input.attachments?.length ? ['attachments'] : [])], target: input => ({ ticketId: input.ticket_id }) },
    version: 1,
    inputSchema: z.object({
      ticket_id: withWorkflowPicker(uuidSchema, 'Ticket id', 'ticket'),
      body: z.string().min(1).describe('Comment body'),
      visibility: commentVisibilityChoice(),
      mentions: z.array(z.string().min(1)).optional().describe('Optional mentioned user ids (or @everyone)'),
      attachments: z.array(z.object({
        source: attachmentSourceSchema,
        filename: z.string().optional()
      })).optional().describe('Optional attachments (added to ticket)'),
      cc: commentEmailRecipientListSchema('Cc'),
      bcc: commentEmailRecipientListSchema('Bcc'),
      idempotency_key: z.string().optional().describe('Optional external idempotency key')
    }),
    outputSchema: z.object({
      comment_id: uuidSchema,
      created_at: isoDateTimeSchema,
      visibility: z.enum(['public', 'internal'])
    }),
    sideEffectful: true,
    idempotency: { mode: 'actionProvided', key: actionProvidedKey },
    ui: {
      label: 'Add Ticket Comment',
      category: 'Business Operations',
      description: 'Add a public or internal comment to a ticket'
    },
    handler: async (input, ctx, tx) => {
      const content = input.mentions?.length ? buildBlockNoteWithMentions({ body: input.body, mentions: input.mentions }) : input.body;

      const isInternalComment = input.visibility === 'internal';
      const ccAddresses = (input.cc ?? []).map((recipient) => recipient.email);
      const bccAddresses = (input.bcc ?? []).map((recipient) => recipient.email);
      const hasEmailRecipients = ccAddresses.length > 0 || bccAddresses.length > 0;
      if (hasEmailRecipients && isInternalComment) {
        throwActionError(ctx, {
          category: 'ValidationError',
          code: 'VALIDATION_ERROR',
          message: 'Cc/Bcc recipients cannot be added to an internal comment'
        });
      }

      let created: any;
      try {
        created = await TicketModel.createComment(
          {
            ticket_id: input.ticket_id,
            content,
            is_internal: isInternalComment,
            is_resolution: false,
            author_type: 'system',
            author_id: tx.actorUserId,
            // `metadata.source = 'workflow'` is the persisted workflow-origin marker: the ticket.status_age
            // no-activity clock ignores such comments, so a workflow's own comment can't re-arm itself.
            // Not `is_system_generated`: that would also make the comment uneditable and change how its
            // author renders, which is user-visible.
            metadata: { source: 'workflow', run_id: ctx.runId, step_path: ctx.stepPath },
            ...(hasEmailRecipients ? { emailRecipients: { cc: ccAddresses, bcc: bccAddresses } } : {})
          },
          tx.tenantId,
          tx.trx,
          // A workflow comment is silent by default. Explicit Cc/Bcc are an
          // instruction to mail someone, so the comment publishes
          // TICKET_COMMENT_ADDED and the normal subscriber delivery applies.
          hasEmailRecipients ? workflowCommentEventPublisher : undefined,
          undefined,
          tx.actorUserId
        );
      } catch (error) {
        rethrowAsStandardError(ctx, error);
      }

      if (input.attachments?.length) {
        for (const attachment of input.attachments) {
          await attachDocumentToTicket(ctx, tx, input.ticket_id, {
            source: attachment.source,
            filename: attachment.filename ?? null
          });
        }
      }

      await writeRunAudit(ctx, tx, {
        operation: 'workflow_action:tickets.add_comment',
        changedData: { ticket_id: input.ticket_id, comment_id: created.comment_id },
        details: { action_id: 'tickets.add_comment', action_version: 1, ticket_id: input.ticket_id, comment_id: created.comment_id }
      });

      return {
        comment_id: created.comment_id,
        created_at: created.created_at,
        visibility: input.visibility
      };
    }
  });

  // ---------------------------------------------------------------------------
  // A03 — tickets.update_fields
  // ---------------------------------------------------------------------------
  registerAuthorizedTicketAction(registry, {
    id: 'tickets.update_fields',
    authority: {
      operation: 'update',
      fields: input => Object.keys(input.patch).flatMap(field => {
        if (field !== 'attributes') return [field];
        const attributeKeys = Object.keys(input.patch.attributes ?? {});
        return attributeKeys.length ? attributeKeys.map(attribute => `attributes.${attribute}`) : ['attributes'];
      }),
      readFields: () => ['status_id', 'priority_id', 'tags'],
      target: input => ({ ticketId: input.ticket_id,
        ...(input.patch.assignment ? { assignment: workflowTicketAssignmentScope(input.patch.assignment) } : {}) })
    },
    version: 1,
    inputSchema: z.object({
      ticket_id: withWorkflowPicker(uuidSchema, 'Ticket id', 'ticket'),
      patch: z.object({
        status_id: withWorkflowPicker(
          uuidSchema.optional(),
          'New status id',
          'ticket-status',
          ['ticket_id']
        ),
        priority_id: withWorkflowPicker(
          uuidSchema.optional(),
          'New priority id',
          'ticket-priority'
        ),
        assignment: withTicketAssignmentEditor(
          buildWorkflowTicketAssignmentSchema({ dependencyPrefix: 'patch.assignment' }).optional(),
          'Atomic assignment replacement'
        ),
        title: z.string().min(1).optional().describe('New title'),
        category_id: withWorkflowPicker(
          uuidSchema.nullable().optional(),
          'Category id',
          'ticket-category'
        ),
        subcategory_id: withWorkflowPicker(
          uuidSchema.nullable().optional(),
          'Subcategory id',
          'ticket-subcategory'
        ),
        location_id: withWorkflowPicker(
          uuidSchema.nullable().optional(),
          'Location id',
          'client-location'
        ),
        contact_group_id: withWorkflowPicker(
          uuidSchema.nullable().optional(),
          'Contact group the ticket is shared with; must belong to the ticket client. Null removes it',
          'contact-group',
          ['ticket_id']
        ),
        due_date: isoDateTimeSchema.nullable().optional().describe('Due date'),
        tags: z.array(workflowTagSchema).optional().describe('Replaces the ticket\'s real tags (tag_definitions/tag_mappings). Tags not listed are removed; [] clears all tags.'),
        custom_fields: z.record(z.string(), z.unknown()).optional().describe('Custom fields (stored in ticket attributes)'),
        attributes: z.record(z.string(), z.unknown()).optional().describe('Attributes merge')
      }).describe('Patch object').refine((patch) => Object.keys(patch).length > 0, {
        message: 'Patch must include at least one field'
      }),
      expected_updated_at: isoDateTimeSchema.optional().describe('Optional optimistic concurrency token (ticket.updated_at)'),
      idempotency_key: z.string().optional().describe('Optional external idempotency key')
    }),
    outputSchema: z.object({
      ticket_id: withWorkflowPicker(uuidSchema, 'Ticket id', 'ticket'),
      updated_at: isoDateTimeSchema,
      status_id: withWorkflowPicker(uuidSchema.nullable(), 'Status id', 'ticket-status'),
      priority_id: withWorkflowPicker(uuidSchema.nullable(), 'Priority id', 'ticket-priority'),
      due_date: isoDateTimeSchema.nullable(),
      tags: z.array(z.string()).nullable()
    }),
    sideEffectful: true,
    idempotency: { mode: 'actionProvided', key: actionProvidedKey },
    ui: {
      label: 'Update Ticket Fields',
      category: 'Business Operations',
      description: 'Patch core ticket fields (status, priority, assignment, attributes)'
    },
    validate: (input, ctx) => {
      if (Object.keys(input.patch).some((column) => !WORKFLOW_TICKET_PATCH_FIELDS.has(column))) {
        throwActionError(ctx, { category: 'ValidationError', code: 'VALIDATION_ERROR', message: 'Patch contains an unsupported ticket field' });
      }
    },
    handler: async (input, ctx, tx) => {
      const current = await tenantScopedTable(tx, 'tickets').where('ticket_id', input.ticket_id).first();
      if (!current) {
        throwActionError(ctx, { category: 'ActionError', code: 'NOT_FOUND', message: 'Ticket not found', details: { ticket_id: input.ticket_id } });
      }

      if (input.expected_updated_at) {
        const currentUpdated = current.updated_at ? new Date(current.updated_at).toISOString() : null;
        if (!currentUpdated || currentUpdated !== input.expected_updated_at) {
          throwActionError(ctx, {
            category: 'ActionError',
            code: 'CONFLICT',
            message: 'Ticket was modified since expected_updated_at',
            details: { expected_updated_at: input.expected_updated_at, actual_updated_at: currentUpdated }
          });
        }
      }

      if (input.patch.status_id) {
        const status = await tenantScopedTable(tx, 'statuses')
          .where({
            status_id: input.patch.status_id,
            status_type: 'ticket',
            board_id: current.board_id,
          })
          .first();
        if (!status) {
          throwActionError(ctx, {
            category: 'ValidationError',
            code: 'VALIDATION_ERROR',
            message: 'Invalid status_id for selected board'
          });
        }
      }
      if (input.patch.priority_id) {
        const priority = await tenantScopedTable(tx, 'priorities').where('priority_id', input.patch.priority_id).first();
        if (!priority) {
          throwActionError(ctx, { category: 'ValidationError', code: 'VALIDATION_ERROR', message: 'Invalid priority_id for ticket' });
        }
      }

      if (input.patch.tags !== undefined) await admitWorkflowTagWrite(ctx, tx);

      let currentAttributes: Record<string, any> = {};
      const parsedAttrs = parseJsonMaybe(current.attributes);
      currentAttributes = parsedAttrs && typeof parsedAttrs === 'object' && !Array.isArray(parsedAttrs) ? parsedAttrs : {};
      const currentAdditionalUserIds = input.patch.assignment !== undefined
        ? await getCurrentTicketAdditionalUserIds(tx, input.ticket_id)
        : [];

      const mergedAttributes = {
        ...currentAttributes,
        ...(input.patch.attributes ?? {})
      } as Record<string, any>;
      if (input.patch.custom_fields) mergedAttributes.custom_fields = input.patch.custom_fields;
      // The column is the due date (below). The attribute is mirrored only because workflows written
      // before the backfill read it through tickets.find include.attributes; nothing else reads it.
      if (input.patch.due_date !== undefined) mergedAttributes.due_date = input.patch.due_date;

      const before = {
        title: (current.title as string | null) ?? null,
        status_id: (current.status_id as string | null) ?? null,
        priority_id: (current.priority_id as string | null) ?? null,
        assigned_to: (current.assigned_to as string | null) ?? null,
        assignment: input.patch.assignment !== undefined
          ? {
              primary: current.assigned_to
                ? {
                    type: current.assigned_team_id ? 'team' : 'user',
                    id: (current.assigned_team_id as string | null) ?? (current.assigned_to as string)
                  }
                : null,
              additional_user_ids: currentAdditionalUserIds
            }
          : undefined,
        category_id: (current.category_id as string | null) ?? null,
        subcategory_id: (current.subcategory_id as string | null) ?? null,
        location_id: (current.location_id as string | null) ?? null,
        contact_group_id: (current.contact_group_id as string | null) ?? null,
        due_date: toIsoOrNull(current.due_date),
        tags: input.patch.tags !== undefined
          ? (await TagModel.getTagsByEntity(input.ticket_id, 'ticket', tx.tenantId, tx.trx)).map((t) => String(t.tag_text)).sort((a, b) => a.localeCompare(b))
          : null
      };

      const resolvedAssignment = input.patch.assignment !== undefined
        ? await resolveWorkflowTicketAssignment(tx, ctx, input.patch.assignment)
        : null;

      let updated: any;
      try {
        if (resolvedAssignment) {
          await tenantScopedTable(tx, 'ticket_resources')
            .where('ticket_id', input.ticket_id)
            .delete();
        }

        const transitionBefore = await captureTicketTransitionSnapshot(tx.trx, tx.tenantId, input.ticket_id);
        updated = await TicketModel.updateTicket(
          input.ticket_id,
          workflowTicketColumnPatch({
            ...(input.patch.title ? { title: input.patch.title } : {}),
            ...(input.patch.status_id ? { status_id: input.patch.status_id } : {}),
            ...(input.patch.priority_id ? { priority_id: input.patch.priority_id } : {}),
            ...(resolvedAssignment
              ? {
                  assigned_to: resolvedAssignment.assignedTo,
                  assigned_team_id: resolvedAssignment.assignedTeamId,
                }
              : {}),
            ...(input.patch.category_id !== undefined ? { category_id: input.patch.category_id } : {}),
            ...(input.patch.subcategory_id !== undefined ? { subcategory_id: input.patch.subcategory_id } : {}),
            ...(input.patch.location_id !== undefined ? { location_id: input.patch.location_id } : {}),
            ...(input.patch.contact_group_id !== undefined ? { contact_group_id: input.patch.contact_group_id } : {}),
            // The column, not attributes: the UI, SLA, reports and the ticket.due_date trigger read it.
            ...(input.patch.due_date !== undefined ? { due_date: input.patch.due_date } : {}),
            attributes: mergedAttributes,
            updated_by: tx.actorUserId
          }) as any,
          tx.tenantId,
          tx.trx,
          { actor: { actorType: TICKET_ACTIVITY_ACTOR.WORKFLOW, userId: tx.actorUserId ?? null }, source: TICKET_ACTIVITY_SOURCE.WORKFLOW },
          {},
          undefined,
          undefined,
          tx.actorUserId
        );

        if (input.patch.tags !== undefined) {
          const selection = await resolveWorkflowTags(tx.trx, tx.tenantId, 'ticket', input.patch.tags, true);
          await replaceTagsOnEntity(tx.trx, tx.tenantId, {
            entityType: 'ticket',
            entityId: input.ticket_id,
            tags: selection.texts,
            tagDefinitionIds: selection.definitions.map((tag) => tag.tag_id),
            actorUserId: tx.actorUserId,
          });
        }

        await publishTicketTransitionsAfterCommit(tx.trx, {
          tenant: tx.tenantId,
          before: transitionBefore,
          actorUserId: tx.actorUserId ?? undefined,
          correlationId: ctx.runId,
        });

        if (resolvedAssignment) {
          await reconcileWorkflowTicketAdditionalUsers(
            tx,
            input.ticket_id,
            resolvedAssignment.assignedTo,
            resolvedAssignment.additionalUsers
          );
        }
      } catch (error) {
        rethrowAsStandardError(ctx, error);
      }

      const after = {
        title: (updated.title as string | null) ?? null,
        status_id: (updated.status_id as string | null) ?? null,
        priority_id: (updated.priority_id as string | null) ?? null,
        assigned_to: (updated.assigned_to as string | null) ?? null,
        assignment: resolvedAssignment
          ? {
              primary: resolvedAssignment.primary,
              additional_user_ids: resolvedAssignment.additionalUsers.map((additionalUser) => additionalUser.userId)
            }
          : undefined,
        category_id: (updated.category_id as string | null) ?? null,
        subcategory_id: (updated.subcategory_id as string | null) ?? null,
        location_id: (updated.location_id as string | null) ?? null,
        contact_group_id: (updated.contact_group_id as string | null) ?? null,
        due_date: toIsoOrNull(updated.due_date),
        tags: input.patch.tags !== undefined
          ? (await TagModel.getTagsByEntity(input.ticket_id, 'ticket', tx.tenantId, tx.trx)).map((t) => String(t.tag_text)).sort((a, b) => a.localeCompare(b))
          : null
      };

      await writeRunAudit(ctx, tx, {
        operation: 'workflow_action:tickets.update_fields',
        changedData: { ticket_id: input.ticket_id, before, after },
        details: { action_id: 'tickets.update_fields', action_version: 1, ticket_id: input.ticket_id }
      });

      return {
        ticket_id: input.ticket_id,
        updated_at: new Date(updated.updated_at ?? new Date().toISOString()).toISOString(),
        status_id: (updated.status_id as string | null) ?? null,
        priority_id: (updated.priority_id as string | null) ?? null,
        due_date: after.due_date,
        tags: (after.tags as string[] | null) ?? null
      };
    }
  });

  // ---------------------------------------------------------------------------
  // A04 — tickets.assign
  // ---------------------------------------------------------------------------
  registerAuthorizedTicketAction(registry, {
    id: 'tickets.assign',
    authority: {
      operation: 'update', fields: input => ['assignment', ...(input.comment ? ['comments'] : [])],
      target: input => ({ ticketId: input.ticket_id, assignment: workflowTicketAssignmentScope(input.assignment) })
    },
    version: 1,
    inputSchema: z.object({
      ticket_id: withWorkflowPicker(uuidSchema, 'Ticket id', 'ticket'),
      assignment: withTicketAssignmentEditor(
        buildWorkflowTicketAssignmentSchema({ dependencyPrefix: 'assignment', requirePrimary: true }),
        'Ticket assignment configuration'
      ),
      reason: z.string().optional().describe('Optional assignment reason'),
      comment: z.object({
        body: z.string().min(1).describe('Optional assignment comment body'),
        visibility: z.enum(['public', 'internal']).default('internal').describe('Comment visibility')
      }).optional().describe('Optional assignment comment'),
      no_op_if_already_assigned: z.boolean().default(true).describe('No-op if the resolved assignment already matches the ticket')
    }),
    outputSchema: z.object({
      ticket_id: withWorkflowPicker(uuidSchema, 'Ticket id', 'ticket'),
      assigned_type: z.enum(['user', 'team', 'queue']),
      assigned_id: withWorkflowPicker(uuidSchema, 'Assigned user or team id', 'user-or-team'),
      assigned_to: withWorkflowPicker(uuidSchema.nullable(), 'Assigned user id', 'user'),
      updated_at: isoDateTimeSchema
    }),
    sideEffectful: true,
    idempotency: { mode: 'engineProvided' },
    ui: {
      label: 'Assign Ticket',
      category: 'Business Operations',
      description: 'Assign a ticket using the canonical workflow assignment model'
    },
    handler: async (input, ctx, tx) => {
      const ticket = await tenantScopedTable(tx, 'tickets').where('ticket_id', input.ticket_id).first();
      if (!ticket) {
        throwActionError(ctx, { category: 'ActionError', code: 'NOT_FOUND', message: 'Ticket not found', details: { ticket_id: input.ticket_id } });
      }

      const resolvedAssignment = await resolveWorkflowTicketAssignment(tx, ctx, input.assignment, {
        requirePrimary: true,
      });
      const currentAdditionalUserIds = await getCurrentTicketAdditionalUserIds(tx, input.ticket_id);
      const nextAdditionalUserIds = resolvedAssignment.additionalUsers.map((additionalUser) => additionalUser.userId).sort();
      const currentAdditionalUserIdsSorted = [...currentAdditionalUserIds].sort();
      const matchesCurrentAssignment =
        (ticket.assigned_to as string | null) === resolvedAssignment.assignedTo &&
        ((ticket.assigned_team_id as string | null) ?? null) === resolvedAssignment.assignedTeamId &&
        currentAdditionalUserIdsSorted.length === nextAdditionalUserIds.length &&
        currentAdditionalUserIdsSorted.every((userId, index) => userId === nextAdditionalUserIds[index]);

      if (input.no_op_if_already_assigned && matchesCurrentAssignment) {
        await writeRunAudit(ctx, tx, {
          operation: 'workflow_action:tickets.assign',
          changedData: {
            ticket_id: input.ticket_id,
            noop: true,
            assignment: input.assignment,
            assigned_to: resolvedAssignment.assignedTo,
            reason: input.reason ?? null,
          },
          details: { action_id: 'tickets.assign', action_version: 1, ticket_id: input.ticket_id, assigned_to: resolvedAssignment.assignedTo, noop: true }
        });

        return {
          ticket_id: input.ticket_id,
          assigned_type: input.assignment.primary!.type,
          assigned_id: input.assignment.primary!.id,
          assigned_to: (ticket.assigned_to as string | null) ?? null,
          updated_at: new Date(ticket.updated_at ?? new Date().toISOString()).toISOString()
        };
      }

      let updated: any;
      try {
        await tenantScopedTable(tx, 'ticket_resources')
          .where('ticket_id', input.ticket_id)
          .delete();

        const transitionBefore = await captureTicketTransitionSnapshot(tx.trx, tx.tenantId, input.ticket_id);
        updated = await TicketModel.updateTicket(
          input.ticket_id,
          {
            assigned_to: resolvedAssignment.assignedTo,
            assigned_team_id: resolvedAssignment.assignedTeamId,
            updated_by: tx.actorUserId,
          } as any,
          tx.tenantId,
          tx.trx,
          { actor: { actorType: TICKET_ACTIVITY_ACTOR.WORKFLOW, userId: tx.actorUserId ?? null }, source: TICKET_ACTIVITY_SOURCE.WORKFLOW },
          {},
          undefined,
          undefined,
          tx.actorUserId
        );

        await publishTicketTransitionsAfterCommit(tx.trx, {
          tenant: tx.tenantId,
          before: transitionBefore,
          actorUserId: tx.actorUserId ?? undefined,
          correlationId: ctx.runId,
        });

        await reconcileWorkflowTicketAdditionalUsers(
          tx,
          input.ticket_id,
          resolvedAssignment.assignedTo,
          resolvedAssignment.additionalUsers
        );
      } catch (error) {
        rethrowAsStandardError(ctx, error);
      }

      let commentId: string | null = null;
      if (input.comment?.body) {
        try {
          const comment = await TicketModel.createComment(
            {
              ticket_id: input.ticket_id,
              content: input.comment.body,
              is_internal: input.comment.visibility === 'internal',
              is_resolution: false,
              author_type: 'system',
              author_id: tx.actorUserId,
              metadata: { source: 'workflow', run_id: ctx.runId, step_path: ctx.stepPath, reason: input.reason ?? null }
            },
            tx.tenantId,
            tx.trx,
            undefined,
            undefined,
            tx.actorUserId
          );
          commentId = (comment?.comment_id as string | undefined) ?? null;
        } catch (error) {
          rethrowAsStandardError(ctx, error);
        }
      }

      await writeRunAudit(ctx, tx, {
        operation: 'workflow_action:tickets.assign',
        changedData: {
          ticket_id: input.ticket_id,
          assignment: input.assignment,
          assigned_to: resolvedAssignment.assignedTo,
          additional_user_ids: resolvedAssignment.additionalUsers.map((additionalUser) => additionalUser.userId),
          reason: input.reason ?? null,
          comment_id: commentId,
        },
        details: { action_id: 'tickets.assign', action_version: 1, ticket_id: input.ticket_id, assigned_to: resolvedAssignment.assignedTo, comment_id: commentId }
      });

      return {
        ticket_id: input.ticket_id,
        assigned_type: input.assignment.primary!.type,
        assigned_id: input.assignment.primary!.id,
        assigned_to: (updated.assigned_to as string | null) ?? null,
        updated_at: new Date(updated.updated_at ?? new Date().toISOString()).toISOString()
      };
    }
  });

  // ---------------------------------------------------------------------------
  // A05 — tickets.close
  // ---------------------------------------------------------------------------
  registerAuthorizedTicketAction(registry, {
    id: 'tickets.close',
    authority: {
      operation: 'update',
      fields: input => ['status_id', 'resolution_code', 'resolution_text', ...(input.public_note || input.internal_note ? ['comments'] : [])],
      readFields: input => input.notify_requester ? ['title', 'contact_name_id'] : [],
      target: input => ({ ticketId: input.ticket_id })
    },
    version: 1,
    inputSchema: z.object({
      ticket_id: withWorkflowPicker(uuidSchema, 'Ticket id', 'ticket'),
      resolution: z.object({
        code: z.string().min(1).describe('Resolution code'),
        text: z.string().min(1).optional().describe('Resolution text/summary')
      }).describe('Resolution information'),
      public_note: z.string().optional().describe('Optional public closure note'),
      internal_note: z.string().optional().describe('Optional internal closure note'),
      notify_requester: z.boolean().default(false).describe('Notify requester via email'),
      email: z.object({
        subject: z.string().optional(),
        html: z.string().optional(),
        text: z.string().optional()
      }).optional().describe('Optional email overrides')
    }),
    outputSchema: z.object({
      ticket_id: uuidSchema,
      closed_at: isoDateTimeSchema,
      resolution_code: z.string(),
      final_status_id: uuidSchema
    }),
    sideEffectful: true,
    idempotency: { mode: 'engineProvided' },
    ui: {
      label: 'Close Ticket',
      category: 'Business Operations',
      description: 'Close a ticket with resolution and optional notification'
    },
    handler: async (input, ctx, tx) => {
      const ticket = await tenantScopedTable(tx, 'tickets').where('ticket_id', input.ticket_id).first();
      if (!ticket) {
        throwActionError(ctx, { category: 'ActionError', code: 'NOT_FOUND', message: 'Ticket not found', details: { ticket_id: input.ticket_id } });
      }

      if (ticket.closed_at) {
        throwActionError(ctx, { category: 'ActionError', code: 'CONFLICT', message: 'Ticket already closed', details: { ticket_id: input.ticket_id } });
      }

      const currentStatus = ticket.status_id
        ? await tenantScopedTable(tx, 'statuses')
          .where({
            status_id: ticket.status_id,
            status_type: 'ticket',
            board_id: ticket.board_id,
          })
          .first()
        : null;
      if (currentStatus?.is_closed) {
        throwActionError(ctx, { category: 'ActionError', code: 'CONFLICT', message: 'Ticket is already in a closed status', details: { status_id: ticket.status_id } });
      }

      // Choose a closed status.
      const closedStatus = await tenantScopedTable(tx, 'statuses')
        .where({
          status_type: 'ticket',
          board_id: ticket.board_id,
        })
        .andWhere('is_closed', true)
        .orderBy('is_default', 'desc')
        .orderBy('order_number', 'asc')
        .first();
      if (!closedStatus) {
        throwActionError(ctx, { category: 'ActionError', code: 'INTERNAL_ERROR', message: 'No closed ticket status configured' });
      }

      const nowIso = ctx.nowIso();
      const parsedAttrs = parseJsonMaybe(ticket.attributes);
      const currentAttributes =
        parsedAttrs && typeof parsedAttrs === 'object' && !Array.isArray(parsedAttrs) ? parsedAttrs : {};
      const mergedAttributes = {
        ...currentAttributes,
        resolution_code: input.resolution.code,
        resolution_text: input.resolution.text ?? null
      } as Record<string, any>;
      const persistedResolutionCode = mergedAttributes.resolution_code as string;

      // Workflow closes are exempt from board close rules; the exemption is
      // recorded as an audited bypass when the board has enabled gates.
      await auditCloseRulesBypassIfGated(
        tx.trx,
        tx.tenantId,
        input.ticket_id,
        ticket.board_id,
        'workflow',
        { actorType: TICKET_ACTIVITY_ACTOR.WORKFLOW, userId: tx.actorUserId ?? null },
        TICKET_ACTIVITY_SOURCE.WORKFLOW
      );

      const transitionBefore = await captureTicketTransitionSnapshot(tx.trx, tx.tenantId, input.ticket_id);
      // Update ticket closure fields.
      // LEVERAGE: pattern ticket-status-write — applyTicketPatch spreads the status clock patch into the UPDATE
      await applyTicketPatch(tx.trx, {
        tenant: tx.tenantId,
        ticketId: input.ticket_id,
        patch: {
          status_id: closedStatus.status_id,
          is_closed: true,
          closed_at: nowIso,
          closed_by: tx.actorUserId,
          attributes: mergedAttributes,
        },
        actor: { actorType: TICKET_ACTIVITY_ACTOR.WORKFLOW, userId: tx.actorUserId ?? null },
        source: TICKET_ACTIVITY_SOURCE.WORKFLOW,
        stampUserId: tx.actorUserId ?? null,
      });

      await publishTicketTransitionsAfterCommit(tx.trx, {
        tenant: tx.tenantId,
        before: transitionBefore,
        actorUserId: tx.actorUserId ?? undefined,
        correlationId: ctx.runId,
      });

      // No `closes_ticket` on either note. That flag suppresses a comment's own email because the
      // Ticket Closed email carries the comment instead — its text, its files, its inline images
      // and its one-off Cc/Bcc — and it is the close event's `closingCommentIds` that names which
      // comment that is. This action publishes no TICKET_CLOSED (only the transition events above)
      // and passes no comment publisher, so there is no message to pair with: flagging these notes
      // would only arm the suppression for whichever email path this action gains next. The notes
      // stay resolutions, which is what the Resolution box, the bundle mirror and the board close
      // rules read.
      if (input.public_note) {
        await TicketModel.createComment(
          {
            ticket_id: input.ticket_id,
            content: input.public_note,
            is_internal: false,
            is_resolution: true,
            author_type: 'system',
            author_id: tx.actorUserId,
            metadata: { source: 'workflow', run_id: ctx.runId, step_path: ctx.stepPath }
          },
          tx.tenantId,
          tx.trx,
          undefined,
          undefined,
          tx.actorUserId
        );
      }

      if (input.internal_note) {
        await TicketModel.createComment(
          {
            ticket_id: input.ticket_id,
            content: input.internal_note,
            is_internal: true,
            is_resolution: true,
            author_type: 'system',
            author_id: tx.actorUserId,
            metadata: { source: 'workflow', run_id: ctx.runId, step_path: ctx.stepPath }
          },
          tx.tenantId,
          tx.trx,
          undefined,
          undefined,
          tx.actorUserId
        );
      }

      if (input.notify_requester) {
        const contactId = (ticket.contact_name_id as string | null) ?? null;
        if (!contactId) {
          throwActionError(ctx, { category: 'ValidationError', code: 'VALIDATION_ERROR', message: 'Ticket has no requester contact to notify' });
        }
        const contact = await tenantScopedTable(tx, 'contacts').where('contact_name_id', contactId).first();
        const email = contact?.email ? String(contact.email) : null;
        if (!email) {
          throwActionError(ctx, { category: 'ValidationError', code: 'VALIDATION_ERROR', message: 'Requester contact has no email address' });
        }

        const { TenantEmailService, StaticTemplateProcessor } = getWorkflowEmailProvider();
        const service = TenantEmailService.getInstance(tx.tenantId);
        const subject = input.email?.subject ?? `Ticket ${ticket.ticket_number ?? ''} closed`;
        const html = input.email?.html ?? `<p>Your ticket has been closed.</p><p>Resolution: ${input.resolution.code}</p>`;
        const text = input.email?.text ?? `Your ticket has been closed.\nResolution: ${input.resolution.code}`;
        const templateProcessor = new StaticTemplateProcessor(subject, html, text);
        const result = await service.sendEmail({
          mailClass: 'ticket',
          boardId: ticket.board_id ?? undefined,
          tenantId: tx.tenantId,
          to: { email },
          templateProcessor,
          templateData: {
            ticket: {
              ticketNumber: ticket.ticket_number ?? null,
              title: ticket.title ?? null,
              resolutionCode: input.resolution.code,
              resolutionText: input.resolution.text ?? null
            }
          }
        } as any);
        if (!result.success) {
          throwActionError(ctx, { category: 'TransientError', code: 'TRANSIENT_FAILURE', message: result.error ?? 'Failed to send requester email' });
        }
      }

      await writeRunAudit(ctx, tx, {
        operation: 'workflow_action:tickets.close',
        changedData: { ticket_id: input.ticket_id, closed_at: nowIso, resolution_code: persistedResolutionCode },
        details: { action_id: 'tickets.close', action_version: 1, ticket_id: input.ticket_id, closed_at: nowIso }
      });

      return {
        ticket_id: input.ticket_id,
        closed_at: nowIso,
        resolution_code: persistedResolutionCode,
        final_status_id: closedStatus.status_id as string
      };
    }
  });

  // ---------------------------------------------------------------------------
  // A06 — tickets.link_entities
  // ---------------------------------------------------------------------------
  registerAuthorizedTicketAction(registry, {
    id: 'tickets.link_entities',
    authority: { operation: 'update', fields: () => ['entity_links'], target: input => ({ ticketId: input.ticket_id }) },
    version: 1,
    inputSchema: z.object({
      ticket_id: withWorkflowPicker(uuidSchema, 'Ticket id', 'ticket'),
      entity_type: z.enum(['project', 'project_task', 'asset', 'contract']).describe('Entity type'),
      entity_id: uuidSchema.describe('Entity id'),
      link_type: z.string().min(1).describe(
        "Link type. Project, project task and contract links keep this value as given. Asset links are stored in asset_associations, which keeps only 'affected' or 'related' as the relationship; any other value is stored as 'affected' and the original value is kept in the link's notes as 'link_type: <value>'."
      ),
      metadata: z.record(z.string(), z.unknown()).optional().describe('Optional link metadata. For asset links it is written to the link notes as JSON.')
    }),
    outputSchema: z.object({
      link_id: uuidSchema,
      entity_type: z.string(),
      entity_id: uuidSchema,
      link_type: z.string().describe('Link type as stored. For asset links this is the stored relationship (affected or related), which for an already-linked asset is the existing link\'s relationship.'),
      source: z.enum(['asset_associations', 'ticket_entity_links']).describe('Table that holds the link'),
      linked_entity_summary: z.object({
        type: z.string(),
        id: uuidSchema,
        name: z.string().nullable(),
        url: z.string().nullable()
      })
    }),
    sideEffectful: true,
    idempotency: { mode: 'engineProvided' },
    ui: { label: 'Link Ticket Entity', category: 'Business Operations', description: 'Link a ticket to a project, project task, asset or contract. Asset links only keep affected or related as link_type; see the link_type field.' },
    handler: async (input, ctx, tx) => {
      // Asset links are canonical in asset_associations (shared with the UI/REST/RMM paths);
      // other types live in ticket_entity_links. See shared/services/tickets/ticketLinks.ts.
      if (input.entity_type === 'asset') {
        await assertWorkflowAssetLinkAllowed(ctx, tx, input.ticket_id, input.entity_id);
      }
      let result;
      try {
        result = await linkTicketEntity(tx.trx, tx.tenantId, {
          ticketId: input.ticket_id,
          entityType: input.entity_type,
          entityId: input.entity_id,
          linkType: input.link_type,
          metadata: input.metadata,
          actorUserId: tx.actorUserId,
        });
      } catch (error) {
        if (error instanceof TicketLinkError) {
          throwActionError(ctx, { category: 'ActionError', code: error.code, message: error.message });
        }
        throw error;
      }

      await writeRunAudit(ctx, tx, {
        operation: 'workflow_action:tickets.link_entities',
        changedData: { ticket_id: input.ticket_id, entity_type: input.entity_type, entity_id: input.entity_id, link_type: input.link_type },
        details: { action_id: 'tickets.link_entities', action_version: 1, link_id: result.link_id, source: result.source }
      });

      return {
        link_id: result.link_id,
        entity_type: result.entity_type,
        entity_id: result.entity_id,
        link_type: result.link_type,
        source: result.source,
        linked_entity_summary: { type: result.entity_type, id: result.entity_id, name: result.name, url: null }
      };
    }
  });

  // ---------------------------------------------------------------------------
  // tickets.find_linked_entities — read mirror of tickets.link_entities
  // ---------------------------------------------------------------------------
  const linkedEntitySchema = z.object({
    entity_type: z.enum(TICKET_LINK_ENTITY_TYPES),
    entity_id: uuidSchema,
    name: z.string().nullable().describe('Display name of the linked entity'),
    relationship_type: z.string(),
    linked_at: isoDateTimeSchema.nullable(),
    source: z.enum(['asset_associations', 'ticket_entity_links']),
    legacy: z.boolean().optional().describe('Asset link stored in the legacy ticket_entity_links table'),
    asset: z.object({
      asset_id: uuidSchema,
      asset_tag: z.string().nullable(),
      asset_name: z.string().nullable(),
      asset_type: z.string().nullable(),
      client_id: uuidSchema.nullable(),
    }).optional(),
    external_ids: z.array(z.object({
      integration_type: z.string().describe('RMM provider, e.g. levelio, ninjaone'),
      external_entity_id: z.string().describe('Device id in the RMM provider'),
      external_realm_id: z.string().nullable(),
    })).optional().describe('RMM provider device ids mapped to the asset (assets only)'),
  });

  registerAuthorizedTicketAction(registry, {
    id: 'tickets.find_linked_entities',
    authority: { operation: 'read', fields: () => ['entity_links'], target: () => ({}) },
    version: 1,
    inputSchema: z.object({
      ticket_id: withWorkflowPicker(uuidSchema, 'Ticket id', 'ticket'),
      entity_type: z.enum(['all', ...TICKET_LINK_ENTITY_TYPES]).default('all').describe('Restrict to one entity type'),
      relationship_type: z.string().min(1).optional().describe('Only links with this relationship type (assets: affected/related; others: link_type)'),
      include_external_ids: z.boolean().default(true).describe('Include RMM provider and external device id for assets'),
      limit: z.number().int().positive().max(TICKET_LINK_MAX_LIMIT).default(TICKET_LINK_DEFAULT_LIMIT).describe('Maximum number of links to return'),
      on_not_found: withWorkflowNotFoundPolicy(z.enum(['return_empty', 'error']).default('return_empty'), 'What to do when the ticket has no links'),
    }),
    outputSchema: z.object({
      ticket_id: uuidSchema,
      links: z.array(linkedEntitySchema),
    }),
    sideEffectful: false,
    idempotency: { mode: 'engineProvided' },
    ui: {
      label: 'Find Ticket Linked Entities',
      category: 'Business Operations',
      description: 'Return the assets, projects, project tasks and contracts linked to a ticket. Asset rows carry the RMM provider and external device id, ready for RMM device lookups.',
    },
    examples: {
      minimal: { ticket_id: '00000000-0000-0000-0000-000000000000', entity_type: 'asset' },
    },
    handler: async (input, ctx, tx, grant) => {
      if (!grant.ticket || workflowTicketFieldHidden(grant.redactedFields, 'entity_links')) {
        throwActionError(ctx, { category: 'ActionError', code: 'NOT_FOUND', message: 'Ticket not found' });
      }
      if (input.entity_type === 'all' || input.entity_type === 'asset') {
        await requirePermission(ctx, tx, { resource: 'asset', action: 'read' });
      }

      const links = await listTicketLinks(tx.trx, tx.tenantId, {
        ticketId: input.ticket_id,
        entityType: input.entity_type,
        relationshipType: input.relationship_type,
        includeExternalIds: input.include_external_ids,
        limit: input.limit,
      });

      if (links.length === 0 && input.on_not_found === 'error') {
        throwActionError(ctx, { category: 'ActionError', code: 'NOT_FOUND', message: 'No linked entities found for ticket' });
      }

      return { ticket_id: input.ticket_id, links: links.map((l) => linkedEntitySchema.parse(l)) };
    }
  });

  // ---------------------------------------------------------------------------
  // A07 — tickets.add_attachment
  // ---------------------------------------------------------------------------
  registerAuthorizedTicketAction(registry, {
    id: 'tickets.add_attachment',
    authority: { operation: 'update', fields: input => ['attachments', ...(input.comment ? ['comments'] : [])], target: input => ({ ticketId: input.ticket_id }) },
    version: 1,
    inputSchema: z.object({
      ticket_id: withWorkflowPicker(uuidSchema, 'Ticket id', 'ticket'),
      source: attachmentSourceSchema.describe('Attachment source'),
      filename: z.string().optional().describe('Optional filename'),
      visibility: z.enum(['public', 'internal']).optional().describe('Visibility (currently informational)'),
      comment: z.object({
        body: z.string().min(1),
        visibility: commentVisibilityChoice()
      }).optional().describe('Optional comment to add alongside the attachment'),
      idempotency_key: z.string().optional().describe('Optional external idempotency key')
    }),
    outputSchema: z.object({
      attachment_id: uuidSchema.describe('Document id used as the attachment identifier'),
      filename: z.string(),
      mime_type: z.string().nullable(),
      storage_ref: z.string().nullable().describe('Storage file id (external_files.file_id) when available')
    }),
    sideEffectful: true,
    idempotency: { mode: 'actionProvided', key: actionProvidedKey },
    ui: { label: 'Add Ticket Attachment', category: 'Business Operations', description: 'Attach a document/file to a ticket' },
    handler: async (input, ctx, tx) => {
      await requirePermission(ctx, tx, { resource: 'document', action: 'create' });
      const attached = await attachDocumentToTicket(ctx, tx, input.ticket_id, {
        source: input.source,
        filename: input.filename ?? null,
        visibility: input.visibility
      });

      if (input.comment?.body) {
        await TicketModel.createComment(
          {
            ticket_id: input.ticket_id,
            content: input.comment.body,
            is_internal: input.comment.visibility === 'internal',
            is_resolution: false,
            author_type: 'system',
            author_id: tx.actorUserId,
            metadata: { source: 'workflow', attachment_id: attached.document_id, run_id: ctx.runId, step_path: ctx.stepPath }
          },
          tx.tenantId,
          tx.trx,
          undefined,
          undefined,
          tx.actorUserId
        );
      }
      await writeRunAudit(ctx, tx, {
        operation: 'workflow_action:tickets.add_attachment',
        changedData: { ticket_id: input.ticket_id, document_id: attached.document_id },
        details: { action_id: 'tickets.add_attachment', action_version: 1, ticket_id: input.ticket_id, document_id: attached.document_id }
      });
      return {
        attachment_id: attached.document_id,
        filename: attached.filename,
        mime_type: attached.content_type ?? null,
        storage_ref: attached.file_id ?? null
      };
    }
  });

  // ---------------------------------------------------------------------------
  // A08 — tickets.find
  // ---------------------------------------------------------------------------
  // Descriptions are the field labels people see when picking ticket data in the designer.
  const ticketSummarySchema = z.object({
    ticket_id: withWorkflowPicker(uuidSchema, 'Ticket', 'ticket'),
    ticket_number: z.string().describe('Ticket number'),
    title: z.string().nullable().describe('Title'),
    url: z.string().nullable().describe('Link to the ticket'),
    client_id: withWorkflowPicker(uuidSchema.nullable(), 'Client', 'client'),
    client_name: z.string().nullable().describe('Client name'),
    company_id: uuidSchema.nullable().describe('Client (old name for client_id)'),
    board_id: withWorkflowPicker(uuidSchema.nullable(), 'Board', 'board'),
    board_name: z.string().nullable().describe('Board name'),
    contact_name_id: withWorkflowPicker(uuidSchema.nullable(), 'Requester contact', 'contact'),
    contact_name: z.string().nullable().describe('Requester name'),
    status_id: withWorkflowPicker(uuidSchema.nullable(), 'Status', 'ticket-status'),
    status_name: z.string().nullable().describe('Status name'),
    priority_id: withWorkflowPicker(uuidSchema.nullable(), 'Priority', 'ticket-priority'),
    priority_name: z.string().nullable().describe('Priority name'),
    category_id: withWorkflowPicker(uuidSchema.nullable(), 'Category', 'ticket-category'),
    category_name: z.string().nullable().describe('Category name'),
    subcategory_id: withWorkflowPicker(uuidSchema.nullable(), 'Subcategory', 'ticket-subcategory'),
    subcategory_name: z.string().nullable().describe('Subcategory name'),
    assigned_to: withWorkflowPicker(uuidSchema.nullable(), 'Assigned technician', 'user'),
    assigned_to_name: z.string().nullable().describe('Assigned technician name'),
    assigned_team_id: uuidSchema.nullable().describe('Assigned team'),
    entered_at: isoDateTimeSchema.nullable().describe('Created at'),
    updated_at: isoDateTimeSchema.nullable().describe('Last updated at'),
    closed_at: isoDateTimeSchema.nullable().describe('Closed at'),
    is_closed: z.boolean().nullable().describe('Is closed'),
    due_date: isoDateTimeSchema.nullable().describe('Due date'),
    ticket_origin: z.string().nullable().describe('Where the ticket came from (internal, client_portal, inbound_email, api, recurring)'),
    source: z.string().nullable().describe('Ticket source (e.g. email, portal, ninjaone, tacticalrmm, workflow)'),
    recurrence: z.object({
      definition_id: z.string().describe('Recurring schedule (definition) ID'),
      occurrence_id: z.string().describe('Recurring occurrence ID'),
      occurrence_date: z.string().describe('Scheduled date of the occurrence (YYYY-MM-DD)'),
    }).nullable().describe('Recurring schedule that generated the ticket'),
    response_state: z.enum(['awaiting_client', 'awaiting_internal']).nullable().optional().describe('Waiting on (client or internal)'),
    attributes: z.record(z.string(), z.unknown()).optional().describe('Custom attributes')
  });

  type TicketDisplayNames = {
    client_name: string | null;
    board_name: string | null;
    contact_name: string | null;
    status_name: string | null;
    priority_name: string | null;
    category_name: string | null;
    subcategory_name: string | null;
    assigned_to_name: string | null;
  };

  // Display names let workflows show and compare a ticket's related records by name
  // (priority_name = "High") without looking up ids.
  const loadTicketDisplayNames = async (tx: TenantTxContext, ticket: any, redactions: string[]): Promise<TicketDisplayNames> => {
    const lookup = async (table: string, idColumn: string, id: unknown, read: (row: any) => unknown): Promise<string | null> => {
      if (typeof id !== 'string' || id.length === 0) return null;
      const row = await tenantScopedTable(tx, table).where(idColumn, id).first();
      const value = row ? read(row) : null;
      return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
    };
    const allowed = (field: keyof TicketDisplayNames) => !workflowTicketFieldHidden(redactions, field);
    const clientId = ticket.client_id ?? ticket.company_id ?? null;

    const [
      client_name,
      board_name,
      contact_name,
      status_name,
      priority_name,
      category_name,
      subcategory_name,
      assigned_to_name,
    ] = await Promise.all([
      allowed('client_name') ? lookup('clients', 'client_id', clientId, (row) => row.client_name) : null,
      allowed('board_name') ? lookup('boards', 'board_id', ticket.board_id, (row) => row.board_name) : null,
      allowed('contact_name') ? lookup('contacts', 'contact_name_id', ticket.contact_name_id, (row) => row.full_name) : null,
      allowed('status_name') ? lookup('statuses', 'status_id', ticket.status_id, (row) => row.name) : null,
      allowed('priority_name') ? lookup('priorities', 'priority_id', ticket.priority_id, (row) => row.priority_name) : null,
      allowed('category_name') ? lookup('categories', 'category_id', ticket.category_id, (row) => row.category_name) : null,
      allowed('subcategory_name') ? lookup('categories', 'category_id', ticket.subcategory_id, (row) => row.category_name) : null,
      allowed('assigned_to_name') ? lookup('users', 'user_id', ticket.assigned_to, (row) =>
        `${row.first_name ?? ''} ${row.last_name ?? ''}`.trim() || row.username) : null,
    ]);

    return {
      client_name,
      board_name,
      contact_name,
      status_name,
      priority_name,
      category_name,
      subcategory_name,
      assigned_to_name,
    };
  };

  const ticketCommentSchema = z.object({
    comment_id: uuidSchema.describe('Comment'),
    note: z.string().describe('Comment text'),
    is_internal: z.boolean().describe('Is an internal note'),
    is_resolution: z.boolean().describe('Is the resolution'),
    created_at: isoDateTimeSchema.describe('Written at'),
    user_id: withWorkflowPicker(uuidSchema.nullable(), 'Author (technician)', 'user'),
    contact_name_id: withWorkflowPicker(uuidSchema.nullable(), 'Author (contact)', 'contact'),
    // Client-portal replies are authored by a user (user_type 'client'), so user_id
    // alone cannot distinguish a client reply from an agent reply.
    author_type: z.string().nullable()
  });

  const toTicketComment = (row: any) => ticketCommentSchema.parse({
    comment_id: row.comment_id,
    note: row.note,
    is_internal: Boolean(row.is_internal),
    is_resolution: Boolean(row.is_resolution),
    created_at: new Date(row.created_at ?? new Date().toISOString()).toISOString(),
    user_id: row.user_id ?? null,
    contact_name_id: row.contact_id ?? null,
    author_type: row.author_type ?? null
  });

  const ticketAttachmentSchema = z.object({
    document_id: uuidSchema,
    document_name: z.string(),
    file_id: uuidSchema.nullable(),
    mime_type: z.string().nullable(),
    associated_at: isoDateTimeSchema.nullable()
  });

  const collectionMetaSchema = z.object({
    total_count: z.number().int(),
    returned_count: z.number().int(),
    truncated: z.boolean()
  });

  const readCount = (row: any): number => {
    const value = row?.count ?? row?.['count(*)'] ?? row?.['count'];
    if (typeof value === 'number') {
      return value;
    }
    if (typeof value === 'bigint') {
      return Number(value);
    }
    if (typeof value === 'string') {
      return Number.parseInt(value, 10) || 0;
    }
    return 0;
  };

  registerAuthorizedTicketAction(registry, {
    id: 'tickets.find',
    authority: {
      operation: 'read',
      fields: input => [
        'ticket_id', 'ticket_number', 'title', 'url', 'client_id', 'board_id', 'contact_id',
        'status_id', 'priority_id', 'category_id', 'subcategory_id', 'assignment',
        'entered_at', 'updated_at', 'closed_at', 'is_closed', 'response_state', 'comments',
        ...(input.include?.attributes || input.include?.custom_fields ? ['attributes'] : []),
        ...(input.include?.attachments ? ['attachments'] : []),
      ],
      target: () => ({})
    },
    version: 1,
    inputSchema: z.object({
      ticket_id: withWorkflowPicker(uuidSchema.optional(), 'Ticket id', 'ticket'),
      ticket_number: z.string().optional().describe('Ticket number'),
      external_ref: z.string().optional().describe('External reference (stored in tickets.attributes.external_ref)'),
      response_state: z.enum(['awaiting_client', 'awaiting_internal']).optional().describe('Optional response state filter'),
      on_not_found: withWorkflowNotFoundPolicy(z.enum(['return_null', 'error']).default('return_null'), 'What to do when nothing is found'),
      include: z.object({
        comments: z.boolean().optional().describe('Also return the ticket\'s comments (the latest comment is always returned)'),
        attachments: z.boolean().optional().describe('Also return the ticket\'s attachments'),
        attributes: z.boolean().optional().describe('Also return the ticket\'s custom attributes'),
        custom_fields: z.boolean().optional().describe('Same as attributes'),
        comments_limit: z.number().int().min(1).max(200).default(50).describe('How many comments to return, 1 to 200 (default 50)'),
        comments_order: z.enum(['asc', 'desc']).optional().describe('Comment order: asc returns oldest first (default), desc returns newest first'),
        comments_created_after: z.string().optional().describe('Only return comments created after this date and time (ISO 8601)'),
        attachments_limit: z.number().int().min(1).max(200).default(50).describe('How many attachments to return, 1 to 200 (default 50)')
      }).optional()
    }).refine((val) => Boolean(val.ticket_id || val.ticket_number || val.external_ref), { message: 'ticket_id, ticket_number, or external_ref is required' }),
    outputSchema: z.object({
      ticket: ticketSummarySchema.nullable(),
      latest_comment: ticketCommentSchema.nullable().optional()
        .describe('The most recent comment on the ticket, from anyone'),
      latest_customer_comment: ticketCommentSchema.nullable().optional()
        .describe('The most recent public comment from the customer, such as a client portal or email reply'),
      comments: z.array(ticketCommentSchema).optional(),
      comments_meta: collectionMetaSchema.optional(),
      attachments: z.array(ticketAttachmentSchema).optional(),
      attachments_meta: collectionMetaSchema.optional()
    }),
    sideEffectful: false,
    idempotency: { mode: 'engineProvided' },
    ui: {
      label: 'Find Ticket',
      category: 'Business Operations',
      description: 'Fetch a ticket by id, number, or external reference with optional response-state filter and bounded comments/attachments includes'
    },
    handler: async (input, ctx, tx, grant) => {
      const startedAt = Date.now();
      const hidden = (...fields: string[]) => workflowTicketFieldHidden(grant.redactedFields, ...fields);
      const ticket = grant.ticket && !hidden('ticket_id', 'ticket_number')
        ? redactWorkflowTicket(grant.ticket, grant.redactedFields) : null;
      if (!ticket) {
        if (input.on_not_found === 'error') {
          throwActionError(ctx, { category: 'ActionError', code: 'NOT_FOUND', message: 'Ticket not found' });
        }
        return { ticket: null, latest_comment: null, latest_customer_comment: null, comments: [], attachments: [] };
      }

      const include: Partial<NonNullable<typeof input.include>> = input.include ?? {};
      // redactWorkflowTicket already omitted attributes that store a masked key.
      const includeAttributes = Boolean(include.attributes || include.custom_fields)
        && ticket.attributes !== undefined;
      const attrs = includeAttributes ? parseJsonMaybe(ticket.attributes) : undefined;

      const displayNames = await loadTicketDisplayNames(tx, ticket, grant.redactedFields);
      const clientId = ticket.client_id ?? ticket.company_id ?? null;
      // Only recurring-origin tickets can have a schedule behind them, so other tickets skip the lookup.
      const provenance = ticket.ticket_origin === 'recurring'
        ? (await loadTicketRecurringProvenance(tx.trx, tx.tenantId, [ticket.ticket_id])).get(ticket.ticket_id)
        : undefined;
      const parsedTicket = ticketSummarySchema.parse(redactWorkflowTicket({
        ...displayNames,
        ticket_id: ticket.ticket_id,
        ticket_number: ticket.ticket_number,
        title: ticket.title ?? null,
        url: ticket.url ?? null,
        client_id: clientId,
        company_id: clientId,
        board_id: ticket.board_id ?? null,
        contact_name_id: ticket.contact_name_id ?? null,
        status_id: ticket.status_id ?? null,
        priority_id: ticket.priority_id ?? null,
        category_id: ticket.category_id ?? null,
        subcategory_id: ticket.subcategory_id ?? null,
        assigned_to: ticket.assigned_to ?? null,
        assigned_team_id: ticket.assigned_team_id ?? null,
        entered_at: ticket.entered_at ? new Date(ticket.entered_at).toISOString() : null,
        updated_at: ticket.updated_at ? new Date(ticket.updated_at).toISOString() : null,
        closed_at: ticket.closed_at ? new Date(ticket.closed_at).toISOString() : null,
        is_closed: ticket.is_closed ?? null,
        due_date: toIsoOrNull(ticket.due_date),
        ticket_origin: ticket.ticket_origin ?? null,
        source: ticket.source ?? null,
        recurrence: provenance
          ? { definition_id: provenance.definitionId, occurrence_id: provenance.occurrenceId, occurrence_date: provenance.occurrenceDate }
          : null,
        response_state: ticket.response_state ?? null,
        ...(includeAttributes ? { attributes: (attrs && typeof attrs === 'object' && !Array.isArray(attrs)) ? attrs : {} } : {})
      }, grant.redactedFields));

      const latestCommentQuery = () => orderTicketCommentsNewestFirst(
        tenantScopedTable(tx, 'comments').where('ticket_id', ticket.ticket_id)
          .whereRaw('?', [mainStreamCommentSql(tx.trx, 'comments')])
      );
      const [latestCommentRow, latestCustomerCommentRow] = await Promise.all([
        hidden('comments', 'latest_comment') ? null : latestCommentQuery().first(),
        hidden('comments', 'latest_customer_comment') ? null : whereCustomerAuthoredComment(latestCommentQuery()).first(),
      ]);

      const result: any = {
        ticket: parsedTicket,
        latest_comment: latestCommentRow ? toTicketComment(latestCommentRow) : null,
        latest_customer_comment: latestCustomerCommentRow ? toTicketComment(latestCustomerCommentRow) : null,
      };

      if (include.comments && !hidden('comments')) {
        const commentLimit = include.comments_limit ?? 50;
        const applyCommentFilters = (query: Knex.QueryBuilder) => {
          query.where('ticket_id', ticket.ticket_id);
          if (include.comments_created_after) {
            query.andWhere('created_at', '>', include.comments_created_after);
          }
          return query;
        };
        const totalRow = await applyCommentFilters(tenantScopedTable(tx, 'comments')
          .whereRaw('?', [mainStreamCommentSql(tx.trx, 'comments')]))
          .count('* as count')
          .first();
        const totalCount = readCount(totalRow);
        const rows = await applyCommentFilters(tenantScopedTable(tx, 'comments')
          .whereRaw('?', [mainStreamCommentSql(tx.trx, 'comments')]))
          .orderBy('created_at', include.comments_order ?? 'asc')
          .limit(commentLimit);
        result.comments = rows.map(toTicketComment);
        result.comments_meta = {
          total_count: totalCount,
          returned_count: result.comments.length,
          truncated: totalCount > result.comments.length
        };
      }

      if (include.attachments && !hidden('attachments')) {
        const attachmentLimit = include.attachments_limit ?? 50;
        const db = tenantDb(tx.trx, tx.tenantId);
        const attachmentQuery = db.table('document_associations as da');
        db.tenantJoin(attachmentQuery, 'documents as d', 'da.document_id', 'd.document_id', {
          rootTenantColumn: 'da.tenant'
        });
        await restrictTicketCallDocuments(attachmentQuery, db, ticket.ticket_id);
        const rows = await attachmentQuery
          .where({ 'da.entity_type': 'ticket', 'da.entity_id': ticket.ticket_id })
          .select('d.document_id', 'd.document_name', 'd.file_id', 'd.mime_type', 'da.created_at as associated_at');
        result.attachments = rows.slice(0, attachmentLimit).map((row: any) => ticketAttachmentSchema.parse({
          document_id: row.document_id,
          document_name: row.document_name,
          file_id: row.file_id ?? null,
          mime_type: row.mime_type ?? null,
          associated_at: row.associated_at ? new Date(row.associated_at).toISOString() : null
        }));
        result.attachments_meta = {
          total_count: rows.length,
          returned_count: result.attachments.length,
          truncated: rows.length > result.attachments.length
        };
      }

      const durationMs = Date.now() - startedAt;
      ctx.logger?.info('workflow_action:tickets.find', {
        duration_ms: durationMs,
        include_comments: Boolean(include.comments),
        include_attachments: Boolean(include.attachments),
        comments_count: Array.isArray(result.comments) ? result.comments.length : 0,
        attachments_count: Array.isArray(result.attachments) ? result.attachments.length : 0
      });

      return result;
    }
  });

  // ---------------------------------------------------------------------------
  // A09 — tickets.apply_checklist
  // ---------------------------------------------------------------------------
  registerAuthorizedTicketAction(registry, {
    id: 'tickets.apply_checklist',
    authority: { operation: 'update', fields: () => ['checklist'], target: input => ({ ticketId: input.ticket_id }) },
    version: 1,
    inputSchema: z.object({
      ticket_id: withWorkflowPicker(uuidSchema, 'Ticket id', 'ticket'),
      template_id: uuidSchema.describe('Checklist template id')
    }),
    outputSchema: z.object({
      ticket_id: uuidSchema,
      template_id: uuidSchema,
      applied: z.boolean().describe('False when the template was already on the ticket (idempotent no-op)'),
      items_added: z.number().int(),
      reason: z.enum(['template-client-mismatch']).optional().describe('Set when the template is scoped to a different client than the ticket and was not applied')
    }),
    sideEffectful: true,
    idempotency: { mode: 'engineProvided' },
    ui: {
      label: 'Apply checklist template',
      category: 'Business Operations',
      description: 'Copy a checklist template\'s items onto a ticket (never applies the same template twice)'
    },
    handler: async (input, ctx, tx) => {
      const ticket = await tenantScopedTable(tx, 'tickets').where('ticket_id', input.ticket_id).first();
      if (!ticket) {
        throwActionError(ctx, { category: 'ActionError', code: 'NOT_FOUND', message: 'Ticket not found', details: { ticket_id: input.ticket_id } });
      }

      let applyResult;
      try {
        applyResult = await applyChecklistTemplateToTicket(
          tx.trx,
          tx.tenantId,
          input.ticket_id,
          input.template_id,
          'workflow',
          {
            actor: { actorType: TICKET_ACTIVITY_ACTOR.WORKFLOW, userId: tx.actorUserId ?? null },
            source: TICKET_ACTIVITY_SOURCE.WORKFLOW,
          }
        );
      } catch (error) {
        if (error instanceof Error && error.message === 'Checklist template not found') {
          throwActionError(ctx, { category: 'ActionError', code: 'NOT_FOUND', message: 'Checklist template not found', details: { template_id: input.template_id } });
        }
        throw error;
      }

      await writeRunAudit(ctx, tx, {
        operation: 'workflow_action:tickets.apply_checklist',
        changedData: { ticket_id: input.ticket_id, template_id: input.template_id, items_added: applyResult.itemsAdded },
        details: { action_id: 'tickets.apply_checklist', action_version: 1, applied: applyResult.applied }
      });

      return {
        ticket_id: input.ticket_id,
        template_id: input.template_id,
        applied: applyResult.applied,
        items_added: applyResult.itemsAdded,
        // Workflow choice: a client-scope mismatch is a non-fatal no-op reported in the output
        // (like the idempotent already-applied case) so a run isn't failed by template scope.
        ...(applyResult.reason ? { reason: applyResult.reason } : {})
      };
    }
  });

  // ---------------------------------------------------------------------------
  // tickets.add_checklist_items
  // ---------------------------------------------------------------------------
  registerAuthorizedTicketAction(registry, {
    id: 'tickets.add_checklist_items',
    authority: { operation: 'update', fields: () => ['checklist'], target: input => ({ ticketId: input.ticket_id }) },
    version: 1,
    inputSchema: z.object({
      ticket_id: withWorkflowPicker(uuidSchema, 'Ticket id', 'ticket'),
      items: z.array(z.object({
        item_name: z.string().trim().min(1).describe('Checklist item text'),
        description: z.string().optional().describe('Optional item details'),
        is_required: z.boolean().default(false).describe('Required items gate ticket closure')
      })).min(1).describe('Checklist items to append, in order')
    }),
    outputSchema: z.object({
      ticket_id: uuidSchema,
      added: z.array(z.object({
        checklist_item_id: uuidSchema,
        item_name: z.string()
      }))
    }),
    sideEffectful: true,
    idempotency: { mode: 'engineProvided' },
    ui: {
      label: 'Add checklist items',
      category: 'Business Operations',
      description: 'Append ad-hoc checklist items (unchecked, unassigned) to a ticket'
    },
    handler: async (input, ctx, tx) => {
      const ticket = await tenantScopedTable(tx, 'tickets').where('ticket_id', input.ticket_id).first();
      if (!ticket) {
        throwActionError(ctx, { category: 'ActionError', code: 'NOT_FOUND', message: 'Ticket not found', details: { ticket_id: input.ticket_id } });
      }

      const added = await addChecklistItemsToTicket(tx.trx, tx.tenantId, input.ticket_id, input.items as AddChecklistItemInput[], {
        source: 'workflow',
        createdBy: tx.actorUserId ?? null
      });

      await writeRunAudit(ctx, tx, {
        operation: 'workflow_action:tickets.add_checklist_items',
        changedData: { ticket_id: input.ticket_id, items_added: added.length },
        details: { action_id: 'tickets.add_checklist_items', action_version: 1 }
      });

      return { ticket_id: input.ticket_id, added };
    }
  });
}
