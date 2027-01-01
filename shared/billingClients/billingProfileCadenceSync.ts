import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { BillingCycleType } from '@alga-psa/types';
import { lockTenantBilling } from './billingMutationLock';
import { withBillingCycle } from './billingCycleAnchors';
import {
  buildLineInvoiceProfileResolver,
  loadLineCycleOverrides,
  PROFILE_CADENCE_COLUMNS,
  type ProfileCadenceRow,
} from './billingProfileCadence';
import { canonicalCadenceName } from './clientCadenceFrequencyRule';
import { relabelLineFrequencies } from './clientCadenceLineFrequency';
import { getClientBillingCycleAnchor, retireUninvoicedBillingCycles } from './billingSchedule';
import {
  previewLineCadenceMove,
  regenerateClientCadenceServicePeriodsForScheduleChange,
  type LineCadenceMovePreview,
} from './clientCadenceScheduleRegeneration';

interface ClientProfileCadence {
  /** Cycles that differ from the client's, by the profile whose invoice they drive. */
  profileCycles: Map<string, BillingCycleType>;
  lineCycles: Map<string, BillingCycleType>;
}

async function loadClientProfileCadence(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
): Promise<ClientProfileCadence> {
  const db = tenantDb(trx, tenant);
  const profiles = await db.table('client_billing_profiles')
    .where({ client_id: clientId })
    .select(...PROFILE_CADENCE_COLUMNS) as ProfileCadenceRow[];
  const profileCycles = new Map<string, BillingCycleType>();
  if (!profiles.some((profile) => profile.billing_cycle)) return { profileCycles, lineCycles: new Map() };

  const client = await db.table('clients').where({ client_id: clientId }).first('billing_cycle');
  const resolve = buildLineInvoiceProfileResolver(profiles, client?.billing_cycle);
  for (const profile of profiles) {
    const landing = resolve({ lineProfileId: profile.billing_profile_id });
    if (landing.billingProfileId && landing.cycleOverride) {
      profileCycles.set(landing.billingProfileId, landing.cycleOverride);
    }
  }
  return { profileCycles, lineCycles: await loadLineCycleOverrides(trx, tenant, { clientIds: [clientId] }) };
}

interface LineCycleMove {
  contractLineId: string;
  previousCycle: BillingCycleType;
  nextCycle: BillingCycleType;
}

/** Follow up on lines that were moved to another cycle: their recorded frequency and their unbilled periods. */
async function applyLineCycleMoves(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
  moves: readonly LineCycleMove[],
): Promise<void> {
  if (moves.length === 0) return;
  await relabelLineFrequencies(trx, tenant, moves);
  const { billingCycle, anchor } = await getClientBillingCycleAnchor(trx, tenant, clientId);
  await regenerateClientCadenceServicePeriodsForScheduleChange(trx, { tenant, clientId, billingCycle, anchor });
}

function changedKeys(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((key) => before.get(key) !== after.get(key));
}

/**
 * Run a write that can change which billing cycle a client's lines bill on (a
 * profile's settings, or a line's or contract's profile) and rebuild the
 * unbilled service periods it moved. Billed and invoice-linked periods are
 * kept, and the frequency recorded on the lines follows, exactly as when the
 * client's own cycle changes.
 *
 * The billing lock comes first, as in every other billing write, so two of
 * these queue instead of deadlocking on the profile rows.
 */
export async function withProfileCadenceSync<T>(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
  write: () => Promise<T>,
): Promise<T> {
  await lockTenantBilling(trx, tenant);
  const before = await loadClientProfileCadence(trx, tenant, clientId);
  const result = await write();
  const after = await loadClientProfileCadence(trx, tenant, clientId);

  for (const billingProfileId of changedKeys(before.profileCycles, after.profileCycles)) {
    await retireUninvoicedBillingCycles(trx, tenant, clientId, billingProfileId);
  }
  const movedLineIds = changedKeys(before.lineCycles, after.lineCycles);
  if (movedLineIds.length > 0) {
    const { billingCycle } = await getClientBillingCycleAnchor(trx, tenant, clientId);
    await applyLineCycleMoves(trx, tenant, clientId, movedLineIds.map((contractLineId) => ({
      contractLineId,
      previousCycle: before.lineCycles.get(contractLineId) ?? billingCycle,
      nextCycle: after.lineCycles.get(contractLineId) ?? billingCycle,
    })));
  }
  return result;
}

export type ProfileCadenceChangePreview = LineCadenceMovePreview & {
  previousBillingCycle: BillingCycleType;
  billingCycle: BillingCycleType;
};

