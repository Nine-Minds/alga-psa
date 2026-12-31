import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

import {
  buildLineInvoiceProfileResolver,
  loadLineCycleOverrides,
  PROFILE_CADENCE_COLUMNS,
  type ProfileCadenceRow,
} from './billingProfileCadence';
import { canonicalCadenceName, canonicalCadenceSql } from './clientCadenceFrequencyRule';
import { getContractMonthlyFixedValuesByContract } from './contractMonthlyValue';
import {
  whereLiveClientCadenceRecurringLine,
  whereRecurringLineWindowCovers,
} from './liveClientCadenceRecurringLine';
import {
  loadPrepaidBlockPriceTerms,
  tryResolvePrepaidBlockPrice,
  type PrepaidBlockPriceTerms,
} from './prepaidBlockPrice';

/** `clients.billing_cycle`, or null when the client is unknown. */
export async function getClientBillingCycle(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string | null | undefined,
): Promise<string | null> {
  if (!clientId) return null;
  const row = (await tenantDb(conn, tenant).table('clients')
    .where({ client_id: clientId })
    .first('billing_cycle')) as { billing_cycle?: string | null } | undefined;
  return row?.billing_cycle ?? null;
}

/** What decides which profile's invoice carries a line, when the line is not stored as asked about. */
export interface LineBillingProfileRefs {
  lineProfileId?: string | null;
  contractProfileId?: string | null;
}

/**
 * The billing cycle a client-cadence line of the client bills on: the cycle of
 * the profile whose invoice carries it, the client's own otherwise. Null when
 * the client is unknown. An authored per-period rate is compared with this.
 */
export async function getClientLineBillingCycle(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string | null | undefined,
  refs: LineBillingProfileRefs = {},
): Promise<string | null> {
  const clientCycle = await getClientBillingCycle(conn, tenant, clientId);
  if (!clientId || !clientCycle) return clientCycle;
  const profiles = await tenantDb(conn, tenant).table('client_billing_profiles')
    .where({ client_id: clientId })
    .select(...PROFILE_CADENCE_COLUMNS) as ProfileCadenceRow[];
  if (!profiles.some((profile) => profile.billing_cycle)) return clientCycle;
  return buildLineInvoiceProfileResolver(profiles, clientCycle)(refs).cycleOverride ?? clientCycle;
}

/** Profiles a request puts the line, or its contract, on but has not stored yet. */
export interface RequestedBillingProfiles {
  billingProfileId?: string | null;
  contractProfileId?: string | null;
}

/**
 * `getClientLineBillingCycle` for a line of an existing contract: one already
 * stored (`contractLineId`), or a new one. Null for a template or an unowned
 * contract (then no client-cadence frequency rule applies).
 */
export async function getContractLineBillingCycle(
  conn: Knex | Knex.Transaction,
  tenant: string,
  contractId: string | null | undefined,
  line: { contractLineId?: string | null } & RequestedBillingProfiles = {},
): Promise<string | null> {
  if (!contractId) return null;
  const db = tenantDb(conn, tenant);
  const contract = (await db.table('contracts')
    .where({ contract_id: contractId })
    .first('owner_client_id')) as { owner_client_id?: string | null } | undefined;
  const clientId = contract?.owner_client_id;
  if (!clientId) return null;

  const storedLine = line.billingProfileId === undefined && line.contractLineId
    ? await db.table('contract_lines').where({ contract_line_id: line.contractLineId }).first('billing_profile_id')
    : undefined;
  const assignment = line.contractProfileId === undefined
    ? await db.table('client_contracts')
      .where({ contract_id: contractId, client_id: clientId })
      // An ended assignment of the same contract must not outvote the active one.
      .orderBy('is_active', 'desc')
      .first('billing_profile_id')
    : undefined;
  return getClientLineBillingCycle(conn, tenant, clientId, {
    lineProfileId: line.billingProfileId !== undefined ? line.billingProfileId : storedLine?.billing_profile_id,
    contractProfileId: line.contractProfileId !== undefined ? line.contractProfileId : assignment?.billing_profile_id,
  });
}

export type ClientCadenceLineRow = {
  contract_line_id: string;
  contract_id: string;
  contract_line_name: string | null;
  contract_line_type: string | null;
  billing_frequency: string | null;
  custom_rate: number | string | null;
  prepaid_issue_mode?: string | null;
};

