import type { ITag, TaggedEntityType } from '@alga-psa/types';

export async function loadListTagPermissions(entityType: TaggedEntityType) {
  try {
    const { checkTagPermissions } = await import('@alga-psa/tags/actions');
    return await checkTagPermissions(entityType);
  } catch (error) {
    console.error('Error loading list tag permissions:', error);
    return undefined;
  }
}

export async function loadListTagMappings(ids: string[], entityType: TaggedEntityType): Promise<ITag[]> {
  if (ids.length === 0) return [];
  try {
    const { findTagsByEntityIds, isTagActionError } = await import('@alga-psa/tags/actions');
    const result = await findTagsByEntityIds(ids, entityType);
    return isTagActionError(result) ? [] : result;
  } catch (error) {
    console.error('Error loading initial list tag mappings:', error);
    return [];
  }
}
