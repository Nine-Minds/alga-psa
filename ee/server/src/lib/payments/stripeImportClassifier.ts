import { isValidEmail } from '@alga-psa/validation';
import { supportsStripeAchCurrency, type StripeAchEvidence } from './stripeAchEligibility';

/**
 * Pure classifier for the Stripe customer / saved payment method import.
 *
 * This is the ONLY place the import rules live. The browser runs it on every
 * choice, the server runs it again before applying, and the server's result
 * decides. Nothing in here touches Stripe or the database: callers fetch the
 * Stripe and Alga state and pass it in.
 */

/**
 * What the reviewer chose for one Stripe customer. `unset` is "needs a choice"; a
 * `clientId` on it (even '') means the row is linking to a client whose billing
 * profile is still to be picked.
 */
export type RowTarget =
  | { kind: 'unset'; clientId?: string }
  | { kind: 'profile'; clientId: string; billingProfileId: string }
  | { kind: 'new-profile'; clientId: string; profileName: string }
  /** `profileName` is only used when the row is not the first one sharing this new client. */
  | { kind: 'new-client'; name: string; billingEmail: string; profileName: string }
  | { kind: 'skip' };

export interface ImportInputRow {
  /** Stable id for the row within one review. */
  rowId: string;
  customerId: string;
  target: RowTarget;
  /** The customer is not fully read yet: it cannot import, so it never takes a shared new client's default profile. */
  pending?: boolean;
}

export interface StripePaymentMethodSnapshot {
  id: string;
  type: string;
  /** Unix seconds; newest-first ordering picks the default. */
  created: number;
  card?: {
    brand: string;
    last4: string;
    expMonth: number;
    expYear: number;
    fingerprint: string | null;
  };
  bank?: {
    customerId: string | null;
    name: string | null;
    last4: string | null;
    accountType: string | null;
    fingerprint: string | null;
    evidence: StripeAchEvidence;
  };
  allowRedisplay?: string | null;
  metadata: Record<string, string>;
  /** True when a succeeded SetupIntent/PaymentIntent proves the card was saved for off-session use. */
  offSessionEvidence: boolean;
}

export interface StripeCustomerSnapshot {
  id: string;
  deleted?: boolean;
  email: string | null;
  name: string | null;
  currency: string | null;
  defaultPaymentMethodId: string | null;
  metadata: Record<string, string>;
  paymentMethods: StripePaymentMethodSnapshot[];
}

export interface AlgaClientState {
  clientId: string;
  clientName: string;
  isInactive: boolean;
  /** Lower-case ISO currency the client bills in, or null when not configured. */
  currency: string | null;
}

export interface AlgaProfileState {
  clientId: string;
  billingProfileId: string;
  clientName: string;
  profileName: string;
  isActive: boolean;
  isDefault?: boolean;
  /** Lower-case ISO currency the profile bills in, or null when not configured. */
  currency: string | null;
}

export interface AlgaPaymentMethodState {
  paymentMethodId: string;
  externalPaymentMethodId: string;
  clientId: string;
  billingProfileId: string;
  isDefault: boolean;
  isDeleted: boolean;
  status: string;
  type?: string;
  mandateId?: string | null;
}

export interface AlgaState {
  tenantId: string;
  /** The tenant's verified Stripe account. Both runs of the classifier need the same value. */
  accountId: string;
  clients: AlgaClientState[];
  profiles: AlgaProfileState[];
  mappings: Array<{ clientId: string; billingProfileId: string; customerId: string }>;
  paymentMethods: AlgaPaymentMethodState[];
  enrolledProfileIds: string[];
  /** Upper-case ISO codes the provider can charge. */
  supportedCurrencies: string[];
  now: Date;
  /** Lower-case currency `createClientWithDefaults` would give a new client. */
  newClientCurrency: string;
  /** Records an earlier, unfinished import created for a customer. */
  pendingImports: Array<{ customerId: string; clientId: string; billingProfileId: string }>;
  permissions: { createClient: boolean; createProfile: boolean };
}

export type RowAction = 'adopt' | 'already-imported' | 'blocked' | 'needs-choice' | 'not-importing';
export type MethodAction = 'import' | 'already-imported' | 'conflict' | 'skip';

