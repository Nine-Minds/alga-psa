'use client';

import React, { createContext, useContext, useState, useEffect, ReactNode, useCallback, useRef, useMemo } from 'react';
import type { ITag, TaggedEntityType } from '@alga-psa/types';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getAllTags, updateTagColor, updateTagText, deleteAllTagsByText, checkTagPermissions, isTagActionError } from '../actions';
import { invalidateReferenceList, ALL_TAG_LIST_KEYS, tagReferenceListKey } from '@alga-psa/ui/lib/referenceData';

interface TagPermissions {
  canAddExisting: boolean;
  canCreateNew: boolean;
  canEditColors: boolean;
  canEditText: boolean;
  canDelete: boolean;
  canDeleteAll: boolean;
  canDeleteDefinition?: boolean;
  /** True only for a caller a resolver governs (a seat technician): it applies existing tags and creates none. */
  resolverGoverned?: boolean;
}

interface TagContextType {
  tags: ITag[];
  tagsLoaded: boolean;
  isLoading: boolean;
  updateTagColor: (tagId: string, backgroundColor: string | null, textColor: string | null) => Promise<void>;
  updateTagText: (tagId: string, newTagText: string) => Promise<void>;
  deleteAllTagsByText: (tagText: string, taggedType: TaggedEntityType) => Promise<void>;
  addTag: (tag: ITag) => void;
  removeTag: (tagId: string) => void;
  refetchTags: () => Promise<void>;
  getPermissions: (entityType: TaggedEntityType) => Promise<TagPermissions>;
  permissions: Record<TaggedEntityType, TagPermissions>;
}

const TagContext = createContext<TagContextType | undefined>(undefined);

export type { TagPermissions };

/**
 * Tag data a page already has from its own server load, left here for the
 * provider to use instead of a mount round trip (see `useSeedTags`).
 *
 * Module-level rather than a provider prop because the provider is mounted once,
 * in the MSP layout, above every page that could offer a seed — and because the
 * first consumer is usually a *child* of the seeding page, whose effects run
 * before the page's own. The offer is therefore made during render and read
 * lazily, whenever something first asks for tags or permissions.
 */
interface TagSeed {
  tags?: ITag[];
  permissions?: Partial<Record<TaggedEntityType, TagPermissions>>;
}

let tagSeed: TagSeed | null = null;

/** Offer (or, with null, withdraw) server-loaded tag data. */
export function seedTagContext(seed: TagSeed | null): void {
  tagSeed = seed;
}

/** The offered tag list, once: a later refetch must reach the server. */
function takeSeededTags(): ITag[] | null {
  const seeded = tagSeed?.tags;
  if (!seeded) return null;
  tagSeed = { ...tagSeed, tags: undefined };
  return seeded;
}

function seededPermissions(entityType: TaggedEntityType): TagPermissions | null {
  return tagSeed?.permissions?.[entityType] ?? null;
}

