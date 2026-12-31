/**
 * `salesbuildr_inbound_records`: one row per quote or opportunity heard of from
 * Salesbuildr. A webhook leaves only a hint here; the worker fetches the record
 * and stores a reduced copy; the web app turns the copy into AlgaPSA records.
 *
 * `imported` and `ignored` quotes are final: a repeated delivery changes nothing.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { OpportunityCloseRefusal } from '@alga-psa/types';
import { safeJson, type SalesbuildrInboundKind, type SalesbuildrInboundStatus, type SalesbuildrOrderCode, type SalesbuildrStepCode } from './contracts';
import type { LinkScope } from './links';

const TABLE = 'salesbuildr_inbound_records';
export const INBOUND_PAGE_SIZE = 200;
/** A record that keeps failing for a technical reason is left for the admin after this many tries. */
export const MAX_INBOUND_ATTEMPTS = 5;
/** An apply job that died is taken over after this long; it may run for nine minutes. */
const STALE_CLAIM_MS = 10 * 60 * 1000;

type Conn = Knex | Knex.Transaction;

export interface InboundError {
  code: SalesbuildrOrderCode;
  /** The product, company or term the code is about, or Salesbuildr's own reason. Never text of ours. */
  detail?: string | null;
  at: string;
}

export interface InboundResult {
  quote_id?: string;
  quote_number?: string | null;
  contract_id?: string | null;
  so_id?: string | null;
  so_number?: string | null;
  ticket_id?: string | null;
  ticket_number?: string | null;
  materials?: number;
  opportunity_id?: string | null;
  products_created?: number;
  /** Lines that are still only on the quote. */
  open_lines?: number;
  /** Steps that did not happen. `refusal` is what a close gate asks for. */
  not_done?: Array<{ step: string; code: SalesbuildrStepCode; refusal: OpportunityCloseRefusal | null }>;
  warnings?: SalesbuildrOrderCode[];
}

export interface InboundRecord<S = Record<string, unknown>> {
  kind: SalesbuildrInboundKind;
  externalId: string;
  status: SalesbuildrInboundStatus;
  source: 'webhook' | 'poll';
  externalNumber: string | null;
  title: string | null;
  snapshot: S | null;
  snapshotHash: string | null;
  error: InboundError | null;
  result: InboundResult | null;
  attempts: number;
  lastEvent: string | null;
  reportedHash: string | null;
  processedAt: Date | null;
  updatedAt: Date;
  createdAt: Date;
}

const json = <T>(value: unknown): T | null => ((typeof value === 'string' ? safeJson(value) : value) ?? null) as T | null;

function toRecord<S>(row: Record<string, any>): InboundRecord<S> {
  return {
    kind: row.kind, externalId: row.external_id, status: row.status, source: row.source,
    externalNumber: row.external_number, title: row.title,
    snapshot: json<S>(row.snapshot), snapshotHash: row.snapshot_hash,
    error: json<InboundError>(row.error), result: json<InboundResult>(row.result),
    attempts: Number(row.attempts), lastEvent: row.last_event, reportedHash: row.reported_hash,
    processedAt: row.processed_at, updatedAt: row.updated_at, createdAt: row.created_at,
  };
}

function records(conn: Conn, scope: LinkScope, kind?: SalesbuildrInboundKind): Knex.QueryBuilder {
  return tenantDb(conn, scope.tenant).table(TABLE).where({ realm: scope.realm, ...(kind ? { kind } : {}) });
}

/** Remember that a record has to be read. Of a webhook's body only the id is kept. */
export async function saveInboundHint(
  conn: Conn, scope: LinkScope, hint: { kind: SalesbuildrInboundKind; externalId: string; source: 'webhook' | 'poll'; event: string | null; eventId?: string | null },
): Promise<void> {
  const now = new Date();
  await tenantDb(conn, scope.tenant).table(TABLE)
    .insert({
      tenant: scope.tenant, kind: hint.kind, external_id: hint.externalId, realm: scope.realm, status: 'pending_fetch', source: hint.source,
      last_event: hint.event, last_event_id: hint.eventId ?? null, created_at: now, updated_at: now,
    })
    .onConflict(['tenant', 'kind', 'external_id'])
    .merge({
      realm: scope.realm, last_event: hint.event, last_event_id: hint.eventId ?? null, updated_at: now,
      status: conn.raw(`CASE WHEN ${TABLE}.kind = 'quote' AND ${TABLE}.status IN ('imported', 'ignored') THEN ${TABLE}.status ELSE 'pending_fetch' END`),
    });
}

