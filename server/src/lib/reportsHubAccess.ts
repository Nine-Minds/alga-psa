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
 * The same catalog entry decides it, with no exception: internal-only, product, the plan floor, the
 * entry's permissions, and the refusal for a report that cannot be limited to a set of clients. An
 * exception here could only be a contradiction, because the page mounts a component whose data action
 * asserts the whole entry — exempt a rule and the page loads, asks, and is refused with nothing to show.
 *
 * Which is why the three inventory entries carry no plan floor at all (see INVENTORY_HAS_NO_PLAN_FLOOR):
 * these pages predate the hub and inventory has never been plan-gated, so the floor is dropped in the one
 * place that decides it rather than skipped in one of the three places that enforce it.
 */
export async function canOpenReportOutsideHub(reportId: ReportId): Promise<boolean> {
  const entry = findReport(reportId);
  const subject = await loadSubject();
  if (!subject || !entry) return false;
  return reportRefusalFor(entry, subject) === null;
}
