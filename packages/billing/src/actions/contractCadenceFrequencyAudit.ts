'use server';

import { createTenantKnex } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth/withAuth';
import { assertMspContractBillingPermission, ContractScopeError } from '../lib/billing/contractAuthorization';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  canonicalCadenceName,
  isSupportedContractCadenceFrequency,
} from '@alga-psa/shared/billingClients/clientCadenceFrequencyRule';
import {
  countClientCadenceFrequencyMismatches,
  listClientCadenceFrequencyMismatches,
} from '@alga-psa/shared/billingClients/clientCadenceLineFrequency';
import { normalizeToMonthlyCents } from '@alga-psa/shared/billingClients/recurringMemberRate';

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
  /** What the engine actually bills it on. */
  clientBillingCycle: string;
  currencyCode: string;
  /** Line rate in minor units, charged once per CLIENT billing period. */
  periodCents: number | null;
  /** That rate normalized to a month — what the line really costs today. */
  billedMonthlyCents: number | null;
  /** What a month would cost if the authored frequency were honoured. */
  authoredMonthlyCents: number | null;
  /** False when contract cadence cannot schedule the authored frequency either. */
  contractCadenceSupported: boolean;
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
 * billing cycle of the client that owns the contract.
 *
 * The engine derives their service periods from the client's cycle and never
 * reads the line frequency, so each of these bills its full rate once per CLIENT
 * period — a "quarterly" 900.00 line on a monthly client bills 900.00 a month.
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

  const scope = {
    tenant,
    contractId: filter?.contractId,
    clientId: filter?.clientId,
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

  const mismatches = rows.map((row) => {
    const authoredFrequency = canonicalCadenceName(row.billing_frequency)!;
    const clientBillingCycle = canonicalCadenceName(row.client_billing_cycle)!;
    const periodCents = row.custom_rate == null ? null : Number(row.custom_rate);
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
      clientBillingCycle,
      currencyCode: row.currency_code,
      periodCents: hasRate ? periodCents : null,
      billedMonthlyCents: hasRate ? normalizeToMonthlyCents(periodCents, clientBillingCycle) : null,
      authoredMonthlyCents: hasRate ? normalizeToMonthlyCents(periodCents, authoredFrequency) : null,
      contractCadenceSupported: isSupportedContractCadenceFrequency(authoredFrequency),
    };
  });

  return { mismatches, totalCount };
});
