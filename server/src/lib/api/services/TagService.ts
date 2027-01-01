/**
 * Tag Service
 * Service layer for tag operations with full CRUD, bulk operations,
 * analytics, search, and entity association support
 */

import { Knex } from 'knex';
import { BaseService, ServiceContext, ListOptions, ListResult, tenantDb, withSavepoint, withTransaction } from '@alga-psa/db';
import { v4 as uuidv4 } from 'uuid';
import { publishEvent, publishWorkflowEvent } from 'server/src/lib/eventBus/publishers';
import { buildTagDefinitionCreatedPayload, buildTagDefinitionUpdatedPayload } from '@alga-psa/workflow-streams';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../middleware/apiMiddleware';
import { hasApiContextPermission } from '../middleware/apiContextPermission';
import {
  PROJECT_TAGGED_TYPES,
  ProjectTaskTagPrincipal,
  decideProjectTagReads,
  isProjectTaggedType,
  lockProjectTagDefinition,
  lockProjectTagWrites,
  projectOwnTagRows,
  readableProjectTaggedIds,
  visibleProjectTagRows,
} from '@alga-psa/authorization/projectTaskTagAccess';
import { projectTaskRelationRows } from '@alga-psa/authorization/projectTaskRelationVisibility';

// Import tag models and interfaces
import TagDefinition, { ITagDefinition } from '@alga-psa/tags/models/tagDefinition';
import TagMapping, { ITagMapping, ITagWithDefinition } from '@alga-psa/tags/models/tagMapping';
import { generateEntityColor } from '@alga-psa/tags/lib/colorUtils';
import { ITag, TaggedEntityType } from '../../../interfaces/tag.interfaces';

// Import schemas for validation
import {
  CreateTagData,
  UpdateTagData,
  TagResponse,
  TagFilterParams,
  TagUsageStats,
  TagCloudData,
  EntityReference
} from '../schemas/tagSchemas';

// ============================================================================
// INTERFACES AND TYPES
// ============================================================================

export interface TagAnalyticsResult {
  total_tags: number;
  unique_tags: number;
  most_used_tags: Array<{
    tag_text: string;
    usage_count: number;
    entity_types: string[];
  }>;
  tags_by_entity_type: Record<string, number>;
  recent_tags: Array<{
    tag_text: string;
    created_at: string;
    entity_type: string;
  }>;
}

export interface BulkTagResult {
  created: number;
  updated: number;
  skipped: number;
  errors: Array<{
    entity_id: string;
    error: string;
  }>;
}

/** A list request whose project and task rows are limited to these records; other rows are untouched. */
type TagListContext = ServiceContext & { visibleProjectTaggedIds?: string[] };

const limitToVisibleRecords = (query: Knex.QueryBuilder, alias: string, visibleIds: string[]) =>
  query.where((builder: Knex.QueryBuilder) => builder
    .whereNotIn(`${alias}.tagged_type`, [...PROJECT_TAGGED_TYPES])
    .orWhereRaw('lower(??::text) = ANY(?::text[])', [`${alias}.tagged_id`, visibleIds]));

const joinTagDefinitions = (
  query: Knex.QueryBuilder,
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string
) => tenantDb(knexOrTrx, tenant).tenantJoin(query, 'tag_definitions as td', 'tm.tag_id', 'td.tag_id');

// ============================================================================
// TAG SERVICE CLASS
// ============================================================================

export class TagService extends BaseService {

  constructor() {
    super({
      tableName: 'tag_mappings',
      primaryKey: 'mapping_id',
      tenantColumn: 'tenant',
      softDelete: false,
      auditFields: {
        createdBy: 'created_by',
        updatedBy: 'updated_by',
        createdAt: 'created_at',
        updatedAt: 'updated_at'
      },
      searchableFields: ['tag_text'],
      defaultSort: 'created_at',
      defaultOrder: 'desc'
    });
  }

  /**
   * tag_mappings has created_at but no updated_at. `created_*` maps and
   * `updated_*` is explicitly declared as unsupported (null) so it is rejected
   * rather than issuing a 42703 or silently dropping the filter.
   */
  protected rangeFilterColumns(): Record<string, string | null> {
    return {
      created_from: `${this.tableName}.created_at`,
      created_to: `${this.tableName}.created_at`,
      updated_from: null,
      updated_to: null,
    };
  }

  private async publishTagDefinitionCreated(definition: ITagDefinition, context: ServiceContext): Promise<void> {
    const occurredAt = new Date().toISOString();
    await publishWorkflowEvent({
      eventType: 'TAG_DEFINITION_CREATED',
      payload: buildTagDefinitionCreatedPayload({
        tagId: definition.tag_id,
        tagName: definition.tag_text,
        createdByUserId: context.userId,
        createdAt: definition.created_at ? new Date(definition.created_at).toISOString() : occurredAt,
      }),
      ctx: { tenantId: context.tenant, occurredAt, actor: { actorType: 'USER', actorUserId: context.userId } },
    });
  }

  private async publishTagDefinitionUpdated(
    tagId: string,
    previousName: string | undefined,
    newName: string | undefined,
    context: ServiceContext,
  ): Promise<void> {
    const occurredAt = new Date().toISOString();
    await publishWorkflowEvent({
      eventType: 'TAG_DEFINITION_UPDATED',
      payload: buildTagDefinitionUpdatedPayload({
        tagId,
        previousName,
        newName,
        updatedByUserId: context.userId,
        updatedAt: occurredAt,
      }),
      ctx: { tenantId: context.tenant, occurredAt, actor: { actorType: 'USER', actorUserId: context.userId } },
    });
  }

