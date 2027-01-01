'use server';

import { createTenantKnex } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth/withAuth';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { assertMspContractBillingPermission, ContractScopeError } from '../lib/billing/contractAuthorization';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  canonicalCadenceName,
  isSupportedContractCadenceFrequency,
} from '@alga-psa/shared/billingClients/clientCadenceFrequencyRule';
import {
  countClientCadenceFrequencyMismatches,
  listClientCadenceFrequencyMismatches,
  listLiveClientCadenceLineIds,
  type ClientCadenceFrequencyMismatchFilter,
  type ClientCadenceFrequencyMismatchRow,
} from '@alga-psa/shared/billingClients/clientCadenceLineFrequency';
import { normalizeToMonthlyCents } from '@alga-psa/shared/billingClients/recurringMemberRate';
import { getContractMonthlyFixedValuesByContract } from '@alga-psa/shared/billingClients/contractMonthlyValue';

export type ContractCadenceFrequencyMismatch = {
  contractLineId: string;
  contractId: string;
  contractName: string | null;
  contractLineName: string | null;
  contractLineType: string | null;
  clientId: string;
  clientName: string | null;
  /** What the line says it bills on. The engine does not read it here. */
  authoredFrequency: string;
  /** What the engine actually bills it on: its billing profile's cycle, or the client's. */
  billingCycle: string;
  currencyCode: string;
  /** Resolved fixed charge in minor units; null when no current charge is established. */
  periodCents: number | null;
  /** That rate normalized to a month — what the line really costs today. */
  billedMonthlyCents: number | null;
  /** What a month would cost if the authored frequency were honoured. */
  authoredMonthlyCents: number | null;
  /** False when contract cadence cannot schedule the authored frequency either. */
  contractCadenceSupported: boolean;
  /**
   * Whether this line bills at all today. False for dormant configuration — an
   * inactive line, a deactivated contract, a deactivated client assignment, or
   * an assignment/line window that does not cover today — which still holds the
   * mismatch but is charging nobody, so no amount is asserted for it.
   */
  isCurrentlyBilling: boolean;
};

export type ContractCadenceFrequencyAudit = {
  /** At most `limit` rows: what the caller is going to show. */
  mismatches: ContractCadenceFrequencyMismatch[];
  /** How many mismatched lines exist in total, counted without reading them. */
  totalCount: number;
};

/** What the dashboard panel previews, and the ceiling on any one request. */
const DEFAULT_MISMATCH_LIMIT = 5;
const MAX_MISMATCH_LIMIT = 100;

/**
 * Client-cadence contract lines whose stored `billing_frequency` is not the
 * cycle they bill on: the client's, or their billing profile's own.
 *
 * The engine derives their service periods from that cycle and never reads the
 * line frequency, so each of these bills its full rate once per period of it — a "quarterly" 900.00 line on a monthly client bills 900.00 a month.
 * They are listed, never rewritten: an unrelated edit leaves them alone and a
 * client cycle change leaves them alone, so the only way out is an explicit
 * choice on the line (bill on the contract's own schedule at the authored
 * frequency, or confirm the rate per client period).
 *
 * Always capped: a tenant with hundreds of mismatches must not ship them all —
 * client names included — to every billing dashboard load, so the rows come
 * back limited and the total arrives as a count.
 *
 * Read-only.
 */
