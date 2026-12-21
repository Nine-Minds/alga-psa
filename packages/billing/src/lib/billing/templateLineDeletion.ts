import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

// These children stay local on Citus. Deleting a shard row cannot run
// the coordinator's ON DELETE CASCADE. Call only for locked, owned lines.
export async function deleteTemplateLineDependents(
  trx: Knex.Transaction,
  tenant: string,
  lineIds: string[],
): Promise<void> {
  const db = tenantDb(trx, tenant);
  for (const table of [
    'contract_template_prices',
    'contract_template_line_bucket_services',
    'contract_template_line_buckets',
  ]) {
    await db.table(table).whereIn('template_line_id', lineIds).delete();
  }
}

const WIZARD_LINE_NAME = / - (Fixed Fee|Products|Hourly|Usage|Prepaid Block( \d+)?)$/;
const WIZARD_CLOCK_TOLERANCE_MS = 5_000;

/**
 * Delete the detached contract_lines rows the template wizard created to back
 * these template lines. Call under the tenant billing lock, before the template
 * rows are deleted.
 *
 * ensureTemplateLineSnapshot can also reuse an ordinary line's ID, and even
 * detached lines default to is_template=true, so neither proves ownership.
 * The wizard stamps its backing lines with the template's created_at. That
 * survives replacing every member. Lines from before that stamp carry the
 * transaction's database time instead, so they need one of:
 *   - an original member, which has the template's created_at;
 *   - a prepaid block row inserted in the same transaction as the line;
 *   - a wizard-generated name on a line created alongside the template.
 * Anything else is kept, as is any line with live data of its own.
 */
export async function deleteWizardBackingLines(
  trx: Knex.Transaction,
  tenant: string,
  lineIds: string[],
  templateCreatedAt: Date,
): Promise<void> {
  const db = tenantDb(trx, tenant);
  const candidates: Array<{ contract_line_id: string; contract_line_name: string; created_at: Date | null }> =
    await db.table('contract_lines')
      .whereIn('contract_line_id', lineIds)
      .where({ is_template: true, is_custom: true })
      .whereNull('contract_id')
      .forUpdate().select('contract_line_id', 'contract_line_name', 'created_at');
  if (!candidates.length) return;

  const candidateIds = candidates.map((line) => line.contract_line_id);
  const originalMembers: string[] = await db.table('contract_template_line_services')
    .whereIn('template_line_id', candidateIds)
    .where('created_at', templateCreatedAt)
    .distinct().pluck('template_line_id');
  const blockQuery = db.table('contract_lines as cl');
  db.tenantJoin(blockQuery, 'contract_template_line_prepaid_blocks as block', 'block.template_line_id', 'cl.contract_line_id');
  const originalBlocks: string[] = await blockQuery
    .whereIn('cl.contract_line_id', candidateIds)
    .whereRaw('block.created_at = cl.created_at')
    .pluck('cl.contract_line_id');

  const unused = new Set([...originalMembers, ...originalBlocks]);
  for (const line of candidates) {
    if (!line.created_at) continue;
    const offset = Math.abs(line.created_at.getTime() - templateCreatedAt.getTime());
    if (offset === 0 || (offset <= WIZARD_CLOCK_TOLERANCE_MS && WIZARD_LINE_NAME.test(line.contract_line_name))) {
      unused.add(line.contract_line_id);
    }
  }
  if (!unused.size) return;

  for (const table of [
    'contract_line_services', 'contract_line_service_configuration', 'contract_line_service_defaults',
    'contract_line_buckets', 'contract_line_bucket_services', 'contract_line_prepaid_blocks',
    'contract_pricing_schedules', 'contract_template_services', 'contract_line_discounts',
    'time_entries', 'usage_tracking', 'bucket_usage', 'hour_blocks',
  ]) {
    const used = await db.table(table).whereIn('contract_line_id', [...unused]).distinct().pluck('contract_line_id');
    for (const id of used) unused.delete(id);
    if (!unused.size) return;
  }
  await db.table('contract_lines').whereIn('contract_line_id', [...unused]).delete();
}