export type RowReason =
  | 'invalid-customer-id'
  | 'customer-not-found'
  | 'customer-deleted'
  | 'client-not-found'
  | 'client-inactive'
  | 'profile-not-found'
  | 'profile-inactive'
  | 'currency-not-configured'
  | 'currency-unsupported'
  | 'duplicate-customer-in-input'
  | 'duplicate-profile-in-input'
  | 'duplicate-profile-name-in-input'
  | 'customer-claimed-by-other'
  | 'customer-import-in-progress'
  | 'customer-metadata-owned-by-other'
  | 'profile-mapped-to-other-customer'
  | 'client-name-required'
  | 'client-name-taken'
  | 'client-name-inactive'
  | 'profile-name-required'
  | 'profile-name-taken'
  | 'invalid-billing-email'
  | 'shared-client-email-invalid'
  | 'permission-create-client'
  | 'permission-create-profile';

export type MethodReason = 'unsupported-method' | 'expired-card' | 'method-claimed-elsewhere'
  | 'bank-authorization-update-required' | NonNullable<StripeAchEvidence['reason']>;

export type RowWarning = 'no-payment-methods' | 'customer-currency-mismatch' | 'no-importable-method';

export interface MethodPlan {
  externalPaymentMethodId: string;
  action: MethodAction;
  reason?: MethodReason;
  type: string;
  brand: string | null;
  last4: string | null;
  expMonth: string | null;
  expYear: string | null;
  fingerprint: string | null;
  /** The importable payment method that will become (or already is) the profile default via this import. */
  setAsDefault: boolean;
  /** Imported, but nothing proves it was saved for off-session use: expect SCA challenges. */
  scaRisk: boolean;
  allowRedisplay: string | null;
  needsMetadataStamp: boolean;
  bankName?: string | null;
  bank?: StripePaymentMethodSnapshot['bank'];
  usdRequiredForAutopay?: boolean;
}

export interface RowPlan {
  rowId: string;
  target: RowTarget;
  /** For records still to be created these are placeholders starting with `new:`. */
  clientId: string;
  billingProfileId: string;
  customerId: string;
  action: RowAction;
  reason?: RowReason;
  warnings: RowWarning[];
  /** Set when the client is still to be created; name and email are those of the first row sharing it. */
  newClient?: { name: string; billingEmail: string; primary: boolean };
  /** Set when this row creates an additional billing profile. */
  newProfileName?: string;
  /** The existing client that already has the requested new client name. */
  existingClientId?: string;
  /** Other rows of this review involved in a blocking rule. */
  conflictsWith?: string[];
  /** Other rows of this review sharing the same new client. */
  sharedWith?: string[];
  currency: string | null;
  customerEmail: string | null;
  customerName: string | null;
  /** Alga names for the review table; null when the client/profile did not resolve. */
  clientName: string | null;
  profileName: string | null;
  /** Step 1 of adoption: Stripe customer metadata still needs stamping. */
  needsCustomerStamp: boolean;
  /** Step 2 of adoption: client_payment_customers row still needs writing. */
  needsMapping: boolean;
  methods: MethodPlan[];
  /** Stripe pm_ id of the payment method enrollment would use (new default, or the profile's existing usable default). */
  enrollmentExternalPaymentMethodId: string | null;
  alreadyEnrolled: boolean;
  /** An operator may attest and enroll this row. */
  enrollable: boolean;
}

export interface ImportPlan {
  rows: RowPlan[];
}

const CUSTOMER_ID = /^cus_[A-Za-z0-9]+$/;

export function importMetadata(tenantId: string, clientId: string, billingProfileId: string, accountId: string): Record<string, string> {
  return { tenant_id: tenantId, client_id: clientId, billing_profile_id: billingProfileId, stripe_account_id: accountId, source: 'alga_import' };
}

/** Metadata that needs no new stamp (source is informational only). */
function metadataMatches(metadata: Record<string, string>, tenantId: string, accountId: string, clientId: string, billingProfileId: string): boolean {
  return metadata.tenant_id === tenantId && metadata.stripe_account_id === accountId &&
    metadata.client_id === clientId && metadata.billing_profile_id === billingProfileId;
}

export type OwnershipOf = 'owned' | 'unclaimed' | 'claimed-by-other';

