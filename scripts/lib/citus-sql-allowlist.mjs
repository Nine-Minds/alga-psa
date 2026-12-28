/**
 * Sites the Citus SQL guard (scripts/guard-citus-sql.mjs) matches that are safe
 * on Citus. Every entry needs a reason a reviewer can check.
 *
 * `text` is the trimmed source line the guard reports, so entries survive line
 * drift. An entry that no longer matches any code fails the guard as stale.
 */
export const CITUS_SQL_ALLOWLIST = [
  {
    file: 'packages/billing/src/models/serviceRateTier.ts',
    rule: 'returning-expression',
    text: '.returning([',
    reason: 'CAST(rate AS FLOAT) is IMMUTABLE; Citus 12.1 plans this update on the distributed table.',
  },
];
