/**
 * Keeping one export from taking its process down.
 *
 * An export holds every record of the snapshot in memory until its formats are
 * written, and the process that runs it — the Temporal worker in Enterprise,
 * the server in Community — is running other customers' work at the same time.
 * A heap that runs out ends all of it, and nothing can catch that. So the size
 * is asked of the database before any row is read, and an export that would
 * need more than its share is refused with a reason. Exports that run at the
 * same time share one budget: a small one proceeds, a large one waits.
 *
 * The check is an estimate, about a quarter above what the measured tenants
 * needed, and it claims half of the heap at most. `ee/plans/2026-12-07-tenant-data-export/PRD.md`
 * records the measurements behind the two constants below.
 */
import { getHeapStatistics } from 'node:v8';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { AMP_BILLING_TABLES, AMP_WORKSPACE_TABLES, type AmpEntityType } from '@alga-psa/migration-spec';
import { WORKSPACE_MAPPING } from './apply/workspaceMapping';

/** Core entity tables outside the workspace catalog, with the table each one reads. */
export const CORE_ENTITY_TABLES = {
  organizations: 'clients',
  locations: 'client_locations',
  contacts: 'contacts',
  tickets: 'tickets',
  ticket_comments: 'comments',
  assets: 'assets',
} as const satisfies Partial<Record<AmpEntityType, string>>;

/** The catalog's own tables. Products share them with services, and only services travel. */
const CATALOG_ENTITIES: ReadonlySet<string> = new Set(['services', 'service_prices', 'service_mode_prices']);

/** Leaves products and their prices out of a catalog query, as `commercial-catalog-excluded` states. */
export function withoutProducts(query: Knex.QueryBuilder, own: ReturnType<typeof tenantDb>, entity: string): Knex.QueryBuilder {
  return CATALOG_ENTITIES.has(entity)
    ? query.whereIn('service_id', own.table('service_catalog').where({ item_kind: 'service' }).select('service_id')) : query;
}

/**
 * Heap per byte of row text. Latin text takes one byte per character; a value
 * with any other character takes two.
 */
const HEAP_PER_TEXT_BYTE = 1.5;
/** Heap per record beyond its text: the mapped object, its identities and the reference indexes. */
const HEAP_PER_ROW = 1280;

const MIB = 1024 * 1024;
/** Largest share of the process heap that exports may use together. */
const HEAP_SHARE = 0.5;

/** The export needs more memory than its process may give it; more data was never read. */
export class WorkspaceExportTooLargeError extends Error {
  constructor(
    readonly requiredMb: number,
    readonly availableMb: number,
    /** The entity that takes the most of it. */
    readonly entity: string
  ) {
    super(`This export needs about ${requiredMb} MB of memory and ${availableMb} MB is available to exports here; ${entity} is the largest part. `
      + 'An administrator can raise TENANT_EXPORT_MEMORY_MB together with the memory of the process that runs exports.');
    this.name = 'WorkspaceExportTooLargeError';
  }
}

export interface ExportMemoryEstimate {
  heapBytes: number;
  rows: number;
  textBytes: number;
  largestEntity: string;
}

/** Heap all exports in this process may use together, in bytes. */
export function exportMemoryBudget(): number {
  const configured = Number.parseInt(process.env.TENANT_EXPORT_MEMORY_MB ?? '', 10);
  return Number.isSafeInteger(configured) && configured > 0
    ? configured * MIB
    : Math.floor(getHeapStatistics().heap_size_limit * HEAP_SHARE);
}

/** What the snapshot would hold, measured in the database: one aggregate per table and no rows. */
export async function estimateExportMemory(
  knex: Knex,
  tenant: string,
  options: { includeBilling: boolean; assertActive?: () => void | Promise<void> }
): Promise<ExportMemoryEstimate> {
  const sources: Array<[string, string]> = [
    ...Object.entries(CORE_ENTITY_TABLES),
    ...AMP_WORKSPACE_TABLES
      .filter(entity => options.includeBilling || !AMP_BILLING_TABLES.includes(entity))
      .map((entity): [string, string] => [entity, WORKSPACE_MAPPING[entity].table]),
  ];
  const estimate: ExportMemoryEstimate = { heapBytes: 0, rows: 0, textBytes: 0, largestEntity: 'organizations' };
  let largest = 0;
  for (const [entity, table] of sources) {
    await options.assertActive?.();
    if (!await knex.schema.hasTable(table)) continue;
    const own = tenantDb(knex, tenant);
    const size = await (options.includeBilling ? withoutProducts(own.table(table), own, entity) : own.table(table))
      .select(knex.raw('count(*) AS row_count'), knex.raw('coalesce(sum(octet_length(??::text)), 0) AS text_bytes', [table]))
      .first();
    const rows = Number(size?.row_count ?? 0);
    const textBytes = Number(size?.text_bytes ?? 0);
    const heapBytes = textBytes * HEAP_PER_TEXT_BYTE + rows * HEAP_PER_ROW;
    estimate.rows += rows;
    estimate.textBytes += textBytes;
    estimate.heapBytes += heapBytes;
    if (heapBytes > largest) {
      largest = heapBytes;
      estimate.largestEntity = entity;
    }
  }
  return estimate;
}

let reservedBytes = 0;

/** Heap held by the exports running in this process; for logs and tests. */
export function reservedExportMemory(): number {
  return reservedBytes;
}

const RESERVATION_POLL_MS = 5_000;

/**
 * Take this export's share of the budget, waiting while others hold it. Throws
 * when the export would not fit even alone. The returned function gives the
 * share back and is safe to call twice.
 */
export async function reserveExportMemory(
  estimate: ExportMemoryEstimate,
  assertActive: () => void | Promise<void>,
  pollMs = RESERVATION_POLL_MS
): Promise<() => void> {
  const budget = exportMemoryBudget();
  if (estimate.heapBytes > budget) {
    throw new WorkspaceExportTooLargeError(
      Math.ceil(estimate.heapBytes / MIB), Math.floor(budget / MIB), estimate.largestEntity
    );
  }
  while (reservedBytes + estimate.heapBytes > budget) {
    await assertActive();
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
  reservedBytes += estimate.heapBytes;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    reservedBytes -= estimate.heapBytes;
  };
}
