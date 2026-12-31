/**
 * Screen state for the Stripe import review list. No import rules live here:
 * verdicts come from the classifier. This only turns them into one status per row
 * and decides where each row starts.
 */
import type {
  AlgaState, MatchOutcome, RowPlan, RowTarget, StripeCustomerSnapshot,
} from '@ee/lib/payments/stripeImportClassifier';
import type { BillingEmailGaps, ImportRowResult } from '@ee/lib/payments/StripeCustomerImportService';
import { parseImportCsv, resolveImportTarget } from '@ee/lib/payments/stripeImportRows';

export type ReadState =
  | { state: 'reading' }
  | { state: 'done'; snapshot: StripeCustomerSnapshot | null }
  | { state: 'failed'; error: string };

export type RowStatus = 'needs-choice' | 'ready' | 'blocked' | 'linked' | 'not-importing' | 'reading' | 'read-failed';

export const STATUS_FILTERS = ['needs-choice', 'ready', 'blocked', 'linked', 'not-importing'] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number];

export const CUSTOMER_ID_PATTERN = /^cus_[A-Za-z0-9]+$/;

/** A clear match is prefilled; anything ambiguous or unmatched waits for a choice. */
export function initialChoice(outcome: MatchOutcome | undefined): RowTarget {
  if (!outcome || outcome.kind === 'none') return { kind: 'unset' };
  if (outcome.kind === 'linked') return { kind: 'skip' };
  if (outcome.kind === 'match') return { kind: 'profile', clientId: outcome.clientId, billingProfileId: outcome.billingProfileId };
  const clients = new Set(outcome.candidates.map((candidate) => candidate.clientId));
  return clients.size === 1 ? { kind: 'unset', clientId: outcome.candidates[0].clientId } : { kind: 'unset' };
}

export function rowStatus(plan: RowPlan, read: ReadState | undefined, linked: boolean): RowStatus {
  if (plan.action === 'not-importing') return linked ? 'linked' : 'not-importing';
  if (plan.action === 'needs-choice') return 'needs-choice';
  const unread = read?.state !== 'done';
  if (plan.action === 'blocked' && !(unread && plan.reason === 'customer-not-found')) return 'blocked';
  if (read?.state === 'failed') return 'read-failed';
  if (unread) return 'reading';
  if (plan.action === 'already-imported' && linked) return 'linked';
  return 'ready';
}

/** `BillingEmailGaps` as sets, with the active profiles of each client. */
export function indexBillingEmailGaps(gaps: BillingEmailGaps, profiles: AlgaState['profiles']) {
  const activeProfiles = new Map<string, string[]>();
  for (const profile of profiles) {
    if (!profile.isActive) continue;
    activeProfiles.set(profile.clientId, [...(activeProfiles.get(profile.clientId) ?? []), profile.billingProfileId]);
  }
  return { profiles: new Set(gaps.billingProfileIds), clients: new Set(gaps.clientIds), activeProfiles };
}

/** Whether what the row is set to import to has no billing email. A warning only: it decides nothing else. */
export function missingBillingEmail(plan: RowPlan, gaps: ReturnType<typeof indexBillingEmailGaps>): boolean {
  const { target } = plan;
  switch (target.kind) {
    case 'profile':
      // No profile id: a match on a client that has no billing profile yet.
      return target.billingProfileId ? gaps.profiles.has(target.billingProfileId) : gaps.clients.has(target.clientId);
    case 'new-profile':
      return gaps.clients.has(target.clientId);
    case 'unset': {
      if (!target.clientId) return false;
      const active = gaps.activeProfiles.get(target.clientId);
      return active ? active.every((id) => gaps.profiles.has(id)) : gaps.clients.has(target.clientId);
    }
    case 'new-client':
      // From the plan: rows sharing a new client all use the first row's email.
      return !!plan.newClient && !plan.newClient.billingEmail && !plan.existingClientId;
    default:
      return false;
  }
}

