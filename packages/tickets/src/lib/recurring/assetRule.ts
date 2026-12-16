import type { Knex } from 'knex';
import {
  buildAssetConditionQuery,
  toAssetConditionSignals,
  type AssetConditionRow,
  type AssetConditionSignalRecord,
  type AssetConditions,
} from '@alga-psa/shared/lib/assets/assetConditions';
import { RECURRING_ASSET_RULE_CONDITION_KEYS, type RecurringAssetRule } from './definitionInput';

/**
 * The asset rule of a recurring ticket definition, run against one client.
 *
 * The matching itself is not here: the condition schema and the SQL live in shared/lib/assets, so the
 * `assets.find` workflow action and this schedule answer "which devices match?" identically. This
 * module only splits the stored rule into the conditions and the scope that query takes, and caps the
 * read.
 */

/**
 * The most devices one generated ticket links. The same 500 the fixed per-client list is capped at
 * (definitionInput.ts): a rule is not a way around that cap, and a ticket naming more devices than a
 * technician can work through is a sign the rule is too wide, which the truncation note says out loud.
 */
export const RECURRING_ASSET_RULE_LINK_CAP = 500;

/** How many matched devices the editor's preview lists before saying "and more". */
export const RECURRING_ASSET_RULE_PREVIEW_LIMIT = 50;

export interface RecurringAssetRuleMatches {
  assets: AssetConditionSignalRecord[];
  /** More devices matched than the cap allowed to come back. */
  truncated: boolean;
}

/**
 * The stored rule as the shared query takes it: conditions on one side, scope on the other. A null
 * client is the editor previewing a draft rule before it picks one — every client of the tenant.
 */
export function splitRecurringAssetRule(
  rule: RecurringAssetRule,
  clientId: string | null
): { conditions: AssetConditions; scope: { client_id?: string; asset_types?: string[]; rmm_managed?: boolean } } {
  const conditions: Record<string, unknown> = {};
  for (const key of RECURRING_ASSET_RULE_CONDITION_KEYS) {
    const value = (rule as Record<string, unknown>)[key];
    if (value !== undefined) conditions[key] = value;
  }
  return {
    conditions: conditions as AssetConditions,
    scope: {
      ...(clientId ? { client_id: clientId } : {}),
      ...(rule.asset_types?.length ? { asset_types: rule.asset_types } : {}),
      ...(rule.rmm_managed !== undefined ? { rmm_managed: rule.rmm_managed } : {}),
    },
  };
}

/**
 * The client's devices this rule matches, newest reading included, in the shared query's stable order
 * so a truncated list is the same truncated list next run. One row past the cap is read as the
 * truncation probe.
 *
 * Not narrowed by a record-level asset decision: the generator runs as the system, with no actor to
 * decide for. The editor's preview applies the caller's own asset read decision on top of this.
 */
export async function findRecurringAssetRuleMatches(
  conn: Knex | Knex.Transaction,
  tenant: string,
  options: { clientId: string | null; rule: RecurringAssetRule; now: Date; limit: number }
): Promise<RecurringAssetRuleMatches> {
  const { conditions, scope } = splitRecurringAssetRule(options.rule, options.clientId);
  const rows = (await buildAssetConditionQuery({
    conn,
    tenant,
    now: options.now,
    conditions,
    scope,
  }).limit(options.limit + 1)) as unknown as AssetConditionRow[];

  return {
    assets: rows.slice(0, options.limit).map((row) => ({
      asset_id: row.asset_id,
      name: row.name ?? null,
      asset_tag: row.asset_tag ?? null,
      client_id: row.client_id ?? null,
      client_name: row.client_name ?? null,
      asset_type: row.asset_type ?? null,
      ...toAssetConditionSignals(row, options.now),
    })),
    truncated: rows.length > options.limit,
  };
}
