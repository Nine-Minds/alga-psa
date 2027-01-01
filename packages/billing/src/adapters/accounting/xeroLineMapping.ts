/** Catalog mapping rules shared by Xero invoice export and adjustment credit notes. */
/* eslint-disable custom-rules/no-feature-to-feature-imports -- Accounting export adapter - intentionally bridges billing and Xero integration APIs */
import type { XeroTrackingCategoryOption } from '@alga-psa/integrations/lib/xero/xeroClientService';
import {
  readXeroServiceTargetKind,
  type XeroServiceTargetKind
} from '@alga-psa/integrations/lib/xero/xeroServiceMappingTarget';
import { AppError } from '@alga-psa/core';

export function safeString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim().length > 0) {
    return value;
  }
  return undefined;
}

export function resolveXeroServiceTarget(
  serviceId: string | null | undefined,
  serviceMapping: { external_entity_id: string; metadata?: Record<string, any> | null },
  lineResolution: Record<string, any>
): { targetKind: XeroServiceTargetKind; itemCode?: string; accountCode?: string } {
  const serviceMetadata = serviceMapping.metadata ?? {};
  // The mapping's target kind is explicit metadata, never inferred from
  // the shape of the stored code: an Item Code and an Account Code can
  // hold identical strings, and guessing would silently change the
  // accounting classification. Legacy mappings without a kind are item
  // mappings — that is the only semantics they ever had.
  const targetKind: XeroServiceTargetKind | null = readXeroServiceTargetKind(
    serviceMapping.metadata ?? null
  );
  if (targetKind === null) {
    throw new AppError(
      'XERO_SERVICE_MAPPING_KIND_INVALID',
      `Service ${serviceId} has a Xero mapping with an unrecognised target kind; ` +
        're-save the mapping as a Xero item or a Xero revenue account.'
    );
  }

  if (targetKind === 'account') {
    // Account-code-only line: AccountCode is sent and ItemCode is
    // omitted ENTIRELY — an empty ItemCode or a display name would be
    // rejected by Xero (support case alga0002321).
    const accountCode =
      safeString(lineResolution.accountCode) ??
      safeString(serviceMapping.external_entity_id);
    if (!accountCode) {
      throw new AppError(
        'XERO_ACCOUNT_CODE_MISSING',
        `Service ${serviceId} is mapped to a Xero revenue account but no account code is stored.`
      );
    }
    return { targetKind, accountCode };
  }

  return {
    targetKind,
    itemCode:
      safeString(lineResolution.itemCode) ??
      safeString(serviceMetadata.itemCode) ??
      safeString(serviceMapping.external_entity_id),
    accountCode: safeString(lineResolution.accountCode) ?? safeString(serviceMetadata.accountCode)
  };
}

export function normalizeTrackingOptions(input: unknown): XeroTrackingCategoryOption[] | undefined {
  if (!input) return undefined;
  if (Array.isArray(input)) {
    return input
      .map((entry) => {
        if (entry && typeof entry === 'object') {
          const name = (entry as Record<string, any>).name ?? (entry as Record<string, any>).category;
          const option = (entry as Record<string, any>).option ?? (entry as Record<string, any>).value;
          if (typeof name === 'string' && typeof option === 'string') {
            return { name, option };
          }
        }
        return undefined;
      })
      .filter((item): item is XeroTrackingCategoryOption => Boolean(item));
  }
  if (typeof input === 'object') {
    return Object.entries(input as Record<string, any>)
      .filter(([key, value]) => typeof key === 'string' && typeof value === 'string')
      .map(([name, option]) => ({ name, option: option as string }));
  }
  return undefined;
}

export function mergeTrackingOptions(
  ...sources: Array<XeroTrackingCategoryOption[] | undefined>
): XeroTrackingCategoryOption[] | undefined {
  const merged = new Map<string, XeroTrackingCategoryOption>();
  for (const source of sources) {
    if (!source) continue;
    for (const entry of source) {
      merged.set(entry.name, entry);
    }
  }
  return merged.size > 0 ? Array.from(merged.values()) : undefined;
}