export function ownershipOf(metadata: Record<string, string>, tenantId: string, accountId: string, clientId?: string, billingProfileId?: string): OwnershipOf {
  if (metadata.stripe_account_id !== undefined && metadata.stripe_account_id !== accountId) return 'claimed-by-other';
  if (metadata.tenant_id && metadata.tenant_id !== tenantId) return 'claimed-by-other';
  if (clientId && metadata.client_id && metadata.client_id !== clientId) return 'claimed-by-other';
  if (billingProfileId && metadata.billing_profile_id && metadata.billing_profile_id !== billingProfileId) return 'claimed-by-other';
  if (metadata.tenant_id === tenantId && metadata.stripe_account_id === accountId && !!accountId) return 'owned';
  return 'unclaimed';
}

function isExpired(card: { expMonth: number; expYear: number }, now: Date): boolean {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;
  return card.expYear < year || (card.expYear === year && card.expMonth < month);
}

const normalized = (value: string) => value.trim().toLowerCase();
const profileKey = (clientId: string, profileId: string) => `${clientId}:${profileId}`;
/** Code-unit order: the browser and the server may run in different locales and must sort alike. */
const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function indexAlga(alga: AlgaState) {
  const profiles = new Map(alga.profiles.map((profile) => [profileKey(profile.clientId, profile.billingProfileId), profile]));
  const profilesByClient = new Map<string, AlgaProfileState[]>();
  for (const profile of alga.profiles) {
    const list = profilesByClient.get(profile.clientId) ?? [];
    list.push(profile);
    profilesByClient.set(profile.clientId, list);
  }
  return {
    profiles,
    profilesByClient,
    clients: new Map(alga.clients.map((client) => [client.clientId, client])),
    clientsByName: new Map(alga.clients.map((client) => [normalized(client.clientName), client])),
    methodByExternal: new Map(alga.paymentMethods.map((method) => [method.externalPaymentMethodId, method])),
  };
}

type AlgaIndex = ReturnType<typeof indexAlga>;

/** Where one row would land, before anything Stripe says is considered. */
interface Destination {
  clientId: string;
  billingProfileId: string;
  clientName: string | null;
  profileName: string | null;
  currency: string | null;
  newClient?: RowPlan['newClient'];
  newProfileName?: string;
  existingClientId?: string;
  blocked?: RowReason;
  incomplete?: RowReason;
}

const nowhere: Destination = { clientId: '', billingProfileId: '', clientName: null, profileName: null, currency: null };

function destinationOf(row: ImportInputRow, alga: AlgaState, index: AlgaIndex): Destination {
  const { target } = row;
  if (target.kind === 'profile') {
    const profile = index.profiles.get(profileKey(target.clientId, target.billingProfileId));
    const at = { ...nowhere, clientId: target.clientId, billingProfileId: target.billingProfileId };
    if (!profile) return { ...at, blocked: 'profile-not-found' };
    const named = { ...at, clientName: profile.clientName, profileName: profile.profileName, currency: profile.currency };
    if (!profile.isActive) return { ...named, blocked: 'profile-inactive' };
    // A client that is already linked to this customer stays updatable even when archived.
    const linked = alga.mappings.some((mapping) => mapping.customerId === row.customerId && mapping.billingProfileId === target.billingProfileId);
    if (index.clients.get(target.clientId)?.isInactive && !linked) return { ...named, blocked: 'client-inactive' };
    return named;
  }
  if (target.kind === 'new-profile') {
    const client = index.clients.get(target.clientId);
    const name = target.profileName.trim();
    const at: Destination = { ...nowhere, clientId: target.clientId, billingProfileId: `new:${row.rowId}`,
      clientName: client?.clientName ?? null, profileName: name || null, currency: client?.currency ?? null, newProfileName: name };
    if (!alga.permissions.createProfile) return { ...at, blocked: 'permission-create-profile' };
    if (!client) return { ...at, blocked: 'client-not-found' };
    if (client.isInactive) return { ...at, blocked: 'client-inactive' };
    if (!name) return { ...at, incomplete: 'profile-name-required' };
    const existing = index.profilesByClient.get(client.clientId) ?? [];
    // A client without any profile gets its default, named after the client, alongside this one.
    const taken = existing.length > 0 ? existing.map((profile) => profile.profileName) : [client.clientName];
    if (taken.some((other) => normalized(other) === normalized(name))) return { ...at, blocked: 'profile-name-taken' };
    return at;
  }
  if (target.kind === 'new-client') {
    const name = target.name.trim();
    const billingEmail = target.billingEmail.trim();
    const at: Destination = { ...nowhere, clientId: `new:${normalized(name)}`, billingProfileId: `new:${row.rowId}`,
      clientName: name || null, profileName: name || null, currency: alga.newClientCurrency,
      newClient: { name, billingEmail, primary: true } };
    if (!alga.permissions.createClient) return { ...at, blocked: 'permission-create-client' };
    if (!name) return { ...at, incomplete: 'client-name-required' };
    const existing = index.clientsByName.get(normalized(name));
    if (existing) {
      return { ...at, existingClientId: existing.clientId, blocked: existing.isInactive ? 'client-name-inactive' : 'client-name-taken' };
    }
    return at;
  }
  return nowhere;
}

