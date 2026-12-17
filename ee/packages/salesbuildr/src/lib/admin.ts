/**
 * What the settings screen reads and decides, as plain functions over a
 * connection. The server actions authorize and call these; none of them sends
 * a write to Salesbuildr. A decision is stored on the link row and carried out
 * by the next run in the worker.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  SalesbuildrError,
  salesbuildrSettingsSchema,
  type SalesbuildrEntity,
  type SalesbuildrLinkMetadata,
  type SalesbuildrRecordStatus,
  type SalesbuildrSettings,
} from './contracts';
import { getLinks, isLinked, linkQuery, unlinkedId, updateLink, type LinkScope, type SalesbuildrLink } from './links';
import { ownStockLocations } from './sources';

type Conn = Knex | Knex.Transaction;

export const RECORD_FILTERS = ['all', 'review', 'pending', 'linked', 'attention', 'excluded'] as const;
export type RecordFilter = (typeof RECORD_FILTERS)[number];

export interface SalesbuildrRecordRow {
  algaId: string;
  name: string;
  /** Client name for a contact, SKU for a product. */
  detail: string | null;
  status: SalesbuildrRecordStatus;
  /** Null until the record is linked. */
  externalId: string | null;
  externalName: string | null;
  matchSource: string | null;
  candidates: Array<{ id: string; name: string; detail: string | null }>;
  /** `detail` is Salesbuildr's own reason; the code is what the screen translates. */
  error: { code: string; status: number | null; detail: string | null; at: string } | null;
  issue: string | null;
  stockIssue: string | null;
  lastSyncedAt: string | null;
}

const FILTER_STATUSES: Partial<Record<RecordFilter, SalesbuildrRecordStatus[]>> = {
  review: ['proposed'],
  pending: ['create', 'confirmed'],
  linked: ['synced', 'inactive'],
  excluded: ['excluded'],
};

export async function listRecords(
  conn: Conn,
  scope: LinkScope,
  entity: SalesbuildrEntity,
  options: { filter: RecordFilter; page: number; pageSize: number; onlyIds: string[] | null },
): Promise<{ rows: SalesbuildrRecordRow[]; total: number }> {
  const base = () => {
    const query = linkQuery(conn, scope, entity);
    const statuses = FILTER_STATUSES[options.filter];
    if (statuses) query.whereIn('sync_status', statuses);
    if (options.filter === 'attention') {
      query.where((inner: Knex.QueryBuilder) => { inner.where('sync_status', 'error').orWhereRaw("metadata->>'stockIssue' IS NOT NULL"); });
    }
    if (options.onlyIds) query.whereIn('alga_entity_id', options.onlyIds);
    return query;
  };
  const [{ count }] = await base().count('* as count');
  const ids: string[] = await base()
    .orderByRaw("lower(metadata->>'name')").orderBy('alga_entity_id')
    .limit(options.pageSize).offset((options.page - 1) * options.pageSize)
    .pluck('alga_entity_id');
  const links = await getLinks(conn, scope, entity, ids);
  const labels = await recordLabels(conn, scope.tenant, entity, ids);
  return {
    total: Number(count),
    rows: ids.flatMap((id) => {
      const link = links.get(id);
      return link ? [toRow(link, labels.get(id))] : [];
    }),
  };
}

function toRow(link: SalesbuildrLink, label: { name: string; detail: string | null } | undefined): SalesbuildrRecordRow {
  const { metadata } = link;
  return {
    algaId: link.algaId,
    name: label?.name ?? metadata.name ?? link.algaId,
    detail: label?.detail ?? null,
    status: link.status,
    externalId: isLinked(link) ? link.externalId : null,
    externalName: metadata.externalName ?? null,
    matchSource: metadata.matchSource ?? null,
    candidates: (metadata.candidates ?? []).map(({ id, name, detail }) => ({ id, name, detail: detail ?? null })),
    error: metadata.error ? { code: metadata.error.code, status: metadata.error.status ?? null, detail: metadata.error.detail ?? null, at: metadata.error.at } : null,
    issue: metadata.issue ?? null,
    stockIssue: metadata.stockIssue ?? null,
    lastSyncedAt: link.lastSyncedAt ? new Date(link.lastSyncedAt).toISOString() : null,
  };
}

async function recordLabels(conn: Conn, tenant: string, entity: SalesbuildrEntity, ids: string[]): Promise<Map<string, { name: string; detail: string | null }>> {
  if (ids.length === 0) return new Map();
  const db = tenantDb(conn, tenant);
  if (entity === 'client') {
    const rows = await db.table('clients').whereIn('client_id', ids).select('client_id', 'client_name');
    return new Map(rows.map((row: any) => [row.client_id, { name: row.client_name, detail: null }]));
  }
  if (entity === 'service') {
    const rows = await db.table('service_catalog').whereIn('service_id', ids).select('service_id', 'service_name', 'sku');
    return new Map(rows.map((row: any) => [row.service_id, { name: row.service_name, detail: row.sku ?? null }]));
  }
  const contacts = await db.table('contacts').whereIn('contact_name_id', ids).select('contact_name_id', 'full_name', 'email', 'client_id');
  const clientIds = [...new Set(contacts.map((row: any) => row.client_id).filter(Boolean))] as string[];
  const clients = clientIds.length ? await db.table('clients').whereIn('client_id', clientIds).select('client_id', 'client_name') : [];
  const names = new Map(clients.map((row: any) => [row.client_id, row.client_name]));
  return new Map(contacts.map((row: any) => [row.contact_name_id, { name: row.full_name ?? row.email ?? '', detail: names.get(row.client_id) ?? null }]));
}

export type RecordDecision =
  | { type: 'link'; externalId: string; externalName?: string | null }
  | { type: 'create' }
  | { type: 'exclude' }
  | { type: 'retry' };