  private async publishTagDefinitionDeleted(tagId: string, context: ServiceContext): Promise<void> {
    await publishEvent({
      eventType: 'TAG_DEFINITION_DELETED',
      payload: {
        tenantId: context.tenant,
        tagId,
        userId: context.userId,
        timestamp: new Date().toISOString(),
      },
    });
  }

  // ========================================================================
  // PROJECT AND PROJECT TASK TAGS
  // Both follow the project's record decision and the tag relation's visibility.
  // ========================================================================

  /** Null for background service callers, who have no user or API key and own their authorization boundary. */
  private projectTagPrincipal(conn: Knex | Knex.Transaction, context: ServiceContext): ProjectTaskTagPrincipal | null {
    if (!context.user && !context.apiKeyId) return null;
    return {
      tenant: context.tenant,
      user: context.user ?? { user_id: context.userId },
      apiKeyId: context.apiKeyId,
      hasPermission: (resource, action) => hasApiContextPermission(context, resource, action, conn),
    };
  }

  /**
   * Refuses unless the caller may change the tags of every one of these records, as the project API would: 404 for a
   * record that is unreadable or does not exist, 403 otherwise. Takes everything the request writes, so their locks
   * are taken in order, and holds them until the transaction ends.
   */
  private async assertProjectTagsWritable(
    trx: Knex.Transaction,
    context: ServiceContext,
    records: ReadonlyArray<{ tagged_id: string; tagged_type: string }>,
  ): Promise<void> {
    const principal = this.projectTagPrincipal(trx, context);
    const idsOf = (type: string) => records.filter((record) => record.tagged_type === type).map((record) => record.tagged_id);
    const projectIds = idsOf('project');
    const taskIds = idsOf('project_task');
    if (!principal || projectIds.length + taskIds.length === 0) return;
    const { projects, tasks } = await lockProjectTagWrites(trx, principal, { projectIds, taskIds });
    const decisions = [
      ...[...projects.values()].map((decision) => ({ ...decision, noun: 'Project' })),
      ...[...tasks.values()].map((decision) => ({ ...decision, noun: 'Task' })),
    ];
    const unseen = decisions.find((decision) => decision.access === 'missing' || decision.access === 'unreadable');
    if (unseen) throw new NotFoundError(`${unseen.noun} not found`);
    if (decisions.some((decision) => decision.access !== 'writable')) {
      throw new ForbiddenError('Permission denied: Cannot update project');
    }
  }

  /** The stored mappings' own type and record decide, whatever entity the request claims. */
  private async assertTagMappingsWritable(
    trx: Knex.Transaction,
    context: ServiceContext,
    mappingIds: readonly string[],
    claimed: ReadonlyArray<{ tagged_id: string; tagged_type: string }> = [],
  ): Promise<void> {
    const stored: Array<{ tagged_id: string; tagged_type: string }> = mappingIds.length === 0 ? [] : await tenantDb(trx, context.tenant)
      .table('tag_mappings')
      .whereIn('mapping_id', [...mappingIds])
      .whereIn('tagged_type', [...PROJECT_TAGGED_TYPES])
      .select('tagged_id', 'tagged_type');
    await this.assertProjectTagsWritable(trx, context, [...claimed, ...stored]);
  }

  /**
   * One mapping as the caller may see it: throws 404 for a record the caller cannot read and 403 for hidden tags.
   * Rows of other entity types pass through.
   */
  private async visibleTagMapping<T extends { tagged_id: string; tagged_type: string }>(
    conn: Knex | Knex.Transaction, context: ServiceContext, mapping: T,
  ): Promise<T> {
    const principal = this.projectTagPrincipal(conn, context);
    if (!principal || !isProjectTaggedType(mapping.tagged_type)) return mapping;
    const [decision] = (await decideProjectTagReads(conn, principal, mapping.tagged_type, [mapping.tagged_id])).values();
    if (decision.access === 'hidden') {
      throw new ForbiddenError(`Permission denied: Cannot read ${mapping.tagged_type === 'project' ? 'project' : 'task'} tags`);
    }
    if (decision.access !== 'readable') throw new NotFoundError('Tag not found');
    return (await visibleProjectTagRows(conn, principal, [mapping]))[0];
  }

  /** The records whose tags the caller may see, among all tagged ones; null when the caller is not restricted here. */
  private async visibleProjectTaggedIds(conn: Knex | Knex.Transaction, context: ServiceContext): Promise<string[] | null> {
    const principal = this.projectTagPrincipal(conn, context);
    return principal ? readableProjectTaggedIds(conn, principal) : null;
  }

  /** Removes from each project or task row the fields the decision hides; rows of other types pass through. */
  private async projectTagRowFields<T extends { tagged_id: string; tagged_type: string }>(
    conn: Knex | Knex.Transaction, context: ServiceContext, rows: T[],
  ): Promise<T[]> {
    const principal = this.projectTagPrincipal(conn, context);
    return principal ? visibleProjectTagRows(conn, principal, rows) : rows;
  }

  protected override buildBaseQuery(conn: Knex | Knex.Transaction, context: TagListContext): Knex.QueryBuilder {
    const query = super.buildBaseQuery(conn, context);
    return context.visibleProjectTaggedIds
      ? limitToVisibleRecords(query, this.tableName, context.visibleProjectTaggedIds)
      : query;
  }