interface SetIssue { reason: RowReason; conflictsWith: string[] }

/** What Stripe says that rules a row out at its destination, whatever the other rows do. */
function customerBlock(
  customerId: string,
  destination: Destination,
  customer: StripeCustomerSnapshot | undefined,
  alga: AlgaState,
): RowReason | undefined {
  if (!CUSTOMER_ID.test(customerId)) return 'invalid-customer-id';
  if (!customer) return 'customer-not-found';
  if (customer.deleted) return 'customer-deleted';
  if (!destination.currency) return 'currency-not-configured';
  if (!alga.supportedCurrencies.includes(destination.currency.toUpperCase())) return 'currency-unsupported';
  const { clientId, billingProfileId } = destination;
  if (alga.mappings.some((mapping) => mapping.customerId === customerId &&
    (mapping.clientId !== clientId || mapping.billingProfileId !== billingProfileId))) return 'customer-claimed-by-other';
  if (ownershipOf(customer.metadata, alga.tenantId, alga.accountId, clientId, billingProfileId) === 'claimed-by-other') return 'customer-metadata-owned-by-other';
  return undefined;
}

/**
 * Rules that depend on the chosen rows together. Also decides which row of each
 * shared new client takes its default billing profile (the first whose Stripe
 * customer and set rules allow it to import) and rewrites the others' destinations to additional, named profiles.
 */
function applySetRules(
  rows: ImportInputRow[],
  destinations: Map<string, Destination>,
  customers: Map<string, StripeCustomerSnapshot>,
  alga: AlgaState,
) {
  const issues = new Map<string, SetIssue>();
  const shared = new Map<string, string[]>();
  const chosen = rows.filter((row) => row.target.kind !== 'skip' && row.target.kind !== 'unset');
  const groups = (members: ImportInputRow[], key: (row: ImportInputRow) => string | null) => {
    const out = new Map<string, ImportInputRow[]>();
    for (const row of members) {
      const value = key(row);
      if (value === null) continue;
      const list = out.get(value) ?? [];
      list.push(row);
      out.set(value, list);
    }
    return [...out.values()];
  };
  const flag = (members: ImportInputRow[], reason: RowReason) => {
    if (members.length < 2) return;
    for (const row of members) {
      if (!issues.has(row.rowId)) issues.set(row.rowId, { reason, conflictsWith: members.filter((m) => m !== row).map((m) => m.rowId) });
    }
  };

  // One cus_ maps to exactly one (client, profile): the schema has no unique index to enforce it.
  groups(chosen, (row) => row.customerId).forEach((members) => flag(members, 'duplicate-customer-in-input'));
  groups(chosen, (row) => {
    const { target } = row;
    return target.kind === 'profile' ? profileKey(target.clientId, target.billingProfileId) : null;
  }).forEach((members) => flag(members, 'duplicate-profile-in-input'));

  for (const members of groups(chosen, (row) => (row.target.kind === 'new-client' && row.target.name.trim() ? normalized(row.target.name) : null))) {
    // The screen sends only rows that can import, so a row that cannot must not shape the others.
    const stripeBlock = (row: ImportInputRow) =>
      customerBlock(row.customerId, destinations.get(row.rowId)!, customers.get(row.customerId), alga);
    const usable = (row: ImportInputRow) =>
      !row.pending && !destinations.get(row.rowId)!.blocked && !issues.has(row.rowId) && !stripeBlock(row);
    const primary = members.find(usable) ?? members[0];
    const first = destinations.get(primary.rowId)!;
    for (const row of members) {
      shared.set(row.rowId, members.filter((m) => m !== row).map((m) => m.rowId));
      if (row === primary || row.target.kind !== 'new-client') continue;
      const destination = destinations.get(row.rowId)!;
      const name = row.target.profileName.trim();
      const next: Destination = { ...destination, clientName: first.clientName, profileName: name || null, newProfileName: name,
        newClient: { ...first.newClient!, primary: false } };
      // Say why this row can never import before asking for its profile name.
      next.blocked ??= stripeBlock(row);
      if (!next.blocked && !alga.permissions.createProfile) next.blocked = 'permission-create-profile';
      if (!next.blocked && !name) next.incomplete = 'profile-name-required';
      if (!next.blocked && name && normalized(name) === normalized(first.newClient!.name)) next.blocked = 'profile-name-taken';
      destinations.set(row.rowId, next);
    }
    // The primary is the one row whose email is used. It stays primary while the address is being
    // typed, and the rows sharing its client wait for it.
    const email = first.newClient!.billingEmail;
    if (!first.blocked && !stripeBlock(primary) && email && !isValidEmail(email)) {
      destinations.set(primary.rowId, { ...first, blocked: 'invalid-billing-email' });
      for (const row of members) {
        if (row !== primary && !issues.has(row.rowId)) {
          issues.set(row.rowId, { reason: 'shared-client-email-invalid', conflictsWith: [primary.rowId] });
        }
      }
    }
  }

  groups(chosen, (row) => {
    const destination = destinations.get(row.rowId)!;
    return destination.newProfileName ? `${destination.clientId}\n${normalized(destination.newProfileName)}` : null;
  }).forEach((members) => flag(members, 'duplicate-profile-name-in-input'));

  return { issues, shared };
}

