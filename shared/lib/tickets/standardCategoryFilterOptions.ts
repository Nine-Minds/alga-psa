/**
 * R9. One entry per standard category in a category list that spans boards.
 *
 * Every ITIL board owns its own copy of each standard category (D9), so a filter that lists every
 * category of the tenant would show "Hardware" once per ITIL board. This keeps one representative
 * row per standard category and leaves the tenant's own categories exactly as they were.
 *
 * The representative is chosen by `(board_id, category_id)`, so it is stable between calls and —
 * because every ITIL board holds the whole set — all the representatives come from the same board,
 * which keeps the parent/child shape of the list intact. A kept row's `parent_category` is
 * re-pointed at its parent's representative anyway, so a partial set cannot orphan a child.
 *
 * Choosing the representative is enough for the filter to work across boards: the predicate engine
 * matches a standard category on every board in scope (`shared/lib/ticketQuery/ticketQuerySchema.ts`).
 */

export interface StandardCategoryFilterRow {
  category_id: string;
  board_id?: string | null;
  parent_category?: string | null;
  standard_category_id?: string | null;
  /** Tenant-scoped migration identities supplied by the option loader. */
  retained_filter_ids?: string[];
}

export function dedupeStandardCategoriesForFilter<T extends StandardCategoryFilterRow>(
  categories: readonly T[]
): T[] {
  return standardCategoryFilterOptions(categories).categories;
}

/**
 * The de-duplicated list plus the aliases it created: every id the list no longer carries, mapped
 * to the representative that stands for the same standard category. A saved view, a tab filter or
 * a shared link holding one of those ids is translated through this map instead of being dropped
 * as unknown (R9).
 */
export function standardCategoryFilterOptions<T extends StandardCategoryFilterRow>(
  categories: readonly T[]
): { categories: T[]; aliases: Record<string, string>; retainedAliases: Record<string, string> } {
  const standardIdByCategoryId = new Map<string, string>();
  for (const category of categories) {
    if (category.standard_category_id) {
      standardIdByCategoryId.set(category.category_id, category.standard_category_id);
    }
  }
  if (standardIdByCategoryId.size === 0) return { categories: [...categories], aliases: {}, retainedAliases: {} };

  const representativeByStandardId = new Map<string, T>();
  for (const category of categories) {
    const standardId = category.standard_category_id;
    if (!standardId) continue;
    const current = representativeByStandardId.get(standardId);
    if (!current || rank(category) < rank(current)) {
      representativeByStandardId.set(standardId, category);
    }
  }

  const kept: T[] = [];
  const aliases: Record<string, string> = {};
  const retainedAliases: Record<string, string> = {};
  for (const category of categories) {
    const standardId = category.standard_category_id;
    if (standardId) {
      for (const id of category.retained_filter_ids ?? []) {
        if (!standardIdByCategoryId.has(id)) {
          retainedAliases[id] = representativeByStandardId.get(standardId)!.category_id;
        }
      }
    }
    if (standardId && representativeByStandardId.get(standardId)?.category_id !== category.category_id) {
      aliases[category.category_id] = representativeByStandardId.get(standardId)!.category_id;
      continue;
    }
    const parentStandardId = category.parent_category
      ? standardIdByCategoryId.get(category.parent_category)
      : undefined;
    const parentRepresentative = parentStandardId
      ? representativeByStandardId.get(parentStandardId)
      : undefined;
    kept.push(
      parentRepresentative && parentRepresentative.category_id !== category.parent_category
        ? { ...category, parent_category: parentRepresentative.category_id }
        : category
    );
  }
  return { categories: kept, aliases, retainedAliases };
}

/** Mirror the SQL predicate: a retained selection expands, a retained ticket stays exact. */
export function matchesStandardCategoryFilter(
  categoryId: string | null | undefined,
  selectedIds: readonly string[],
  aliases: Record<string, string>,
  retainedAliases: Record<string, string>
): boolean {
  if (!categoryId) return false;
  const canonicalId = aliases[categoryId] ?? categoryId;
  return selectedIds.some(id => id === categoryId ||
    canonicalId === (aliases[id] ?? retainedAliases[id] ?? id));
}

function rank(category: StandardCategoryFilterRow): string {
  return `${category.board_id ?? ''}\0${category.category_id}`;
}