  /** Totals and pages count only the rows the caller may see. */
  override async list(options: ListOptions, context: ServiceContext) {
    const { knex } = await this.getKnex();
    const visibleProjectTaggedIds = await this.visibleProjectTaggedIds(knex, context);
    const scoped: TagListContext = visibleProjectTaggedIds ? { ...context, visibleProjectTaggedIds } : context;
    const result = await super.list(options, scoped);
    return { ...result, data: await this.projectTagRowFields(knex, context, result.data as any[]) };
  }

  override async create(data: Partial<any>, context: ServiceContext): Promise<any> {
    if (isProjectTaggedType(data.tagged_type as string)) {
      const { knex } = await this.getKnex();
      await withTransaction(knex, (trx) => this.assertProjectTagsWritable(
        trx, context, [{ tagged_id: data.tagged_id as string, tagged_type: data.tagged_type as string }]));
    }
    return super.create(data, context);
  }

  /** Changes a tag definition, so it keeps that permission rule; the mapping used to reach it must be visible. */
  override async update(id: string, data: Partial<any>, context: ServiceContext): Promise<any> {
    const { knex, tenant } = await this.getKnex();
    const mapping = await TagMapping.getByMappingId(knex, tenant, id);
    if (mapping) await this.visibleTagMapping(knex, context, mapping);
    return super.update(id, data, context);
  }

  // ========================================================================
  // TAG CRUD OPERATIONS
  // ========================================================================

  /**
   * Get tag by ID
   */
  override async getById(id: string, context: ServiceContext): Promise<TagResponse | null> {
    const { knex, tenant } = await this.getKnex();

    const stored = await TagMapping.getByMappingId(knex, tenant, id);
    const mapping = stored && await this.visibleTagMapping(knex, context, stored);
    return mapping ? {
      tag_id: mapping.mapping_id,
      tenant,
      tag_text: mapping.tag_text,
      tagged_id: mapping.tagged_id,
      tagged_type: mapping.tagged_type,
      background_color: mapping.background_color,
      text_color: mapping.text_color,
      created_at: mapping.created_at,
    } as TagResponse : null;
  }

  /**
   * Create new tag
   */
  async createTag(
        data: CreateTagData,
        context: ServiceContext
      ): Promise<TagResponse> {
        const { knex, tenant } = await this.getKnex();

        const { created, definitionToPublish } = await withTransaction(knex, async (trx) => {
          await this.assertProjectTagsWritable(trx, context, [data]);
          // New definitions created without explicit colors get the same
          // deterministic palette the web UI assigns, so tags created via the
          // API render in color everywhere instead of falling back to grey.
          const generated = generateEntityColor(data.tag_text);
          const tagData: Omit<ITag, 'tenant' | 'tag_id'> = {
            tag_text: data.tag_text,
            tagged_id: data.tagged_id,
            tagged_type: data.tagged_type,
            board_id: data.board_id || undefined,
            background_color: data.background_color || generated.background,
            text_color: data.text_color || generated.text
          };

          // Get or create tag definition
          const { definition, created: createdDefinition } = await TagDefinition.getOrCreateWithStatus(
            trx,
            tenant,
            tagData.tag_text,
            tagData.tagged_type,
            {
              board_id: tagData.board_id,
              background_color: tagData.background_color,
              text_color: tagData.text_color
            }
          );

          // Create mapping with user ID
          const mapping = await TagMapping.insert(trx, tenant, {
            tag_id: definition.tag_id,
            tagged_id: tagData.tagged_id,
            tagged_type: tagData.tagged_type
          }, context.userId);

          // Get the created tag for return
          const created = await tenantDb(trx, tenant).table('tag_mappings as tm')
            .modify((query) => joinTagDefinitions(query, trx, tenant))
            .where('tm.mapping_id', mapping.mapping_id)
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
            .first();

          return {
            created: created as TagResponse,
            definitionToPublish: createdDefinition ? definition : null,
          };
        });

        // Publish after the transaction commits so subscribers can read the
        // newly-created tag definition on their own connections.
        if (definitionToPublish) {
          await this.publishTagDefinitionCreated(definitionToPublish, context);
        }

        return created;
      }

  /**
   * Update tag
   */
  async updateTag(
    id: string,
    data: UpdateTagData,
    context: ServiceContext
  ): Promise<TagResponse> {
    const { knex, tenant } = await this.getKnex();

    const { updated, tagUpdate } = await withTransaction(knex, async (trx) => {
      const updateData = { ...data };
      if (updateData.tag_text) {
        updateData.tag_text = updateData.tag_text.toLowerCase().trim();
      }

      // Get the mapping to find the definition (id is mapping_id)
      const mapping = await tenantDb(trx, tenant).table('tag_mappings')
        .where('mapping_id', id)
        .first();
      
      if (!mapping) {
        throw new NotFoundError(`Tag mapping with id ${id} not found`);
      }

      await this.visibleTagMapping(trx, context, mapping);
      const previousDefinition = await TagDefinition.get(trx, tenant, mapping.tag_id);
      
      // Update the definition (only certain fields can be updated)
      await TagDefinition.update(trx, tenant, mapping.tag_id, {
        tag_text: updateData.tag_text,
        background_color: updateData.background_color,
        text_color: updateData.text_color,
        board_id: updateData.board_id
      });

      // Get updated tag
      const updated = await tenantDb(trx, tenant).table('tag_mappings as tm')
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
          'tm.created_by'
        )
        .first();
      
      if (!updated) {
        throw new NotFoundError('Tag not found after update');
      }

      return {
        updated: updated as TagResponse,
        tagUpdate: {
          tagId: mapping.tag_id,
          previousName: previousDefinition?.tag_text,
          newName: updateData.tag_text ?? previousDefinition?.tag_text,
        },
      };
    });