/** Rules that depend on one customer and one destination. */
function rowFacts(
  row: ImportInputRow,
  destination: Destination,
  issue: SetIssue | undefined,
  customer: StripeCustomerSnapshot | undefined,
  alga: AlgaState,
  index: AlgaIndex,
): RowPlan {
  const plan: RowPlan = {
    rowId: row.rowId, target: row.target, customerId: row.customerId,
    clientId: destination.clientId, billingProfileId: destination.billingProfileId,
    clientName: destination.clientName, profileName: destination.profileName,
    ...(destination.newClient ? { newClient: destination.newClient } : {}),
    ...(destination.newProfileName !== undefined ? { newProfileName: destination.newProfileName } : {}),
    ...(destination.existingClientId ? { existingClientId: destination.existingClientId } : {}),
    action: 'blocked', warnings: [], currency: destination.currency,
    customerEmail: customer?.email ?? null, customerName: customer?.name ?? null,
    needsCustomerStamp: false, needsMapping: false, methods: [], enrollmentExternalPaymentMethodId: null,
    alreadyEnrolled: false, enrollable: false,
  };

  if (row.target.kind === 'skip') return { ...plan, action: 'not-importing' };
  if (!CUSTOMER_ID.test(row.customerId)) return { ...plan, reason: 'invalid-customer-id' };
  if (row.target.kind === 'unset') return { ...plan, action: 'needs-choice' };
  if (destination.blocked) return { ...plan, reason: destination.blocked };
  if (destination.incomplete) return { ...plan, action: 'needs-choice', reason: destination.incomplete };
  if (issue) return { ...plan, reason: issue.reason, conflictsWith: issue.conflictsWith };
  const stripeReason = customerBlock(row.customerId, destination, customer, alga);
  if (stripeReason) return { ...plan, reason: stripeReason };
  // customerBlock has ruled out a missing customer and a missing currency.
  if (!customer || !destination.currency) return plan;

  const profile = { currency: destination.currency };
  const base = { currency: profile.currency, customerEmail: customer.email, customerName: customer.name };
  const at = { clientId: destination.clientId, billingProfileId: destination.billingProfileId };

  const profileMapping = alga.mappings.find((mapping) => mapping.clientId === at.clientId && mapping.billingProfileId === at.billingProfileId);
  if (profileMapping && profileMapping.customerId !== row.customerId) return { ...plan, reason: 'profile-mapped-to-other-customer' };

  const warnings: RowWarning[] = [];
  if (customer.currency && customer.currency.toLowerCase() !== profile.currency.toLowerCase()) warnings.push('customer-currency-mismatch');

  const profileMethods = alga.paymentMethods.filter((method) => method.billingProfileId === at.billingProfileId &&
    method.clientId === at.clientId && !method.isDeleted);
  const existingDefault = profileMethods.find((method) => method.isDefault);
  const usd = supportsStripeAchCurrency(profile.currency);
  const methods: MethodPlan[] = [];
  const sorted = [...customer.paymentMethods].sort((a, b) => b.created - a.created || byCodeUnit(a.id, b.id));
  for (const method of sorted) {
    const stamped = metadataMatches(method.metadata, alga.tenantId, alga.accountId, at.clientId, at.billingProfileId);
    const bank = method.type === 'us_bank_account' ? method.bank : undefined;
    const common = {
      externalPaymentMethodId: method.id, type: method.type,
      brand: method.card?.brand ?? null, last4: method.card?.last4 ?? bank?.last4 ?? null,
      expMonth: method.card ? String(method.card.expMonth) : null, expYear: method.card ? String(method.card.expYear) : null,
      fingerprint: method.card?.fingerprint ?? bank?.fingerprint ?? null, setAsDefault: false, scaRisk: false,
      allowRedisplay: method.allowRedisplay ?? null, needsMetadataStamp: false,
      ...(bank ? { bank, bankName: bank.name, usdRequiredForAutopay: !usd } : {}),
    };
    if (!bank && (method.type !== 'card' || !method.card)) {
      methods.push({ ...common, action: 'skip', reason: method.type === 'us_bank_account' ? 'bank-verification-unproven' : 'unsupported-method' });
      continue;
    }
    const existing = index.methodByExternal.get(method.id);
    const differentOwner = existing && (existing.clientId !== at.clientId || existing.billingProfileId !== at.billingProfileId);
    if ((differentOwner && (bank || !existing.isDeleted))
      || ownershipOf(method.metadata, alga.tenantId, alga.accountId, at.clientId, at.billingProfileId) === 'claimed-by-other') {
      methods.push({ ...common, action: 'conflict', reason: 'method-claimed-elsewhere' });
      continue;
    }
    if (bank) {
      if (bank.customerId !== customer.id && !(bank.customerId === null && bank.evidence.verification === 'pending')) {
        methods.push({ ...common, action: 'skip', reason: 'bank-not-attached' });
        continue;
      }
      if (bank.evidence.verification !== 'verified' || !bank.last4 || !bank.evidence.authorization) {
        methods.push({ ...common, action: 'skip', reason: bank.evidence.reason ?? 'bank-verification-unproven' });
        continue;
      }
      if (existing && (existing.status !== 'active' || existing.isDeleted
        || existing.mandateId !== bank.evidence.authorization.mandateId)) {
        methods.push({ ...common, action: 'skip', reason: 'bank-authorization-update-required' });
        continue;
      }
    }
    const scaRisk = !bank && !method.offSessionEvidence;
    if (existing && !existing.isDeleted) {
      methods.push({ ...common, action: 'already-imported', needsMetadataStamp: !stamped, scaRisk });
      continue;
    }
    if (method.card && isExpired(method.card, alga.now)) {
      methods.push({ ...common, action: 'skip', reason: 'expired-card' });
      continue;
    }
    methods.push({ ...common, action: 'import', needsMetadataStamp: !stamped, scaRisk });
  }

  const candidates = methods.filter((method) => !method.usdRequiredForAutopay && (method.action === 'import' || method.action === 'already-imported'));
  // Keep the profile's local default. For an unconfigured profile, use the
  // Stripe customer default if eligible, then the newest eligible method.
  let defaultExternalId: string | null = null;
  if (!existingDefault) {
    const preferred = candidates.find((method) => method.externalPaymentMethodId === customer.defaultPaymentMethodId) ?? candidates[0];
    if (preferred) {
      defaultExternalId = preferred.externalPaymentMethodId;
      preferred.setAsDefault = true;
    }
  }
  // The local default is enrollable only when the verified account still shows it, unclaimed by anyone else.
  const existingDefaultUsable = existingDefault?.status === 'active'
    && candidates.some((method) => method.externalPaymentMethodId === existingDefault.externalPaymentMethodId);
  const enrollmentExternalPaymentMethodId = defaultExternalId ?? (existingDefaultUsable ? existingDefault.externalPaymentMethodId : null);

  if (customer.paymentMethods.length === 0) warnings.push('no-payment-methods');
  else if (methods.every((method) => method.action === 'skip' || method.action === 'conflict')) warnings.push('no-importable-method');

  const needsCustomerStamp = !metadataMatches(customer.metadata, alga.tenantId, alga.accountId, at.clientId, at.billingProfileId);
  const needsMapping = !profileMapping;
  const pendingMethods = methods.some((method) => method.action === 'import' || (method.action === 'already-imported' && method.needsMetadataStamp));
  const pending = needsCustomerStamp || needsMapping || pendingMethods || defaultExternalId !== null;
  const alreadyEnrolled = alga.enrolledProfileIds.includes(at.billingProfileId);

  return {
    ...plan, action: pending ? 'adopt' : 'already-imported', warnings, ...base,
    needsCustomerStamp, needsMapping, methods, enrollmentExternalPaymentMethodId, alreadyEnrolled,
    enrollable: !alreadyEnrolled && enrollmentExternalPaymentMethodId !== null,
  };
}

