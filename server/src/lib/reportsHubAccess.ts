import { cache } from 'react';
import { getCurrentUser } from '@alga-psa/auth';
import { createTenantKnex } from '@alga-psa/db';
import {
  accessibleReports,
  findReport,
  REPORT_CATALOG,
  reportRefusalFor,
  type ReportCatalogEntry,
  type ReportId,
} from '@alga-psa/reporting/catalog';
import { resolveReportAccessSubject } from '@alga-psa/reporting/catalog/resolveReportSubject';
import { getCurrentTenantProduct } from '@/lib/productAccess';

/**
 * What the reports hub may show this viewer, resolved once per request.
 *
 * Both `/msp/reports` and `/msp/reports/<id>` go through here, so the list the side pane renders, the
 * target the bare path redirects to, and the id the detail route agrees to mount are all the same set.
 * No entry the viewer cannot open is ever handed to the browser.
 *
 * `cache`d per request (the convention `getCurrentProductPrincipal` uses) because the detail route asks
 * twice — once for the tab title, once for the page — and the answer costs a product probe, a tier
 * lookup, a permission check per catalogued permission and a client-scope probe.
 */
const loadSubject = cache(async function loadSubject() {
  const user = await getCurrentUser();
  if (!user?.tenant) return null;

  const [product, { knex }] = await Promise.all([getCurrentTenantProduct(), createTenantKnex()]);
  return resolveReportAccessSubject(user, user.tenant, knex, product);
});

export async function loadAccessibleReports(): Promise<ReportCatalogEntry[]> {
  const subject = await loadSubject();
  if (!subject) return [];
  return accessibleReports(REPORT_CATALOG, subject);
}

/**
 * Whether the viewer may open a report on the standalone page that owns it, outside the hub.
 *
 * The same catalog entry decides it — internal-only, product, the entry's permissions, and the refusal
 * for a report that cannot be limited to a set of clients — with one declared exception: the plan floor.
 * These pages predate the hub, their nav items are not tier-gated, and nothing else in the app gates
 * inventory on the plan, so applying the hub's new tier gate here would take away a page that worked
 * yesterday. The hub's own URL for the report still answers the tier.
 */
export async function canOpenReportOutsideHub(reportId: ReportId): Promise<boolean> {
  const entry = findReport(reportId);
  const subject = await loadSubject();
  if (!subject || !entry) return false;
  const refusal = reportRefusalFor(entry, subject);
  return refusal === null || refusal === 'tier';
}
