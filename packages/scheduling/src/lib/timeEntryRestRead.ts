import type { Knex } from 'knex';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { subjectFromServiceContext } from '@alga-psa/authorization/rest/serviceContextSubject';
import type { ServiceContext } from '@alga-psa/db';
import { operationalTimeEntriesOnly } from '@alga-psa/types';
import { resolveFullTimeEntryReadScope, type FullTimeEntryReadScope } from './timeEntryAuthorizationSql';
import { resolveTimeEntryMode } from './timeEntryMode';

/**
 * The full read scope of a REST time-entry read (F004, F005, F007, F013).
 * Compiles complete `time_entry:read` rules (client, owner, managed, assigned, closed baseline,
 * API-key assignments, and `hide_sensitive_fields` projection). A seat technician additionally
 * reads only their own operational entries (S28 / F070).
 */
export async function resolveRestTimeEntryReadScope(
  knex: Knex | Knex.Transaction,
  context: ServiceContext,
): Promise<FullTimeEntryReadScope> {
  const requestCache = new RequestLocalAuthorizationCache();
  const [readScope, mode] = await Promise.all([
    resolveFullTimeEntryReadScope(knex, context.tenant, subjectFromServiceContext(context), 'time_entries', requestCache),
    resolveTimeEntryMode(knex, context.tenant, context.userId, requestCache),
  ]);
  if (mode !== 'operational') return readScope;
  return {
    ...readScope,
    narrowed: true,
    apply(builder) {
      readScope.apply(builder);
      operationalTimeEntriesOnly(builder.where('time_entries.user_id', context.userId));
    },
    async authorizeRecord(conn, entry) {
      const base = await readScope.authorizeRecord(conn, entry);
      if (!base.allowed) return base;
      const isOwnOperational =
        entry.user_id === context.userId &&
        (entry as { billing_mode?: string | null }).billing_mode === 'operational';
      return isOwnOperational ? base : { allowed: false, redactedFields: [] };
    },
  };
}

interface TimeFieldFilters {
  duration_min?: unknown;
  duration_max?: unknown;
  start_time_from?: unknown;
  start_time_to?: unknown;
  end_time_from?: unknown;
  end_time_to?: unknown;
  is_billable?: unknown;
}

/** Predicates and totals can disclose hidden durations even if every returned row is projected. */
export function filtersHiddenTimeField(scope: FullTimeEntryReadScope, filters?: TimeFieldFilters): boolean {
  if (!filters) return false;
  return ((filters.duration_min !== undefined || filters.duration_max !== undefined) && scope.isFieldHidden('duration_hours'))
    || (Boolean(filters.start_time_from || filters.start_time_to) && scope.isFieldHidden('start_time'))
    || (Boolean(filters.end_time_from || filters.end_time_to) && scope.isFieldHidden('end_time'))
    || (filters.is_billable !== undefined && scope.isFieldHidden('is_billable'));
}

// SQL equivalent of workedMinutes for duration filters and projections.
// Nonbillable work still has an elapsed interval.
export const WORKED_MINUTES = `CASE
  WHEN time_entries.end_time >= time_entries.start_time
    THEN ROUND(EXTRACT(EPOCH FROM (time_entries.end_time - time_entries.start_time)) / 60.0)
  ELSE GREATEST(time_entries.billable_duration, 0)
END`;
export const DURATION_HOURS = `ROUND((${WORKED_MINUTES}) / 60.0, 2)::float8 AS duration_hours`;
