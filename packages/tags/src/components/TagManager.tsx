'use client';

import React, { useState, useEffect, useRef } from 'react';
import { ITag, TaggedEntityType } from '@alga-psa/types';
import { createTag, deleteTag, findAllTagsByType, getAllTags, getTagMappingUsageCount, isTagActionError } from '../actions';
import { TagList, TagInput, TagInputInline, type TagSize } from '@alga-psa/ui/components/tags';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { toast } from 'react-hot-toast';
import { useTags } from '../context/TagContext';
import { handleError } from '@alga-psa/ui';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { isProvisionalTagId, useReconciledTags, type PendingTagOp } from './useReconciledTags';
import { invalidateReferenceList, tagReferenceListKey } from '@alga-psa/ui/lib/referenceData';

export interface SharedTagChoices {
  tags: ITag[] | null;
  load: () => void;
  invalidate: () => void;
}

export interface TagManagerPermissions {
  canAddExisting: boolean;
  canCreateNew: boolean;
  canEditColors: boolean;
  canEditText: boolean;
  canDelete: boolean;
  canDeleteAll: boolean;
  /** Whether removing a tag's last use may offer to delete its definition too. Absent means it may. */
  canDeleteDefinition?: boolean;
  /** Whether a resolver governs the caller (a seat technician): existing tags only. Absent means it does not. */
  resolverGoverned?: boolean;
}

interface TagManagerProps {
  /** A screen-scoped catalog shared by the filter and all visible editors. */
  sharedChoices?: SharedTagChoices;
  id?: string;
  entityId: string;
  entityType: TaggedEntityType;
  initialTags: ITag[];
  /** Caller-authorized choices for entity types with record-level redactions. */
  availableTags?: ITag[];
  onTagsChange?: (tags: ITag[]) => void;
  className?: string;
  allowColorEdit?: boolean;
  allowTextEdit?: boolean;
  useInlineInput?: boolean;
  size?: TagSize;
  permissions?: TagManagerPermissions;
  /**
   * Shown in place of the picker when the caller may only apply existing tags and there are none to choose from or
   * to remove. Without it the picker is offered as before.
   */
  emptyChoicesMessage?: string;
  /** Display the entity's tags with no add, remove, or edit affordance. */
  readOnly?: boolean;
}

/** A tag was added to or removed from an entity of this type: refresh that type's cached tag list. */
function invalidateTagList(entityType: string): void {
  const key = tagReferenceListKey(entityType);
  if (key) invalidateReferenceList(key);
}

