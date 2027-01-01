/**
 * Mutation actions may inherit a more general policy when no exact action rule
 * exists. Exact rules always take precedence over these aliases.
 */
const ACTION_ALIASES: Record<string, readonly string[]> = {
  delete: ['update'],
  create_task: ['update'],
};

export function matchRulesForAction<T extends { resource: string; action: string }>(
  rules: T[],
  resource: string,
  action: string,
): T[] {
  const exact = rules.filter((rule) => rule.resource === resource && rule.action === action);
  if (exact.length > 0) return exact;

  const aliases = ACTION_ALIASES[action] ?? [];
  return rules.filter((rule) => rule.resource === resource && aliases.includes(rule.action));
}

/**
 * Actions that are only permitted on a record the subject may also perform
 * another action on. Changing or removing a record presupposes being able to
 * see it. Creating a task likewise presupposes access to its existing parent
 * project. The kernel checks the prerequisite's record rules before the
 * requested action, without checking prerequisite RBAC.
 */
const ACTION_PREREQUISITES: Record<string, readonly string[]> = {
  update: ['read'],
  delete: ['read'],
  create_task: ['read'],
};

export function prerequisiteActionsFor(action: string): readonly string[] {
  return ACTION_PREREQUISITES[action] ?? [];
}
