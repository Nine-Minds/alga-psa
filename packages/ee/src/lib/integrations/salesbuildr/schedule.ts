/**
 * CE stub for ee/server/src/lib/integrations/salesbuildr/schedule.ts, resolved
 * through the edition-swapped `@enterprise` alias. Community Edition has no
 * Salesbuildr integration, so there is never a schedule to converge.
 */
export async function reconcileSalesbuildrSchedules(
  _runner: unknown,
  _onlyTenant?: string,
): Promise<{ ensured: number; cancelled: number }> {
  return { ensured: 0, cancelled: 0 };
}