/** Whether Salesbuildr has been sent our identifier for this link. */
const wasPushed = (link: SalesbuildrLink): boolean => isLinked(link) && Boolean(link.metadata.hash);

export async function decideRecord(conn: Conn, scope: LinkScope, entity: SalesbuildrEntity, algaId: string, decision: RecordDecision): Promise<void> {
  const link = (await getLinks(conn, scope, entity, [algaId])).get(algaId);
  if (!link) throw new SalesbuildrError('not_found', 'This record is not in the Salesbuildr mapping.');
  const { name, releaseId, sent, delisted, stockHash, matchSource, externalName, batchAttempted } = link.metadata;

  if (decision.type === 'exclude') {
    await updateLink(conn, scope, link.id, { status: 'excluded', metadata: { ...link.metadata, error: null, issue: null } });
    return;
  }
  if (decision.type === 'retry') {
    if (link.status !== 'error') return;
    await updateLink(conn, scope, link.id, {
      status: isLinked(link) ? 'confirmed' : 'create',
      metadata: { ...link.metadata, hash: link.metadata.hash, error: null, issue: null },
    });
    return;
  }

  const target = decision.type === 'link' ? decision.externalId : null;
  if (target && (target.startsWith('unlinked:') || target.length > 200)) throw new SalesbuildrError('not_found', 'Choose a Salesbuildr record.');
  const same = target !== null && target === link.externalId;
  const moved: Pick<SalesbuildrLinkMetadata, 'releaseId'> = !same && wasPushed(link) ? { releaseId: link.externalId } : releaseId ? { releaseId } : {};
  if (target === null) {
    await updateLink(conn, scope, link.id, {
      externalId: unlinkedId(algaId), status: 'create', metadata: { name, batchAttempted, ...moved },
    });
    return;
  }
  const candidate = link.metadata.candidates?.find((entry) => entry.id === target);
  await updateLink(conn, scope, link.id, {
    externalId: target,
    status: 'confirmed',
    metadata: same
      ? { name, sent, delisted, stockHash, matchSource, externalName, hash: link.metadata.hash }
      : {
        name, ...moved,
        matchSource: (candidate?.source as SalesbuildrLinkMetadata['matchSource']) ?? 'manual',
        externalName: candidate?.name ?? (decision.type === 'link' ? decision.externalName : null) ?? null,
      },
  });
}

/**
 * Confirm every proposal that has exactly one candidate. A candidate two
 * AlgaPSA records share is linked once; the other stays in review.
 */
export async function confirmSingleMatches(
  conn: Conn, scope: LinkScope, entity: SalesbuildrEntity, onlyIds: string[] | null, limit = 500,
): Promise<{ confirmed: number; remaining: boolean }> {
  const query = linkQuery(conn, scope, entity).where('sync_status', 'proposed')
    .whereRaw("jsonb_array_length(metadata->'candidates') = 1").orderBy('alga_entity_id').limit(limit + 1);
  if (onlyIds) query.whereIn('alga_entity_id', onlyIds);
  const ids: string[] = await query.pluck('alga_entity_id');
  const links = await getLinks(conn, scope, entity, ids.slice(0, limit));
  let confirmed = 0;
  for (const link of links.values()) {
    const candidate = link.metadata.candidates?.[0];
    if (!candidate) continue;
    try {
      await decideRecord(conn, scope, entity, link.algaId, { type: 'link', externalId: candidate.id, externalName: candidate.name });
      confirmed += 1;
    } catch (error) {
      if (!(error instanceof SalesbuildrError && error.code === 'conflict')) throw error;
    }
  }
  // Only progress earns another round: shared candidates would loop forever.
  return { confirmed, remaining: ids.length > limit && confirmed > 0 };
}

export interface SettingsChoices {
  categories: Array<{ id: string; name: string }>;
  locations: Array<{ id: string; name: string }>;
}

export async function settingsChoices(conn: Conn, tenant: string, options: { locations: boolean }): Promise<SettingsChoices> {
  const categories = await tenantDb(conn, tenant).table('service_categories').where({ is_active: true })
    .orderBy('display_order').orderBy('category_name').select('category_id', 'category_name');
  const locations = options.locations ? await ownStockLocations(conn, tenant) : [];
  return {
    categories: categories.map((row: any) => ({ id: row.category_id, name: row.category_name })),
    locations: locations.map((row) => ({ id: row.location_id, name: row.name })),
  };
}

/** Validate settings from the screen; ids must name this tenant's own records. */
export async function validateSettings(conn: Conn, tenant: string, input: unknown): Promise<SalesbuildrSettings> {
  const parsed = salesbuildrSettingsSchema.safeParse(input);
  if (!parsed.success) throw new SalesbuildrError('invalid_settings', 'These Salesbuildr settings are not valid.');
  const settings = parsed.data;
  const categoryIds = Object.keys(settings.categoryMap);
  if (categoryIds.length) {
    const known = new Set(await tenantDb(conn, tenant).table('service_categories').whereIn('category_id', categoryIds).pluck('category_id'));
    settings.categoryMap = Object.fromEntries(Object.entries(settings.categoryMap).filter(([id]) => known.has(id)));
  }
  const own = new Set((await ownStockLocations(conn, tenant)).map((location) => location.location_id));
  const { stock } = settings;
  if (stock.locationIds) stock.locationIds = stock.locationIds.filter((id) => own.has(id));
  stock.locationMap = Object.fromEntries(Object.entries(stock.locationMap).filter(([id]) => own.has(id)));
  if (stock.enabled && stock.mode === 'total' && stock.locationIds?.length === 0) {
    throw new SalesbuildrError('invalid_settings', 'Select at least one stock location.');
  }
  return settings;
}