export function classifyImport(input: {
  rows: ImportInputRow[];
  customers: StripeCustomerSnapshot[];
  alga: AlgaState;
}): ImportPlan {
  const { alga, rows } = input;
  const index = indexAlga(alga);
  const customers = new Map(input.customers.map((customer) => [customer.id, customer]));
  const destinations = new Map(rows.map((row) => [row.rowId, destinationOf(row, alga, index)]));
  const { issues, shared } = applySetRules(rows, destinations, customers, alga);
  return {
    rows: rows.map((row) => {
      const plan = rowFacts(row, destinations.get(row.rowId)!, issues.get(row.rowId), customers.get(row.customerId), alga, index);
      const sharedWith = shared.get(row.rowId);
      return sharedWith?.length ? { ...plan, sharedWith } : plan;
    }),
  };
}

/** FNV-1a over a key-sorted rendering; runs in the browser, unlike node:crypto. */
function hash(text: string, seed: number): string {
  let value = seed;
  for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return value.toString(16).padStart(8, '0');
}

const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => byCodeUnit(a, b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
};

/**
 * What the reviewer saw for one row, as a short string. Computed over redacted
 * inputs on both sides, so browser and server agree. The fields naming other rows
 * are left out: they depend on rows that are not being imported.
 */
export function rowFingerprint(plan: RowPlan): string {
  const { conflictsWith: _conflicts, sharedWith: _shared, ...reviewed } = plan;
  const text = canonical(reviewed);
  return `${hash(text, 0x811c9dc5)}${hash(text, 0x050c5d1f)}`;
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

export interface MatchCandidate {
  clientId: string;
  /** Empty when the client has no billing profile yet. */
  billingProfileId: string;
  clientName: string;
  profileName: string;
  /** Billing recipient email, if the client has one. */
  email: string | null;
  /** True when the profile already has a customer mapping; it is never proposed. */
  mapped: boolean;
  clientInactive?: boolean;
  /** Active profiles the client has; email matches only resolve when there is exactly one. */
  clientActiveProfileCount: number;
}

/** `metadata` and `earlier-import` are records AlgaPSA itself wrote; they outrank email and name. */
export type MatchedBy = 'metadata' | 'earlier-import' | 'email' | 'name';

export type CandidateReason =
  | 'multiple-clients'
  | 'multiple-profiles'
  | 'multiple-customers'
  | 'profile-taken'
  | 'client-inactive'
  | 'no-profile';

export type MatchOutcome =
  | { kind: 'linked'; clientId: string; billingProfileId: string }
  | { kind: 'match'; matchedBy: MatchedBy; clientId: string; billingProfileId: string }
  | { kind: 'candidates'; matchedBy: MatchedBy; reason: CandidateReason; candidates: Array<{ clientId: string; billingProfileId: string }> }
  | { kind: 'none' };

const normalizeName = (value: string | null | undefined) =>
  (value ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * Exactly one outcome per listed customer. Evidence is tried strongest first:
 * existing mapping, Stripe metadata, an unfinished earlier import, exact email,
 * normalised name. Ambiguity is reported, never guessed.
 */
export function matchCustomers(input: {
  tenantId: string;
  accountId: string;
  customers: StripeCustomerSnapshot[];
  candidates: MatchCandidate[];
  mappings: AlgaState['mappings'];
  pendingImports?: AlgaState['pendingImports'];
}): Record<string, MatchOutcome> {
  const outcomes: Record<string, MatchOutcome> = {};
  const byProfile = new Map(input.candidates.filter((c) => c.billingProfileId).map((c) => [profileKey(c.clientId, c.billingProfileId), c]));
  const linked = new Map(input.mappings.map((mapping) => [mapping.customerId, mapping]));
  const pending = new Map((input.pendingImports ?? []).map((item) => [item.customerId, item]));
  const pairs = (list: MatchCandidate[]) => list.map(({ clientId, billingProfileId }) => ({ clientId, billingProfileId }));
  const unavailable = (candidate: MatchCandidate): CandidateReason | null =>
    candidate.clientInactive ? 'client-inactive' : candidate.mapped ? 'profile-taken' : !candidate.billingProfileId ? 'no-profile' : null;

  const judge = (matches: MatchCandidate[], matchedBy: MatchedBy): MatchOutcome => {
    if (new Set(matches.map((c) => c.clientId)).size > 1) {
      return { kind: 'candidates', matchedBy, reason: 'multiple-clients', candidates: pairs(matches) };
    }
    const open = matches.filter((c) => !unavailable(c));
    if (open.length === 0) return { kind: 'candidates', matchedBy, reason: unavailable(matches[0])!, candidates: pairs(matches) };
    if (open.length > 1 || (matchedBy === 'email' && open[0].clientActiveProfileCount > 1)) {
      return { kind: 'candidates', matchedBy, reason: 'multiple-profiles', candidates: pairs(open) };
    }
    return { kind: 'match', matchedBy, clientId: open[0].clientId, billingProfileId: open[0].billingProfileId };
  };

  for (const customer of input.customers) {
    if (customer.deleted) continue;
    const mapping = linked.get(customer.id);
    if (mapping) {
      outcomes[customer.id] = { kind: 'linked', clientId: mapping.clientId, billingProfileId: mapping.billingProfileId };
      continue;
    }
    const { tenant_id: tenant, client_id: clientId, billing_profile_id: profileId } = customer.metadata;
    // A stamp written under another tenant or account is never evidence for a match.
    const ours = tenant === input.tenantId && ownershipOf(customer.metadata, input.tenantId, input.accountId) !== 'claimed-by-other';
    const stamped = ours && clientId && profileId ? byProfile.get(profileKey(clientId, profileId)) : undefined;
    if (stamped) { outcomes[customer.id] = judge([stamped], 'metadata'); continue; }
    const earlier = pending.get(customer.id);
    const created = earlier ? byProfile.get(profileKey(earlier.clientId, earlier.billingProfileId)) : undefined;
    if (created) { outcomes[customer.id] = judge([created], 'earlier-import'); continue; }

    const email = customer.email?.trim().toLowerCase();
    const name = normalizeName(customer.name);
    const byEmail = email ? input.candidates.filter((c) => c.email?.trim().toLowerCase() === email) : [];
    const byName = name ? input.candidates.filter((c) => normalizeName(c.clientName) === name || normalizeName(c.profileName) === name) : [];
    outcomes[customer.id] = byEmail.length ? judge(byEmail, 'email') : byName.length ? judge(byName, 'name') : { kind: 'none' };
  }

  // A profile claimed by several customers is ambiguous, unless exactly one claim rests on our own records.
  const claims = new Map<string, Array<[string, MatchOutcome & { kind: 'match' }]>>();
  for (const [customerId, outcome] of Object.entries(outcomes)) {
    if (outcome.kind !== 'match') continue;
    const key = profileKey(outcome.clientId, outcome.billingProfileId);
    claims.set(key, [...(claims.get(key) ?? []), [customerId, outcome]]);
  }
  for (const list of claims.values()) {
    if (list.length < 2) continue;
    const strong = list.filter(([, o]) => o.matchedBy === 'metadata' || o.matchedBy === 'earlier-import');
    for (const [customerId, outcome] of list) {
      if (strong.length === 1 && strong[0][0] === customerId) continue;
      outcomes[customerId] = { kind: 'candidates', matchedBy: outcome.matchedBy, reason: 'multiple-customers',
        candidates: [{ clientId: outcome.clientId, billingProfileId: outcome.billingProfileId }] };
    }
  }
  return outcomes;
}