export const TagManager: React.FC<TagManagerProps> = ({
  id = 'tag-manager',
  sharedChoices,
  entityId,
  entityType,
  initialTags,
  availableTags,
  onTagsChange,
  className = '',
  allowColorEdit = true,
  allowTextEdit = true,
  useInlineInput = false,
  size = 'md',
  permissions: passedPermissions,
  emptyChoicesMessage,
  readOnly = false
}) => {
  const { t } = useTranslation('common');
  // Always call useTags to avoid conditional hooks
  const tagContext = useTags(!sharedChoices);
  const { tags, commitBase, getBase, runPendingOp, newProvisionalTagId } = useReconciledTags(initialTags);
  const [localAllTags, setLocalAllTags] = useState<ITag[]>([]);
  // What a resolver-governed seat may pick from: the definitions it can see, including those with no use left.
  const [seatChoices, setSeatChoices] = useState<ITag[] | null>(null);
  const [fetchedPermissions, setPermissions] = useState<TagManagerPermissions>(
    // Until the server has answered nothing is writable: a default that offered "+" and "remove" would mislead a
    // caller who is then refused (the server refuses the write either way).
    {
      canAddExisting: false,
      canCreateNew: false,
      canEditColors: false,
      canEditText: false,
      canDelete: false,
      canDeleteAll: false,
      canDeleteDefinition: false,
      resolverGoverned: false
    }
  );
  // Read in the render that brings them, for the same reason as the tags (see useReconciledTags).
  const permissions = passedPermissions ?? fetchedPermissions;
  const lastGlobalTagsRef = useRef<ITag[]>([]);
  const skipNextSyncRef = useRef(false);
  const [pendingRemoveTagId, setPendingRemoveTagId] = useState<string | null>(null);
  const [pendingRemoveTagText, setPendingRemoveTagText] = useState<string>('');
  const [showLastUsageDialog, setShowLastUsageDialog] = useState(false);

  // Use context if available, otherwise use local state
  const allTags = availableTags ?? tagContext?.tags ?? localAllTags;
  const refetchTags = tagContext?.refetchTags || (async () => {
    try {
      const fetchedTags = await getAllTags();
      if (isTagActionError(fetchedTags)) {
        handleError(fetchedTags);
        return;
      }
      setLocalAllTags(fetchedTags);
    } catch (error) {
      console.error('Error fetching tags:', error);
    }
  });

  // Sync with global TagContext for tag updates from other components of the SAME TYPE
  useEffect(() => {
    if (tagContext?.tags && tags.length > 0) {
      // Create a map of all global tags by their original text (before any local changes)
      const globalTagsByText = new Map<string, ITag>();
      tagContext.tags
        .filter(globalT => globalT.tagged_type === entityType)
        .forEach(globalT => {
          const key = `${globalT.tag_text}_${globalT.tagged_type}`;
          if (!globalTagsByText.has(key)) {
            globalTagsByText.set(key, globalT);
          }
        });

      const syncWithGlobal = (localTag: ITag): ITag => {
        // First try to find by exact tag_id match (for the tag that was just edited)
        const exactMatch = tagContext.tags.find(globalT => globalT.tag_id === localTag.tag_id);
        if (exactMatch) {
          return {
            ...localTag,
            tag_text: exactMatch.tag_text,
            background_color: exactMatch.background_color,
            text_color: exactMatch.text_color
          };
        }

        // For other tags, try to find a canonical version with same current text
        const key = `${localTag.tag_text}_${localTag.tagged_type}`;
        const canonicalTag = globalTagsByText.get(key);
        if (canonicalTag) {
          return {
            ...localTag,
            tag_text: canonicalTag.tag_text,
            background_color: canonicalTag.background_color,
            text_color: canonicalTag.text_color
          };
        }

        return localTag;
      };
      const updatedTags = tags.map(syncWithGlobal);

      // Only update if there are actual changes
      const hasChanges = updatedTags.some((tag, index) => {
        const original = tags[index];
        return tag.tag_text !== original.tag_text ||
               tag.background_color !== original.background_color ||
               tag.text_color !== original.text_color;
      });

      if (hasChanges) {
        // Apply to the reconciled base (not the displayed list) so a later
        // initialTags refresh or settling op does not undo the sync.
        onTagsChange?.(commitBase(getBase().map(syncWithGlobal)));
      }
    }
  }, [tagContext?.tags, entityType]); // Include entityType to ensure we only sync same-type tags

  // Removed problematic global tag syncing that was causing infinite loops
  // Individual TagManager instances will handle their own optimistic updates

  // Re-enable proper permissions checking
  useEffect(() => {
    if (passedPermissions) return;

    // Fetch permissions from TagContext if not passed as props
    const fetchPermissions = async () => {
      if (tagContext?.getPermissions) {
        try {
          const perms = await tagContext.getPermissions(entityType);
          console.log('Fetched permissions for', entityType, ':', perms);
          setPermissions(perms);
        } catch (error) {
          console.error('Failed to get tag permissions:', error);
          // Fallback to restrictive permissions on error
          setPermissions({
            canAddExisting: false,
            canCreateNew: false,
            canEditColors: false,
            canEditText: false,
            canDelete: false,
            canDeleteAll: false
          });
        }
      }
    };

    fetchPermissions();
  }, [passedPermissions, entityType]); // Remove tagContext?.getPermissions from dependencies


  // One server signal drives every existing-only behaviour; an MSP user without tag:create is not governed.
  const existingOnly = permissions.resolverGoverned === true;

  const loadSeatChoices = async () => {
    try {
      const choices = await findAllTagsByType(entityType);
      if (isTagActionError(choices)) {
        handleError(choices);
        return;
      }
      setSeatChoices(choices);
    } catch (error) {
      console.error('Failed to load tag choices:', error);
    }
  };

  useEffect(() => {
    if (!existingOnly) return;
    // A seat's picker gating needs its choices up front (as on main). With a screen-scoped catalog that is one
    // request per screen: load() is a no-op once the catalog is loading or loaded. Same action as loadSeatChoices.
    if (sharedChoices) sharedChoices.load();
    else void loadSeatChoices();
  }, [existingOnly, entityType, !!sharedChoices, sharedChoices?.load]);

  const handleAddTag = async (tagText: string) => {
    // Check if tag already exists on this entity
    const isDuplicate = tags.some(tag =>
      tag.tag_text.toLowerCase() === tagText.toLowerCase()
    );

    if (isDuplicate) {
      toast.error(t('tags.messages.error.duplicate', { tag: tagText }));
      return;
    }

    if (!entityId) {
      console.error('Entity ID is missing, cannot add tag');
      toast.error(t('tags.messages.error.missingEntityId'));
      return;
    }

    const provisionalTag: ITag = {
      tag_id: newProvisionalTagId(),
      tag_text: tagText,
      tagged_id: entityId,
      tagged_type: entityType,
    };

    try {
      const updatedTags = await runPendingOp({ kind: 'add', tag: provisionalTag }, async () => {
        const newTag = await createTag({
          tag_text: tagText,
          tagged_id: entityId,
          tagged_type: entityType,
        });
        if (isTagActionError(newTag)) {
          handleError(newTag);
          return null;
        }
        return { kind: 'add', tag: newTag };
      });
      if (!updatedTags) return;
      invalidateTagList(entityType);

      onTagsChange?.(updatedTags);

      // Skip TagContext updates to prevent circular updates
      // Global syncing is handled by the parent component through onTagsChange
      sharedChoices?.invalidate();
      toast.success(t('tags.messages.success.added', { tag: tagText }));
    } catch (error) {
      console.error('Failed to add tag:', error);
      handleError(error);
    }
  };

  /** Hide the tag until deleteTag settles; restore it if the delete fails. */
  const removeTagOptimistically = async (tagId: string, deleteDefinition?: boolean) => {
    const op: PendingTagOp = { kind: 'remove', tagId };
    const updatedTags = await runPendingOp(op, async () => {
      const result = deleteDefinition === undefined
        ? await deleteTag(tagId)
        : await deleteTag(tagId, deleteDefinition);
      if (isTagActionError(result)) {
        handleError(result);
        return null;
      }
      return op;
    });
    if (updatedTags) {
      invalidateTagList(entityType);
      onTagsChange?.(updatedTags);
      // A seat that removed a definition's last use must still be offered it.
      if (sharedChoices) {
        sharedChoices.invalidate();
        // invalidate() refetches only a catalog that had been requested; a seat must always have it reloaded.
        if (existingOnly) sharedChoices.load();
      } else if (existingOnly) void loadSeatChoices();
    }
  };

  const handleRemoveTag = async (tagId: string) => {
    // A provisional chip has no server row yet; it settles on its own.
    if (isProvisionalTagId(tagId)) return;
    try {
      // Check if this is the last usage of the tag definition
      const usage = await getTagMappingUsageCount(tagId);
      if (isTagActionError(usage)) {
        handleError(usage);
        return;
      }
      // A caller who may not delete definitions is never asked to: the tag leaves the record and stays defined.
      if (usage.usageCount === 1 && !existingOnly && permissions.canDeleteDefinition !== false) {
        // Show confirmation dialog for last usage
        setPendingRemoveTagId(tagId);
        setPendingRemoveTagText(usage.tagText);
        setShowLastUsageDialog(true);
        return;
      }

      await (usage.usageCount === 1 ? removeTagOptimistically(tagId, false) : removeTagOptimistically(tagId));
    } catch (error) {
      handleError(error);
    }
  };

  const handleConfirmRemoveAndDeleteDefinition = async () => {
    if (!pendingRemoveTagId) return;
    try {
      await removeTagOptimistically(pendingRemoveTagId, true);
    } catch (error) {
      handleError(error);
    } finally {
      setShowLastUsageDialog(false);
      setPendingRemoveTagId(null);
      setPendingRemoveTagText('');
    }
  };

  const handleRemoveAndKeepDefinition = async () => {
    if (!pendingRemoveTagId) return;
    try {
      await removeTagOptimistically(pendingRemoveTagId, false);
    } catch (error) {
      handleError(error);
    } finally {
      setShowLastUsageDialog(false);
      setPendingRemoveTagId(null);
      setPendingRemoveTagText('');
    }
  };

  const handleTagUpdate = async (tagId: string, updates: { text?: string; backgroundColor?: string | null; textColor?: string | null }) => {
    if (isProvisionalTagId(tagId)) return;
    const previousBase = getBase();
    let optimisticBase: ITag[] | null = null;

    try {
      // Store original text for syncing other tags with same text
      const originalTag = tags.find(t => t.tag_id === tagId);
      const originalText = originalTag?.tag_text;

      // For text updates, update ALL local tags with the same original text immediately
      const applyUpdate = (tag: ITag): ITag => {
        if (updates.text !== undefined && tag.tag_text === originalText && tag.tagged_type === entityType) {
          // Update all tags with the same original text
          return {
            ...tag,
            tag_text: updates.text,
            ...(updates.backgroundColor !== undefined && { background_color: updates.backgroundColor }),
            ...(updates.textColor !== undefined && { text_color: updates.textColor })
          };
        } else if (tag.tag_id === tagId) {
          // Update the specific tag for color-only changes
          return {
            ...tag,
            ...(updates.backgroundColor !== undefined && { background_color: updates.backgroundColor }),
            ...(updates.textColor !== undefined && { text_color: updates.textColor })
          };
        }
        return tag;
      };

      optimisticBase = previousBase.map(applyUpdate);
      onTagsChange?.(commitBase(optimisticBase));

      // Existing global editors still receive text and color updates across rows.
      if (sharedChoices && !tagContext.tagsLoaded) await tagContext.refetchTags();

      // Perform actual API updates through TagContext for global syncing
      // Only update TagContext if the API call is successful
      if (updates.text !== undefined && tagContext?.updateTagText) {
        await tagContext.updateTagText(tagId, updates.text);
      }

      if ((updates.backgroundColor !== undefined || updates.textColor !== undefined) && tagContext?.updateTagColor) {
        const tag = originalTag;
        if (tag) {
          await tagContext.updateTagColor(
            tagId,
            updates.backgroundColor !== undefined ? updates.backgroundColor : (tag.background_color ?? null),
            updates.textColor !== undefined ? updates.textColor : (tag.text_color ?? null)
          );
        }
      }
      sharedChoices?.invalidate();
    } catch (error) {
      console.error('TagManager update error:', error);
      handleError(error);
      // Revert optimistic update on error, unless an initialTags refresh has
      // since replaced the base: that refresh is authoritative.
      if (getBase() === optimisticBase) {
        onTagsChange?.(commitBase(previousBase));
      }
    }
  };

  // Existing-only callers (a seat technician) are shown what they can still pick: the definitions of this type they can
  // see that are not already applied. Applied tags stay visible and removable whatever is left to pick.
  const choices = (sharedChoices ? sharedChoices.tags ?? [] : existingOnly ? seatChoices ?? [] : allTags)
    .filter(t => t.tagged_type === entityType);
  const choicesLoaded = sharedChoices ? sharedChoices.tags !== null : existingOnly ? seatChoices !== null : (tagContext?.tagsLoaded ?? true);
  const appliedTexts = new Set(tags.map(tag => tag.tag_text.toLowerCase()));
  const hasAnyChoice = choices.length > 0 || tags.length > 0;
  const hasUnappliedChoice = choices.some(tag => !appliedTexts.has(tag.tag_text.toLowerCase()));
  const showEmptyChoices = existingOnly && choicesLoaded && !hasAnyChoice && Boolean(emptyChoicesMessage);
  // A seat's "+" waits for its choices: offering it before they load would show a picker that may have nothing to offer.
  const showPicker = !readOnly
    && (permissions.canAddExisting || permissions.canCreateNew)
    && !showEmptyChoices
    && (!existingOnly || (choicesLoaded && hasUnappliedChoice));

  const gapClass = size === 'sm' ? 'gap-0.5' : size === 'lg' ? 'gap-1.5' : 'gap-1';

  return (
    <>
      <div className={`flex flex-wrap items-center ${gapClass} overflow-visible ${className}`}>
        <div className={`flex flex-wrap ${gapClass}`}>
          <TagList
            tags={tags}
            readOnly={readOnly}
            onRemoveTag={permissions.canDelete ? handleRemoveTag : undefined}
            allowColorEdit={allowColorEdit && permissions.canEditColors}
            allowTextEdit={allowTextEdit && permissions.canEditText}
            allowDeleteAll={permissions.canDeleteAll}
            onTagUpdate={handleTagUpdate}
            size={size}
          />
        </div>
        {!readOnly && (permissions.canAddExisting || permissions.canCreateNew) && showEmptyChoices && (
          <span id={`${id}-no-choices`} className="text-sm text-[rgb(var(--color-text-500))]">{emptyChoicesMessage}</span>
        )}
        {showPicker && (
          <div className="flex-shrink-0 overflow-visible">
            {useInlineInput ? (
              <TagInputInline
                id={`${id}-input`}
                existingTags={choices}
                currentTags={tags}
                onAddTag={handleAddTag}
                onOpen={sharedChoices?.load}
                size={size}
                allowCreate={permissions.canCreateNew}
              />
            ) : (
              <TagInput
                id={`${id}-input`}
                existingTags={choices}
                currentTags={tags}
                onAddTag={handleAddTag}
                onOpen={sharedChoices?.load}
                size={size}
                allowCreate={permissions.canCreateNew}
              />
            )}
          </div>
        )}
      </div>
      <ConfirmationDialog
        id="tag-last-usage-dialog"
        isOpen={showLastUsageDialog}
        onClose={() => {
          setShowLastUsageDialog(false);
          setPendingRemoveTagId(null);
          setPendingRemoveTagText('');
        }}
        onConfirm={handleConfirmRemoveAndDeleteDefinition}
        onCancel={handleRemoveAndKeepDefinition}
        title={t('tags.dialogs.lastUsage.title')}
        message={t('tags.dialogs.lastUsage.message', { tag: pendingRemoveTagText })}
        confirmLabel={t('tags.dialogs.lastUsage.confirm')}
        thirdButtonLabel={t('tags.dialogs.lastUsage.keep')}
        cancelLabel={t('actions.cancel')}
      />
    </>
  );
};
