'use server'

import TagDefinition, { ITagDefinition } from '../models/tagDefinition';
import TagMapping, { ITagMapping, ITagWithDefinition } from '../models/tagMapping';
import { ITag, TaggedEntityType, PendingTag, IUserWithRoles } from '@alga-psa/types';
import { createTenantKnex, registerAfterCommit, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth, withOptionalAuth, type AuthContext } from '@alga-psa/auth';
import { authorizeProjectsByIds } from '@alga-psa/authorization/projectReadAuthorization';
import { projectIdentityHidden, projectTaskIdentityHidden } from '@alga-psa/authorization/recordProjection';
import { coManagedProjectTagsHidden, projectTaskTagsHidden } from '@alga-psa/types';
import { hasPermissionAsync, throwPermissionErrorAsync } from '../lib/authHelpers';
import { generateEntityColorAsync } from '../lib/uiHelpers';
import { resolveTagReadScope } from '../lib/tagReadScope';
import {
  assertTagDefinitionManagementAllowed,
  assertTagTargetWritable,
  isTagDefinitionManagementRestricted,
  isTagTextUsable,
  isTagWriteGoverned,
  applyUsableDefinitionScope,
} from '../lib/tagWriteScope';
import { isTagTextValidationFailure, validateTagText } from '../lib/tagTextValidation';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { publishEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildTicketUpdatedPayload } from '@alga-psa/shared/lib/tickets/ticketWorkflowEventPayloads';
import {
  buildTagAppliedPayload,
  buildTagDefinitionCreatedPayload,
  buildTagDefinitionUpdatedPayload,
  buildTagRemovedPayload,
  buildProjectTaskUpdatedPayload,
} from '@alga-psa/workflow-streams';
import {
  actionError,
  isAuthorizationThrow,
  permissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { isTagActionError, type TagActionError } from './tagActionErrors';
import {
  isTagCreationRestricted,
  TAG_CREATION_RESTRICTED_KEY,
  TAG_CREATION_RESTRICTED_MESSAGE,
} from '../lib/tagCreationRestriction';

/** Map tagged entity types to their permission resource equivalents */
const ENTITY_PERMISSION_MAP: Partial<Record<TaggedEntityType, string>> = {
  client: 'client',
  knowledge_base_article: 'document',
  opportunity: 'opportunities',
};

function getPermissionResource(taggedType: TaggedEntityType): string {
  return ENTITY_PERMISSION_MAP[taggedType] ?? taggedType;
}

type TagTextSnapshot = string[];

async function readableProjectIdsForTags(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  projectIds: string[],
): Promise<Set<string>> {
  if (projectIds.length === 0 || !(await hasPermissionAsync(user, 'project', 'read', trx))) return new Set();
  const decisions = await authorizeProjectsByIds(trx, tenant, user, projectIds);
  return new Set(decisions.filter(({ project, allowed, redactedFields }) =>
    allowed && project.project_id
      // The same identity suppression the shared project loader applies: a project whose identity the
      // redactions hide is dropped, never returned through its tag mappings.
      && !projectIdentityHidden(redactedFields)
      && !coManagedProjectTagsHidden(redactedFields),
  ).map(({ project }) => project.project_id!));
}

/**
 * Resolve task tags through the same project decision as project tags: a task whose project is denied,
 * whose identity is hidden, or whose tags are redacted contributes no mapping.
 */
async function readableProjectTaskIdsForTags(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  taskIds: string[],
): Promise<Set<string>> {
  const ids = Array.from(new Set(taskIds.filter((id) => typeof id === 'string' && id.length > 0)));
  if (ids.length === 0 || !(await hasPermissionAsync(user, 'project', 'read', trx))) return new Set();
  const scopedDb = tenantDb(trx, tenant);
  const query = scopedDb.table('project_tasks as pt');
  scopedDb.tenantJoin(query, 'project_phases as pp', 'pt.phase_id', 'pp.phase_id');
  const rows = await query
    .whereIn('pt.task_id', ids)
    .select<Array<{ task_id: string; project_id: string }>>('pt.task_id', 'pp.project_id');
  const projectIdByTask = new Map(rows.filter((row) => row.project_id)
    .map((row) => [row.task_id, row.project_id] as const));
  const decisions = await authorizeProjectsByIds(trx, tenant, user, [...new Set(projectIdByTask.values())]);
  const readableProjectIds = new Set(decisions.filter(({ allowed, redactedFields }) =>
    allowed && !projectTaskIdentityHidden(redactedFields) && !projectTaskTagsHidden(redactedFields),
  ).map(({ project }) => project.project_id));
  return new Set([...projectIdByTask]
    .filter(([, projectId]) => readableProjectIds.has(projectId))
    .map(([taskId]) => taskId));
}

async function filterProjectFamilyTagMappings<T extends { tagged_id: string; tagged_type: TaggedEntityType }>(
  trx: Knex.Transaction, tenant: string, user: IUserWithRoles, tags: T[],
): Promise<T[]> {
  const projectTags = tags.filter((tag) => tag.tagged_type === 'project');
  const taskTags = tags.filter((tag) => tag.tagged_type === 'project_task');
  if (projectTags.length === 0 && taskTags.length === 0) return tags;
  const [readableProjectIds, readableTaskIds] = await Promise.all([
    readableProjectIdsForTags(trx, tenant, user, projectTags.map((tag) => tag.tagged_id)),
    readableProjectTaskIdsForTags(trx, tenant, user, taskTags.map((tag) => tag.tagged_id)),
  ]);
  return tags.filter((tag) => tag.tagged_type === 'project'
    ? readableProjectIds.has(tag.tagged_id)
    : tag.tagged_type === 'project_task'
      ? readableTaskIds.has(tag.tagged_id)
      : true);
}

function tagActionErrorFrom(error: unknown): TagActionError | null {
  if (isTagActionError(error)) {
    return error;
  }

  if (error instanceof Error) {
    const message = error.message;
    if (isAuthorizationThrow(error) || /unauthorized|not authenticated|must sign in/i.test(message)) {
      return permissionError(message);
    }
    if (
      message === 'Tag text is required' ||
      message === 'Tag text too long (max 50 characters)' ||
      message === 'Tag text contains invalid characters' ||
      message === 'Tag text cannot be empty'
    ) {
      return actionError(message);
    }
    if (message.includes('already exists')) {
      return actionError(message);
    }
    if (message.startsWith('Tag with id ') || message.startsWith('Tag mapping with id ')) {
      return actionError('Tag not found. It may have been deleted. Please refresh and try again.', 'common:errors.tags.notFound');
    }
  }

  const dbError = error as { code?: string; column?: string; constraint?: string };
  if (dbError?.code === '22P02') {
    return actionError('One of the selected tag values is invalid. Please refresh and try again.', 'common:errors.tags.invalidValue');
  }
  if (dbError?.code === '22001') {
    return actionError('Tag text is too long.', 'common:errors.tags.textTooLongShort');
  }
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required tag field: ${dbError.column}.`,
          'common:errors.tags.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required tag field.', 'common:errors.tags.missingField');
  }
  if (dbError?.code === '23503') {
    return actionError('The selected tag or tagged record no longer exists. Please refresh and try again.', 'common:errors.tags.referenceMissing');
  }
  if (dbError?.code === '23505') {
    if (dbError.constraint?.includes('tag_mappings')) {
      return actionError('That tag is already applied to this item.', 'common:errors.tags.alreadyApplied');
    }
    return actionError('A tag with those details already exists.', 'common:errors.tags.duplicate');
  }
  if (dbError?.code === '23514') {
    return actionError('One of the tag values is not allowed. Please review the tag and try again.', 'common:errors.tags.notAllowed');
  }

  return null;
}

type CreateTagOptions = {
  suppressEntityUpdateEvent?: boolean;
};

type TagMappingDefinitionRow = {
  tag_id: string;
  board_id?: string | null;
  tag_text: string;
  tagged_id: string;
  tagged_type: TaggedEntityType;
  background_color?: string | null;
  text_color?: string | null;
  tenant: string;
  created_by?: string | null;
  definition_tag_id?: string;
};

type TagMappingDefinitionWithDefinitionIdRow = TagMappingDefinitionRow & {
  definition_tag_id: string;
};

const projectTasksQuery = (trx: Knex.Transaction, tenant: string) =>
  tenantDb(trx, tenant).table('project_tasks as pt');

const tagMappingsWithDefinitionsQuery = (trx: Knex.Transaction, tenant: string) =>
  tenantDb(trx, tenant).table('tag_mappings as tm');

const joinProjectPhases = (query: Knex.QueryBuilder, trx: Knex.Transaction, tenant: string) =>
  tenantDb(trx, tenant).tenantJoin(query, 'project_phases as pp', 'pt.phase_id', 'pp.phase_id');

const joinTagDefinitions = (query: Knex.QueryBuilder, trx: Knex.Transaction, tenant: string) =>
  tenantDb(trx, tenant).tenantJoin(query, 'tag_definitions as td', 'tm.tag_id', 'td.tag_id');

async function getTagTextSnapshot(
  trx: Knex.Transaction,
  tenant: string,
  taggedId: string,
  taggedType: TaggedEntityType
): Promise<TagTextSnapshot> {
  const tags = await TagMapping.getByEntity(trx, tenant, taggedId, taggedType);
  return Array.from(new Set(tags.map((tag) => tag.tag_text))).sort((a, b) => a.localeCompare(b));
}

function tagTextSnapshotsEqual(previous: TagTextSnapshot, next: TagTextSnapshot): boolean {
  return previous.length === next.length && previous.every((tagText, index) => tagText === next[index]);
}

async function resolveProjectTaskTagContext(
  trx: Knex.Transaction,
  tenant: string,
  taskId: string
): Promise<{ projectId: string; phaseId: string } | null> {
  const row = await projectTasksQuery(trx, tenant)
    .modify((query) => joinProjectPhases(query, trx, tenant))
    .where({ 'pt.task_id': taskId })
    .first('pp.project_id', 'pt.phase_id') as { project_id: string; phase_id: string } | undefined;

  if (!row) {
    return null;
  }

  return {
    projectId: row.project_id,
    phaseId: row.phase_id,
  };
}

/**
 * Batched form of resolveProjectTaskTagContext: resolve project/phase context
 * for many tasks in one query so bulk callers don't pay a lookup per task.
 */
async function resolveProjectTaskTagContexts(
  trx: Knex.Transaction,
  tenant: string,
  taskIds: string[]
): Promise<Map<string, { projectId: string; phaseId: string }>> {
  const contexts = new Map<string, { projectId: string; phaseId: string }>();
  if (taskIds.length === 0) {
    return contexts;
  }

  const rows = await projectTasksQuery(trx, tenant)
    .modify((query) => joinProjectPhases(query, trx, tenant))
    .whereIn('pt.task_id', taskIds)
    .select(
      'pt.task_id',
      'pp.project_id',
      'pt.phase_id',
    ) as Array<{ task_id: string; project_id: string; phase_id: string }>;

  for (const row of rows) {
    contexts.set(row.task_id, { projectId: row.project_id, phaseId: row.phase_id });
  }
  return contexts;
}

async function publishEntityTagUpdateEvent(params: {
  trx: Knex.Transaction;
  tenant: string;
  taggedId: string;
  taggedType: TaggedEntityType;
  userId: string;
  occurredAt: string;
  previousTags: TagTextSnapshot;
  newTags: TagTextSnapshot;
  // Pre-resolved project_task context lets bulk callers batch the project/phase
  // lookup; when omitted the single-entity path resolves it on demand.
  projectTaskContext?: { projectId: string; phaseId: string } | null;
}): Promise<void> {
  if (tagTextSnapshotsEqual(params.previousTags, params.newTags)) {
    return;
  }

  const changes = {
    tags: {
      previous: params.previousTags,
      new: params.newTags,
    },
  };

  if (params.taggedType === 'project_task') {
    const context = params.projectTaskContext !== undefined
      ? params.projectTaskContext
      : await resolveProjectTaskTagContext(params.trx, params.tenant, params.taggedId);
    if (!context) {
      return;
    }

    await publishWorkflowEvent({
      eventType: 'PROJECT_TASK_UPDATED',
      payload: buildProjectTaskUpdatedPayload({
        projectId: context.projectId,
        taskId: params.taggedId,
        phaseId: context.phaseId,
        userId: params.userId,
        updatedAt: params.occurredAt,
        changes,
      }),
      ctx: {
        tenantId: params.tenant,
        occurredAt: params.occurredAt,
        actor: { actorType: 'USER', actorUserId: params.userId },
      },
    });
    return;
  }

  if (params.taggedType === 'ticket') {
    await publishWorkflowEvent({
      eventType: 'TICKET_UPDATED',
      payload: buildTicketUpdatedPayload({
        ticketId: params.taggedId,
        userId: params.userId,
        changes,
      }),
      ctx: {
        tenantId: params.tenant,
        occurredAt: params.occurredAt,
        actor: { actorType: 'USER', actorUserId: params.userId },
      },
    });
  }
}

export const findTagsByEntityId = withAuth(async (user: IUserWithRoles, { tenant }: AuthContext, entityId: string, entityType: string): Promise<ITag[] | TagActionError> => {
  const { knex: db } = await createTenantKnex();
  try {
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      // Client-portal users hold no tag:read; chip tags reach them only through display rules.
      if (!await hasPermissionAsync(user, 'tag', 'read', trx)) {
        return permissionError('Permission denied: Cannot read tags');
      }
      const tagsWithDefinitions = await TagMapping.getByEntity(trx, tenant, entityId, entityType as TaggedEntityType);
      const visibleTags = entityType === 'project' || entityType === 'project_task'
        ? await filterProjectFamilyTagMappings(trx, tenant, user, tagsWithDefinitions)
        : tagsWithDefinitions;
      return visibleTags.map(tag => ({
        tag_id: tag.mapping_id,
        tenant,
        board_id: tag.board_id || undefined,
        tag_text: tag.tag_text,
        tagged_id: tag.tagged_id,
        tagged_type: tag.tagged_type,
        background_color: tag.background_color,
        text_color: tag.text_color,
        created_by: tag.created_by
      }));
    });
  } catch (error) {
    console.error(`Error finding tags for ${entityType} id ${entityId}:`, error);
    const expected = tagActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const findTagById = withAuth(async (user: IUserWithRoles, { tenant }: AuthContext, tagId: string): Promise<ITag | undefined | TagActionError> => {
  const { knex: db } = await createTenantKnex();
  try {
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      if (!await hasPermissionAsync(user, 'tag', 'read', trx)) {
        return permissionError('Permission denied: Cannot read tags');
      }
      // tagId is actually mapping_id in the new system
      const tag = await tagMappingsWithDefinitionsQuery(trx, tenant)
        .modify((query) => joinTagDefinitions(query, trx, tenant))
        .where('tm.mapping_id', tagId)
        .select(
          'tm.mapping_id as tag_id',
          'td.board_id',
          'td.tag_text',
          'tm.tagged_id',
          'tm.tagged_type',
          'td.background_color',
          'td.text_color',
          'tm.tenant',
          'tm.created_by'
        )
        .first() as TagMappingDefinitionRow | undefined;

      if (!tag) {
        console.warn(`Tag with id ${tagId} not found`);
        return undefined;
      }

      if (tag.tagged_type === 'project') {
        const readableIds = await readableProjectIdsForTags(trx, tenant, user, [tag.tagged_id]);
        if (!readableIds.has(tag.tagged_id)) return undefined;
      } else if (tag.tagged_type === 'project_task') {
        const readableIds = await readableProjectTaskIdsForTags(trx, tenant, user, [tag.tagged_id]);
        if (!readableIds.has(tag.tagged_id)) return undefined;
      }

      return {
        tag_id: tag.tag_id,
        tenant: tag.tenant,
        board_id: tag.board_id || undefined,
        tag_text: tag.tag_text,
        tagged_id: tag.tagged_id,
        tagged_type: tag.tagged_type,
        background_color: tag.background_color,
        text_color: tag.text_color,
        created_by: tag.created_by
      };
    });
  } catch (error) {
    console.error(`Error finding tag with id ${tagId}:`, error);
    const expected = tagActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const createTag = withAuth(async (
  currentUser: IUserWithRoles,
  { tenant }: AuthContext,
  tag: Omit<ITag, 'tag_id' | 'tenant'>,
  options: CreateTagOptions = {}
): Promise<ITag | TagActionError> => {
  const validation = validateTagText(tag.tag_text);
  if (isTagTextValidationFailure(validation)) {
    return actionError(validation.message, validation.i18nKey);
  }
  const tagText = validation.text;

  const userId = currentUser.user_id;

  const { knex: db } = await createTenantKnex();

  return await withTransaction(db, async (trx: Knex.Transaction) => {
    try {
      // Check permissions
      const entityResource = getPermissionResource(tag.tagged_type);

      if (!await hasPermissionAsync(currentUser, entityResource, 'update', trx)) {
        await throwPermissionErrorAsync(`update ${tag.tagged_type.replace('_', ' ')}`);
      }
      // A caller a resolver governs (a seat technician) writes only records in its scope.
      await assertTagTargetWritable(trx, tenant, currentUser, tag.tagged_type, tag.tagged_id);

      const existingTags = await TagDefinition.getAllByType(trx, tenant, tag.tagged_type);
      const existingTag = existingTags.find((t: ITagDefinition) => t.tag_text === tagText);
      // ...and applies only a tag it can see (the list it is offered is narrowed by the same read scope). Every
      // definition sharing the text must be visible: one it cannot see could be the one reused, or collide with a create.
      if (existingTag && !await isTagTextUsable(trx, tenant, currentUser, tagText, tag.tagged_type)) {
        await throwPermissionErrorAsync('use this tag');
      }

      // Check if this is a new tag (not in existing tags) - only then require tag:create permission
      if (!existingTag && !await hasPermissionAsync(currentUser, 'tag', 'create', trx)) {
        await throwPermissionErrorAsync('create new tags', 'You can only select from existing tags');
      }
      // A caller a restriction governs (a seat technician) applies existing tags and never mints one.
      if (!existingTag && await isTagCreationRestricted(trx, { tenant, user: currentUser })) {
        return actionError(TAG_CREATION_RESTRICTED_MESSAGE, TAG_CREATION_RESTRICTED_KEY);
      }

      const tagWithTenant: Omit<ITag, 'tag_id' | 'tenant'> & {
        background_color?: string | null;
        text_color?: string | null
      } = { ...tag };

      if (existingTag && (existingTag.background_color || existingTag.text_color)) {
        // Use existing colors if this text already exists
        tagWithTenant.background_color = existingTag.background_color;
        tagWithTenant.text_color = existingTag.text_color;
      } else if (!tagWithTenant.background_color || !tagWithTenant.text_color) {
        // Generate and save colors for new tags
        const colors = await generateEntityColorAsync(tagText);
        tagWithTenant.background_color = tagWithTenant.background_color || colors.backgroundColor;
        tagWithTenant.text_color = tagWithTenant.text_color || colors.textColor;
      }

      // Get or create tag definition
      const { definition, created: createdDefinition } = await TagDefinition.getOrCreateWithStatus(
        trx,
        tenant,
        tagText,
        tagWithTenant.tagged_type,
        {
          board_id: tagWithTenant.board_id,
          background_color: tagWithTenant.background_color,
          text_color: tagWithTenant.text_color
        }
      );

      const previousTags = await getTagTextSnapshot(
        trx,
        tenant,
        tagWithTenant.tagged_id,
        tagWithTenant.tagged_type
      );

      // Create mapping with user ID
      const mapping = await TagMapping.insert(trx, tenant, {
        tag_id: definition.tag_id,
        tagged_id: tagWithTenant.tagged_id,
        tagged_type: tagWithTenant.tagged_type
      }, userId);
      const newTags = await getTagTextSnapshot(
        trx,
        tenant,
        tagWithTenant.tagged_id,
        tagWithTenant.tagged_type
      );

      const occurredAt = new Date().toISOString();
      if (createdDefinition) {
        await publishWorkflowEvent({
          eventType: 'TAG_DEFINITION_CREATED',
          payload: buildTagDefinitionCreatedPayload({
            tagId: definition.tag_id,
            tagName: definition.tag_text,
            createdByUserId: userId,
            createdAt: definition.created_at ?? occurredAt,
          }),
          ctx: {
            tenantId: tenant,
            occurredAt,
            actor: { actorType: 'USER', actorUserId: userId },
          },
        });
      }

      await publishWorkflowEvent({
        eventType: 'TAG_APPLIED',
        payload: buildTagAppliedPayload({
          tagId: definition.tag_id,
          entityType: tagWithTenant.tagged_type,
          entityId: tagWithTenant.tagged_id,
          appliedByUserId: userId,
          appliedAt: mapping.created_at ?? occurredAt,
        }),
        ctx: {
          tenantId: tenant,
          occurredAt,
          actor: { actorType: 'USER', actorUserId: userId },
        },
      });

      if (!options.suppressEntityUpdateEvent) {
        await publishEntityTagUpdateEvent({
          trx,
          tenant,
          taggedId: tagWithTenant.tagged_id,
          taggedType: tagWithTenant.tagged_type,
          userId,
          occurredAt,
          previousTags,
          newTags,
        });
      }

      const createdTag: ITag = {
        ...tagWithTenant,
        tag_id: mapping.mapping_id, // Return mapping_id as tag_id for backward compatibility
        tenant
      };
      return createdTag;
    } catch (error) {
      console.error(`Error creating tag:`, error);
      const expected = tagActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  });
});

export const updateTag = withAuth(async (currentUser: IUserWithRoles, { tenant }: AuthContext, id: string, tag: Partial<ITag>): Promise<void | TagActionError> => {
  const { knex: db } = await createTenantKnex();

  return await withTransaction(db, async (trx: Knex.Transaction) => {
    try {
      // Get existing tag to check entity type (id is mapping_id)
      const existingTag = await tagMappingsWithDefinitionsQuery(trx, tenant)
        .modify((query) => joinTagDefinitions(query, trx, tenant))
        .where('tm.mapping_id', id)
        .select(
          'tm.mapping_id as tag_id',
          'td.board_id',
          'td.tag_text',
          'tm.tagged_id',
          'tm.tagged_type',
          'td.background_color',
          'td.text_color',
          'tm.tenant',
          'tm.created_by',
          'tm.tag_id as definition_tag_id'
        )
        .first() as TagMappingDefinitionWithDefinitionIdRow | undefined;

      if (!existingTag) {
        throw new Error(`Tag with id ${id} not found`);
      }

      // Check permissions
      const entityResource = getPermissionResource(existingTag.tagged_type);

      if (!await hasPermissionAsync(currentUser, entityResource, 'update', trx)) {
        await throwPermissionErrorAsync(`update ${existingTag.tagged_type.replace('_', ' ')}`);
      }

      if (!await hasPermissionAsync(currentUser, 'tag', 'update', trx)) {
        await throwPermissionErrorAsync('update tags');
      }
      await assertTagDefinitionManagementAllowed(trx, { tenant, user: currentUser }, 'update');

      const previousTagText = String(existingTag.tag_text ?? '').trim();
      const nextTagText = typeof tag.tag_text === 'string' ? tag.tag_text.trim() : previousTagText;

      // Update the definition (only certain fields can be updated)
      await TagDefinition.update(trx, tenant, existingTag.definition_tag_id, {
        tag_text: tag.tag_text,
        background_color: tag.background_color,
        text_color: tag.text_color,
        board_id: tag.board_id
      });

      const occurredAt = new Date().toISOString();
      await publishWorkflowEvent({
        eventType: 'TAG_DEFINITION_UPDATED',
        payload: buildTagDefinitionUpdatedPayload({
          tagId: existingTag.definition_tag_id,
          previousName: previousTagText,
          newName: nextTagText,
          updatedByUserId: currentUser.user_id,
          updatedAt: occurredAt,
        }),
        ctx: {
          tenantId: tenant,
          occurredAt,
          actor: { actorType: 'USER', actorUserId: currentUser.user_id },
        },
      });
    } catch (error) {
      console.error(`Error updating tag with id ${id}:`, error);
      const expected = tagActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  });
});

export const getTagMappingUsageCount = withAuth(async (_user: IUserWithRoles, { tenant }: AuthContext, mappingId: string): Promise<{ tagId: string; tagText: string; usageCount: number } | TagActionError> => {
  const { knex: db } = await createTenantKnex();
  try {
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      const mapping = await tagMappingsWithDefinitionsQuery(trx, tenant)
        .modify((query) => joinTagDefinitions(query, trx, tenant))
        .where('tm.mapping_id', mappingId)
        .select('td.tag_id', 'td.tag_text')
        .first() as { tag_id: string; tag_text: string } | undefined;

      if (!mapping) {
        throw new Error(`Tag mapping with id ${mappingId} not found`);
      }

      const usageCount = await TagMapping.getUsageCount(trx, tenant, mapping.tag_id);

      return {
        tagId: mapping.tag_id,
        tagText: mapping.tag_text,
        usageCount,
      };
    });
  } catch (error) {
    console.error(`Error getting usage count for tag mapping ${mappingId}:`, error);
    const expected = tagActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const deleteTag = withAuth(async (currentUser: IUserWithRoles, { tenant }: AuthContext, id: string, deleteDefinition?: boolean): Promise<void | TagActionError> => {
  const { knex: db } = await createTenantKnex();

  return await withTransaction(db, async (trx: Knex.Transaction) => {
    try {
      // Get existing tag to check entity type and creator (id is mapping_id)
      const existingTag = await tagMappingsWithDefinitionsQuery(trx, tenant)
        .modify((query) => joinTagDefinitions(query, trx, tenant))
        .where('tm.mapping_id', id)
        .select(
          'tm.mapping_id as tag_id',
          'td.board_id',
          'td.tag_text',
          'tm.tagged_id',
          'tm.tagged_type',
          'td.background_color',
          'td.text_color',
          'tm.tenant',
          'tm.created_by',
          'tm.tag_id as definition_tag_id'
        )
        .first() as TagMappingDefinitionWithDefinitionIdRow | undefined;

      if (!existingTag) {
        throw new Error(`Tag with id ${id} not found`);
      }

      // Check basic update permission for entity
      const entityResource = getPermissionResource(existingTag.tagged_type);

      if (!await hasPermissionAsync(currentUser, entityResource, 'update', trx)) {
        await throwPermissionErrorAsync(`update ${existingTag.tagged_type.replace('_', ' ')}`);
      }

      // Detaching a tag is a write on the record, so a caller a resolver governs is held to that record's scope. Deleting
      // the definition is a different act, closed to such a caller before anything is changed.
      const governedWriter = await assertTagTargetWritable(
        trx, tenant, currentUser, existingTag.tagged_type, existingTag.tagged_id
      );
      if (deleteDefinition) {
        await assertTagDefinitionManagementAllowed(trx, { tenant, user: currentUser }, 'delete');
      }

      // Check tag:delete permission for tags created by others
      // Permission model:
      // - Users with tag:delete permission can delete any tag
      // - Users without tag:delete permission can only delete tags they created
      // - Legacy tags (no created_by) can be deleted by anyone with entity update permission
      // - A caller a resolver governs (a seat technician) detaches any tag on a record it may write, the MSP's included:
      //   the tag stays defined, and the record scope above is what governs it
      if (!governedWriter && existingTag.created_by && existingTag.created_by !== currentUser.user_id) {
        if (!await hasPermissionAsync(currentUser, 'tag', 'delete', trx)) {
          await throwPermissionErrorAsync('delete this tag', 'You can only delete tags you created');
        }
      }

      const previousTags = await getTagTextSnapshot(
        trx,
        tenant,
        existingTag.tagged_id,
        existingTag.tagged_type
      );

      // id is actually mapping_id - just delete the mapping
      await TagMapping.delete(trx, tenant, id);
      const newTags = await getTagTextSnapshot(
        trx,
        tenant,
        existingTag.tagged_id,
        existingTag.tagged_type
      );

      // If caller explicitly wants to delete the orphaned definition, do so
      if (deleteDefinition) {
        const deletedDefinitions = await TagDefinition.deleteOrphaned(trx, tenant, [existingTag.definition_tag_id]);
        if (deletedDefinitions > 0) {
          await publishEvent({
            eventType: 'TAG_DEFINITION_DELETED',
            payload: {
              tenantId: tenant,
              tagId: existingTag.definition_tag_id,
              userId: currentUser.user_id,
              timestamp: new Date().toISOString(),
            },
          });
        }
      }

      const occurredAt = new Date().toISOString();
      await publishWorkflowEvent({
        eventType: 'TAG_REMOVED',
        payload: buildTagRemovedPayload({
          tagId: existingTag.definition_tag_id,
          entityType: existingTag.tagged_type,
          entityId: existingTag.tagged_id,
          removedByUserId: currentUser.user_id,
          removedAt: occurredAt,
        }),
        ctx: {
          tenantId: tenant,
          occurredAt,
          actor: { actorType: 'USER', actorUserId: currentUser.user_id },
        },
      });

      await publishEntityTagUpdateEvent({
        trx,
        tenant,
        taggedId: existingTag.tagged_id,
        taggedType: existingTag.tagged_type,
        userId: currentUser.user_id,
        occurredAt,
        previousTags,
        newTags,
      });
    } catch (error) {
      console.error(`Error deleting tag with id ${id}:`, error);
      const expected = tagActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  });
});

export const findTagsByEntityIds = withAuth(async (user: IUserWithRoles, { tenant }: AuthContext, entityIds: string[], entityType: TaggedEntityType): Promise<ITag[] | TagActionError> => {
  const { knex: db } = await createTenantKnex();
  try {
    if (entityIds.length === 0) {
      return [];
    }
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      if (!await hasPermissionAsync(user, 'tag', 'read', trx)) {
        return permissionError('Permission denied: Cannot read tags');
      }
      const tagsWithDefinitions = await TagMapping.getByEntities(trx, tenant, entityIds, entityType);
      const visibleTags = entityType === 'project' || entityType === 'project_task'
        ? await filterProjectFamilyTagMappings(trx, tenant, user, tagsWithDefinitions)
        : tagsWithDefinitions;
      return visibleTags.map(tag => ({
        tag_id: tag.mapping_id,
        tenant,
        board_id: tag.board_id || undefined,
        tag_text: tag.tag_text,
        tagged_id: tag.tagged_id,
        tagged_type: tag.tagged_type,
        background_color: tag.background_color,
        text_color: tag.text_color
      }));
    });
  } catch (error) {
    console.error(`Error finding tags for ${entityType} ids: ${entityIds.join(', ')}:`, error);
    const expected = tagActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const getAllTags = withOptionalAuth(async (user: IUserWithRoles | null, ctx: AuthContext | null): Promise<ITag[] | TagActionError> => {
  try {
    if (!user || !ctx) {
      // Return empty array when no tenant context (e.g., during initial client render)
      console.warn('No tenant context available for getAllTags - returning empty array');
      return [];
    }

    const { knex: db } = await createTenantKnex();
    const { tenant } = ctx;
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      // null for a subject nothing narrows: no clause, no query beyond the tenant probe.
      const readScope = await resolveTagReadScope(trx, tenant, user);
      // Join mappings with definitions to create ITag structure
      const tags = await tagMappingsWithDefinitionsQuery(trx, tenant)
        .modify((query) => joinTagDefinitions(query, trx, tenant))
        .modify((query) => readScope?.applyToMappings(query, 'tm'))
        .select(
          'tm.mapping_id as tag_id', // Use mapping_id as tag_id for backward compatibility
          'td.board_id',
          'td.tag_text',
          'tm.tagged_id',
          'tm.tagged_type',
          'td.background_color',
          'td.text_color',
          'tm.tenant'
        ) as ITag[];

      return filterProjectFamilyTagMappings(trx, tenant, user, tags);
    });
  } catch (error) {
    console.error('Error getting all tags:', error);
    const expected = tagActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const findAllTagsByType = withOptionalAuth(async (user: IUserWithRoles | null, ctx: AuthContext | null, entityType: TaggedEntityType): Promise<ITag[] | TagActionError> => {
  try {
    if (!user || !ctx) {
      console.warn(`No tenant context available for findAllTagsByType(${entityType}) - returning empty array`);
      return [];
    }

    const { knex: db } = await createTenantKnex();
    const { tenant } = ctx;
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      // Get tag definitions that have at least one mapping or reference (filter out orphans)
      // Use DISTINCT ON for deduplication by tag_text (PostgreSQL-specific but works with Citus)
      const scopedDb = tenantDb(trx, tenant);
      const tagMappingsQuery = scopedDb.table('tag_mappings as tm')
        .select(trx.raw('1'))
        .whereRaw('?? = ??', ['tm.tag_id', 'td.tag_id']);
      scopedDb.tenantWhereColumn(tagMappingsQuery, 'tm.tenant', 'td.tenant');

      // A definition something refers to is listed even with no mappings, so a referrer's tag can
      // still be picked in filters and settings.
      const tagReferencesQuery = scopedDb.table('tag_references as tr')
        .select(trx.raw('1'))
        .whereRaw('?? = ??', ['tr.tag_id', 'td.tag_id']);
      scopedDb.tenantWhereColumn(tagReferencesQuery, 'tr.tenant', 'td.tenant');

      // A narrowed subject is offered only tags attached to records it may read (see resolveTagReadScope).
      const readScope = await resolveTagReadScope(trx, tenant, user);
      // A resolver-governed seat is offered every definition it can see, including one whose last use it removed: it
      // cannot recreate a definition, so a tag the MSP defined must stay pickable. Everyone else keeps the list as is.
      const seatChoices = Boolean(readScope) && await isTagWriteGoverned(trx, { tenant, user });
      const isProjectFamily = entityType === 'project' || entityType === 'project_task';
      if (isProjectFamily && (!await hasPermissionAsync(user, 'tag', 'read', trx)
        || !await hasPermissionAsync(user, 'project', 'read', trx))) return [];
      const definitions = await scopedDb.table('tag_definitions as td')
        .modify((query) => { if (!isProjectFamily) query.distinctOn('td.tag_text'); })
        .select('td.*')
        .where('td.tagged_type', entityType)
        .modify((query) => {
          if (seatChoices && readScope) {
            applyUsableDefinitionScope(trx, tenant, readScope, query, 'td', true);
            return;
          }
          query.where((builder) => builder.whereExists(tagMappingsQuery).orWhereExists(tagReferencesQuery));
          readScope?.applyToDefinitions(query, 'td');
        })
        .orderBy('td.tag_text', 'asc')
        .orderBy('td.created_at', 'asc');

      let visibleDefinitions = definitions;
      if (isProjectFamily && definitions.length > 0) {
        const definitionIds = definitions.map((definition: { tag_id: string }) => definition.tag_id);
        const allMappings = scopedDb.table('tag_mappings as tm').whereIn('tm.tag_id', definitionIds);
        const mappings = await allMappings.clone()
          .where('tm.tagged_type', entityType)
          .modify((query) => readScope?.applyToMappings(query, 'tm'))
          .select<Array<{ tag_id: string; tagged_id: string }>>('tm.tag_id', 'tm.tagged_id');
        const readableIds = entityType === 'project'
          ? await readableProjectIdsForTags(trx, tenant, user, mappings.map((mapping) => mapping.tagged_id))
          : await readableProjectTaskIdsForTags(trx, tenant, user, mappings.map((mapping) => mapping.tagged_id));
        const visibleDefinitionIds = new Set(mappings
          .filter((mapping) => readableIds.has(mapping.tagged_id))
          .map((mapping) => mapping.tag_id));

        // References independently qualify definitions for callers with tenant-wide tag read.
        // A narrowed reader still needs a readable mapping, or the governed unmapped allowance.
        const referencedDefinitionIds = new Set(readScope ? [] : await scopedDb.table('tag_references')
          .whereIn('tag_id', definitionIds)
          .distinct()
          .pluck<string[]>('tag_id'));
        const mappedDefinitionIds = new Set(seatChoices ? await allMappings.distinct().pluck<string[]>('tm.tag_id') : []);
        const visibleTexts = new Set<string>();
        visibleDefinitions = definitions.filter((definition: { tag_id: string; tag_text: string }) => {
          const visible = visibleDefinitionIds.has(definition.tag_id)
            || referencedDefinitionIds.has(definition.tag_id)
            || (seatChoices && !mappedDefinitionIds.has(definition.tag_id));
          if (!visible || visibleTexts.has(definition.tag_text)) return false;
          visibleTexts.add(definition.tag_text);
          return true;
        });
      }

      // Convert to ITag format (use definition ID as tag_id since these are unique)
      return visibleDefinitions.map((def: any) => ({
        tag_id: def.tag_id,
        tenant,
        board_id: def.board_id || undefined,
        tag_text: def.tag_text,
        tagged_id: '', // No specific entity for unique tags
        tagged_type: def.tagged_type,
        background_color: def.background_color,
        text_color: def.text_color
      }));
    });
  } catch (error) {
    console.error(`Error finding all tags for type ${entityType}:`, error);
    const expected = tagActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/**
 * Creates multiple tags for a newly created entity.
 * Used by quick add forms to apply pending tags after entity creation.
 * Continues even if individual tags fail (logs error but doesn't throw).
 *
 * @param entityId - The ID of the newly created entity
 * @param entityType - The type of entity (client, contact, ticket, project, project_task)
 * @param pendingTags - Array of pending tags to create
 * @returns Array of successfully created tags
 */
export async function createTagsForEntity(
  entityId: string,
  entityType: TaggedEntityType,
  pendingTags: PendingTag[]
): Promise<ITag[]> {
  const createdTags: ITag[] = [];

  for (const tag of pendingTags) {
    try {
      const newTag = await createTag({
        tag_text: tag.tag_text,
        tagged_id: entityId,
        tagged_type: entityType,
        background_color: tag.background_color,
        text_color: tag.text_color,
      }, { suppressEntityUpdateEvent: true });
      if (isTagActionError(newTag)) {
        console.error(`Failed to create tag "${tag.tag_text}" for ${entityType}:`, newTag);
        continue;
      }
      createdTags.push(newTag);
    } catch (error) {
      console.error(`Failed to create tag "${tag.tag_text}" for ${entityType}:`, error);
      // Continue with other tags - don't fail the entire operation
    }
  }

  return createdTags;
}

/**
 * Creates multiple tags for an entity within an existing transaction.
 * Use this when creating tags as part of a larger transactional operation
 * to ensure atomicity (e.g., during imports where rollback should remove all data).
 *
 * @param trx - The Knex transaction to use
 * @param entityId - The ID of the entity to tag
 * @param entityType - The type of entity (client, contact, ticket, project, project_task)
 * @param pendingTags - Array of pending tags to create
 * @returns Array of successfully created tags
 */
export const createTagsForEntityWithTransaction = withAuth(async (
  currentUser: IUserWithRoles,
  _ctx: AuthContext,
  trx: Knex.Transaction,
  tenant: string,
  entityId: string,
  entityType: TaggedEntityType,
  pendingTags: PendingTag[]
): Promise<ITag[]> => {
  const userId = currentUser.user_id;

  // Mirror createTag's gate: minting a brand-new tag definition requires
  // tag:create permission. Resolved once per call since pendingTags is small.
  const userHasTagCreate = await hasPermissionAsync(currentUser, 'tag', 'create', trx)
    && !await isTagCreationRestricted(trx, { tenant, user: currentUser });

  // A caller a resolver governs (a seat technician) writes only a record in its scope, and uses only a tag it can see:
  // the same guard as createTag, for every import and quick-add that tags inside its own transaction.
  if (pendingTags.some(tag => tag.tag_text?.trim())) {
    await assertTagTargetWritable(trx, tenant, currentUser, entityType, entityId);
  }

  const createdTags: ITag[] = [];

  for (const tag of pendingTags) {
    try {
      if (!tag.tag_text?.trim()) continue;

      // Same rules as createTag: an invalid tag is skipped, not fatal.
      const validation = validateTagText(tag.tag_text);
      if (isTagTextValidationFailure(validation)) {
        console.warn(`Skipping tag "${tag.tag_text}": ${validation.message}`);
        continue;
      }
      const tagText = validation.text;

      if (!userHasTagCreate) {
        const existingDefinition = await TagDefinition.findByTextAndType(
          trx,
          tenant,
          tagText,
          entityType,
        );
        if (!existingDefinition) {
          throw new Error(`Permission denied: cannot create new tag "${tagText}"`);
        }
        if (!await isTagTextUsable(trx, tenant, currentUser, tagText, entityType)) {
          throw new Error(`Permission denied: cannot use tag "${tagText}"`);
        }
      }

      // Determine colors
      let backgroundColor = tag.background_color;
      let textColor = tag.text_color;

      if (!backgroundColor || !textColor) {
        const colors = await generateEntityColorAsync(tagText);
        backgroundColor = backgroundColor || colors.backgroundColor;
        textColor = textColor || colors.textColor;
      }

      // Get or create tag definition
      const { definition, created: createdDefinition } = await TagDefinition.getOrCreateWithStatus(
        trx,
        tenant,
        tagText,
        entityType,
        {
          background_color: backgroundColor,
          text_color: textColor
        }
      );
      
      // Create mapping
      const mapping = await TagMapping.insert(trx, tenant, {
        tag_id: definition.tag_id,
        tagged_id: entityId,
        tagged_type: entityType
      }, userId);

      // Events are deferred until the owning transaction commits. registerAfterCommit
      // keeps them on this transactor's savepoint, so they are dropped if that
      // savepoint (or the outer transaction) rolls back and emitted only if both commit.
      const occurredAt = new Date().toISOString();
      if (createdDefinition) {
        registerAfterCommit(trx, () => publishWorkflowEvent({
          eventType: 'TAG_DEFINITION_CREATED',
          payload: buildTagDefinitionCreatedPayload({
            tagId: definition.tag_id,
            tagName: definition.tag_text,
            createdByUserId: userId,
            createdAt: definition.created_at ?? occurredAt,
          }),
          ctx: {
            tenantId: tenant,
            occurredAt,
            actor: { actorType: 'USER', actorUserId: userId },
          },
        }), `TAG_DEFINITION_CREATED tag=${definition.tag_id}`);
      }

      registerAfterCommit(trx, () => publishWorkflowEvent({
        eventType: 'TAG_APPLIED',
        payload: buildTagAppliedPayload({
          tagId: definition.tag_id,
          entityType,
          entityId,
          appliedByUserId: userId,
          appliedAt: mapping.created_at ?? occurredAt,
        }),
        ctx: {
          tenantId: tenant,
          occurredAt,
          actor: { actorType: 'USER', actorUserId: userId },
        },
      }), `TAG_APPLIED tag=${definition.tag_id} entity=${entityId}`);

      createdTags.push({
        tag_id: mapping.mapping_id,
        tenant,
        tag_text: tagText,
        tagged_id: entityId,
        tagged_type: entityType,
        background_color: backgroundColor,
        text_color: textColor
      });
    } catch (error) {
      console.error(`Failed to create tag "${tag.tag_text}" for ${entityType}:`, error);
      // Re-throw permission errors so the caller can attribute the failure
      // to the right cause; other errors are swallowed so a single bad tag
      // doesn't drop the rest.
      if (error instanceof Error && error.message.includes('Permission denied')) {
        throw error;
      }
    }
  }

  return createdTags;
});

/**
 * Apply a set of tag texts to many entities of one type in a single pass.
 *
 * Calling createTagsForEntityWithTransaction in a loop re-resolves the same tag
 * definitions, re-checks tag:create, and re-reads tag-set snapshots once per
 * entity — an N×(entities) query storm for what is otherwise identical work.
 * This resolves the tag:create permission and the (shared) tag definitions once,
 * then performs a single multi-row tag_mappings insert.
 *
 * The mapping insert uses ON CONFLICT DO NOTHING so a stale dedupe read or a
 * concurrent add can't roll back the whole batch on the unique mapping
 * constraint. Events match the per-entity path but fire only for rows actually
 * inserted: TAG_DEFINITION_CREATED once per newly minted definition, TAG_APPLIED
 * once per inserted (entity, tag) mapping, and one entity-update event
 * (PROJECT_TASK_UPDATED / TICKET_UPDATED) per entity that actually gained a tag
 * (project-task context is batch-resolved).
 *
 * @param applications  Per-entity tags to add. `existingTexts` is the entity's
 *   current tag set (drives the before/after update-event snapshot and skips
 *   duplicates); `newTexts` are the texts to apply.
 * @returns appliedByEntity — entityId -> tag texts that are present after the
 *   call (newly inserted or already there via a conflict). Requested texts
 *   absent from the result were dropped because they'd require minting a new
 *   definition and the user lacks tag:create.
 */
export const bulkApplyTagsToEntities = withAuth(async (
  currentUser: IUserWithRoles,
  _ctx: AuthContext,
  trx: Knex.Transaction,
  tenant: string,
  taggedType: TaggedEntityType,
  applications: Array<{ entityId: string; newTexts: string[]; existingTexts: string[] }>
): Promise<{ appliedByEntity: Record<string, string[]> }> => {
  const userId = currentUser.user_id;
  const appliedByEntity: Record<string, string[]> = {};

  // Dedupe each entity's requested texts against what it already has (and
  // against itself), and drop entities left with nothing to do.
  const normalized = applications
    .map((app) => {
      const existingLower = new Set(app.existingTexts.map((t) => t.toLowerCase()));
      const seen = new Set<string>();
      const newTexts: string[] = [];
      for (const raw of app.newTexts) {
        const validation = validateTagText(raw);
        if (isTagTextValidationFailure(validation)) {
          console.warn(`Skipping tag "${raw}": ${validation.message}`);
          continue;
        }
        const text = validation.text;
        const lower = text.toLowerCase();
        if (existingLower.has(lower) || seen.has(lower)) continue;
        seen.add(lower);
        newTexts.push(text);
      }
      return { entityId: app.entityId, existingTexts: app.existingTexts, newTexts };
    })
    .filter((app) => app.newTexts.length > 0);

  if (normalized.length === 0) {
    return { appliedByEntity };
  }

  // A caller a resolver governs (a seat technician) writes only records in its scope: one record out of scope fails
  // the whole batch before any mapping is written.
  for (const app of normalized) {
    await assertTagTargetWritable(trx, tenant, currentUser, taggedType, app.entityId);
  }

  // tag:create gate (mints brand-new definitions) resolved once for the batch.
  const userHasTagCreate = await hasPermissionAsync(currentUser, 'tag', 'create', trx)
    && !await isTagCreationRestricted(trx, { tenant, user: currentUser });

  // Definitions are shared across entities — resolve each unique text once,
  // keyed by lowercased text while preserving the first-seen casing.
  const uniqueTexts = new Map<string, string>();
  for (const app of normalized) {
    for (const text of app.newTexts) {
      const lower = text.toLowerCase();
      if (!uniqueTexts.has(lower)) uniqueTexts.set(lower, text);
    }
  }

  const definitionByLowerText = new Map<string, ITagDefinition>();
  const createdDefinitions: ITagDefinition[] = [];
  for (const [lower, text] of uniqueTexts) {
    if (!userHasTagCreate) {
      // Can only apply texts whose definition already exists.
      const existingDefinition = await TagDefinition.findByTextAndType(trx, tenant, text, taggedType);
      if (existingDefinition && await isTagTextUsable(trx, tenant, currentUser, text, taggedType)) {
        definitionByLowerText.set(lower, existingDefinition);
      }
      continue;
    }
    const colors = await generateEntityColorAsync(text);
    const { definition, created } = await TagDefinition.getOrCreateWithStatus(
      trx,
      tenant,
      text,
      taggedType,
      { background_color: colors.backgroundColor, text_color: colors.textColor },
    );
    definitionByLowerText.set(lower, definition);
    if (created) createdDefinitions.push(definition);
  }

  // Build every mapping row, then insert them in one statement.
  const rows: Array<{
    mapping_id: string;
    tenant: string;
    tag_id: string;
    tagged_id: string;
    tagged_type: TaggedEntityType;
    created_by: string;
  }> = [];
  for (const app of normalized) {
    // "applied" = texts that resolved to a definition, so the mapping will be
    // present after this call (whether we insert it or it already existed via a
    // conflict). The caller treats these as success; texts dropped here (no
    // permission to mint / too long) are surfaced as failures.
    const applied: string[] = [];
    for (const text of app.newTexts) {
      const definition = definitionByLowerText.get(text.toLowerCase());
      if (!definition) continue; // dropped: forbidden new tag or too long
      rows.push({
        mapping_id: uuidv4(),
        tenant,
        tag_id: definition.tag_id,
        tagged_id: app.entityId,
        tagged_type: taggedType,
        created_by: userId,
      });
      applied.push(text);
    }
    if (applied.length > 0) {
      appliedByEntity[app.entityId] = applied;
    }
  }

  if (rows.length === 0) {
    return { appliedByEntity };
  }

  // ON CONFLICT DO NOTHING: existing tags are read before the transaction, so a
  // stale read or a concurrent add could otherwise hit
  // unique(tenant, tag_id, tagged_id) and roll back the entire batch. RETURNING
  // yields only the rows we actually inserted, so events fire for real changes
  // only; a skipped row just means the tag is already present.
  const insertedRows = await tenantDb(trx, tenant).table('tag_mappings')
    .insert(rows)
    .onConflict(['tenant', 'tag_id', 'tagged_id'])
    .ignore()
    .returning(['tag_id', 'tagged_id']) as Array<{ tag_id: string; tagged_id: string }>;

  const occurredAt = new Date().toISOString();

  for (const definition of createdDefinitions) {
    registerAfterCommit(trx, () => publishWorkflowEvent({
      eventType: 'TAG_DEFINITION_CREATED',
      payload: buildTagDefinitionCreatedPayload({
        tagId: definition.tag_id,
        tagName: definition.tag_text,
        createdByUserId: userId,
        createdAt: definition.created_at ?? occurredAt,
      }),
      ctx: {
        tenantId: tenant,
        occurredAt,
        actor: { actorType: 'USER', actorUserId: userId },
      },
    }), `TAG_DEFINITION_CREATED tag=${definition.tag_id}`);
  }

  // TAG_APPLIED per actually-inserted mapping; track which entities changed.
  const changedEntities = new Set<string>();
  for (const row of insertedRows) {
    registerAfterCommit(trx, () => publishWorkflowEvent({
      eventType: 'TAG_APPLIED',
      payload: buildTagAppliedPayload({
        tagId: row.tag_id,
        entityType: taggedType,
        entityId: row.tagged_id,
        appliedByUserId: userId,
        appliedAt: occurredAt,
      }),
      ctx: {
        tenantId: tenant,
        occurredAt,
        actor: { actorType: 'USER', actorUserId: userId },
      },
    }), `TAG_APPLIED tag=${row.tag_id} entity=${row.tagged_id}`);
    changedEntities.add(row.tagged_id);
  }

  // One entity-update event per entity that actually gained a tag. Re-read the
  // authoritative post-insert tag set in a single batched query rather than
  // computing existing ∪ inserted: a concurrent add could leave the entity with
  // tags beyond what we saw or inserted, and webhook consumers treat
  // changes.tags.new as the source of truth.
  const changedEntityIds = Array.from(changedEntities);
  const finalTagsByEntity = new Map<string, string[]>();
  for (const row of await TagMapping.getByEntities(trx, tenant, changedEntityIds, taggedType)) {
    const list = finalTagsByEntity.get(row.tagged_id) ?? [];
    list.push(row.tag_text);
    finalTagsByEntity.set(row.tagged_id, list);
  }
  const projectTaskContexts = taggedType === 'project_task'
    ? await resolveProjectTaskTagContexts(trx, tenant, changedEntityIds)
    : null;
  for (const app of normalized) {
    if (!changedEntities.has(app.entityId)) continue;
    const previousTags = Array.from(new Set(app.existingTexts)).sort((a, b) => a.localeCompare(b));
    const newTags = Array.from(new Set(finalTagsByEntity.get(app.entityId) ?? [])).sort((a, b) => a.localeCompare(b));
    registerAfterCommit(trx, () => publishEntityTagUpdateEvent({
      trx,
      tenant,
      taggedId: app.entityId,
      taggedType,
      userId,
      occurredAt,
      previousTags,
      newTags,
      projectTaskContext: projectTaskContexts
        ? (projectTaskContexts.get(app.entityId) ?? null)
        : undefined,
    }), `${taggedType.toUpperCase()}_UPDATED entity=${app.entityId}`);
  }

  return { appliedByEntity };
});

export const updateTagColor = withAuth(async (currentUser: IUserWithRoles, { tenant }: AuthContext, tagId: string, backgroundColor: string | null, textColor: string | null): Promise<{ tag_text: string; background_color: string | null; text_color: string | null; } | TagActionError> => {
  const { knex: db } = await createTenantKnex();

  // Validate hex color codes if provided
  const hexColorRegex = /^#[0-9A-F]{6}$/i;
  if (backgroundColor && !hexColorRegex.test(backgroundColor)) {
    return actionError('Invalid background color format. Must be a valid hex color code (e.g., #FF0000)', 'common:errors.tags.backgroundColorInvalid');
  }
  if (textColor && !hexColorRegex.test(textColor)) {
    return actionError('Invalid text color format. Must be a valid hex color code (e.g., #FFFFFF)', 'common:errors.tags.textColorInvalid');
  }

  try {
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      // tagId is actually mapping_id in the new system
      const tag = await tagMappingsWithDefinitionsQuery(trx, tenant)
        .modify((query) => joinTagDefinitions(query, trx, tenant))
        .where('tm.mapping_id', tagId)
        .select(
          'tm.mapping_id as tag_id',
          'td.board_id',
          'td.tag_text',
          'tm.tagged_id',
          'tm.tagged_type',
          'td.background_color',
          'td.text_color',
          'tm.tenant'
        )
        .first() as TagMappingDefinitionRow | undefined;

      if (!tag) {
        throw new Error(`Tag with id ${tagId} not found`);
      }

      // Check permissions
      const entityResource = getPermissionResource(tag.tagged_type);

      if (!await hasPermissionAsync(currentUser, entityResource, 'update', trx)) {
        await throwPermissionErrorAsync(`update ${tag.tagged_type.replace('_', ' ')}`);
      }

      if (!await hasPermissionAsync(currentUser, 'tag', 'update', trx)) {
        await throwPermissionErrorAsync('update tag colors');
      }
      await assertTagDefinitionManagementAllowed(trx, { tenant, user: currentUser }, 'update');

      // Find the definition and update it
      const definition = await TagDefinition.findByTextAndType(trx, tenant, tag.tag_text, tag.tagged_type);
      if (definition) {
        await TagDefinition.update(trx, tenant, definition.tag_id, {
          background_color: backgroundColor,
          text_color: textColor
        });

        const occurredAt = new Date().toISOString();
        await publishWorkflowEvent({
          eventType: 'TAG_DEFINITION_UPDATED',
          payload: buildTagDefinitionUpdatedPayload({
            tagId: definition.tag_id,
            previousName: tag.tag_text,
            newName: tag.tag_text,
            updatedByUserId: currentUser.user_id,
            updatedAt: occurredAt,
          }),
          ctx: {
            tenantId: tenant,
            occurredAt,
            actor: { actorType: 'USER', actorUserId: currentUser.user_id },
          },
        });
      }
      return {
        tag_text: tag.tag_text,
        background_color: backgroundColor,
        text_color: textColor,
      };
    });
  } catch (error) {
    console.error(`Error updating tag color for tag id ${tagId}:`, error);
    const expected = tagActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const updateTagText = withAuth(async (currentUser: IUserWithRoles, { tenant }: AuthContext, tagId: string, newTagText: string): Promise<{ old_tag_text: string; new_tag_text: string; tagged_type: TaggedEntityType; updated_count: number; } | TagActionError> => {
  const { knex: db } = await createTenantKnex();

  // Validate tag text
  if (!newTagText || !newTagText.trim()) {
    return actionError('Tag text cannot be empty', 'common:errors.tags.textEmpty');
  }

  const trimmedNewText = newTagText.trim();

  try {
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      // tagId is actually mapping_id in the new system
      const tag = await tagMappingsWithDefinitionsQuery(trx, tenant)
        .modify((query) => joinTagDefinitions(query, trx, tenant))
        .where('tm.mapping_id', tagId)
        .select(
          'tm.mapping_id as tag_id',
          'td.board_id',
          'td.tag_text',
          'tm.tagged_id',
          'tm.tagged_type',
          'td.background_color',
          'td.text_color',
          'tm.tenant'
        )
        .first() as TagMappingDefinitionRow | undefined;

      if (!tag) {
        throw new Error(`Tag with id ${tagId} not found`);
      }

      // Check permissions
      const entityResource = getPermissionResource(tag.tagged_type);

      if (!await hasPermissionAsync(currentUser, entityResource, 'update', trx)) {
        await throwPermissionErrorAsync(`update ${tag.tagged_type.replace('_', ' ')}`);
      }

      if (!await hasPermissionAsync(currentUser, 'tag', 'update', trx)) {
        await throwPermissionErrorAsync('update tag text');
      }
      await assertTagDefinitionManagementAllowed(trx, { tenant, user: currentUser }, 'update');

      // Don't update if text is the same
      if (tag.tag_text === trimmedNewText) {
        return {
          old_tag_text: tag.tag_text,
          new_tag_text: trimmedNewText,
          tagged_type: tag.tagged_type,
          updated_count: 0,
        };
      }

      // Find the old definition
      const oldDefinition = await TagDefinition.findByTextAndType(trx, tenant, tag.tag_text, tag.tagged_type);

      if (!oldDefinition) {
        return {
          old_tag_text: tag.tag_text,
          new_tag_text: trimmedNewText,
          tagged_type: tag.tagged_type,
          updated_count: 0,
        };
      }

      // Check if new tag text already exists
      const newDefinition = await TagDefinition.findByTextAndType(trx, tenant, trimmedNewText, tag.tagged_type);

      if (newDefinition) {
        throw new Error(`Tag "${trimmedNewText}" already exists for ${tag.tagged_type} entities`);
      }

      // Update the definition
      await TagDefinition.update(trx, tenant, oldDefinition.tag_id, {
        tag_text: trimmedNewText
      });

      const occurredAt = new Date().toISOString();
      await publishWorkflowEvent({
        eventType: 'TAG_DEFINITION_UPDATED',
        payload: buildTagDefinitionUpdatedPayload({
          tagId: oldDefinition.tag_id,
          previousName: tag.tag_text,
          newName: trimmedNewText,
          updatedByUserId: currentUser.user_id,
          updatedAt: occurredAt,
        }),
        ctx: {
          tenantId: tenant,
          occurredAt,
          actor: { actorType: 'USER', actorUserId: currentUser.user_id },
        },
      });


      // Return count of affected mappings
      const updatedCount = await TagMapping.getUsageCount(trx, tenant, oldDefinition.tag_id);

      return {
        old_tag_text: tag.tag_text,
        new_tag_text: trimmedNewText,
        tagged_type: tag.tagged_type,
        updated_count: updatedCount,
      };
    });
  } catch (error) {
    console.error(`Error updating tag text for tag id ${tagId}:`, error);
    const expected = tagActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const checkTagPermissions = withOptionalAuth(async (currentUser: IUserWithRoles | null, _ctx: AuthContext | null, taggedType: TaggedEntityType): Promise<{
  canAddExisting: boolean;
  canCreateNew: boolean;
  canEditColors: boolean;
  canEditText: boolean;
  canDelete: boolean;
  canDeleteAll: boolean;
  canDeleteDefinition: boolean;
  /** Whether a resolver governs the caller (a seat technician): it applies existing tags only. */
  resolverGoverned: boolean;
}> => {
  try {
    if (!currentUser) {
      return {
        canAddExisting: false,
        canCreateNew: false,
        canEditColors: false,
        canEditText: false,
        canDelete: false,
        canDeleteAll: false,
        canDeleteDefinition: false,
        resolverGoverned: false
      };
    }

    const { knex: db } = await createTenantKnex();

    return await withTransaction(db, async (trx: Knex.Transaction) => {
      // Map tagged entity types to their permission resource equivalents
      const permissionEntity = getPermissionResource(taggedType);

      // Check all permissions in parallel
      const [entityUpdate, tagCreate, tagUpdate, tagDelete] = await Promise.all([
        hasPermissionAsync(currentUser, permissionEntity, 'update', trx),
        hasPermissionAsync(currentUser, 'tag', 'create', trx),
        hasPermissionAsync(currentUser, 'tag', 'update', trx),
        hasPermissionAsync(currentUser, 'tag', 'delete', trx)
      ]);

      // Asked only of a caller who would otherwise be offered "create": a restriction (seat technician) takes it away.
      const mayCreate = entityUpdate && tagCreate
        && !await isTagCreationRestricted(trx, { tenant: currentUser.tenant, user: currentUser });
      // Managing a definition is closed to such a caller by the same baseline, whatever its role holds. Applying and
      // removing a tag on a record it may write (`canAddExisting`, `canDelete`) is not.
      const scope = { tenant: currentUser.tenant, user: currentUser };
      const mayEditDefinitions = entityUpdate && tagUpdate
        && !await isTagDefinitionManagementRestricted(trx, scope, 'update');
      const mayDeleteDefinitions = entityUpdate && tagDelete
        && !await isTagDefinitionManagementRestricted(trx, scope, 'delete');

      return {
        canAddExisting: entityUpdate,
        canCreateNew: mayCreate,
        canEditColors: mayEditDefinitions,
        canEditText: mayEditDefinitions,
        canDelete: entityUpdate,
        canDeleteAll: mayDeleteDefinitions,
        // Offering to drop a definition when its last use is removed: needs no more than the record, as before, unless a
        // resolver's baseline closes definition deletion to the caller.
        canDeleteDefinition: entityUpdate && !await isTagDefinitionManagementRestricted(trx, scope, 'delete'),
        // The one signal the picker's existing-only behaviour keys on: not `canCreateNew`, which an ordinary MSP user
        // lacks too when its role holds no tag:create.
        resolverGoverned: await isTagWriteGoverned(trx, scope)
      };
    });
  } catch (error) {
    console.error('Error checking tag permissions:', error);
    // Return no permissions on error
    return {
      canAddExisting: false,
      canCreateNew: false,
      canEditColors: false,
      canEditText: false,
      canDelete: false,
      canDeleteAll: false,
      canDeleteDefinition: false,
      resolverGoverned: false
    };
  }
});

export const deleteAllTagsByText = withAuth(async (currentUser: IUserWithRoles, { tenant }: AuthContext, tagText: string, taggedType: TaggedEntityType): Promise<{ deleted_count: number } | TagActionError> => {
  const { knex: db } = await createTenantKnex();

  // Validate tag text
  if (!tagText || !tagText.trim()) {
    return actionError('Tag text cannot be empty', 'common:errors.tags.textEmpty');
  }

  const trimmedText = tagText.trim();

  try {
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      // Check permissions
      const entityResource = getPermissionResource(taggedType);

      if (!await hasPermissionAsync(currentUser, entityResource, 'update', trx)) {
        await throwPermissionErrorAsync(`update ${taggedType.replace('_', ' ')}`);
      }

      if (!await hasPermissionAsync(currentUser, 'tag', 'delete', trx)) {
        await throwPermissionErrorAsync('delete all instances of tags');
      }
      await assertTagDefinitionManagementAllowed(trx, { tenant, user: currentUser }, 'delete');

      // Find the definition and delete it (mappings will cascade delete)
      const definition = await TagDefinition.findByTextAndType(trx, tenant, trimmedText, taggedType);

      if (!definition) {
        return {
          deleted_count: 0,
        };
      }

      // Get count before deletion
      const deletedCount = await TagMapping.getUsageCount(trx, tenant, definition.tag_id);

      // Delete the definition (mappings will cascade delete)
      await TagDefinition.delete(trx, tenant, definition.tag_id);

      return {
        deleted_count: deletedCount,
      };
    });
  } catch (error) {
    console.error(`Error deleting tags with text "${tagText}" and type ${taggedType}:`, error);
    const expected = tagActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});
