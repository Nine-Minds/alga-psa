import { tierAtLeast, type ProductCode, type TenantTier } from '@alga-psa/types';
import {
  isUnrestrictedOnly,
  REPORT_CATALOG,
  reportScopeResources,
  type ReportCatalogEntry,
  type ReportPermission,
  type ReportScopeResource,
} from './reportCatalog';

/**
 * Deciding who may see a report, from the catalog alone.
 *
 * Pure and client-safe on purpose: the hub list, the search corpus and the server's route guard all run this
 * same filter, so a report can never be listed by one and refused by the other. The server-side assertion
 * that actually enforces it lives in `assertReportAccess.ts`, which resolves the same inputs from the request.
 */

/** `resource:action`, the shape permissions are compared in. */
export function permissionKey(permission: ReportPermission): string {
  return `${permission.resource}:${permission.action}`;
}

export interface ReportAccessSubject {
  /** Only internal (MSP) users get reports at all; the client portal has its own screens. */
  userType: string | null | undefined;
  product: ProductCode;
  tier: TenantTier;
  /** The `resource:action` keys the subject holds, out of the ones the catalog asks for. */
  grantedPermissions: ReadonlySet<string>;
  /** The resources whose bundle rules limit which clients this subject may see. */
  narrowedResources: ReadonlySet<ReportScopeResource>;
}

/** Every distinct permission any catalog entry asks for — what a caller must resolve to build a subject. */
export function catalogPermissions(
  defs: readonly ReportCatalogEntry[] = REPORT_CATALOG,
): ReportPermission[] {
  const seen = new Map<string, ReportPermission>();
  for (const entry of defs) {
    for (const permission of entry.requiredPermissions) {
      seen.set(permissionKey(permission), permission);
    }
  }
  return [...seen.values()];
}

/** Why a subject may not open a report; `null` when they may. */
export type ReportRefusal = 'not_internal' | 'product' | 'tier' | 'permission' | 'client_scope';

export function reportRefusalFor(
  entry: ReportCatalogEntry,
  subject: ReportAccessSubject,
): ReportRefusal | null {
  // Portal users are refused outright, whatever permissions their role happens to carry.
  if (subject.userType !== 'internal') return 'not_internal';
  if (!entry.products.includes(subject.product)) return 'product';
  if (!tierAtLeast(subject.tier, entry.minimumTier)) return 'tier';
  for (const permission of entry.requiredPermissions) {
    if (!subject.grantedPermissions.has(permissionKey(permission))) return 'permission';
  }
  // A report that cannot be limited to a set of clients is not offered to a subject who is limited to some.
  if (
    isUnrestrictedOnly(entry) &&
    reportScopeResources(entry).some((resource) => subject.narrowedResources.has(resource))
  ) {
    return 'client_scope';
  }
  return null;
}

export function canAccessReport(entry: ReportCatalogEntry, subject: ReportAccessSubject): boolean {
  return reportRefusalFor(entry, subject) === null;
}

/**
 * The reports this subject may open, in catalog order.
 *
 * This is the only list the hub renders, the only corpus its search indexes, and the only set
 * `/msp/reports` will redirect into — so a report the viewer cannot open is never named anywhere.
 */
export function accessibleReports(
  defs: readonly ReportCatalogEntry[],
  subject: ReportAccessSubject,
): ReportCatalogEntry[] {
  return defs.filter((entry) => canAccessReport(entry, subject));
}
