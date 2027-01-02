/**
 * Tag writes for code that has an acting user but no session: background jobs, and the server actions that
 * wrap them. Every rule lives here, so a job cannot tag anything its user could not tag on screen.
 */
import { registerAfterCommit, tenantDb } from '@alga-psa/db';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import type { ITag, IUserWithRoles, PendingTag, TaggedEntityType } from '@alga-psa/types';
import { buildTagAppliedPayload, buildTagDefinitionCreatedPayload } from '@alga-psa/workflow-streams';
import type { Knex } from 'knex';
import TagDefinition from '../models/tagDefinition';
import TagMapping from '../models/tagMapping';
import { hasPermissionAsync } from './authHelpers';
import { isTagCreationRestricted } from './tagCreationRestriction';
import { isTagTextValidationFailure, validateTagText } from './tagTextValidation';
import { assertTagTargetWritable, isTagTextUsable } from './tagWriteScope';
import { generateEntityColorAsync } from './uiHelpers';

export interface TagWriteTarget {
  tenant: string;
  user: IUserWithRoles;
  entityId: string;
  entityType: TaggedEntityType;
}

/** Adds tags to one record inside the caller's transaction. See `createTagsForEntityWithTransaction`. */
export async function applyTagsToEntity(
  trx: Knex.Transaction,
  { tenant, user: currentUser, entityId, entityType }: TagWriteTarget,
  pendingTags: PendingTag[],
): Promise<ITag[]> {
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
          created_by: userId,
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
}

function isPermissionDenied(error: unknown): boolean {
  return error instanceof Error && error.message.includes('Permission denied');
}

/** The distinct valid tag texts of a comma-separated cell; invalid ones are skipped with a warning in the log. */
function parseTagCell(cell: string): string[] {
  const texts = new Map<string, string>();
  for (const raw of cell.split(',')) {
    if (!raw.trim()) continue;
    const validation = validateTagText(raw);
    if (isTagTextValidationFailure(validation)) {
      console.warn(`Skipping invalid tag during CSV import: ${validation.message}`, { tag: raw.trim() });
      continue;
    }
    if (!texts.has(validation.text.toLowerCase())) texts.set(validation.text.toLowerCase(), validation.text);
  }
  return [...texts.values()];
}

/**
 * Writes the tags of one CSV cell. `add` keeps what the record has; `replace` makes the cell the whole set,
 * which takes the same right as removing a tag on screen: your own, or any with `tag:delete`.
 *
 * Throws `Permission denied` when the user may not make the change, so the caller can refuse the row, and
 * throws when that could not be decided. Once it is allowed, a failed write undoes only the tags and
 * returns false: the record itself is still imported.
 */
export async function writeTagCell(
  trx: Knex.Transaction,
  target: TagWriteTarget,
  cell: string,
  mode: 'add' | 'replace',
): Promise<boolean> {
  const { tenant, user, entityId, entityType } = target;
  const texts = parseTagCell(cell);

  await assertTagTargetWritable(trx, tenant, user, entityType, entityId);
  const current = await TagMapping.getByEntity(trx, tenant, entityId, entityType);
  const removed = mode === 'replace' ? current.filter((tag) => !texts.includes(tag.tag_text)) : [];
  if (removed.some((tag) => tag.created_by && tag.created_by !== user.user_id)
    && !await hasPermissionAsync(user, 'tag', 'delete', trx)) {
    throw new Error('Permission denied: You can only delete tags you created');
  }
  const same = (a: string, b: string) => (mode === 'replace' ? a === b : a.toLowerCase() === b.toLowerCase());
  const missing = texts.filter((text) => !current.some((tag) => same(tag.tag_text, text)));
  for (const text of missing) {
    if (!await isTagTextUsable(trx, tenant, user, text, entityType)) {
      throw new Error('Permission denied: cannot use this tag');
    }
  }

  try {
    await trx.transaction(async (savepoint) => {
      if (removed.length > 0) {
        await tenantDb(savepoint, tenant).table('tag_mappings')
          .whereIn('mapping_id', removed.map((tag) => tag.mapping_id)).delete();
      }
      if (missing.length > 0) {
        await applyTagsToEntity(savepoint, target, missing.map((tag_text) => ({ tag_text, isNew: false })));
      }
    });
    return true;
  } catch (error) {
    if (isPermissionDenied(error)) throw error;
    console.error('Failed to write tags during CSV import:', error);
    return false;
  }
}
