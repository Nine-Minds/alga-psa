import { historicalTimestamp } from '@alga-psa/shared/lib/tickets/historicalTimestamp';
import { tenantDb } from '@alga-psa/db';
import { AMP_LIMITS, type AmpEntityType, type AmpPackageRows } from '@alga-psa/migration-spec';
import { createAmpTemporaryDirectory } from '@alga-psa/migration-sdk';
import type { Knex } from 'knex';
import { createReadStream } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CARRIED_AUDIT_PAIRS,
  IMPORTED_AUDIT_OPERATION,
  WITHHELD_AUDIT_GROUPS,
  WORKFLOW_HISTORY_OPERATION,
  decideAuditEntry,
  isCarriedAuditOperation,
  withheldAuditGroup,
  withheldGroupList,
  type WithheldAuditGroup,
} from './auditEntryPolicy';
import { WorkspaceExportLimitError, contentFieldTravels, workspaceId, type WorkspaceExclude, type WorkspaceExportSignals } from './workspaceExport';

/** Records of one type kept on private disk instead of in memory, one JSON document per line. */
export interface AmpStreamedEntity {
  table: AmpEntityType;
  path: string;
  count: number;
}

const ENTITY = 'audit_entries' as const;
const PAGE = 2000;

/** The record types of the format behind the tables an entry that travels can be about. The others have none. */
export const AUDITED_ENTITIES: Readonly<Record<string, AmpEntityType>> = {
  invoices: 'invoices', transactions: 'financial_transactions', credit_tracking: 'credits', client_contracts: 'client_contracts',
  clients: 'organizations', service_prices: 'service_prices',
};

/** The rows the export reads: operations of which at least some entries travel, and what an earlier import kept. */
export function carriedAuditRows<T extends Knex.QueryBuilder>(query: T): T {
  return query.where(filter => filter.whereIn(['table_name', 'operation'], CARRIED_AUDIT_PAIRS.map(pair => [...pair]))
    .orWhere({ operation: IMPORTED_AUDIT_OPERATION })) as T;
}

type Json = Record<string, unknown>;
const parsed = (value: unknown): unknown => {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
};
const text = (value: unknown): string | null => value == null || value === '' ? null : String(value);

/** One entry before the allow-list: from this workspace's log, or unwrapped from what an import kept of another's. */
interface AuditEntry {
  occurredAt: unknown; operation: string; recordType: string; recordId: string | null; entity: AmpEntityType | null;
  /** The record and the person as records of this workspace. */
  recordLink: string | null; actorLink: string | null;
  actorId: string | null; actorName?: string | null;
  changes: unknown; details: unknown; source?: Json;
}

function entryOf(row: Json): AuditEntry | null {
  const details = parsed(row.details);
  if (row.operation !== IMPORTED_AUDIT_OPERATION) {
    const recordType = String(row.table_name), entity = AUDITED_ENTITIES[recordType] ?? null, recordId = text(row.record_id), actorId = text(row.user_id);
    return { occurredAt: row.occurred_at, operation: String(row.operation), recordType, recordId, entity,
      recordLink: entity && recordId ? workspaceId(entity, recordId) : null, actorLink: actorId ? workspaceId('people', actorId) : null,
      actorId, changes: parsed(row.changed_data), details };
  }
  const { amp_entity: kind, amp_record: record, amp_references: references } = (details ?? {}) as { amp_entity?: unknown; amp_record?: Json; amp_references?: Record<string, { entityType: AmpEntityType; id: unknown } | null> };
  if (kind !== ENTITY || !record || typeof record !== 'object') return null;
  const linked = (name: string) => references?.[name]?.id ? workspaceId(references[name]!.entityType, references[name]!.id) : null;
  return { occurredAt: record.occurred_at, operation: String(record.operation), recordType: String(record.record_type), recordId: text(record.record_source_id),
    entity: (text(record.record_entity) as AmpEntityType | null), recordLink: linked('record'), actorLink: linked('actor'),
    // The name at the time of the first export; the person here may be known by another.
    actorId: text(record.actor_source_id), actorName: text(record.actor_name),
    changes: parsed(record.changes), details: parsed(record.details),
    source: { namespace: record.external_identifier_namespace, source_record_id: record.source_record_id } };
}

/**
 * Read the audit log in pages inside the caller's snapshot, keep what may travel (`auditEntryPolicy.ts`) and
 * write it to disk. Every other record of the export is in memory by now, so a link is set without a query.
 */