/**
 * Client-cadence contract lines of the contracts a client owns, billing or not.
 * These are the lines whose service periods — and therefore whose per-period
 * charge — follow `clients.billing_cycle`.
 *
 * Deliberately unfiltered by lifecycle: the frequency re-label after a cycle
 * change has to reach a dormant line too, so reactivating it later does not
 * resurrect a frequency the client's schedule no longer matches. Readers that
 * state what the new cycle will CHARGE use
 * {@link listLiveClientCadenceLinesForClient} instead.
 */
export async function listClientCadenceLinesForClient(
  conn: Knex | Knex.Transaction,
  params: { tenant: string; clientId: string },
): Promise<ClientCadenceLineRow[]> {
  const db = tenantDb(conn, params.tenant);
  const query = db.table('contract_lines as cl');
  db.tenantJoin(query, 'contracts as ct', 'ct.contract_id', 'cl.contract_id');
  db.tenantJoin(query, 'contract_line_prepaid_blocks as pb', 'pb.contract_line_id', 'cl.contract_line_id', { type: 'left' });
  return (await query
    .where('cl.cadence_owner', 'client')
    .where('ct.owner_client_id', params.clientId)
    .select({
      contract_line_id: 'cl.contract_line_id',
      contract_id: 'cl.contract_id',
      contract_line_name: 'cl.contract_line_name',
      contract_line_type: 'cl.contract_line_type',
      billing_frequency: 'cl.billing_frequency',
      custom_rate: 'cl.custom_rate',
      prepaid_issue_mode: 'pb.issue_mode',
    })) as ClientCadenceLineRow[];
}

/**
 * The client-cadence lines that will actually bill on this client's schedule:
 * the live-line definition the materializer and the billing engine share
 * (`whereLiveClientCadenceRecurringLine` — assignment, contract header and line
 * all active, timing set).
 *
 * Dormant configuration — an inactive line, a line on a deactivated contract —
 * produces no service period and no charge, so it must not appear in a count
 * that tells the MSP what the new cycle will bill, nor be offered as the example
 * amount.
 *
 * Future starts remain eligible: they will bill on the new cycle. Coverage
 * that has already ended at the change boundary (today for an immediate cycle
 * change) does not. Readers that state what a line charges TODAY use
 * {@link listLiveClientCadenceLineIds} instead.
 */
export async function listLiveClientCadenceLinesForClient(
  conn: Knex | Knex.Transaction,
  params: { tenant: string; clientId: string; asOfDate?: string },
): Promise<ClientCadenceLineRow[]> {
  const asOfDate = params.asOfDate ?? new Date().toISOString().slice(0, 10);
  const db = tenantDb(conn, params.tenant);
  const query = db.table('client_contracts as cc');
  db.tenantJoin(query, 'contracts as ct', 'ct.contract_id', 'cc.contract_id');
  db.tenantJoin(query, 'contract_lines as cl', 'cl.contract_id', 'ct.contract_id');
  db.tenantJoin(query, 'contract_line_prepaid_blocks as pb', 'pb.contract_line_id', 'cl.contract_line_id', { type: 'left' });
  // DISTINCT: a contract assigned to the same client more than once would
  // otherwise count its lines twice.
  return (await whereLiveClientCadenceRecurringLine(query.andWhere('cc.client_id', params.clientId))
    .andWhere((builder) => {
      builder.whereNull('cc.end_date').orWhere('cc.end_date', '>=', asOfDate);
    })
    // Assignment ends are inclusive; authored line ends are half-open.
    .andWhere((builder) => {
      builder.whereNull('cl.end_date').orWhere('cl.end_date', '>', asOfDate);
    })
    .distinct()
    .select({
      contract_line_id: 'cl.contract_line_id',
      contract_id: 'cl.contract_id',
      contract_line_name: 'cl.contract_line_name',
      contract_line_type: 'cl.contract_line_type',
      billing_frequency: 'cl.billing_frequency',
      custom_rate: 'cl.custom_rate',
      prepaid_issue_mode: 'pb.issue_mode',
    })) as ClientCadenceLineRow[];
}

/**
 * Which of these client-cadence lines are actually billing on `asOfDate`, by the
 * live-line definition the materializer and the billing engine share
 * (`whereLiveClientCadenceRecurringLine`: client assignment, contract header and
 * line all active, timing set) AND the assignment/line date window the engine
 * loads a line through (`whereRecurringLineWindowCovers`).
 *
 * Deactivating an assignment leaves the contract and its lines active, and an
 * assignment that starts next year or ended last year is still `is_active`, so a
 * reader that states what a line bills TODAY cannot answer from the line and
 * header flags alone.
 */
