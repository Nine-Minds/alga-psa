/**
 * Budget, billing and rate columns across the project family (projects: budgeted_hours, billing_profile_id,
 * service_id; phases and tasks: service_id). When a reader's redactions hide one, the record omits the key, as REST
 * does, rather than carrying a masked null: a closed commercial column must not even show that it exists.
 */
export const PROJECT_COMMERCIAL_COLUMNS: ReadonlySet<string> = new Set(['budgeted_hours', 'billing_profile_id', 'service_id']);

export function omitHiddenCommercialColumns<T extends object>(record: T, hidden: ReadonlySet<string>): T {
  const keys = [...PROJECT_COMMERCIAL_COLUMNS].filter((key) => hidden.has(key) && key in record);
  if (keys.length === 0) return record;
  const projected: Record<string, unknown> = { ...(record as Record<string, unknown>) };
  for (const key of keys) delete projected[key];
  return projected as T;
}
