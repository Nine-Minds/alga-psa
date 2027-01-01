/**
 * What the settings screen reads and decides, as plain functions over a
 * connection. The server actions authorize and call these; none of them sends
 * a write to Salesbuildr. A decision is stored on the link row and carried out
 * by the next run in the worker.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { OpportunityCloseRefusal } from '@alga-psa/types';
import {
  SALESBUILDR_OPPORTUNITY_ITEMS,
  SalesbuildrError,
  salesbuildrSettingsSchema,
  type SalesbuildrConflictChoice,
  type SalesbuildrEntity,
  type SalesbuildrLinkMetadata,
  type SalesbuildrOpportunityCode,
  type SalesbuildrOpportunityConflict,
  type SalesbuildrOpportunityItem,
  type SalesbuildrOpportunitySide,
  type SalesbuildrRecordStatus,
  type SalesbuildrSettings,
} from './contracts';
import { getInbound, seenStages } from './inbound';
import { getLinks, isLinked, linkQuery, lockLink, patchLink, unlinkedId, updateLink, type LinkScope, type SalesbuildrLink } from './links';
import { choiceRefusal, comparePair, reconcileOpportunity, seenKey, type OpportunitySnapshot } from './opportunityReconcile';
import { toAlgaOpportunity } from './opportunitySync';
import type { OpportunityRow } from './payloads';
import { ownStockLocations } from './sources';

type Conn = Knex | Knex.Transaction;

export const RECORD_FILTERS = ['all', 'review', 'pending', 'linked', 'attention', 'excluded'] as const;
export type RecordFilter = (typeof RECORD_FILTERS)[number];

export interface SalesbuildrRecordRow {
  linkId: string;
  algaId: string;
  name: string;
  /** Client name for a contact or an opportunity, SKU for a product. */
  detail: string | null;
  status: SalesbuildrRecordStatus;
  /** Null until the record is linked. */
  externalId: string | null;
  externalName: string | null;
  matchSource: string | null;
  /** How a closed AlgaPSA opportunity ended; null for everything else. */
  outcome: 'won' | 'lost' | null;
  candidates: Array<{ id: string; name: string; detail: string | null; outcome: 'won' | 'lost' | null }>;
  /** `detail` is Salesbuildr's own reason; the code is what the screen translates. */
  error: { code: string; status: number | null; detail: string | null; at: string } | null;
  issue: string | null;
  stockIssue: string | null;
  /** What both sides changed; `applying` once the admin has chosen. */
  conflict: { items: SalesbuildrOpportunityItem[]; applying: boolean } | null;
  lastSyncedAt: string | null;
}