export async function listLiveClientCadenceLineIds(
  conn: Knex | Knex.Transaction,
  params: { tenant: string; contractLineIds: readonly string[]; asOfDate: string },
): Promise<Set<string>> {
  if (params.contractLineIds.length === 0) return new Set();
  const db = tenantDb(conn, params.tenant);
  const query = db.table('client_contracts as cc');
  db.tenantJoin(query, 'contracts as ct', 'ct.contract_id', 'cc.contract_id');
  db.tenantJoin(query, 'contract_lines as cl', 'cl.contract_id', 'ct.contract_id');
  whereLiveClientCadenceRecurringLine(query);
  whereRecurringLineWindowCovers(query, params.asOfDate);
  // DISTINCT: a contract assigned to more than one client would otherwise
  // return the same line once per assignment.
  const rows = (await query
    .whereIn('cl.contract_line_id', [...params.contractLineIds])
    .distinct()
    .select({ contract_line_id: 'cl.contract_line_id' })) as Array<{ contract_line_id: string }>;
  return new Set(rows.map((row) => row.contract_line_id));
}

/**
 * Fixed fees and cadence-issued block fees change monthly value with the cycle.
 * Only the lines that can bill: the confirmation copy states that each counted
 * line will charge its full rate every new period, which is false of a line the
 * engine skips and of a line whose billing profile sets its own cycle.
 * `contractLineIds` asks about exactly those lines instead, whatever cycle they are on.
 */
export async function getClientCadenceRateImpact(
  conn: Knex | Knex.Transaction,
  params: { tenant: string; clientId: string; asOfDate?: string; contractLineIds?: ReadonlySet<string> },
): Promise<{ clientCadenceLineCount: number; exampleLinePeriodCents: number | null }> {
  const lines = await listLiveClientCadenceLinesForClient(conn, params);
  const cycleOverrides = params.contractLineIds
    ? null
    : await loadLineCycleOverrides(conn, params.tenant, { clientIds: [params.clientId] });
  const perPeriodLines = lines.filter((line) => (line.contract_line_type === 'Fixed'
    || line.prepaid_issue_mode === 'cadence')
    && (cycleOverrides ? !cycleOverrides.has(line.contract_line_id) : params.contractLineIds!.has(line.contract_line_id)));
  const fixedValues = await getContractMonthlyFixedValuesByContract(
    conn, params.tenant,
    [...new Set(perPeriodLines.filter((line) => line.contract_line_type === 'Fixed').map((line) => line.contract_id))],
  );
  // A cadence block fee is the block price resolved on the change boundary, so
  // a block that follows the catalog shows the price it will actually bill.
  const priceDate = params.asOfDate ?? new Date().toISOString().slice(0, 10);
  const blockLineIds = perPeriodLines
    .filter((line) => line.contract_line_type !== 'Fixed')
    .map((line) => line.contract_line_id);
  const blockPricing = blockLineIds.length > 0
    ? await loadPrepaidBlockPriceTerms(conn, params.tenant, blockLineIds)
    : new Map<string, PrepaidBlockPriceTerms>();
  const blockFeeCents = (lineId: string): number | null => {
    const terms = blockPricing.get(lineId);
    return terms ? tryResolvePrepaidBlockPrice(terms, { asOf: priceDate })?.priceCents ?? null : null;
  };
  const exampleLinePeriodCents = perPeriodLines.map((line) => line.contract_line_type === 'Fixed'
    ? fixedValues.get(line.contract_id)?.linePeriodCentsByLine.get(line.contract_line_id)
    : blockFeeCents(line.contract_line_id))
    .find((rate): rate is number => rate != null && Number.isFinite(rate) && rate > 0) ?? null;
  return { clientCadenceLineCount: perPeriodLines.length, exampleLinePeriodCents };
}

/**
 * Re-labels the frequency of the client's client-cadence lines after the client
 * moves to a new billing cycle — but ONLY the lines whose stored frequency was
 * the previous cycle, i.e. the lines that were in agreement with the schedule.
 *
 * A legacy mismatch (a "quarterly" line on a monthly client) is deliberately
 * left alone: rewriting it to the new cycle would erase the evidence of a line
 * that is being billed at a cadence nobody chose, while it keeps billing the
 * same amount. Those rows stay on the mismatch audit until an MSP resolves them
 * explicitly.
 *
 * Returns the ids of the lines that were re-labelled.
 */