export const listContractCadenceFrequencyMismatches = withAuth(async (
  user,
  { tenant },
  filter?: { contractId?: string; clientId?: string; limit?: number; offset?: number },
): Promise<ContractCadenceFrequencyAudit | ReturnType<typeof permissionError>> => {
  try {
    await assertMspContractBillingPermission(user, tenant, 'read', 'read the contract frequency audit');
  } catch (error) {
    if (!(error instanceof ContractScopeError)) throw error;
    return permissionError(error.message, 'msp/billing:errors.permissions.billingRead');
  }
  const { knex } = await createTenantKnex();

  // `billing:read` says the caller may read billing, not WHOSE. A user narrowed
  // by a bundle's client rules (portfolio, selected clients) must not learn
  // other clients' names, contracts, rates or mismatch totals here, so the same
  // compiled client predicate goes onto the paged read AND the count — it is
  // part of the query, not a post-filter. A caller nothing narrows pays only
  // the one cached tenant probe.
  const clientNarrowing = await (await createClientScopeContext(knex, tenant, user)).narrowing('client', 'cli');
  const scope: ClientCadenceFrequencyMismatchFilter = {
    tenant,
    contractId: filter?.contractId,
    clientId: filter?.clientId,
    narrow: clientNarrowing.narrowed ? (query) => { clientNarrowing.apply(query); } : undefined,
  };
  const limit = Math.min(
    Math.max(1, Number.isFinite(filter?.limit) ? Math.floor(filter!.limit!) : DEFAULT_MISMATCH_LIMIT),
    MAX_MISMATCH_LIMIT,
  );
  const offset = Number.isFinite(filter?.offset) ? Math.max(0, Math.floor(filter!.offset!)) : 0;
  const [rows, totalCount] = await Promise.all([
    listClientCadenceFrequencyMismatches(knex, { ...scope, limit, offset }),
    countClientCadenceFrequencyMismatches(knex, scope),
  ]);

  // Dormant configuration is not current billing. The engine bills a line only
  // through an ACTIVE client assignment whose date window covers the invoice
  // window, and neither deactivating an assignment nor dating one in the future
  // touches the contract or line flags — so the row's own flags would report a
  // line nobody is being invoiced for as billing today. The mismatch still shows
  // — it would bill on the client's schedule once it is live — but with no
  // asserted amount and without the "bills once per ..." wording.
  const liveLineIds = await listLiveClientCadenceLineIds(knex, {
    tenant,
    contractLineIds: rows.map((row) => row.contract_line_id),
    asOfDate: new Date().toISOString().slice(0, 10),
  });
  const billsToday = (row: ClientCadenceFrequencyMismatchRow): boolean =>
    row.line_is_active && row.contract_is_active && row.contract_status === 'active'
    && liveLineIds.has(row.contract_line_id);

  const valuedRows = rows.filter((row) => row.contract_line_type === 'Fixed' && billsToday(row));
  const values = await getContractMonthlyFixedValuesByContract(
    knex, tenant, [...new Set(valuedRows.map((row) => row.contract_id))],
  );
  const valuedLineIds = new Set(valuedRows.map((row) => row.contract_line_id));

  const mismatches = rows.map((row) => {
    const authoredFrequency = canonicalCadenceName(row.billing_frequency)!;
    const billingCycle = canonicalCadenceName(row.billing_cycle)!;
    // custom_rate is only the bundle portion: unit-priced members can add to
    // it. Reuse report valuation, without changing its rate-resolution rules.
    // Variable and inactive lines stay visible, with no asserted billed amount.
    const periodCents = valuedLineIds.has(row.contract_line_id)
      ? values.get(row.contract_id)?.linePeriodCentsByLine.get(row.contract_line_id) ?? null
      : null;
    const hasRate = periodCents !== null && Number.isFinite(periodCents);
    return {
      contractLineId: row.contract_line_id,
      contractId: row.contract_id,
      contractName: row.contract_name,
      contractLineName: row.contract_line_name,
      contractLineType: row.contract_line_type,
      clientId: row.client_id,
      clientName: row.client_name,
      authoredFrequency,
      billingCycle,
      currencyCode: row.currency_code,
      periodCents: hasRate ? periodCents : null,
      billedMonthlyCents: hasRate ? normalizeToMonthlyCents(periodCents, billingCycle) : null,
      authoredMonthlyCents: hasRate ? normalizeToMonthlyCents(periodCents, authoredFrequency) : null,
      contractCadenceSupported: isSupportedContractCadenceFrequency(authoredFrequency),
      isCurrentlyBilling: billsToday(row),
    };
  });

  return { mismatches, totalCount };
});