/**
 * What `withProfileCadenceSync` would do to the client's lines if a profile got
 * these settings. Null when no live line changes its billing cycle: either
 * nothing the lines bill on changes, or no line follows this profile.
 */
export async function previewProfileCadenceChange(
  trx: Knex.Transaction,
  tenant: string,
  input: {
    clientId: string;
    billingProfileId: string;
    settings: { billing_cycle?: string | null; bills_separately?: boolean };
  },
): Promise<ProfileCadenceChangePreview | null> {
  const { clientId, billingProfileId, settings } = input;
  const before = await loadLineCycleOverrides(trx, tenant, { clientIds: [clientId] });
  const after = await loadLineCycleOverrides(trx, tenant, {
    clientIds: [clientId],
    assumedProfile: {
      billing_profile_id: billingProfileId,
      ...(settings.billing_cycle === undefined ? {} : { billing_cycle: settings.billing_cycle }),
      ...(settings.bills_separately === undefined ? {} : { bills_separately: settings.bills_separately }),
    },
  });
  const movedLineIds = changedKeys(before, after);
  if (movedLineIds.length === 0) return null;

  const impact = await previewLineCadenceMove(trx, {
    tenant, clientId, contractLineIds: new Set(movedLineIds), cycleOverrides: after,
  });
  if (impact.linesAffected === 0) return null;
  // One profile changed, so every moved line goes from the same cycle to the same cycle.
  const clientCycle = (await getClientBillingCycleAnchor(trx, tenant, clientId)).billingCycle;
  return {
    ...impact,
    previousBillingCycle: before.get(movedLineIds[0]) ?? clientCycle,
    billingCycle: after.get(movedLineIds[0]) ?? clientCycle,
  };
}

export interface ClientMergeCadencePlan {
  /** Lines of the merged client that bill on another cycle at the target client. */
  lineMoves: LineCycleMove[];
  /** Moved profiles whose own billing windows follow another cycle at the target client. */
  movedProfileIds: string[];
  /** The merged client's lines that will not bill on the target client's own cycle. */
  cycleOverrides: Map<string, BillingCycleType>;
}

/**
 * Which lines change their billing cycle when a client is merged into another.
 *
 * The merged client's profiles keep their settings but none of them stays the
 * default. One that does not bill separately stops deciding a cycle, and its
 * lines follow the target's default profile. A line that inherited its client's
 * cycle now inherits the target's.
 *
 * Read it before the merge writes anything. The dry run and the merge share it.
 */
export async function planClientMergeCadence(
  trx: Knex.Transaction,
  tenant: string,
  { sourceClientId, targetClientId }: { sourceClientId: string; targetClientId: string },
): Promise<ClientMergeCadencePlan> {
  const db = tenantDb(trx, tenant);
  const clientIds = [sourceClientId, targetClientId];
  const clients = await db.table('clients')
    .whereIn('client_id', clientIds)
    .select('client_id', 'billing_cycle') as Array<{ client_id: string; billing_cycle: string | null }>;
  const clientCycle = (clientId: string) => (canonicalCadenceName(
    clients.find((client) => client.client_id === clientId)?.billing_cycle,
  ) ?? 'monthly') as BillingCycleType;
  const sourceCycle = clientCycle(sourceClientId);
  const targetCycle = clientCycle(targetClientId);
  const profiles = await db.table('client_billing_profiles')
    .whereIn('client_id', clientIds)
    .select('client_id', ...PROFILE_CADENCE_COLUMNS) as Array<ProfileCadenceRow & { client_id: string }>;

  const plan: ClientMergeCadencePlan = { lineMoves: [], movedProfileIds: [], cycleOverrides: new Map() };
  if (sourceCycle === targetCycle && !profiles.some((profile) => profile.billing_cycle)) return plan;

  const sourceProfiles = profiles.filter((profile) => profile.client_id === sourceClientId);
  // The merge puts contracts without a profile of their own on the moved default.
  const movedDefaultProfileId = sourceProfiles.find((profile) => profile.is_default)?.billing_profile_id ?? null;
  const landingBefore = buildLineInvoiceProfileResolver(sourceProfiles, sourceCycle);
  const landingAfter = buildLineInvoiceProfileResolver([
    ...profiles.filter((profile) => profile.client_id === targetClientId),
    ...sourceProfiles.map((profile) => ({ ...profile, is_default: false })),
  ], targetCycle);

  for (const { billing_profile_id: lineProfileId } of sourceProfiles) {
    const before = landingBefore({ lineProfileId });
    const after = landingAfter({ lineProfileId });
    if (before.billingProfileId === lineProfileId
      && (before.cycleOverride ?? sourceCycle) !== (after.cycleOverride ?? targetCycle)) {
      plan.movedProfileIds.push(lineProfileId);
    }
  }

  const lineQuery = db.table('client_contracts as cc');
  db.tenantJoin(lineQuery, 'contract_lines as cl', 'cl.contract_id', 'cc.contract_id');
  const lines = await lineQuery
    .where('cc.client_id', sourceClientId)
    .where((builder) => builder.where('cl.cadence_owner', 'client').orWhereNull('cl.cadence_owner'))
    // An ended assignment of the same contract must not outvote the active one.
    .orderBy('cc.is_active', 'asc')
    .select({
      contract_line_id: 'cl.contract_line_id',
      line_profile_id: 'cl.billing_profile_id',
      contract_profile_id: 'cc.billing_profile_id',
    }) as Array<{ contract_line_id: string; line_profile_id: string | null; contract_profile_id: string | null }>;
  for (const line of new Map(lines.map((row) => [row.contract_line_id, row])).values()) {
    const lineProfileId = line.line_profile_id;
    const contractProfileId = line.contract_profile_id;
    const previousCycle = landingBefore({ lineProfileId, contractProfileId }).cycleOverride ?? sourceCycle;
    const { cycleOverride } = landingAfter({
      lineProfileId, contractProfileId: contractProfileId ?? movedDefaultProfileId,
    });
    if (cycleOverride) plan.cycleOverrides.set(line.contract_line_id, cycleOverride);
    const nextCycle = cycleOverride ?? targetCycle;
    if (previousCycle !== nextCycle) {
      plan.lineMoves.push({ contractLineId: line.contract_line_id, previousCycle, nextCycle });
    }
  }
  return plan;
}