export const TagProvider = ({ children }: { children: ReactNode }) => {
  const [tags, setTags] = useState<ITag[]>([]);
  const [permissions, setPermissions] = useState<Record<TaggedEntityType, TagPermissions>>({} as Record<TaggedEntityType, TagPermissions>);
  const [tagsLoaded, setTagsLoaded] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const lastFetchRef = useRef<number>(0);
  const pendingPermissions = useRef<Record<string, Promise<TagPermissions> | null>>({});
  const permissionsRef = useRef<Record<TaggedEntityType, TagPermissions>>({} as Record<TaggedEntityType, TagPermissions>);
  const FETCH_DEBOUNCE_MS = 1000; // Prevent fetching more than once per second

  // Keep permissionsRef in sync with permissions state
  useEffect(() => {
    permissionsRef.current = permissions;
  }, [permissions]);

  // Create a stable refetch function that doesn't create circular dependencies
  const refetchTagsStable = useCallback(async () => {
    const now = Date.now();
    if (now - lastFetchRef.current < FETCH_DEBOUNCE_MS) {
      return;
    }
    lastFetchRef.current = now;

    // The page that is opening already loaded the tags on the server; use them
    // once instead of asking for them again. Every later refetch (after a tag
    // edit, say) goes to the server as before.
    const seeded = takeSeededTags();
    if (seeded) {
      setTags(seeded);
      setTagsLoaded(true);
      return;
    }

    setIsLoading(true);
    try {
      const allTags = await getAllTags();
      if (isTagActionError(allTags)) {
        console.error('Failed to refetch tags:', allTags);
        return;
      }
      setTags(allTags);
      setTagsLoaded(true);
    } catch (error) {
      // Callers fire-and-forget from effects; an escaping rejection surfaces
      // as an unhandled rejection instead of a recoverable miss.
      console.error('Failed to refetch tags:', error);
    } finally {
      setIsLoading(false);
    }
  }, []);

  // Don't fetch tags on mount - wait for components to request them
  // This prevents unnecessary tag loading on pages that don't need tags

  const handleUpdateTagColor = useCallback(async (tagId: string, backgroundColor: string | null, textColor: string | null) => {
    setTags(currentTags => {
      const tagToUpdate = currentTags.find(t => t.tag_id === tagId);
      if (!tagToUpdate) return currentTags;

      const { tag_text, tagged_type } = tagToUpdate;
      return currentTags.map(tag => {
        // Update tags with the same text AND same type
        if (tag.tag_text === tag_text && tag.tagged_type === tagged_type) {
          return { ...tag, background_color: backgroundColor, text_color: textColor };
        }
        return tag;
      });
    });

    try {
      const result = await updateTagColor(tagId, backgroundColor, textColor);
      if (isTagActionError(result)) {
        throw result;
      }
      invalidateReferenceList([...ALL_TAG_LIST_KEYS]);
      // Skip automatic refetch - let individual components handle their own updates
    } catch (error) {
      console.error("Failed to update tag color:", error);
      // On error, revert the optimistic update
      refetchTagsStable();
      throw error;
    }
  }, [refetchTagsStable]);

  const handleUpdateTagText = useCallback(async (tagId: string, newTagText: string) => {
    setTags(currentTags => {
      const tagToUpdate = currentTags.find(t => t.tag_id === tagId);
      if (!tagToUpdate) return currentTags;

      const oldTagText = tagToUpdate.tag_text;
      return currentTags.map(tag => {
        // Update tags with the same text AND same type
        if (tag.tag_text === oldTagText && tag.tagged_type === tagToUpdate.tagged_type) {
          return { ...tag, tag_text: newTagText };
        }
        return tag;
      });
    });

    try {
      const result = await updateTagText(tagId, newTagText);
      if (isTagActionError(result)) {
        throw result;
      }
      invalidateReferenceList([...ALL_TAG_LIST_KEYS]);
      // Skip automatic refetch - let individual components handle their own updates
    } catch (error) {
      console.error("Failed to update tag text:", error);
      // On error, revert the optimistic update
      refetchTagsStable();
      throw error;
    }
  }, [refetchTagsStable]);

  const handleDeleteAllTagsByText = useCallback(async (tagText: string, taggedType: TaggedEntityType) => {
    setTags(currentTags =>
      currentTags.filter(tag =>
        !(tag.tag_text === tagText && tag.tagged_type === taggedType)
      )
    );

    try {
      const result = await deleteAllTagsByText(tagText, taggedType);
      if (isTagActionError(result)) {
        throw result;
      }
      const listKey = tagReferenceListKey(taggedType);
      if (listKey) invalidateReferenceList(listKey);
      // Skip automatic refetch - let individual components handle their own updates
    } catch (error) {
      console.error("Failed to delete tags:", error);
      // On error, revert the optimistic update
      refetchTagsStable();
      throw error;
    }
  }, [refetchTagsStable]);

  // Use useRef to create a stable function that doesn't change on re-renders
  // Define the function implementation
  const getPermissionsImpl = async (entityType: TaggedEntityType): Promise<TagPermissions> => {
    // Return cached permissions if available using ref to avoid stale closures
    const currentPerms = permissionsRef.current[entityType];
    if (currentPerms) {
      return currentPerms;
    }

    // Check if there's already a pending request for this entityType
    if (pendingPermissions.current[entityType]) {
      return pendingPermissions.current[entityType]!;
    }

    // Checked on the server for the page that is opening. Written to the ref as
    // well as to state because the asking component's effect and this one are in
    // the same commit: the ref is what the next caller reads.
    const offered = seededPermissions(entityType);
    if (offered) {
      permissionsRef.current = { ...permissionsRef.current, [entityType]: offered };
      setPermissions(current => ({ ...current, [entityType]: offered }));
      return offered;
    }

    // Create a new promise and cache it
    const permissionPromise = checkTagPermissions(entityType)
      .then(perms => {
        setPermissions(current => ({ ...current, [entityType]: perms }));
        return perms;
      })
      .finally(() => {
        // Clear the pending promise
        pendingPermissions.current[entityType] = null;
      });

    // Store the promise so other concurrent calls can use it
    pendingPermissions.current[entityType] = permissionPromise;

    return permissionPromise;
  };

  // Initialize ref with the implementation - ref ensures stable identity across renders
  const getPermissionsRef = useRef(getPermissionsImpl);
  const getPermissions = getPermissionsRef.current;

  // Create stable function references to prevent context value from changing unnecessarily
  const addTag = useCallback((tag: ITag) => setTags(current => [...current, tag]), []);
  const removeTag = useCallback((tagId: string) => setTags(current => current.filter(t => t.tag_id !== tagId)), []);

  const contextValue = useMemo(() => ({
    tags,
    tagsLoaded,
    isLoading,
    updateTagColor: handleUpdateTagColor,
    updateTagText: handleUpdateTagText,
    deleteAllTagsByText: handleDeleteAllTagsByText,
    addTag,
    removeTag,
    refetchTags: refetchTagsStable,
    permissions,
    getPermissions
  }), [tags, tagsLoaded, isLoading, handleUpdateTagColor, handleUpdateTagText, handleDeleteAllTagsByText, addTag, removeTag, refetchTagsStable, permissions, getPermissions]);

  return (
    <TagContext value={contextValue}>
      {children}
    </TagContext>
  );
};

export const useTags = (autoLoad = true) => {
  const { t } = useTranslation('common');
  const context = useContext(TagContext);
  if (context === undefined) {
    throw new Error(t('tags.errors.providerRequired'));
  }

  // Lazy load tags on first access
  useEffect(() => {
    // Only fetch if not already loaded and not currently loading
    if (autoLoad && !context.tagsLoaded && !context.isLoading) {
      context.refetchTags();
    }
  }, [autoLoad, context]);

  return context;
};
