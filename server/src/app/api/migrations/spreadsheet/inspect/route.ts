import { NextResponse } from 'next/server';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { resolveConfiguredTenantCurrency } from '@alga-psa/inventory/lib/tenantCurrency';
import { spreadsheetMappingTargets } from '@alga-psa/migration-connectors/spreadsheetMapping';
import { withSpreadsheetUpload } from '@/lib/migrations/spreadsheetUpload';

export const runtime = 'nodejs';

export async function POST(request: Request) {
  return withSpreadsheetUpload(request, async ({ path, tenant, entityType }) => {
    const { inspectEntitySpreadsheet, normalizeSpreadsheetHeader } = await import('@alga-psa/migration-connectors/csv');
    const { mapping, ...inspection } = await inspectEntitySpreadsheet(path, entityType);
    const { knex } = await createTenantKnex(tenant);
    const { targets, anyOf } = spreadsheetMappingTargets(entityType);
    const profiles = await tenantDb(knex, tenant).table('migration_mapping_profiles')
      .where({ entity_type: entityType, source_signature: inspection.sourceSignature })
      .orderBy('updated_at', 'desc').orderBy('migration_mapping_profile_id')
      .select('mapping');
    const allowed = new Set(targets.map(({ value }) => value));
    const byNormalizedHeader = new Map<string, string[]>();
    for (const header of inspection.headers) {
      const key = normalizeSpreadsheetHeader(header);
      byNormalizedHeader.set(key, [...(byNormalizedHeader.get(key) ?? []), header]);
    }
    const currentHeaders = new Set(inspection.headers);
    let savedMapping: Record<string, string> | undefined;
    for (const profile of profiles) {
      const saved = profileMapping(profile.mapping);
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) continue;

      const savedEntries: Array<[string, string]> = [];
      for (const [header, target] of Object.entries(saved)) {
        if (typeof target !== 'string' || !allowed.has(target)) continue;
        const normalized = byNormalizedHeader.get(normalizeSpreadsheetHeader(header));
        const current = currentHeaders.has(header) ? header : normalized?.length === 1 ? normalized[0] : undefined;
        if (current !== undefined) savedEntries.push([current, target]);
      }
      if (savedEntries.length > 0) {
        savedMapping = Object.fromEntries(savedEntries);
        break;
      }
    }

    // Legacy inference may assign aliases to the same field. Keep the last
    // proposal, as conversion does when both columns have values.
    const inferredMapping = Object.fromEntries(
      [...new Map(Object.entries(mapping).map(([header, target]) => [target, header]))]
        .map(([target, header]) => [header, target]),
    );
    const defaultCurrency = await resolveConfiguredTenantCurrency(knex, tenant);
    return NextResponse.json({
      ...inspection,
      targets,
      anyOf,
      proposedMapping: savedMapping ?? inferredMapping,
      proposalSource: savedMapping ? 'saved' : 'inferred',
      inferredMapping,
      ...(defaultCurrency ? { defaultCurrency } : {}),
    });
  });
}

// JSONB is returned as an object by PostgreSQL. Some callers read serialized
// profiles, and a stored scalar or malformed legacy value is unusable.
function profileMapping(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}