/** A row whose read failed counts with the rows that cannot import. */
export const filterOf = (status: RowStatus): StatusFilter | null =>
  status === 'read-failed' ? 'blocked' : status === 'reading' ? null : status;

/**
 * Order set once, when the list loads, so rows never jump while being edited:
 * clients with a row needing a choice first, linked customers last, and the
 * customers of one client next to each other.
 */
export function initialOrder(
  customers: StripeCustomerSnapshot[],
  matches: Record<string, MatchOutcome>,
  alga: AlgaState,
): string[] {
  const names = new Map(alga.clients.map((client) => [client.clientId, client.clientName]));
  const label = (customer: StripeCustomerSnapshot) => (customer.name || customer.email || customer.id).toLowerCase();
  const rows = customers.map((customer) => {
    const outcome = matches[customer.id];
    const clientId = outcome?.kind === 'match' || outcome?.kind === 'linked' ? outcome.clientId
      : outcome?.kind === 'candidates' ? outcome.candidates[0]?.clientId : undefined;
    const rank = outcome?.kind === 'linked' ? 2 : outcome?.kind === 'match' ? 1 : 0;
    const group = (clientId && names.get(clientId)?.toLowerCase()) || label(customer);
    return { id: customer.id, rank, group, groupKey: clientId ?? customer.id, label: label(customer) };
  });
  const groupRank = new Map<string, number>();
  for (const row of rows) groupRank.set(row.groupKey, Math.min(groupRank.get(row.groupKey) ?? row.rank, row.rank));
  return rows
    .sort((a, b) => groupRank.get(a.groupKey)! - groupRank.get(b.groupKey)!
      || a.group.localeCompare(b.group) || a.groupKey.localeCompare(b.groupKey) || a.rank - b.rank || a.label.localeCompare(b.label))
    .map((row) => row.id);
}

export interface FileFill {
  /** Row id to the choice its line resolved to. */
  choices: Record<string, RowTarget>;
  /** Row id to the supplied text of lines that did not resolve. */
  notes: Record<string, string[]>;
  /** Row ids in file order. */
  ids: string[];
}

export function fillFromFile(text: string, alga: AlgaState): FileFill {
  const fill: FileFill = { choices: {}, notes: {}, ids: [] };
  const lines: Record<string, string[]> = {};
  parseImportCsv(text).forEach((raw, index) => {
    const id = raw.customerId.trim() || `line-${index + 1}`;
    const target = resolveImportTarget(raw, alga.profiles);
    const previous = fill.choices[id];
    if (!previous) fill.ids.push(id);
    lines[id] = [...(lines[id] ?? []), raw.line];
    // Two lines naming different destinations for one customer are not ours to settle.
    const contradicts = previous && JSON.stringify(previous) !== JSON.stringify(target);
    fill.choices[id] = contradicts ? { kind: 'unset' } : target;
    if (fill.choices[id].kind === 'unset' || !CUSTOMER_ID_PATTERN.test(id)) fill.notes[id] = lines[id];
  });
  return fill;
}

export const stubCustomer = (id: string): StripeCustomerSnapshot => ({
  id, email: null, name: null, currency: null, defaultPaymentMethodId: null, metadata: {}, paymentMethods: [],
});

export type ImportOutcome = { kind: 'succeeded' | 'partial' | 'none'; succeeded: number; failed: number };

/** A customer succeeded only if everything asked for it happened, auto-pay included. */
export function importOutcome(results: ImportRowResult[]): ImportOutcome {
  const ok = (result: ImportRowResult) => (result.status === 'imported' || result.status === 'unchanged')
    && result.enrollment !== 'failed' && result.enrollment !== 'not-eligible';
  const succeeded = results.filter(ok).length;
  const failed = results.length - succeeded;
  const kind = failed === 0 ? 'succeeded'
    : succeeded === 0 && !results.some((result) => result.status === 'imported') ? 'none' : 'partial';
  return { kind, succeeded, failed };
}
