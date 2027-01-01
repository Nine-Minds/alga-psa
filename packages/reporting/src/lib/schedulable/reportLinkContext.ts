import { findSchedulableReport } from './catalog';

/** Only descriptor-declared parameters may cross the URL boundary. Actions still enforce access. */
export interface ReportLinkContext {
  clientId?: string;
  filters?: Record<string, unknown>;
}

export function parseReportLinkContext(reportId: string, raw?: string): ReportLinkContext | undefined {
  if (!raw) return undefined;
  const descriptor = findSchedulableReport(reportId);
  if (!descriptor) return undefined;
  try {
    const context = JSON.parse(raw);
    const result = descriptor.parameterSchema.safeParse({
      ...(descriptor.rangeTokens.length ? { rangeToken: descriptor.rangeTokens[0] } : {}),
      ...context,
    });
    if (!result.success) return undefined;
    const validated = result.data as ReportLinkContext;
    return { ...(validated.clientId ? { clientId: validated.clientId } : {}), filters: validated.filters };
  } catch {
    return undefined;
  }
}

export function serializeReportLinkContext(context?: ReportLinkContext): string | undefined {
  if (!context?.clientId && !Object.keys(context?.filters ?? {}).length) return undefined;
  return JSON.stringify({ ...(context?.clientId ? { clientId: context.clientId } : {}), filters: context?.filters ?? {} });
}