export interface InboundSnapshot {
  kind: SalesbuildrInboundKind;
  externalId: string;
  source: 'webhook' | 'poll';
  status: SalesbuildrInboundStatus;
  externalNumber?: string | null;
  title: string | null;
  snapshot: object;
  hash: string;
  /** Tries already used up; none when left out. */
  attempts?: number;
}

/** Store what was just fetched. An order that was imported meanwhile stays imported. */
export async function saveInboundSnapshot(conn: Conn, scope: LinkScope, input: InboundSnapshot): Promise<void> {
  const now = new Date();
  const patch = {
    realm: scope.realm, external_number: input.externalNumber ?? null, title: input.title?.slice(0, 500) ?? null,
    snapshot: JSON.stringify(input.snapshot), snapshot_hash: input.hash, error: null, claimed_at: null, attempts: input.attempts ?? 0, updated_at: now,
  };
  await tenantDb(conn, scope.tenant).table(TABLE)
    .insert({ tenant: scope.tenant, kind: input.kind, external_id: input.externalId, source: input.source, status: input.status, created_at: now, ...patch })
    .onConflict(['tenant', 'kind', 'external_id'])
    .merge({
      ...patch,
      status: conn.raw(`CASE WHEN ${TABLE}.kind = 'quote' AND ${TABLE}.status IN ('imported', 'ignored') THEN ${TABLE}.status ELSE ? END`, [input.status]),
    });
}

export async function getInbound<S>(conn: Conn, scope: LinkScope, kind: SalesbuildrInboundKind, externalIds: readonly string[]): Promise<Map<string, InboundRecord<S>>> {
  if (externalIds.length === 0) return new Map();
  const rows = await records(conn, scope, kind).whereIn('external_id', [...externalIds]);
  return new Map(rows.map((row: Record<string, any>) => [String(row.external_id), toRecord<S>(row)]));
}

export async function pageInbound<S>(
  conn: Conn, scope: LinkScope, kind: SalesbuildrInboundKind, statuses: readonly SalesbuildrInboundStatus[] | null, afterId: string | null, limit = INBOUND_PAGE_SIZE,
): Promise<InboundRecord<S>[]> {
  const query = records(conn, scope, kind).orderBy('external_id').limit(limit);
  if (statuses) query.whereIn('status', [...statuses]);
  if (afterId) query.where('external_id', '>', afterId);
  return (await query).map((row: Record<string, any>) => toRecord<S>(row));
}

/** Orders whose outcome Salesbuildr has not been told. */
export async function pageUnreported(conn: Conn, scope: LinkScope, afterId: string | null): Promise<InboundRecord[]> {
  const query = records(conn, scope, 'quote').whereIn('status', ['imported', 'attention', 'failed']).whereNull('reported_hash')
    .orderBy('external_id').limit(INBOUND_PAGE_SIZE);
  if (afterId) query.where('external_id', '>', afterId);
  return (await query).map((row: Record<string, any>) => toRecord(row));
}

export async function hasInbound(conn: Conn, scope: LinkScope, kinds: readonly SalesbuildrInboundKind[], status: SalesbuildrInboundStatus): Promise<boolean> {
  if (kinds.length === 0) return false;
  return Boolean(await records(conn, scope).whereIn('kind', [...kinds]).where({ status }).first('external_id'));
}

/** Whether an order of this opportunity has been read and not imported yet. */
export async function hasWaitingOrder(conn: Conn, scope: LinkScope, opportunityExternalId: string): Promise<boolean> {
  return Boolean(await records(conn, scope, 'quote').where({ status: 'pending_apply' })
    .whereRaw("snapshot->'opportunity'->>'id' = ?", [opportunityExternalId]).first('external_id'));
}

/** Hints no run has tried yet; one that failed waits for the next scheduled run. */
export async function hasNewHints(conn: Conn, scope: LinkScope, kinds: readonly SalesbuildrInboundKind[]): Promise<boolean> {
  if (kinds.length === 0) return false;
  return Boolean(await records(conn, scope).whereIn('kind', [...kinds]).where({ status: 'pending_fetch', attempts: 0 }).first('external_id'));
}

