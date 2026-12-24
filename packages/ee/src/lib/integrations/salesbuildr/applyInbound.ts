/**
 * CE stub for ee/server/src/lib/integrations/salesbuildr/applyInbound.ts, resolved through the
 * edition-swapped `@enterprise` alias. Community Edition reads nothing from Salesbuildr.
 */
export async function applySalesbuildrInbound(
  _data: { tenantId: string; integrationId: string },
  _options?: { budgetMs?: number },
): Promise<void> {}
