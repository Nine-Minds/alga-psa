import type { CoManagedReadContext } from './managementPolicy';
import { workspaceNames } from './managementPolicy';

/**
 * The one authorized-manifest projection for archive reads. A manifest is visible only when the
 * sponsor-side client it was captured for passes the same client/ticket/co_management read policy
 * as live management reads. Board and owner do not exist on a sealed archive, so they project NULL:
 * board-narrowed rules then fail closed. Hidden client or operation ids deny every row (as in
 * `authorizeProjection`); hidden client names project `client_name` as NULL. One row per manifest.
 */
export function authorizedArchiveManifests(context: CoManagedReadContext) {
  const { home, trx } = context;
  // One client per relationship (earliest evidence row), so several evidence rows never duplicate a manifest.
  const evidence = home.table('co_managed_participation_evidence as e')
    .distinctOn(['e.customer_tenant', 'e.relationship_id']).select('e.tenant', 'e.customer_tenant', 'e.relationship_id', 'e.client_id')
    .orderBy('e.customer_tenant').orderBy('e.relationship_id').orderBy('e.occurred_at').orderBy('e.evidence_id').as('ev');
  const base = home.table('co_managed_archive_manifests as m');
  base.join(evidence, function () {
    this.on('ev.tenant', '=', 'm.tenant').andOn('ev.customer_tenant', '=', 'm.customer_tenant').andOn('ev.relationship_id', '=', 'm.relationship_id');
  });
  home.tenantJoin(base, 'clients as c', 'ev.client_id', 'c.client_id', { rootTenantColumn: 'm.tenant' });
  const nameHidden = context.hidden(workspaceNames);
  return context.authorize(base.select('m.operation_id', 'm.customer_tenant', 'm.relationship_id', 'm.sealed_at', 'm.cutoff_at',
    nameHidden ? { client_name: trx.raw('NULL::text') } : { client_name: 'c.client_name' },
    context.policyColumns('c.client_id')));
}