export async function updateInbound(
  conn: Conn, scope: LinkScope, kind: SalesbuildrInboundKind, externalId: string,
  patch: { status?: SalesbuildrInboundStatus; error?: InboundError | null; result?: InboundResult | null; attempts?: number; reportedHash?: string; processed?: boolean },
): Promise<void> {
  const now = new Date();
  await records(conn, scope, kind).where({ external_id: externalId }).update({
    ...(patch.status ? { status: patch.status, claimed_at: null } : {}),
    ...(patch.error !== undefined ? { error: patch.error ? JSON.stringify(patch.error) : null } : {}),
    ...(patch.result !== undefined ? { result: patch.result ? JSON.stringify(patch.result) : null } : {}),
    ...(patch.attempts !== undefined ? { attempts: patch.attempts } : {}),
    ...(patch.reportedHash !== undefined ? { reported_hash: patch.reportedHash } : {}),
    // Every outcome is news for Salesbuildr, whatever was reported before.
    ...(patch.processed ? { processed_at: now, reported_hash: null } : {}),
    updated_at: now,
  });
}

export async function deleteInbound(conn: Conn, scope: LinkScope, kind: SalesbuildrInboundKind, externalId: string): Promise<void> {
  await records(conn, scope, kind).where({ external_id: externalId }).delete();
}

/**
 * Claim one fetched record for import. Two apply jobs may run at once (a job's
 * singleton key does not stop a second one), so the claim is one UPDATE.
 */
export async function claimInbound<S>(conn: Conn, scope: LinkScope, kind: SalesbuildrInboundKind, externalId: string): Promise<InboundRecord<S> | null> {
  const now = new Date();
  const [row] = await records(conn, scope, kind).where({ external_id: externalId, status: 'pending_apply' })
    .where((query: Knex.QueryBuilder) => {
      query.whereNull('claimed_at').orWhere('claimed_at', '<', new Date(now.getTime() - STALE_CLAIM_MS));
    })
    .update({ claimed_at: now, attempts: conn.raw('attempts + 1') })
    .returning('*');
  return row ? toRecord<S>(row) : null;
}

/**
 * Technical failures get another try on the next run, up to the limit. An order
 * without a quote yet is read again first: it may have been cancelled since.
 */
export async function requeueFailedInbound(conn: Conn, scope: LinkScope): Promise<void> {
  const failed = () => records(conn, scope).where({ status: 'failed' }).where('attempts', '<', MAX_INBOUND_ATTEMPTS);
  await failed().where((query: Knex.QueryBuilder) => {
    query.whereNull('snapshot').orWhere((order) => order.where({ kind: 'quote' }).whereNull('result'));
  }).update({ status: 'pending_fetch', claimed_at: null, updated_at: new Date() });
  await failed().whereNotNull('snapshot').update({ status: 'pending_apply', claimed_at: null, updated_at: new Date() });
}

/** The admin's "Retry": the record is read from Salesbuildr again first. */
export async function retryInbound(conn: Conn, scope: LinkScope, externalId: string): Promise<boolean> {
  return await records(conn, scope, 'quote').where({ external_id: externalId }).whereIn('status', ['attention', 'failed', 'ignored'])
    .update({ status: 'pending_fetch', attempts: 0, claimed_at: null, updated_at: new Date() }) > 0;
}

export async function ignoreInbound(conn: Conn, scope: LinkScope, externalId: string): Promise<boolean> {
  return await records(conn, scope, 'quote').where({ external_id: externalId }).whereIn('status', ['attention', 'failed'])
    .update({ status: 'ignored', error: null, claimed_at: null, updated_at: new Date() }) > 0;
}

const stuck = (conn: Conn, scope: LinkScope): Knex.QueryBuilder =>
  records(conn, scope, 'opportunity').where({ status: 'failed' }).where('attempts', '>=', MAX_INBOUND_ATTEMPTS);

/** Opportunities the web app gave up on. They are on no list of their own, so the screen names the first few. */
export async function stuckOpportunities(conn: Conn, scope: LinkScope): Promise<{ total: number; names: string[] }> {
  const [{ count }] = await stuck(conn, scope).count('* as count');
  if (Number(count) === 0) return { total: 0, names: [] };
  const rows: Array<{ title: string | null; external_id: string }> = await stuck(conn, scope).orderBy('external_id').limit(5).select('title', 'external_id');
  return { total: Number(count), names: rows.map((row) => row.title ?? row.external_id) };
}

/** They are read from Salesbuildr again first, like an order. */
export async function retryStuckOpportunities(conn: Conn, scope: LinkScope): Promise<number> {
  return stuck(conn, scope).update({ status: 'pending_fetch', attempts: 0, claimed_at: null, updated_at: new Date() });
}