export async function refreshClientCadenceLineFrequencies(
  trx: Knex.Transaction,
  params: {
    tenant: string;
    clientId: string;
    previousBillingCycle: string | null | undefined;
    nextBillingCycle: string;
  },
): Promise<string[]> {
  const previous = canonicalCadenceName(params.previousBillingCycle);
  const next = canonicalCadenceName(params.nextBillingCycle);
  if (previous === null || next === null || previous === next) return [];

  const lines = await listClientCadenceLinesForClient(trx, params);
  // A line whose billing profile sets another cycle does not move with the client.
  const cycleOverrides = await loadLineCycleOverrides(trx, params.tenant, {
    clientIds: [params.clientId],
    clientBillingCycle: next,
  });
  const lineIds = lines
    .filter((line) => canonicalCadenceName(line.billing_frequency) === previous && !cycleOverrides.has(line.contract_line_id))
    .map((line) => line.contract_line_id);
  if (lineIds.length === 0) return [];

  await tenantDb(trx, params.tenant).table('contract_lines')
    .whereIn('contract_line_id', lineIds)
    .update({ billing_frequency: next, updated_at: new Date() });

  return lineIds;
}

/**
 * The same re-label for lines that move to another cycle one by one, because
 * their billing profile or its cycle changed. A legacy mismatch is left alone here too.
 */
export async function relabelLineFrequencies(
  trx: Knex.Transaction,
  tenant: string,
  moves: ReadonlyArray<{ contractLineId: string; previousCycle: string; nextCycle: string }>,
): Promise<void> {
  if (moves.length === 0) return;
  const db = tenantDb(trx, tenant);
  const stored = await db.table('contract_lines')
    .whereIn('contract_line_id', moves.map((move) => move.contractLineId))
    .select('contract_line_id', 'billing_frequency') as Array<{ contract_line_id: string; billing_frequency: string | null }>;
  const frequencyByLine = new Map(stored.map((line) => [line.contract_line_id, canonicalCadenceName(line.billing_frequency)]));
  const lineIdsByCycle = new Map<string, string[]>();
  for (const move of moves) {
    const next = canonicalCadenceName(move.nextCycle);
    if (!next || frequencyByLine.get(move.contractLineId) !== canonicalCadenceName(move.previousCycle)) continue;
    lineIdsByCycle.set(next, [...(lineIdsByCycle.get(next) ?? []), move.contractLineId]);
  }
  for (const [next, lineIds] of lineIdsByCycle) {
    await db.table('contract_lines')
      .whereIn('contract_line_id', lineIds)
      .update({ billing_frequency: next, updated_at: new Date() });
  }
}

export type ClientCadenceFrequencyMismatchRow = ClientCadenceLineRow & {
  line_is_active: boolean;
  contract_is_active: boolean;
  contract_status: string;
  contract_name: string | null;
  client_id: string;
  client_name: string | null;
  /** The cycle the line bills on: its billing profile's when that sets one, the client's otherwise. */
  billing_cycle: string | null;
  currency_code: string;
};

export type ClientCadenceFrequencyMismatchFilter = {
  tenant: string;
  contractId?: string;
  clientId?: string;
  /**
   * The caller's client read authorization, ANDed onto the owning client
   * (`clients as cli`) before the rows are paged or counted. A caller whose
   * bundle rules narrow them to a portfolio or a selected set of clients must
   * not learn other clients' names, contracts, rates or mismatch totals from
   * this audit, so both queries carry the same predicate. A caller nothing
   * narrows passes a no-op.
   */
  narrow?: (query: Knex.QueryBuilder) => void;
};

/**
 * The mismatch predicate, built once so the list and the count cannot drift:
 * a client-cadence line whose stored frequency is not the cycle it bills on,
 * which is its billing profile's (`cycleOverrides`) or the owning client's. A
 * matching frequency is the normal case, so it never leaves the database.
 */