    // Publish after the transaction commits so subscribers can read the
    // updated tag definition on their own connections.
    await this.publishTagDefinitionUpdated(
      tagUpdate.tagId,
      tagUpdate.previousName,
      tagUpdate.newName,
      context,
    );

    return updated;
  }

  /**
   * Delete tag
   */
  async deleteTag(id: string, context: ServiceContext): Promise<void> {
    const { knex, tenant } = await this.getKnex();
    // id is actually mapping_id - just delete the mapping
    await withTransaction(knex, async (trx) => {
      await this.assertTagMappingsWritable(trx, context, [id]);
      await TagMapping.delete(trx, tenant, id);
    });
  }

  /**
   * Get tags by entity
   */
  async getTagsByEntity(
    entityId: string,
    entityType: TaggedEntityType,
    context: ServiceContext
  ): Promise<TagResponse[]> {
    const { knex, tenant } = await this.getKnex();
    let tagsWithDefinitions = await TagMapping.getByEntityForRest(knex, tenant, entityId, entityType);
    const principal = this.projectTagPrincipal(knex, context);
    if (principal && isProjectTaggedType(entityType)) {
      const [decision] = (await decideProjectTagReads(knex, principal, entityType, [entityId])).values();
      if (decision.access === 'missing' || decision.access === 'unreadable') {
        throw new NotFoundError(entityType === 'project' ? 'Project not found' : 'Task not found');
      }
      if (decision.access === 'hidden') tagsWithDefinitions = [];
      else if (entityType === 'project') tagsWithDefinitions = projectOwnTagRows(tagsWithDefinitions, decision.redactedFields);
      else tagsWithDefinitions = projectTaskRelationRows(tagsWithDefinitions, decision.redactedFields, 'tag_mappings');
    }
    return tagsWithDefinitions.map(tag => ({
      tag_id: tag.mapping_id,
      tenant,
      tag_text: tag.tag_text,
      tagged_id: tag.tagged_id,
      tagged_type: tag.tagged_type,
      background_color: tag.background_color,
      text_color: tag.text_color,
      created_at: tag.created_at
    })) as TagResponse[];
  }

  /**
   * Get tags by multiple entities
   */
  async getTagsByEntities(
    entityIds: string[],
    entityType: TaggedEntityType,
    context: ServiceContext
  ): Promise<TagResponse[]> {
    const { knex, tenant } = await this.getKnex();
    const mappings = await TagMapping.getByEntitiesForRest(knex, tenant, entityIds, entityType);
    const tagsWithDefinitions = await this.projectTagRowFields(knex, context, mappings);
    return tagsWithDefinitions.map(tag => ({
      tag_id: tag.mapping_id,
      tenant,
      tag_text: tag.tag_text,
      tagged_id: tag.tagged_id,
      tagged_type: tag.tagged_type,
      background_color: tag.background_color,
      text_color: tag.text_color,
      created_at: tag.created_at
    })) as TagResponse[];
  }

  // ========================================================================
  // ENTITY TAGGING OPERATIONS
  // ========================================================================

  /**
   * Add tags to an entity
   */
  async tagEntity(
    entityId: string,
    entityType: TaggedEntityType,
    tagTexts: string[],
    options: {
      board_id?: string;
      default_colors?: {
        background_color?: string;
        text_color?: string;
      };
    } = {},
    context: ServiceContext
  ): Promise<TagResponse[]> {
    const { knex, tenant } = await this.getKnex();

    return withTransaction(knex, async (trx) =>
      this.tagEntityInTransaction(trx, tenant, entityId, entityType, tagTexts, options, context));
  }

  /** tagEntity's body, on a caller's already-open transaction. */
  private async tagEntityInTransaction(
    trx: Knex.Transaction,
    tenant: string,
    entityId: string,
    entityType: TaggedEntityType,
    tagTexts: string[],
    options: {
      board_id?: string;
      default_colors?: {
        background_color?: string;
        text_color?: string;
      };
    },
    context: ServiceContext
  ): Promise<TagResponse[]> {
      await this.assertProjectTagsWritable(trx, context, [{ tagged_id: entityId, tagged_type: entityType }]);
      const createdTags: TagResponse[] = [];

      for (const tagText of tagTexts) {
        const normalizedTag = tagText.toLowerCase().trim();
        if (!normalizedTag) continue;

        const generated = generateEntityColor(normalizedTag);
        const tagData = {
          tag_text: normalizedTag,
          tagged_id: entityId,
          tagged_type: entityType,
          board_id: options.board_id || undefined,
          background_color: options.default_colors?.background_color || generated.background,
          text_color: options.default_colors?.text_color || generated.text
        };

        // Get or create tag definition
        const definition = await TagDefinition.getOrCreate(
          trx,
          tenant,
          tagData.tag_text,
          tagData.tagged_type,
          {
            board_id: tagData.board_id,
            background_color: tagData.background_color,
            text_color: tagData.text_color
          }
        );

        // Create mapping with user ID
        const mapping = await TagMapping.insert(trx, tenant, {
          tag_id: definition.tag_id,
          tagged_id: tagData.tagged_id,
          tagged_type: tagData.tagged_type
        }, context.userId);
        // Keep the REST read-back join and projection in the shared mapping
        // model so its schema contract has one authoritative description.
        const mappingWithDefinition = await TagMapping.getByMappingId(trx, tenant, mapping.mapping_id);
        const created = mappingWithDefinition && {
          tag_id: mappingWithDefinition.mapping_id,
          tenant,
          tag_text: mappingWithDefinition.tag_text,
          tagged_id: mappingWithDefinition.tagged_id,
          tagged_type: mappingWithDefinition.tagged_type,
          background_color: mappingWithDefinition.background_color,
          text_color: mappingWithDefinition.text_color,
          created_at: mappingWithDefinition.created_at,
        };
        
        if (created) {
          createdTags.push(created as TagResponse);
        }
      }

      return createdTags;
  }

  /**
   * Tags several entities with the same texts. With a project or project task among them the request is all or nothing;
   * otherwise each entity is written on its own.
   */
  async bulkTagEntities(
    entities: Array<{ entity_id: string; entity_type: TaggedEntityType }>,
    tagTexts: string[],
    context: ServiceContext
  ): Promise<Array<{ entity_id: string; entity_type: TaggedEntityType; tags_created: number }>> {
    const projectRecords = entities.filter((entity) => isProjectTaggedType(entity.entity_type))
      .map((entity) => ({ tagged_id: entity.entity_id, tagged_type: entity.entity_type }));
    const tagEach = async (trx?: Knex.Transaction) => {
      const results: Array<{ entity_id: string; entity_type: TaggedEntityType; tags_created: number }> = [];
      for (const { entity_id, entity_type } of entities) {
        const tags = trx
          ? await this.tagEntityInTransaction(trx, context.tenant, entity_id, entity_type, tagTexts, {}, context)
          : await this.tagEntity(entity_id, entity_type, tagTexts, {}, context);
        results.push({ entity_id, entity_type, tags_created: tags.length });
      }
      return results;
    };
    if (projectRecords.length === 0) return tagEach();

    const { knex } = await this.getKnex();
    return withTransaction(knex, async (trx) => {
      // Every record at once, so projects, phases and tasks are locked in order.
      await this.assertProjectTagsWritable(trx, context, projectRecords);
      return tagEach(trx);
    });
  }

  /**
   * Remove tags from an entity
   */
  async untagEntity(
    entityId: string,
    entityType: TaggedEntityType,
    tagIds: string[],
    context: ServiceContext
  ): Promise<void> {
    const { knex, tenant } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      await this.assertTagMappingsWritable(trx, context, tagIds, [{ tagged_id: entityId, tagged_type: entityType }]);
      for (const tagId of tagIds) {
        await TagMapping.delete(trx, tenant, tagId);
      }
    });
  }

  /**
   * Replace all tags for an entity
   */
  // LEVERAGE: friction nested-transaction — withTransaction(knex, …) on a pooled handle opens a second connection instead of a savepoint; TagService.replaceEntityTags deadlocked on it
  async replaceEntityTags(
    entityId: string,
    entityType: TaggedEntityType,
    tagTexts: string[],
    options: {
      board_id?: string;
      default_colors?: {
        background_color?: string;
        text_color?: string;
      };
    } = {},
    context: ServiceContext
  ): Promise<TagResponse[]> {
    const { knex, tenant } = await this.getKnex();

    return withTransaction(knex, async (trx) => withSavepoint(trx, async (replacementTrx) => {
      // Before anything is removed.
      await this.assertProjectTagsWritable(replacementTrx, context, [{ tagged_id: entityId, tagged_type: entityType }]);
      // Get existing tags
      const existingTags = await TagMapping.getByEntityForRest(replacementTrx, tenant, entityId, entityType);
      // Remove existing tags
      for (const tag of existingTags) {
        await TagMapping.delete(replacementTrx, tenant, tag.mapping_id); // Use mapping_id instead of tag_id
      }

      // Add new tags in this same transaction: a second connection would wait
      // on the mapping rows this one has just deleted and never return.
      return await this.tagEntityInTransaction(replacementTrx, tenant, entityId, entityType, tagTexts, options, context);
    }));
  }

  // ========================================================================
  // BULK OPERATIONS
  // ========================================================================

  /**
   * Bulk delete tags
   */
  async bulkDeleteTags(
    tagIds: string[],
    context: ServiceContext
  ): Promise<{ deleted: number }> {
    const { knex, tenant } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      await this.assertTagMappingsWritable(trx, context, tagIds);
      let deleted = 0;
      for (const tagId of tagIds) {
        await TagMapping.delete(trx, tenant, tagId);
        deleted++;
      }
      return { deleted };
    });
  }

  /**
   * Bulk merge tags
   */
  async bulkMergeTags(
    sourceTagIds: string[],
    targetTagText: string,
    targetColors: {
      background_color?: string;
      text_color?: string;
    } = {},
    context: ServiceContext
  ): Promise<{ merged: number; created: number }> {
    const { knex, tenant } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      await this.assertTagMappingsWritable(trx, context, sourceTagIds);
      const sourceTags: any[] = [];
      for (const tagId of sourceTagIds) {
        const tag = await tenantDb(trx, tenant).table('tag_mappings as tm')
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
          .first();
        if (tag) {
          sourceTags.push(tag);
        }
      }

      if (sourceTags.length === 0) {
        return { merged: 0, created: 0 };
      }

      let created = 0;
      let merged = 0;

      const entitiesByType = sourceTags.reduce((acc: any, tag: any) => {
        const key = `${tag.tagged_type}:${tag.tagged_id}`;
        if (!acc[key]) {
          acc[key] = {
            tagged_type: tag.tagged_type,
            tagged_id: tag.tagged_id,
            board_id: tag.board_id
          };
        }
        return acc;
      }, {});

      for (const entity of Object.values(entitiesByType) as any[]) {
        const tagData = {
          tag_text: targetTagText.trim(),
          tagged_id: entity.tagged_id,
          tagged_type: entity.tagged_type,
          board_id: entity.board_id,
          background_color: targetColors.background_color || undefined,
          text_color: targetColors.text_color || undefined
        };
        // Get or create tag definition
        const definition = await TagDefinition.getOrCreate(
          trx,
          tenant,
          tagData.tag_text,
          tagData.tagged_type,
          {
            board_id: tagData.board_id,
            background_color: tagData.background_color,
            text_color: tagData.text_color
          }
        );

        // Create mapping with user ID
        await TagMapping.insert(trx, tenant, {
          tag_id: definition.tag_id,
          tagged_id: tagData.tagged_id,
          tagged_type: tagData.tagged_type
        }, context.userId);
        created++;
        merged++;
      }

      for (const tagId of sourceTagIds) {
        await TagMapping.delete(trx, tenant, tagId);
      }

      return { merged, created };
    });
  }

  /**
   * Bulk untag entities
   */
  async bulkUntagEntities(
    entityIds: string[],
    entityType: TaggedEntityType,
    tagIds: string[],
    context: ServiceContext
  ): Promise<{ removed: number }> {
    const { knex, tenant } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      await this.assertTagMappingsWritable(trx, context, tagIds);
      let removed = 0;
      for (const tagId of tagIds) {
        await TagMapping.delete(trx, tenant, tagId);
        removed++;
      }
      return { removed };
    });
  }

  // ========================================================================
  // TAG MODIFICATION OPERATIONS
  // ========================================================================

  /**
   * Update tag colors for all instances of a tag
   */
  async updateTagColors(
    tagText: string,
    entityType: TaggedEntityType,
    backgroundColor: string | null,
    textColor: string | null,
    context: ServiceContext
  ): Promise<{ updated: number }> {
    const { knex, tenant } = await this.getKnex();

    const result = await withTransaction(knex, async (trx) => {
      // Validate hex color codes if provided
      const hexColorRegex = /^#[0-9A-F]{6}$/i;
      if (backgroundColor && !hexColorRegex.test(backgroundColor)) {
        throw new ValidationError('Invalid background color format');
      }
      if (textColor && !hexColorRegex.test(textColor)) {
        throw new ValidationError('Invalid text color format');
      }

      // Find the definition and update it
      const definition = await TagDefinition.findByTextAndType(trx, tenant, tagText, entityType);

      if (!definition) {
        return { updated: 0, definitionToPublish: null };
      }

      await TagDefinition.update(trx, tenant, definition.tag_id, {
        background_color: backgroundColor,
        text_color: textColor
      });

      // Get count of affected mappings
      const updated = await TagMapping.getUsageCount(trx, tenant, definition.tag_id);

      return {
        updated,
        definitionToPublish: { tagId: definition.tag_id, tagText: definition.tag_text },
      };
    });

    // Publish after the transaction commits so subscribers can read the
    // updated tag definition on their own connections.
    if (result.definitionToPublish) {
      await this.publishTagDefinitionUpdated(
        result.definitionToPublish.tagId,
        result.definitionToPublish.tagText,
        result.definitionToPublish.tagText,
        context,
      );
    }

    return { updated: result.updated };
  }

  /**
   * Update tag text for all instances of a tag
   */
  async updateTagText(
    tagId: string,
    newTagText: string,
    context: ServiceContext
  ): Promise<{ old_tag_text: string; new_tag_text: string; tagged_type: TaggedEntityType; updated_count: number; }> {
    const { knex, tenant } = await this.getKnex();

    const { result, publish } = await withTransaction(knex, async (trx) => {
      // Validate tag text
      if (!newTagText || !newTagText.trim()) {
        throw new ValidationError('Tag text cannot be empty');
      }

      const trimmedNewText = newTagText.trim();

      // Get the original tag (tagId is actually mapping_id)
      const tag = await tenantDb(trx, tenant).table('tag_mappings as tm')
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
        .first();
        
      if (!tag) {
        throw new NotFoundError(`Tag with id ${tagId} not found`);
      }
      await this.visibleTagMapping(trx, context, tag);

      // Don't update if text is the same
      if (tag.tag_text === trimmedNewText) {
        return {
          result: {
            old_tag_text: tag.tag_text,
            new_tag_text: trimmedNewText,
            tagged_type: tag.tagged_type,
            updated_count: 0,
          },
          publish: null,
        };
      }

      // Find the old definition
      const oldDefinition = await TagDefinition.findByTextAndType(trx, tenant, tag.tag_text, tag.tagged_type);

      if (!oldDefinition) {
        return {
          result: {
            old_tag_text: tag.tag_text,
            new_tag_text: trimmedNewText,
            tagged_type: tag.tagged_type,
            updated_count: 0,
          },
          publish: null,
        };
      }

      // Check if new tag text already exists
      const newDefinition = await TagDefinition.findByTextAndType(trx, tenant, trimmedNewText, tag.tagged_type);

      if (newDefinition) {
        throw new ConflictError(`Tag "${trimmedNewText}" already exists for ${tag.tagged_type} entities`);
      }

      // Update the definition
      await TagDefinition.update(trx, tenant, oldDefinition.tag_id, {
        tag_text: trimmedNewText
      });

      // Return count of affected mappings
      const updatedCount = await TagMapping.getUsageCount(trx, tenant, oldDefinition.tag_id);

      return {
        result: {
          old_tag_text: tag.tag_text,
          new_tag_text: trimmedNewText,
          tagged_type: tag.tagged_type,
          updated_count: updatedCount,
        },
        publish: {
          tagId: oldDefinition.tag_id,
          previousName: tag.tag_text,
          newName: trimmedNewText,
        },
      };
    });

    // Publish after the transaction commits so subscribers can read the
    // updated tag definition on their own connections.
    if (publish) {
      await this.publishTagDefinitionUpdated(
        publish.tagId,
        publish.previousName,
        publish.newName,
        context,
      );
    }

    return result;
  }

  /**
   * Delete all instances of a tag by text and type
   */
  async deleteTagsByText(
    tagText: string,
    taggedType: TaggedEntityType,
    context: ServiceContext
  ): Promise<{ deleted_count: number }> {
    const { knex, tenant } = await this.getKnex();

    const { deletedCount, deletedTagId } = await withTransaction(knex, async (trx) => {
      // Validate tag text
      if (!tagText || !tagText.trim()) {
        throw new ValidationError('Tag text cannot be empty');
      }

      const trimmedText = tagText.trim();

      // Find the definition and delete it (mappings will cascade delete)
      const definition = await TagDefinition.findByTextAndType(trx, tenant, trimmedText, taggedType);
      let deletedCount = 0;
      let deletedTagId: string | null = null;

      if (definition) {
        // This takes the tag off every record using it, so the caller must be able to write all of them.
        const principal = this.projectTagPrincipal(trx, context);
        if (principal && isProjectTaggedType(taggedType)
          && !await lockProjectTagDefinition(trx, principal, taggedType, definition.tag_id)) {
          throw new ForbiddenError(
            `Permission denied: Cannot delete this tag from every ${taggedType === 'project' ? 'project' : 'task'} that uses it`);
        }

        // Get count before deletion
        deletedCount = await TagMapping.getUsageCount(trx, tenant, definition.tag_id);

        // Delete the definition (mappings will cascade delete)
        await TagDefinition.delete(trx, tenant, definition.tag_id);
        deletedTagId = definition.tag_id;
      }

      return { deletedCount, deletedTagId };
    });

    // Publish after the transaction commits so subscribers can observe the
    // deletion on their own connections.
    if (deletedTagId) {
      await this.publishTagDefinitionDeleted(deletedTagId, context);
    }

    return {
      deleted_count: deletedCount,
    };
  }

  // ========================================================================
  // SEARCH AND FILTERING
  // ========================================================================

  /**
   * Search tags with advanced filtering
   */
  async searchTags(
    searchTerm: string,
    filters: TagFilterParams = {},
    context: ServiceContext
  ): Promise<ListResult<TagResponse>> {
    const { knex } = await this.getKnex();
    
    return withTransaction(knex, async (trx) => {
      let query = tenantDb(trx, context.tenant).table('tag_mappings as tm')
        .modify((builder) => joinTagDefinitions(builder, trx, context.tenant));

      // Apply search
      if (searchTerm) {
        const searchPattern = `%${searchTerm.toLowerCase()}%`;
        query = query.whereRaw('LOWER(td.tag_text) LIKE ?', [searchPattern]);
      }

      // Apply filters
      if (filters.entity_type) {
        query = query.where('tm.tagged_type', filters.entity_type);
      }

      if (filters.entity_id) {
        query = query.where('tm.tagged_id', filters.entity_id);
      }

      if (filters.board_id) {
        query = query.where('td.board_id', filters.board_id);
      }

      if (filters.created_after) {
        query = query.where('tm.created_at', '>=', filters.created_after);
      }

      if (filters.created_before) {
        query = query.where('tm.created_at', '<=', filters.created_before);
      }

      const visibleIds = await this.visibleProjectTaggedIds(trx, context);
      if (visibleIds) query = limitToVisibleRecords(query, 'tm', visibleIds);

      // Get total count
      const countQuery = query.clone();
      const [{ count: total }] = await countQuery.count('* as count');

      // Apply pagination
      if (filters.limit) {
        query = query.limit(filters.limit);
      }
      if (filters.offset) {
        query = query.offset(filters.offset);
      }

      // Get results with relevance scoring
      const tags = await query.select(
        'tm.mapping_id as tag_id',
        'td.board_id',
        'td.tag_text',
        'tm.tagged_id',
        'tm.tagged_type',
        'td.background_color',
        'td.text_color',
        'tm.tenant',
        'tm.created_by',
        'tm.created_at'
      ) as Array<Record<string, any> & { tagged_id: string; tagged_type: string }>;

      const projected = await this.projectTagRowFields(trx, context, tags);

      // Calculate relevance and sort
      const tagsWithRelevance = projected.map(tag => ({
        ...tag,
        relevance_score: this.calculateRelevanceScore(tag, searchTerm)
      }));

      tagsWithRelevance.sort((a, b) => b.relevance_score - a.relevance_score);

      return {
        data: tagsWithRelevance as unknown as TagResponse[],
        total: parseInt(total as string),
        limit: filters.limit || total,
        offset: filters.offset || 0
      };
    });
  }

  // ========================================================================
  // ANALYTICS AND INSIGHTS
  // ========================================================================

  /**
   * Get tag analytics and usage statistics
   */
  async getTagAnalytics(
    filters: TagFilterParams = {},
    context: ServiceContext
  ): Promise<TagAnalyticsResult> {
    const { knex } = await this.getKnex();
    
    return withTransaction(knex, async (trx) => {
      let baseQuery = tenantDb(trx, context.tenant).table('tag_mappings as tm')
        .modify((builder) => joinTagDefinitions(builder, trx, context.tenant));

      // Apply filters
      if (filters.entity_type) {
        baseQuery = baseQuery.where('tm.tagged_type', filters.entity_type);
      }

      if (filters.created_after) {
        baseQuery = baseQuery.where('tm.created_at', '>=', filters.created_after);
      }

      if (filters.created_before) {
        baseQuery = baseQuery.where('tm.created_at', '<=', filters.created_before);
      }

      // Every figure counts only project and task tags the caller may see, so the filter precedes all grouping and limits.
      const visibleIds = await this.visibleProjectTaggedIds(trx, context);
      if (visibleIds) baseQuery = limitToVisibleRecords(baseQuery, 'tm', visibleIds);

      // Get basic stats
      const totalTags = await baseQuery.clone().count('* as count').first();
      const uniqueTags = await baseQuery.clone().countDistinct('td.tag_text as count').first();

      // Get most used tags
      const mostUsedTags = await baseQuery.clone()
        .select('td.tag_text')
        .count('* as usage_count')
        .groupBy('td.tag_text')
        .orderBy('usage_count', 'desc')
        .limit(10);

      // Add entity types for each tag
      const mostUsedTagsWithTypes = await Promise.all(
        mostUsedTags.map(async (tag: any) => {
          const entityTypes = await tenantDb(trx, context.tenant).table('tag_mappings as tm')
            .modify((query) => joinTagDefinitions(query, trx, context.tenant))
            .where('td.tag_text', tag.tag_text)
            // This subquery does not build on the base query, so it takes the same filter.
            .modify((query) => { if (visibleIds) limitToVisibleRecords(query, 'tm', visibleIds); })
            .distinct('tm.tagged_type')
            .pluck('tm.tagged_type');

          return {
            tag_text: tag.tag_text,
            usage_count: parseInt(tag.usage_count),
            entity_types: entityTypes
          };
        })
      );

      // Get tags by entity type
      const tagsByEntityType = await baseQuery.clone()
        .select('tm.tagged_type')
        .count('* as count')
        .groupBy('tm.tagged_type');

      const tagsByEntityTypeMap = tagsByEntityType.reduce((acc: any, item: any) => {
        acc[item.tagged_type] = parseInt(item.count);
        return acc;
      }, {});

      // Get recent tags
      const recentRows: Array<Record<string, any> & { tagged_id: string; tagged_type: string }> = await baseQuery.clone()
        .select('td.tag_text', 'tm.created_at', 'tm.tagged_id', 'tm.tagged_type')
        .orderBy('tm.created_at', 'desc')
        .limit(20);
      const recentTags = await this.projectTagRowFields(trx, context, recentRows);

      return {
        total_tags: parseInt(totalTags?.count as string || '0'),
        unique_tags: parseInt(uniqueTags?.count as string || '0'),
        most_used_tags: mostUsedTagsWithTypes,
        tags_by_entity_type: tagsByEntityTypeMap,
        recent_tags: recentTags.map((tag: any) => ({
          tag_text: tag.tag_text,
          created_at: tag.created_at,
          entity_type: tag.tagged_type
        }))
      };
    });
  }

  /**
   * Generate tag cloud data
   */
  async getTagCloudData(
    entityType: TaggedEntityType | null = null,
    limit: number = 50,
    context: ServiceContext
  ): Promise<TagCloudData[]> {
    const { knex } = await this.getKnex();
    
    return withTransaction(knex, async (trx) => {
      let query = tenantDb(trx, context.tenant).table('tag_mappings as tm')
        .modify((builder) => joinTagDefinitions(builder, trx, context.tenant));

      if (entityType) {
        query = query.where('tm.tagged_type', entityType);
      }

      const visibleIds = await this.visibleProjectTaggedIds(trx, context);
      if (visibleIds) query = limitToVisibleRecords(query, 'tm', visibleIds);

      const tags = await query
        .select('td.tag_text', 'td.background_color', 'td.text_color')
        .count('* as usage_count')
        .groupBy('td.tag_text', 'td.background_color', 'td.text_color')
        .orderBy('usage_count', 'desc')
        .limit(limit);

      // Calculate relative weights
      const maxUsage = Math.max(...tags.map((tag: any) => parseInt(tag.usage_count)));
      const minUsage = Math.min(...tags.map((tag: any) => parseInt(tag.usage_count)));

      return tags.map((tag: any) => ({
        tag_text: tag.tag_text,
        usage_count: parseInt(tag.usage_count),
        weight: maxUsage > minUsage 
          ? (parseInt(tag.usage_count) - minUsage) / (maxUsage - minUsage)
          : 1,
        background_color: tag.background_color,
        text_color: tag.text_color
      }));
    });
  }

  // ========================================================================
  // UTILITY METHODS
  // ========================================================================

  /**
   * Calculate relevance score for search results
   */
  private calculateRelevanceScore(tag: any, searchTerm: string): number {
    if (!searchTerm) return 0;

    const term = searchTerm.toLowerCase();
    const tagText = (tag.tag_text || '').toLowerCase();

    let score = 0;

    // Exact match gets highest score
    if (tagText === term) {
      score += 100;
    }
    // Starts with search term
    else if (tagText.startsWith(term)) {
      score += 75;
    }
    // Contains search term
    else if (tagText.includes(term)) {
      score += 50;
    }

    return score;
  }
}

export default TagService;
