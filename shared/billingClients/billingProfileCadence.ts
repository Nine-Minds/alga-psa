import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { BillingCycleType, ISO8601String } from '@alga-psa/types';
import { getBillingPeriodForDate, type BillingSchedule } from './billingCycleAnchors';
import { CLIENT_BILLING_PROFILES_TABLE } from './billingProfiles';
import { canonicalCadenceName, profileBillingCycle } from './clientCadenceFrequencyRule';
import { buildInvoiceProfileScope, resolveRecurringLineLandingProfile } from './invoiceProfileScope';

/**
 * A billing profile's own billing cycle.
 *
 * A client-cadence line bills on the cycle of the profile whose invoice it
 * lands on: its own profile when that one bills separately, the client's
 * default profile otherwise. A profile without a cycle inherits the client's.
 * Anchors always come from the client. Contract-cadence lines keep their own
 * frequency.
 */

/** Whether [start, end) is exactly one period of `schedule`. */
export function isBillingPeriodOf(schedule: BillingSchedule, start: string, end: string): boolean {
  const period = getBillingPeriodForDate(
    `${start.slice(0, 10)}T00:00:00Z` as ISO8601String, schedule.billingCycle, schedule.anchor,
  );
  return period.periodStartDate.slice(0, 10) === start.slice(0, 10)
    && period.periodEndDate.slice(0, 10) === end.slice(0, 10);
}

export interface ProfileCadenceRow {
  billing_profile_id: string;
  is_default: boolean;
  is_active: boolean;
  bills_separately: boolean;
  billing_cycle: string | null;
}

export interface LineInvoiceProfile {
  /** The profile whose invoice the line lands on; null while the client has no default profile. */
  billingProfileId: string | null;
  isDefaultProfile: boolean;
  /** Set only when that profile's cycle differs from the client's. */
  cycleOverride: BillingCycleType | null;
}

/** Which profile's invoice each recurring line of one client lands on, and on what cycle. */
export function buildLineInvoiceProfileResolver(
  profiles: readonly ProfileCadenceRow[],
  clientBillingCycle: string | null | undefined,
): (line: { lineProfileId?: string | null; contractProfileId?: string | null }) => LineInvoiceProfile {
  const defaultProfile = profiles.find((profile) => profile.is_default);
  if (!defaultProfile) {
    return () => ({ billingProfileId: null, isDefaultProfile: true, cycleOverride: null });
  }
  const scope = buildInvoiceProfileScope({
    billingProfileId: defaultProfile.billing_profile_id,
    defaultProfileId: defaultProfile.billing_profile_id,
    separatelyBillingProfileIds: profiles
      .filter((profile) => profile.is_active && profile.bills_separately)
      .map((profile) => profile.billing_profile_id),
  });
  const clientCycle = canonicalCadenceName(clientBillingCycle) ?? 'monthly';
  return (line) => {
    const billingProfileId = resolveRecurringLineLandingProfile(line, scope);
    const cycle = profileBillingCycle(
      profiles.find((profile) => profile.billing_profile_id === billingProfileId)?.billing_cycle,
    );
    return {
      billingProfileId,
      isDefaultProfile: billingProfileId === defaultProfile.billing_profile_id,
      cycleOverride: cycle === clientCycle ? null : cycle,
    };
  };
}

export const PROFILE_CADENCE_COLUMNS = [
  'billing_profile_id', 'is_default', 'is_active', 'bills_separately', 'billing_cycle',
] as const;

export interface ProfileOwnCycle {
  billingProfileId: string;
  name: string;
  isDefault: boolean;
  billingCycle: BillingCycleType;
}

/**
 * The profiles of a client whose own cycle decides how charges on their invoice
 * are billed, default first. Whether it differs from the client's cycle is left
 * to the caller. A profile without an invoice of its own is left out.
 */
export async function listProfileOwnCycles(
  conn: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
): Promise<ProfileOwnCycle[]> {
  const profiles = await tenantDb(conn, tenant).table(CLIENT_BILLING_PROFILES_TABLE)
    .where({ client_id: clientId })
    .orderBy('is_default', 'desc')
    .orderBy('name', 'asc')
    .select('name', ...PROFILE_CADENCE_COLUMNS) as Array<ProfileCadenceRow & { name: string }>;
  const resolve = buildLineInvoiceProfileResolver(profiles, null);
  return profiles.flatMap((profile) => {
    const billingCycle = profileBillingCycle(profile.billing_cycle);
    const landing = resolve({ lineProfileId: profile.billing_profile_id });
    return billingCycle && landing.billingProfileId === profile.billing_profile_id
      ? [{ billingProfileId: profile.billing_profile_id, name: profile.name, isDefault: profile.is_default, billingCycle }]
      : [];
  });
}