/** Carry the plan out, once the profiles, contracts and billing settings belong to the target client. */
export async function applyClientMergeCadence(
  trx: Knex.Transaction,
  tenant: string,
  targetClientId: string,
  plan: ClientMergeCadencePlan,
): Promise<void> {
  for (const billingProfileId of plan.movedProfileIds) {
    await retireUninvoicedBillingCycles(trx, tenant, targetClientId, billingProfileId);
  }
  await applyLineCycleMoves(trx, tenant, targetClientId, plan.lineMoves);
}

/** The lines a merge moves from one billing cycle to another. No amount: a merge does not require access to rates. */
export type ClientMergeCycleChange = Omit<ProfileCadenceChangePreview, 'exampleLinePeriodCents'>;

/**
 * What the merge would do to the live lines of the merged client, one entry per
 * pair of cycles. Assumes every contract keeps its dates: a contract that is cut
 * over changes cycle too, but its first period starts on the cutover date.
 */
export async function previewClientMergeCadence(
  trx: Knex.Transaction,
  tenant: string,
  clients: { sourceClientId: string; targetClientId: string },
): Promise<ClientMergeCycleChange[]> {
  const { lineMoves, cycleOverrides } = await planClientMergeCadence(trx, tenant, clients);
  if (lineMoves.length === 0) return [];

  // The merged client's billing settings move only to a target that has none.
  const targetSettings = await tenantDb(trx, tenant).table('client_billing_settings')
    .where({ client_id: clients.targetClientId })
    .first('client_id');
  const target = await getClientBillingCycleAnchor(trx, tenant, clients.targetClientId);
  const clientSchedule = targetSettings ? target : withBillingCycle(
    await getClientBillingCycleAnchor(trx, tenant, clients.sourceClientId), target.billingCycle,
  );

  const linesByMove = new Map<string, LineCycleMove[]>();
  for (const move of lineMoves) {
    const key = `${move.previousCycle}|${move.nextCycle}`;
    linesByMove.set(key, [...(linesByMove.get(key) ?? []), move]);
  }
  const changes: ClientMergeCycleChange[] = [];
  for (const moves of linesByMove.values()) {
    const { exampleLinePeriodCents: _amount, ...impact } = await previewLineCadenceMove(trx, {
      tenant,
      clientId: clients.sourceClientId,
      contractLineIds: new Set(moves.map((move) => move.contractLineId)),
      cycleOverrides,
      clientSchedule,
    });
    if (impact.linesAffected === 0) continue;
    changes.push({ ...impact, previousBillingCycle: moves[0].previousCycle, billingCycle: moves[0].nextCycle });
  }
  return changes;
}