async function clientCadenceFrequencyMismatchQuery(
  conn: Knex | Knex.Transaction,
  params: ClientCadenceFrequencyMismatchFilter,
) {
  const cycleOverrides = await loadLineCycleOverrides(conn, params.tenant,
    params.clientId ? { clientIds: [params.clientId] } : {});
  const db = tenantDb(conn, params.tenant);
  const query = db.table('contract_lines as cl');
  db.tenantJoin(query, 'contracts as ct', 'ct.contract_id', 'cl.contract_id');
  db.tenantJoin(query, 'clients as cli', 'cli.client_id', 'ct.owner_client_id');
  query.where('cl.cadence_owner', 'client').whereNotNull('ct.owner_client_id');
  const lineIdsByCycle = new Map<string, string[]>();
  for (const [lineId, cycle] of cycleOverrides) {
    lineIdsByCycle.set(cycle, [...(lineIdsByCycle.get(cycle) ?? []), lineId]);
  }
  const clientCycle = canonicalCadenceSql('cli.billing_cycle');
  const lineCycle = lineIdsByCycle.size === 0 ? clientCycle : `(case ${
    [...lineIdsByCycle.values()]
      .map((lineIds) => `when cl.contract_line_id in (${lineIds.map(() => '?').join(', ')}) then ?`)
      .join(' ')
  } else ${clientCycle} end)`;
  query.whereRaw(
    `${canonicalCadenceSql('cl.billing_frequency')} <> ${lineCycle}`,
    [...lineIdsByCycle].flatMap(([cycle, lineIds]) => [...lineIds, cycle]),
  );
  if (params.contractId) query.where('cl.contract_id', params.contractId);
  if (params.clientId) query.where('ct.owner_client_id', params.clientId);
  // Authorization narrows what the caller may read; a requested filter only
  // narrows further, so it can never widen past this predicate.
  params.narrow?.(query);
  // Wrapped: a bare builder is thenable, so returning it would run it.
  return { query, cycleOverrides };
}

/**
 * How many mismatched lines there are, without reading any of them. A tenant
 * with hundreds of them still only ships a number to the dashboard; the panel
 * asks for the first few rows separately.
 */
export async function countClientCadenceFrequencyMismatches(
  conn: Knex | Knex.Transaction,
  params: ClientCadenceFrequencyMismatchFilter,
): Promise<number> {
  const { query } = await clientCadenceFrequencyMismatchQuery(conn, params);
  const row = (await query
    .count({ total: 'cl.contract_line_id' })
    .first()) as { total?: number | string | null } | undefined;
  return Number(row?.total ?? 0);
}

/**
 * Client-cadence lines whose stored `billing_frequency` differs from the cycle
 * they bill on. The engine bills these once per period of that cycle at the
 * line's full rate, so what they charge is not what their frequency says.
 * Read-only: nothing here rewrites a row.
 *
 * `limit` caps what crosses the wire; use
 * {@link countClientCadenceFrequencyMismatches} for the total.
 */
export async function listClientCadenceFrequencyMismatches(
  conn: Knex | Knex.Transaction,
  params: ClientCadenceFrequencyMismatchFilter & { limit?: number; offset?: number },
): Promise<ClientCadenceFrequencyMismatchRow[]> {
  const { query, cycleOverrides } = await clientCadenceFrequencyMismatchQuery(conn, params);
  query.orderBy('cl.contract_line_id');
  if (params.limit) query.limit(params.limit);
  if (params.offset) query.offset(params.offset);

  const rows = (await query.select({
    contract_line_id: 'cl.contract_line_id',
    contract_id: 'cl.contract_id',
    contract_line_name: 'cl.contract_line_name',
    contract_line_type: 'cl.contract_line_type',
    billing_frequency: 'cl.billing_frequency',
    custom_rate: 'cl.custom_rate',
    contract_name: 'ct.contract_name',
    client_id: 'cli.client_id',
    client_name: 'cli.client_name',
    billing_cycle: 'cli.billing_cycle',
    currency_code: 'ct.currency_code',
    line_is_active: 'cl.is_active',
    contract_is_active: 'ct.is_active',
    contract_status: 'ct.status',
  })) as ClientCadenceFrequencyMismatchRow[];

  // Compared in JS so the canonical spelling rule ('semi_annually' folds into
  // 'semi-annually') is the same one the authoring policy applies.
  return rows.map((row) => ({
    ...row, billing_cycle: cycleOverrides.get(row.contract_line_id) ?? row.billing_cycle,
  })).filter((row) => {
    const frequency = canonicalCadenceName(row.billing_frequency);
    const cycle = canonicalCadenceName(row.billing_cycle);
    return frequency !== null && cycle !== null && frequency !== cycle;
  });
}