export async function streamAuditEntries(input: {
  trx: Knex.Transaction; tenant: string; rows: AmpPackageRows; exclude: WorkspaceExclude; signals?: WorkspaceExportSignals;
}): Promise<{ entries: AmpStreamedEntity; dispose: () => Promise<void> }> {
  const { trx, tenant, exclude, signals } = input;
  const records = input.rows as Record<string, ReadonlyArray<Json> | undefined>;
  const own = tenantDb(trx, tenant);
  const names = new Map((records.people ?? []).map(person => [String(person.package_record_id),
    text([person.first_name, person.last_name].filter(Boolean).join(' ')) ?? text(person.username) ?? text(person.email)]));
  const known = new Map<string, ReadonlySet<string>>();
  const included = (entity: string, id: string): boolean => {
    let ids = known.get(entity);
    if (!ids) known.set(entity, ids = new Set((records[entity] ?? []).map(record => String(record.package_record_id))));
    return ids.has(id);
  };
  const others = Object.values(records).reduce((total, list) => total + (list?.length ?? 0), 0);

  const withheld = new Map<WithheldAuditGroup, number>();
  const hold = (group: WithheldAuditGroup, count = 1) => withheld.set(group, (withheld.get(group) ?? 0) + count);
  const operations = await own.table('audit_logs').select('table_name', 'operation').count({ count: '*' }).groupBy('table_name', 'operation');
  for (const { table_name: table, operation, count } of operations as Json[]) {
    if (operation === IMPORTED_AUDIT_OPERATION || operation === WORKFLOW_HISTORY_OPERATION || isCarriedAuditOperation(String(table), String(operation))) continue;
    hold(withheldAuditGroup(String(table), String(operation)).group, Number(count));
  }

  const directory = createAmpTemporaryDirectory('package');
  const dispose = () => rm(directory, { recursive: true, force: true });
  const path = join(directory, `${ENTITY}.ndjson`);
  let count = 0, partial = 0, oversized = 0;
  try {
    const file = await open(path, 'wx', 0o600);
    try {
      for (let cursor: string | undefined;;) {
        await signals?.assertNotCancelled?.();
        await signals?.onProgress?.({ entity: ENTITY, rows: others + count });
        const query = carriedAuditRows(own.table('audit_logs')).orderBy('audit_id').limit(PAGE)
          .select('audit_id', 'user_id', 'operation', 'table_name', 'record_id', 'changed_data', 'details',
            // As text: a JavaScript date keeps no microseconds.
            trx.raw('??::text AS ??', ['timestamp', 'occurred_at']));
        const page: Json[] = await (cursor === undefined ? query : query.where('audit_id', '>', cursor));
        let lines = '';
        for (const row of page) {
          const entry = entryOf(row);
          const decision = entry && decideAuditEntry({ table: entry.recordType, operation: entry.operation, changes: entry.changes, details: entry.details });
          if (!entry || !decision) { hold('other'); continue; }
          if ('group' in decision) { hold(decision.group); continue; }
          if (decision.partial) partial += 1;
          const document = (value: Json): string | null => {
            const json = JSON.stringify(value);
            if (contentFieldTravels(json, true)) return json;
            oversized += 1;
            return null;
          };
          const actorKnown = entry.actorLink != null && names.has(entry.actorLink);
          lines += `${JSON.stringify({
            package_record_id: workspaceId(ENTITY, row.audit_id), source_record_id: String(row.audit_id), external_identifier_namespace: `alga:${tenant}`,
            ...(entry.source ? { extension_json: JSON.stringify({ 'amp:source_identity': entry.source }) } : {}),
            occurred_at: historicalTimestamp(String(entry.occurredAt)), operation: entry.operation, record_type: entry.recordType,
            record_source_id: entry.recordId, record_entity: entry.entity,
            record_package_record_id: entry.entity && entry.recordLink && included(entry.entity, entry.recordLink) ? entry.recordLink : null,
            actor_package_record_id: actorKnown ? entry.actorLink : null, actor_source_id: entry.actorId,
            actor_name: entry.actorName !== undefined ? entry.actorName : actorKnown ? names.get(entry.actorLink!) ?? null : null,
            changes: document(decision.changes), details: document(decision.details),
          })}\n`;
          count += 1;
        }
        if (count > AMP_LIMITS.rowsPerEntity) throw new WorkspaceExportLimitError('rowsPerEntity', ENTITY, AMP_LIMITS.rowsPerEntity);
        if (lines) await file.write(lines);
        if (page.length < PAGE) break;
        cursor = String(page[page.length - 1].audit_id);
      }
    } finally { await file.close(); }
  } catch (error) {
    await dispose();
    throw error;
  }

  for (const [reason, code, sentence] of [
    ['secret', 'AUDIT_SECURITY_WITHHELD', 'about credentials, passwords, sign-in and other security matters are never exported'],
    ['deferred', 'AUDIT_ENTRIES_NOT_CARRIED', 'of other kinds are not part of this export and stay in the exported workspace'],
  ] as const) {
    const held = withheldGroupList(withheld, reason);
    if (held.count) exclude(reason, `${held.count} audit log entries ${sentence}: ${held.groups.map(([group, entries]) => `${WITHHELD_AUDIT_GROUPS[group].label} (${entries})`).join('; ')}.`,
      { code, entity: ENTITY, count: held.count, fields: held.fields });
  }
  if (partial) exclude('deferred', `${partial} audit log entries travel without some of their details: technical references, replaced invoice lines and fields named like a secret.`,
    { code: 'AUDIT_DETAILS_WITHHELD', entity: ENTITY, count: partial });
  if (oversized) exclude('deferred', `${oversized} ${ENTITY} content field(s) exceeded the AMP content limit and were left out; the records themselves travel.`,
    { code: 'CONTENT_TOO_LARGE', entity: ENTITY, count: oversized });
  return { entries: { table: ENTITY, path, count }, dispose };
}

/** The records of a streamed entity in batches. A line is split at the line feed only: JSON may hold the other separators. */
export async function* streamedBatches(entity: AmpStreamedEntity, size = 500): AsyncGenerator<Json[]> {
  let rest = '', batch: Json[] = [];
  for await (const chunk of createReadStream(entity.path, { encoding: 'utf8' })) {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop()!;
    for (const line of lines) {
      batch.push(JSON.parse(line));
      if (batch.length === size) { yield batch; batch = []; }
    }
  }
  if (batch.length) yield batch;
}