type LineCycleScope = {
  clientIds?: readonly string[];
  contractLineIds?: readonly string[];
  /** The client cycle to compare with instead of the stored one, e.g. while previewing a change. */
  clientBillingCycle?: string;
  /** Settings of one profile to assume instead of the stored ones, while previewing a change to it. */
  assumedProfile?: { billing_profile_id: string } & Partial<Pick<ProfileCadenceRow, 'bills_separately' | 'billing_cycle'>>;
  /** Also answer for contract-cadence lines: the cycle each would bill on if it moved to the client's schedule. */
  includeContractCadence?: boolean;
};

/**
 * The client-cadence lines that do NOT bill on `clients.billing_cycle`, by
 * line id. Lines missing from the map follow the client.
 */
export async function loadLineCycleOverrides(
  conn: Knex | Knex.Transaction,
  tenant: string,
  scope: LineCycleScope = {},
): Promise<Map<string, BillingCycleType>> {
  const byClient = await loadLineCycleOverridesByClient(conn, tenant, scope);
  return new Map([...byClient.values()].flatMap((overrides) => [...overrides]));
}

/** `loadLineCycleOverrides`, per client. Almost every tenant answers with the first query: no profile sets a cycle. */
export async function loadLineCycleOverridesByClient(
  conn: Knex | Knex.Transaction,
  tenant: string,
  scope: LineCycleScope = {},
): Promise<Map<string, Map<string, BillingCycleType>>> {
  const byClient = new Map<string, Map<string, BillingCycleType>>();
  const db = tenantDb(conn, tenant);
  const { assumedProfile } = scope;
  const profileQuery = db.table(CLIENT_BILLING_PROFILES_TABLE);
  if (assumedProfile) {
    profileQuery.where((builder) => builder.whereNotNull('billing_cycle')
      .orWhere('billing_profile_id', assumedProfile.billing_profile_id));
  } else {
    profileQuery.whereNotNull('billing_cycle');
  }
  if (scope.clientIds) profileQuery.whereIn('client_id', [...scope.clientIds]);
  const clientIds = [...new Set((await profileQuery.select('client_id') as Array<{ client_id: string }>)
    .map((row) => row.client_id))];
  if (clientIds.length === 0) return byClient;

  const lineQuery = db.table('client_contracts as cc');
  db.tenantJoin(lineQuery, 'contract_lines as cl', 'cl.contract_id', 'cc.contract_id');
  db.tenantJoin(lineQuery, 'clients as cli', 'cli.client_id', 'cc.client_id');
  lineQuery.whereIn('cc.client_id', clientIds);
  if (!scope.includeContractCadence) {
    lineQuery.where((builder) => builder.where('cl.cadence_owner', 'client').orWhereNull('cl.cadence_owner'));
  }
  if (scope.contractLineIds) lineQuery.whereIn('cl.contract_line_id', [...scope.contractLineIds]);
  // An ended assignment of the same contract must not outvote the active one.
  const lines = await lineQuery.orderBy('cc.is_active', 'asc').select({
    contract_line_id: 'cl.contract_line_id',
    client_id: 'cc.client_id',
    line_profile_id: 'cl.billing_profile_id',
    contract_profile_id: 'cc.billing_profile_id',
    client_billing_cycle: 'cli.billing_cycle',
  }) as Array<{
    contract_line_id: string;
    client_id: string;
    line_profile_id: string | null;
    contract_profile_id: string | null;
    client_billing_cycle: string | null;
  }>;
  if (lines.length === 0) return byClient;

  const profiles = await db.table(CLIENT_BILLING_PROFILES_TABLE)
    .whereIn('client_id', clientIds)
    .select('client_id', ...PROFILE_CADENCE_COLUMNS) as Array<ProfileCadenceRow & { client_id: string }>;
  if (assumedProfile) {
    const row = profiles.find((profile) => profile.billing_profile_id === assumedProfile.billing_profile_id);
    if (row) Object.assign(row, assumedProfile);
  }
  const resolvers = new Map<string, ReturnType<typeof buildLineInvoiceProfileResolver>>();
  for (const line of lines) {
    let resolve = resolvers.get(line.client_id);
    if (!resolve) {
      resolve = buildLineInvoiceProfileResolver(
        profiles.filter((profile) => profile.client_id === line.client_id),
        scope.clientBillingCycle ?? line.client_billing_cycle,
      );
      resolvers.set(line.client_id, resolve);
    }
    const { cycleOverride } = resolve({
      lineProfileId: line.line_profile_id,
      contractProfileId: line.contract_profile_id,
    });
    const overrides = byClient.get(line.client_id) ?? new Map<string, BillingCycleType>();
    if (cycleOverride) byClient.set(line.client_id, overrides.set(line.contract_line_id, cycleOverride));
    else overrides.delete(line.contract_line_id);
  }
  return byClient;
}
