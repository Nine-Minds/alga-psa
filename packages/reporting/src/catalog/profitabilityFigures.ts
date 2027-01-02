/**
 * What the profitability report may show a viewer whose `billing:read` rules hide fields.
 *
 * Client limits are not decided here: `assertReportAccess` refuses those first. This answers the other half
 * of a rule, its hidden fields, for the report actions and for scheduled delivery.
 */
import type { Knex } from 'knex';
import {
  builtinClosedFields,
  matchRulesForAction,
  type AuthorizationRequestCache,
} from '@alga-psa/authorization/kernel';
import { resolveNarrowedReadScope } from '@alga-psa/authorization/readScope';
import { isReadFieldHidden, isResourceHidden } from '@alga-psa/authorization/recordProjection';
import type { SubjectUserInput } from '@alga-psa/authorization/subject';

export type ProfitabilityFigures =
  /** Nothing the report shows is hidden. */
  | 'full'
  /** The report loads with every cost-derived value withheld. */
  | 'cost-hidden'
  /** Something the report cannot do without is hidden. */
  | 'refused';

const WHOLE_RESOURCE = ['billing', 'billing.*'];

/** Cost and margin are hidden together, along with the counters and flags derived from cost. */
const COST_FIELDS = [
  'internal_cost', 'cost', 'cost_rate', 'labor_cost', 'material_cost', 'total_cost', 'cogs', 'cogs_cost',
  'margin', 'margin_pct', 'margin_percent', 'margin_percentage', 'margin_amount', 'gross_margin', 'profit',
  'uncosted', 'uncosted_minutes', 'uncosted_material_count', 'material_currency_mismatch_count',
  'cost_rates_configured',
];

/** Without these there is no report left to show. */
const REQUIRED_FIELDS = [
  'revenue', 'net_amount', 'total_price', 'total_amount',
  'hours', 'total_hours', 'billable_hours', 'total_minutes', 'billable_minutes', 'effective_hourly_rate',
  'client_id', 'client_name',
];

const camelCase = (name: string) => name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());

/** Every spelling a rule may use for one of `fields`: snake or camel case, bare or qualified. */
function spellings(fields: readonly string[]): string[] {
  return fields.flatMap((field) =>
    [...new Set([field, camelCase(field)])].flatMap((name) => [name, `billing.${name}`, `values.${name}`]));
}

const COST_NAMES = spellings(COST_FIELDS);
const COST_NAME_SET: ReadonlySet<string> = new Set(COST_NAMES.map((name) => name.toLowerCase()));
const REQUIRED_NAMES = spellings(REQUIRED_FIELDS);

/** True when every field listed for redaction is a profitability cost/margin field (not invoice, revenue, or identity data). */
export function isCostOnlyBillingRedaction(redactedFields: readonly string[]): boolean {
  return redactedFields.length > 0 && redactedFields.every(
    (field) => typeof field === 'string' && COST_NAME_SET.has(field.trim().toLowerCase()),
  );
}

export async function resolveProfitabilityFigures(
  conn: Knex | Knex.Transaction,
  input: { tenant: string; user: SubjectUserInput; requestCache?: AuthorizationRequestCache },
): Promise<ProfitabilityFigures> {
  // A fault while loading rules propagates: an unknown policy must not read as `full`.
  const scope = await resolveNarrowedReadScope(conn, { ...input, resourceType: 'billing' });
  if (!scope) return 'full';

  // Whatever the rule's template: a rule that limits no client can still hide fields.
  const rules = matchRulesForAction(scope.bundleRules, 'billing', 'read');
  const hidden: string[] = [
    ...rules.flatMap((rule) => rule.redactedFields ?? []),
    ...builtinClosedFields({ subject: scope.subject, resource: { type: 'billing', action: 'read' } }),
  ];
  // "Hide sensitive fields" with no list does not say which, so it hides the sensitive group.
  const unlisted = rules.some(
    (rule) => rule.constraintKey === 'hide_sensitive_fields' && !rule.redactedFields?.length,
  );

  // Both helpers throw on a malformed entry.
  if (isResourceHidden(hidden, WHOLE_RESOURCE) || isReadFieldHidden(hidden, REQUIRED_NAMES)) return 'refused';
  return isReadFieldHidden(hidden, COST_NAMES) || unlisted ? 'cost-hidden' : 'full';
}
