import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { AMP_212_TABLES, type AmpWorkspaceEntity } from '@alga-psa/migration-spec';
import type { ProviderObject } from '../marketplaceRecords';
import type { MarketplacePricingTotals } from '../types';
import type { ApplierContext } from './context';
import { WORKSPACE_MAPPING } from './workspaceMapping';

const LISTED = 20;

/** The pricing rules as restored, which of them wait for a provider, and what already disagreed at the source. Undefined when none were restored. */
export async function reconcileMarketplacePricing(trx: Knex.Transaction, { tenant, migrationJobId }: ApplierContext,
  counts: Readonly<Record<string, number>>): Promise<MarketplacePricingTotals | undefined> {
  if (!AMP_212_TABLES.some(entity => counts[entity])) return undefined;
  const own = tenantDb(trx, tenant);
  const restored = (entity: AmpWorkspaceEntity) => own.table(WORKSPACE_MAPPING[entity].table).whereIn(WORKSPACE_MAPPING[entity].key,
    own.table('migration_identity_mappings').where({ migration_job_id: migrationJobId, entity_type: entity }).select('target_entity_id'));
  const policies: Record<string, number> = {}, waiting = new Set<string>();
  for (const { status, count } of await restored('marketplace_pricing_policies').groupBy('status').select('status').count({ count: '*' })) policies[status] = Number(count);
  const rules = async (entity: AmpWorkspaceEntity) => {
    const rows: Array<{ status: string; held: { status_at_source: string; waits_for: Record<string, ProviderObject> } | null }> = await restored(entity).select('status', trx.raw("metadata->'held_by_import' as held"));
    // One that was off or ended before keeps the name too, but nobody has to set it again.
    const held = rows.flatMap(row => row.held?.status_at_source === 'active' ? row.held : []);
    for (const { waits_for } of held) for (const { provider_key, display_name, external_id } of Object.values<ProviderObject>(waits_for)) waiting.add(`${display_name ?? external_id ?? '?'} (${provider_key})`);
    return { on: rows.filter(row => row.status === 'active').length, held: held.length };
  };
  const assignments = await rules('marketplace_pricing_assignments'), quantityLinks = await rules('marketplace_quantity_links');
  const names = [...waiting].sort();
  return {
    policies, assignments, quantityLinks, waitsFor: { count: names.length, names: names.slice(0, LISTED) },
    calculations: counts.marketplace_pricing_decisions ?? 0, publications: counts.marketplace_pricing_publications ?? 0, invoices: counts.marketplace_invoice_evidence ?? 0,
    disagreements: await disagreements(restored),
  };
}

/** Published prices that name another calculation than their own, and invoices whose stated number of details is not what is there. */
async function disagreements(restored: (entity: AmpWorkspaceEntity) => Knex.QueryBuilder): Promise<number> {
  const decisions = new Map((await restored('marketplace_pricing_decisions').select('decision_id', 'decision_fingerprint')).map((row: Record<string, string>) => [row.decision_id, row.decision_fingerprint]));
  const publications: Array<Record<string, string>> = await restored('marketplace_pricing_publications').select('decision_id', 'decision_fingerprint');
  const segments = new Map((await restored('marketplace_invoice_evidence_segments').groupBy('snapshot_id').select('snapshot_id').count({ count: '*' })).map((row: Record<string, unknown>) => [row.snapshot_id, Number(row.count)]));
  const invoices: Array<{ snapshot_id: string; segment_count: number }> = await restored('marketplace_invoice_evidence').select('snapshot_id', 'segment_count');
  return publications.filter(row => decisions.get(row.decision_id) !== row.decision_fingerprint).length
    + invoices.filter(row => (segments.get(row.snapshot_id) ?? 0) !== row.segment_count).length;
}
