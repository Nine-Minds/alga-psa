import { cache } from 'react';
import { getCurrentUser } from '@alga-psa/auth';
import { createTenantKnex } from '@alga-psa/db';
import {
  accessibleReports,
  REPORT_CATALOG,
  type ReportCatalogEntry,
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
export const loadAccessibleReports = cache(async function loadAccessibleReports(): Promise<ReportCatalogEntry[]> {
  const user = await getCurrentUser();
  if (!user?.tenant) return [];

  const [product, { knex }] = await Promise.all([getCurrentTenantProduct(), createTenantKnex()]);
  const subject = await resolveReportAccessSubject(user, user.tenant, knex, product);
  return accessibleReports(REPORT_CATALOG, subject);
});
