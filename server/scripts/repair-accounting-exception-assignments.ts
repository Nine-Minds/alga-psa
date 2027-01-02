#!/usr/bin/env vite-node
/**
 * Operator CLI to preview or apply historical accounting sync exception task
 * assignment repairs, restoring open exception tasks to the tenant's MSP Admin
 * role (`roles.system_role_key = 'msp_admin'`).
 *
 * Usage:
 *   cd server && npx vite-node --config vitest.config.ts \
 *     scripts/repair-accounting-exception-assignments.ts \
 *     --tenant=<uuid> [--tenant=<uuid>...] \
 *     [--apply --operator=<text>] \
 *     [--target-role=<uuid>] \
 *     [--accept-from-role=<uuid>...]
 *
 * Flags:
 *   --tenant=<uuid>            Required, repeatable. No all-tenants mode.
 *   --apply                    Opt-in write mode; default is preview-only (writes nothing).
 *   --operator=<text>          Required and non-empty with --apply; recorded in audit trail.
 *   --target-role=<uuid>       One tenant only; for tenants without a keyed MSP Admin role.
 *   --accept-from-role=<uuid>  One tenant only; repeatable; resolves reviewed role cases.
 *
 * Output:
 *   One PII-safe JSON object per tenant on stdout (no titles, context_data, names, or emails).
 *
 * Exit codes:
 *   0: all tenants succeeded and 0 review cases remain
 *   1: invalid CLI arguments or one or more tenants failed
 *   2: all tenants succeeded and >= 1 review case remains
 */

import knexFactory from 'knex';
import { createRequire } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  computeRepairExitCode,
  parseRepairCliArgs,
  repairTenant,
  type RepairCliTenantOutcome,
} from '@alga-psa/billing/services/accountingSync/repairExceptionAssignments';

const require = createRequire(import.meta.url);
const knexfilePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../knexfile.cjs');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const knexConfig = require(knexfilePath);

async function main(): Promise<void> {
  const parsed = parseRepairCliArgs(process.argv.slice(2));
  const db = knexFactory(knexConfig[process.env.NODE_ENV || 'development']);
  const outcomes: RepairCliTenantOutcome[] = [];

  try {
    for (const tenant of parsed.tenants) {
      try {
        const report = await db.transaction(async (trx) =>
          repairTenant(trx, {
            tenant,
            apply: parsed.apply,
            operator: parsed.operator,
            targetRoleId: parsed.targetRoleId,
            acceptFromRoleIds: parsed.acceptFromRoleIds,
          })
        );
        outcomes.push({ ok: true, report });
        process.stdout.write(`${JSON.stringify(report)}\n`);
      } catch (error) {
        outcomes.push({ ok: false });
        const message = error instanceof Error ? error.message : String(error);
        console.error(JSON.stringify({ tenant, error: message }));
      }
    }
  } finally {
    await db.destroy();
  }

  process.exitCode = computeRepairExitCode(outcomes);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