/** `onlyIds`: the orders the reader may see, or null for all of them. */
function orderRecords(conn: Conn, scope: LinkScope, onlyIds: string[] | null): Knex.QueryBuilder {
  const query = records(conn, scope, 'quote');
  return onlyIds ? query.whereIn('external_id', onlyIds) : query;
}

/** What says whose order each one is: the quote it became, or the company it names. */
export async function orderOrigins(conn: Conn, scope: LinkScope): Promise<Array<{ externalId: string; quoteId: string | null; companyId: string | null }>> {
  const rows: Array<Record<string, string | null>> = await records(conn, scope, 'quote')
    .select('external_id', conn.raw("result->>'quote_id' as quote_id"), conn.raw("snapshot->'company'->>'id' as company_id"));
  return rows.map((row) => ({ externalId: row.external_id!, quoteId: row.quote_id, companyId: row.company_id }));
}

export interface SalesbuildrOrderRow {
  externalId: string;
  number: string | null;
  title: string | null;
  company: string | null;
  link: string | null;
  status: SalesbuildrInboundStatus;
  /** It failed for a technical reason and the next sync tries it again by itself. */
  triedAgain: boolean;
  error: InboundError | null;
  result: InboundResult | null;
  receivedAt: string;
  processedAt: string | null;
}

export async function listOrders(
  conn: Conn, scope: LinkScope, options: { attentionOnly: boolean; page: number; pageSize: number; onlyIds: string[] | null },
): Promise<{ rows: SalesbuildrOrderRow[]; total: number }> {
  const base = () => {
    const query = orderRecords(conn, scope, options.onlyIds);
    if (options.attentionOnly) query.whereIn('status', ['attention', 'failed']);
    return query;
  };
  const [{ count }] = await base().count('* as count');
  const rows = await base().orderBy('created_at', 'desc').orderBy('external_id')
    .limit(options.pageSize).offset((options.page - 1) * options.pageSize);
  return {
    total: Number(count),
    rows: rows.map((row: Record<string, any>) => {
      const record = toRecord<{ company?: { name?: string | null } | null; link?: string | null }>(row);
      return {
        externalId: record.externalId, number: record.externalNumber, title: record.title,
        company: record.snapshot?.company?.name ?? null, link: record.snapshot?.link ?? null,
        status: record.status, triedAgain: record.status === 'failed' && record.attempts < MAX_INBOUND_ATTEMPTS,
        error: record.error, result: record.result,
        receivedAt: new Date(record.createdAt).toISOString(),
        processedAt: record.processedAt ? new Date(record.processedAt).toISOString() : null,
      };
    }),
  };
}

export interface OrderSummary {
  waiting: number;
  attention: number;
  imported: number;
  lastImported: { number: string | null; title: string | null; at: string; quoteId: string | null } | null;
}

export async function orderSummary(conn: Conn, scope: LinkScope, onlyIds: string[] | null): Promise<OrderSummary> {
  const counts = new Map<string, number>((await orderRecords(conn, scope, onlyIds).groupBy('status').select('status').count('* as count'))
    .map((row: Record<string, any>) => [row.status, Number(row.count)]));
  const last = await orderRecords(conn, scope, onlyIds).where({ status: 'imported' }).whereNotNull('processed_at').orderBy('processed_at', 'desc').first();
  const of = (...statuses: SalesbuildrInboundStatus[]) => statuses.reduce((sum, status) => sum + (counts.get(status) ?? 0), 0);
  return {
    waiting: of('pending_fetch', 'pending_apply'),
    attention: of('attention', 'failed'),
    imported: of('imported'),
    lastImported: last ? {
      number: last.external_number, title: last.title, at: new Date(last.processed_at).toISOString(),
      quoteId: json<InboundResult>(last.result)?.quote_id ?? null,
    } : null,
  };
}

/** Pipeline stages of the opportunities read so far; the API has no list of stages. */
export async function seenStages(conn: Conn, tenant: string): Promise<Array<{ id: string; name: string }>> {
  const rows: Array<{ id: string; name: string | null }> = await tenantDb(conn, tenant).table(TABLE).where({ kind: 'opportunity' })
    .whereRaw("snapshot->>'stageId' IS NOT NULL").groupByRaw("snapshot->>'stageId'")
    .select(conn.raw("snapshot->>'stageId' as id"), conn.raw("max(snapshot->>'stageName') as name"));
  return rows.map(({ id, name }) => ({ id, name: name ?? id })).sort((a, b) => a.name.localeCompare(b.name));
}
