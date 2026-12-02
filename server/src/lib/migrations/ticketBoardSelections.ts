import type { TicketMigrationConfiguration } from './types';

export interface TicketBoardChoices {
  statuses: Array<{ id: string; name: string }>;
  priorities: Array<{ id: string; name: string }>;
  categories: Array<{ id: string; name: string; parentId: string | null }>;
}

export function ticketBoardSelectionErrors(config: TicketMigrationConfiguration, choices: TicketBoardChoices): string[] {
  const errors: string[] = [];
  for (const [kind, values, valid] of [
    ['status', [config.defaultStatusId, ...Object.values(config.statusMapping ?? {})], choices.statuses],
    ['priority', [config.defaultPriorityId, ...Object.values(config.priorityMapping ?? {})], choices.priorities],
  ] as const) {
    if (values.some((id) => id && !valid.some((row) => row.id === id))) errors.push(`The selected ${kind} is not valid for the destination board. Select it again.`);
  }
  const pairs = [{ categoryId: config.defaultCategoryId, subcategoryId: config.defaultSubcategoryId }, ...Object.values(config.categoryMapping ?? {})];
  for (const pair of pairs) {
    if (pair.categoryId && !choices.categories.some((row) => row.id === pair.categoryId && !row.parentId)) errors.push('The selected category is not valid for the destination board. Select it again.');
    if (pair.subcategoryId && !choices.categories.some((row) => row.id === pair.subcategoryId && row.parentId === pair.categoryId)) errors.push('The selected subcategory must belong to the selected category on the destination board.');
  }
  return [...new Set(errors)];
}

/** Drop stale saved selections before they can be rendered or submitted. */
export function pruneTicketBoardSelections(config: TicketMigrationConfiguration, choices: TicketBoardChoices): TicketMigrationConfiguration {
  const status = (id?: string | null) => choices.statuses.some((row) => row.id === id) ? id : null;
  const priority = (id?: string | null) => choices.priorities.some((row) => row.id === id) ? id : null;
  const pair = (categoryId?: string | null, subcategoryId?: string | null) => {
    const category = choices.categories.find((row) => row.id === categoryId && !row.parentId);
    return { categoryId: category?.id ?? null, subcategoryId: category && choices.categories.some((row) => row.id === subcategoryId && row.parentId === category.id) ? subcategoryId : null };
  };
  const defaults = pair(config.defaultCategoryId, config.defaultSubcategoryId);
  return {
    ...config,
    defaultStatusId: status(config.defaultStatusId), defaultPriorityId: priority(config.defaultPriorityId),
    defaultCategoryId: defaults.categoryId, defaultSubcategoryId: defaults.subcategoryId,
    statusMapping: Object.fromEntries(Object.entries(config.statusMapping ?? {}).filter(([, id]) => status(id))),
    priorityMapping: Object.fromEntries(Object.entries(config.priorityMapping ?? {}).filter(([, id]) => priority(id))),
    categoryMapping: Object.fromEntries(Object.entries(config.categoryMapping ?? {}).map(([name, value]) => [name, pair(value.categoryId, value.subcategoryId)])),
  };
}