const FILTER_STATUSES: Partial<Record<RecordFilter, SalesbuildrRecordStatus[]>> = {
  review: ['proposed', 'conflict'],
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

interface RecordLabel { name: string; detail: string | null; outcome?: 'won' | 'lost' | null }

function toRow(link: SalesbuildrLink, label: RecordLabel | undefined): SalesbuildrRecordRow {
  const { metadata } = link;
  return {
    linkId: link.id,
    algaId: link.algaId,
    name: label?.name ?? metadata.name ?? link.algaId,
    detail: label?.detail ?? null,
    status: link.status,
    externalId: isLinked(link) ? link.externalId : null,
    externalName: metadata.externalName ?? null,
    matchSource: metadata.matchSource ?? null,
    outcome: label?.outcome ?? null,
    candidates: (metadata.candidates ?? []).map(({ id, name, detail, outcome }) => ({ id, name, detail: detail ?? null, outcome: outcome ?? null })),
    error: metadata.error ? { code: metadata.error.code, status: metadata.error.status ?? null, detail: metadata.error.detail ?? null, at: metadata.error.at } : null,
    issue: metadata.issue ?? null,
    stockIssue: metadata.stockIssue ?? null,
    conflict: link.status === 'conflict' ? { items: metadata.conflict?.items ?? [], applying: Boolean(metadata.resolution) } : null,
    lastSyncedAt: link.lastSyncedAt ? new Date(link.lastSyncedAt).toISOString() : null,
  };
}

async function recordLabels(conn: Conn, tenant: string, entity: SalesbuildrEntity, ids: string[]): Promise<Map<string, RecordLabel>> {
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
  if (entity === 'opportunity') {
    const rows = await db.table('opportunities').whereIn('opportunity_id', ids).select('opportunity_id', 'title', 'client_id', 'status');
    const names = await clientNames(conn, tenant, rows.map((row: any) => row.client_id));
    return new Map(rows.map((row: any) => [row.opportunity_id, { name: row.title, detail: names.get(row.client_id) ?? null, outcome: row.status === 'open' ? null : row.status }]));
  }
  const contacts = await db.table('contacts').whereIn('contact_name_id', ids).select('contact_name_id', 'full_name', 'email', 'client_id');
  const names = await clientNames(conn, tenant, contacts.map((row: any) => row.client_id));
  return new Map(contacts.map((row: any) => [row.contact_name_id, { name: row.full_name ?? row.email ?? '', detail: names.get(row.client_id) ?? null }]));
}

async function clientNames(conn: Conn, tenant: string, ids: Array<string | null>): Promise<Map<string, string>> {
  const clientIds = [...new Set(ids.filter(Boolean))] as string[];
  if (clientIds.length === 0) return new Map();
  const rows = await tenantDb(conn, tenant).table('clients').whereIn('client_id', clientIds).select('client_id', 'client_name');
  return new Map(rows.map((row: any) => [row.client_id, row.client_name]));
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
    await updateLink(conn, scope, link.id, { status: 'excluded', metadata: { ...link.metadata, error: null, issue: null, conflict: null, blocked: null, resolution: null } });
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
    // For an opportunity this also says that the offered ones are other deals, which can then be created here.
    const separate: Pick<SalesbuildrLinkMetadata, 'separateFrom'> = entity !== 'opportunity' ? {} : {
      separateFrom: [...new Set([...link.metadata.separateFrom ?? [], ...(link.metadata.candidates ?? []).map(({ id }) => id)])],
    };
    // Only an open opportunity is created in Salesbuildr, so a closed one has nothing to wait for.
    const closed = entity === 'opportunity'
      && Boolean(await tenantDb(conn, scope.tenant).table('opportunities').where({ opportunity_id: algaId }).whereNot('status', 'open').first('opportunity_id'));
    await updateLink(conn, scope, link.id, {
      externalId: unlinkedId(algaId), status: closed ? 'excluded' : 'create', metadata: { name, batchAttempted, ...separate, ...moved },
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

// ── Opportunity conflicts ─────────────────────────────────────────────────

export interface OpportunityConflictView {
  linkId: string;
  opportunityId: string;
  opportunityNumber: string;
  title: string;
  clientName: string | null;
  alga: SalesbuildrOpportunitySide;
  remote: SalesbuildrOpportunityConflict['remote'];
  /** When Salesbuildr's values were read. */
  remoteFetchedAt: string;
  /** An earlier choice was dropped because a side moved after it. */
  changedAgain: boolean;
  items: Array<{
    item: SalesbuildrOpportunityItem;
    /** False when both sides agree, or the difference needs no decision. */
    needsChoice: boolean;
    block: { code: SalesbuildrOpportunityCode; refusal: OpportunityCloseRefusal | null } | null;
    /** Why a side cannot be kept; null when it can. */
    refusals: { alga: SalesbuildrOpportunityCode | null; salesbuildr: SalesbuildrOpportunityCode | null };
    seen: string;
  }>;
}

async function loadConflict(conn: Conn, scope: LinkScope, link: SalesbuildrLink | null, stageMap: SalesbuildrSettings['opportunities']['stageMap']): Promise<OpportunityConflictView> {
  if (!link || link.status !== 'conflict' || !link.metadata.conflict) throw new SalesbuildrError('not_found', 'This opportunity is not waiting for a decision.');
  const db = tenantDb(conn, scope.tenant);
  const row = await db.table('opportunities').where({ opportunity_id: link.algaId }).first() as (OpportunityRow & { opportunity_number: string }) | undefined;
  const record = (await getInbound<OpportunitySnapshot>(conn, scope, 'opportunity', [link.externalId])).get(link.externalId);
  if (!row || !record?.snapshot) throw new SalesbuildrError('not_found', 'This opportunity is not waiting for a decision.');
  const pair = comparePair(toAlgaOpportunity(row), record.snapshot, stageMap);
  const { items } = reconcileOpportunity(pair, { ...link.metadata, resolution: null });
  return {
    linkId: link.id,
    opportunityId: link.algaId,
    opportunityNumber: row.opportunity_number,
    title: row.title,
    clientName: (await clientNames(conn, scope.tenant, [row.client_id])).get(row.client_id) ?? null,
    alga: pair.alga,
    remote: pair.remote,
    remoteFetchedAt: new Date(record.updatedAt).toISOString(),
    changedAgain: link.metadata.conflict.changedAgain === true,
    items: SALESBUILDR_OPPORTUNITY_ITEMS.map((item) => {
      const blocked = items[item].action === 'blocked';
      return {
        item,
        needsChoice: blocked || items[item].action === 'conflict',
        block: blocked ? { code: items[item].code!, refusal: link.metadata.blocked?.[item]?.refusal ?? null } : null,
        refusals: { alga: choiceRefusal(pair, item, 'alga'), salesbuildr: choiceRefusal(pair, item, 'salesbuildr') },
        seen: seenKey(pair, item),
      };
    }),
  };
}

export async function getOpportunityConflict(
  conn: Conn, scope: LinkScope, linkId: string, stageMap: SalesbuildrSettings['opportunities']['stageMap'],
): Promise<OpportunityConflictView> {
  const algaId: string | undefined = (await linkQuery(conn, scope, 'opportunity').where({ id: linkId }).first('alga_entity_id'))?.alga_entity_id;
  const link = algaId ? (await getLinks(conn, scope, 'opportunity', [algaId])).get(algaId) ?? null : null;
  return loadConflict(conn, scope, link, stageMap);
}

export interface OpportunityResolutionInput {
  linkId: string;
  choices: Partial<Record<SalesbuildrOpportunityItem, SalesbuildrConflictChoice>>;
  loss?: { loss_reason: string; loss_notes: string | null };
  /** `seen` of every chosen item, as the dialog showed it. */
  seen: Partial<Record<SalesbuildrOpportunityItem, string>>;
}

/** Store the admin's choice. Nothing is written to either side here; the next run carries it out. */
export async function resolveOpportunityConflict(
  trx: Knex.Transaction, scope: LinkScope, input: OpportunityResolutionInput, stageMap: SalesbuildrSettings['opportunities']['stageMap'], userId: string,
): Promise<void> {
  const link = await lockLink(trx, scope, 'opportunity', { id: input.linkId });
  const view = await loadConflict(trx, scope, link, stageMap);
  const choices: OpportunityResolutionInput['choices'] = {};
  const seen: OpportunityResolutionInput['seen'] = {};
  for (const entry of view.items.filter((candidate) => candidate.needsChoice)) {
    const choice = input.choices[entry.item];
    if (!choice || (choice !== 'leave' && entry.refusals[choice])) throw new SalesbuildrError('invalid_settings', 'Choose a value for every difference.');
    if (input.seen[entry.item] !== entry.seen) throw new SalesbuildrError('configuration_changed', 'The opportunity changed since it was shown.');
    choices[entry.item] = choice;
    seen[entry.item] = entry.seen;
  }
  const losing = choices.progress === 'salesbuildr' && view.remote.status === 'lost';
  if (losing && !input.loss) throw new SalesbuildrError('invalid_settings', 'Choose a loss reason.');
  await patchLink(trx, scope, link!, { resolution: { choices, seen, ...(losing ? { loss: input.loss } : {}), by: userId, at: new Date().toISOString() } });
}

// ── Settings ──────────────────────────────────────────────────────────────

export interface SettingsChoices {
  categories: Array<{ id: string; name: string }>;
  locations: Array<{ id: string; name: string }>;
  /** Boards a ticket can be opened on for an order's materials. */
  boards: Array<{ id: string; name: string }>;
  /** Billing types a product created from an order can have. */
  serviceTypes: Array<{ id: string; name: string }>;
  /** Pipeline stages seen on opportunities read so far; the API has no list of them. */
  stages: Array<{ id: string; name: string }>;
}

export async function settingsChoices(conn: Conn, tenant: string, options: { locations: boolean }): Promise<SettingsChoices> {
  const categories = await tenantDb(conn, tenant).table('service_categories').where({ is_active: true })
    .orderBy('display_order').orderBy('category_name').select('category_id', 'category_name');
  const locations = options.locations ? await ownStockLocations(conn, tenant) : [];
  const boards = await activeBoards(conn, tenant).orderBy('board_name').select('board_id', 'board_name');
  const serviceTypes = await tenantDb(conn, tenant).table('service_types').where({ is_active: true }).orderBy('name').select('id', 'name');
  return {
    boards: boards.map((row: any) => ({ id: row.board_id, name: row.board_name })),
    serviceTypes: serviceTypes.map((row: any) => ({ id: row.id, name: row.name })),
    stages: await seenStages(conn, tenant),
    categories: categories.map((row: any) => ({ id: row.category_id, name: row.category_name })),
    locations: locations.map((row) => ({ id: row.location_id, name: row.name })),
  };
}

const activeBoards = (conn: Conn, tenant: string): Knex.QueryBuilder => tenantDb(conn, tenant).table('boards')
  .where((query: Knex.QueryBuilder) => { query.where('is_inactive', false).orWhereNull('is_inactive'); });

/**
 * Validate settings from the screen; ids must name this tenant's own records.
 * Whoever turns order intake or two-way opportunities on is remembered as the
 * user its records are created by; the screen cannot name somebody else. Saving
 * again hands the feature over when that user can no longer do it (`keeps`).
 */
export async function validateSettings(
  conn: Conn, tenant: string, input: unknown,
  author: {
    userId: string;
    current: SalesbuildrSettings;
    /** Whether the user a feature runs as can go on doing so under the new settings. */
    keeps: (feature: 'intake' | 'opportunities', next: SalesbuildrSettings) => Promise<boolean>;
  } | null = null,
): Promise<SalesbuildrSettings> {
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
  const { intake } = settings;
  if (intake.ticketBoardId && !await activeBoards(conn, tenant).where({ board_id: intake.ticketBoardId }).first('board_id')) intake.ticketBoardId = null;
  if (intake.productServiceTypeId
    && !await tenantDb(conn, tenant).table('service_types').where({ id: intake.productServiceTypeId }).first('id')) intake.productServiceTypeId = null;
  if (intake.enabled && intake.oneTimeProducts === 'ticket_materials' && !intake.ticketBoardId) {
    throw new SalesbuildrError('invalid_settings', 'Choose the board for the order tickets.');
  }
  if (intake.enabled && intake.createMissingProducts && !intake.productServiceTypeId) {
    throw new SalesbuildrError('invalid_settings', 'Choose the billing type for new products.');
  }
  const now = new Date().toISOString();
  for (const key of ['intake', 'opportunities'] as const) {
    if (!settings[key].enabled) {
      Object.assign(settings[key], { userId: null, since: null });
      continue;
    }
    const before = author?.current[key];
    const kept = before?.enabled && await author!.keeps(key, settings);
    Object.assign(settings[key], { userId: kept ? before.userId : author?.userId ?? null, since: before?.enabled ? before.since : now });
  }
  return settings;
}
