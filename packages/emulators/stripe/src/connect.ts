import { StripeWireError, toStripeAddress, type StripeAddress, type StripeAddressInput } from './core';

export type StripeAccountType = 'express' | 'standard' | 'custom' | 'none';
export type StripeCapabilityStatus = 'active' | 'inactive' | 'pending';
export type StripeBusinessType = 'individual' | 'company' | 'non_profit' | 'government_entity';
export type StripeAccountLinkType = 'account_onboarding' | 'account_update';
export type StripeAccountPresetState =
  | 'unverified'
  | 'pending'
  | 'ready'
  | 'card-only'
  | 'restricted'
  | 'rejected';

export interface StripeAccountController {
  fees?: { payer: 'account' | 'application' | 'application_custom' | 'application_express' };
  is_controller?: boolean;
  losses?: { payments: 'application' | 'stripe' };
  requirement_collection?: 'application' | 'stripe';
  stripe_dashboard?: { type: 'express' | 'full' | 'none' };
  type: 'account' | 'application';
}

export interface StripeAccountRequirementsError {
  code: string;
  reason: string;
  requirement: string;
}

export interface StripeAccountRequirements {
  alternatives: Array<{ alternative_fields_due: string[]; original_fields_due: string[] }>;
  current_deadline: number | null;
  currently_due: string[];
  disabled_reason: string | null;
  errors: StripeAccountRequirementsError[];
  eventually_due: string[];
  past_due: string[];
  pending_verification: string[];
}

export interface StripeAccountBusinessProfile {
  annual_revenue: { amount: number | null; currency: string | null; fiscal_year_end: string | null } | null;
  estimated_worker_count: number | null;
  mcc: string | null;
  minority_owned_business_designation: string[] | null;
  name: string | null;
  product_description: string | null;
  support_address: StripeAddress | null;
  support_email: string | null;
  support_phone: string | null;
  support_url: string | null;
  url: string | null;
}

export interface StripeAccountSettings {
  branding: {
    icon: string | null;
    logo: string | null;
    primary_color: string | null;
    secondary_color: string | null;
  };
  card_payments: {
    statement_descriptor_prefix: string | null;
    statement_descriptor_prefix_kana: string | null;
    statement_descriptor_prefix_kanji: string | null;
  };
  dashboard: {
    display_name: string | null;
    timezone: string | null;
  };
  payments: {
    statement_descriptor: string | null;
    statement_descriptor_kana: string | null;
    statement_descriptor_kanji: string | null;
  };
  payouts: {
    debit_negative_balances: boolean;
    schedule: {
      delay_days: number;
      interval: 'daily' | 'manual' | 'weekly' | 'monthly';
    };
    statement_descriptor: string | null;
  };
}

export interface StripeAccountTosAcceptance {
  date: number | null;
  ip: string | null;
  service_agreement?: string;
  user_agent: string | null;
}

export interface StripeAccount {
  id: string;
  object: 'account';
  business_profile: StripeAccountBusinessProfile;
  business_type: StripeBusinessType | null;
  capabilities: Record<string, StripeCapabilityStatus>;
  charges_enabled: boolean;
  controller: StripeAccountController;
  country: string;
  created: number;
  default_currency: string;
  details_submitted: boolean;
  email: string | null;
  future_requirements: StripeAccountRequirements;
  metadata: Record<string, string>;
  payouts_enabled: boolean;
  requirements: StripeAccountRequirements;
  settings: StripeAccountSettings;
  tos_acceptance: StripeAccountTosAcceptance;
  type: StripeAccountType;
  [key: string]: unknown;
}

export interface StripeCapability {
  id: string;
  object: 'capability';
  account: string;
  future_requirements: StripeAccountRequirements;
  requested: boolean;
  requested_at: number | null;
  requirements: StripeAccountRequirements;
  status: StripeCapabilityStatus | 'unrequested';
  [key: string]: unknown;
}

export interface StripeAccountLink {
  object: 'account_link';
  created: number;
  expires_at: number;
  url: string;
}

export interface StoredAccountLink {
  token: string;
  accountId: string;
  type: StripeAccountLinkType;
  return_url: string;
  refresh_url: string;
  collection_options?: {
    fields?: 'currently_due' | 'eventually_due';
    future_requirements?: 'include' | 'omit';
  };
  created: number;
  expires_at: number;
  url: string;
  used: boolean;
}

export interface HostedOnboardingSession {
  token: string;
  linkToken: string;
  accountId: string;
  return_url: string;
  refresh_url: string;
  completed: boolean;
}

export interface StripeLoginLink {
  object: 'login_link';
  created: number;
  url: string;
}

export interface CreateAccountInput {
  id?: string;
  type?: string;
  controller?: {
    fees?: { payer?: string };
    losses?: { payments?: string };
    requirement_collection?: string;
    stripe_dashboard?: { type?: string };
  };
  country?: string;
  default_currency?: string;
  email?: string;
  business_type?: string;
  business_profile?: {
    name?: string;
    url?: string;
    mcc?: string;
    product_description?: string;
    support_email?: string;
    support_phone?: string;
    support_url?: string;
    support_address?: StripeAddressInput | null;
  };
  capabilities?: Record<string, { requested?: boolean | string }>;
  metadata?: Record<string, string>;
  settings?: {
    dashboard?: { display_name?: string; timezone?: string };
    payments?: { statement_descriptor?: string };
    card_payments?: { statement_descriptor_prefix?: string };
    payouts?: { statement_descriptor?: string };
  };
  tos_acceptance?: {
    date?: number | string;
    ip?: string;
    user_agent?: string;
    service_agreement?: string;
  };
}

export interface UpdateAccountInput {
  email?: string | null;
  default_currency?: string;
  business_type?: string | null;
  business_profile?: {
    name?: string | null;
    url?: string | null;
    mcc?: string | null;
    product_description?: string | null;
    support_email?: string | null;
    support_phone?: string | null;
    support_url?: string | null;
    support_address?: StripeAddressInput | null;
  };
  capabilities?: Record<string, { requested?: boolean | string }>;
  metadata?: Record<string, string> | string;
  settings?: {
    dashboard?: { display_name?: string | null; timezone?: string | null };
    payments?: { statement_descriptor?: string | null };
    card_payments?: { statement_descriptor_prefix?: string | null };
    payouts?: { statement_descriptor?: string | null };
  };
  tos_acceptance?: {
    date?: number | string | null;
    ip?: string | null;
    user_agent?: string | null;
    service_agreement?: string;
  };
  external_account?: unknown;
  company?: unknown;
  individual?: unknown;
}

const VALID_ACCOUNT_TYPES = new Set(['express', 'standard', 'custom']);
const VALID_BUSINESS_TYPES = new Set<StripeBusinessType>([
  'individual',
  'company',
  'non_profit',
  'government_entity',
]);
const VALID_FEE_PAYERS = new Set(['account', 'application', 'application_custom', 'application_express']);
const VALID_LOSS_PAYMENTS = new Set(['application', 'stripe']);
const VALID_REQUIREMENT_COLLECTIONS = new Set(['application', 'stripe']);
const VALID_DASHBOARD_TYPES = new Set(['express', 'full', 'none']);
const VALID_REJECT_REASONS = new Set([
  'fraud_payment_method_casher',
  'fraud_payment_method_tester',
  'fraud_no_intent_to_fulfill',
  'fraud_other',
  'credit',
  'terms_of_service',
  'other',
]);

const COUNTRY_DEFAULT_CURRENCY: Record<string, string> = {
  US: 'usd',
  CA: 'cad',
  GB: 'gbp',
  AU: 'aud',
  NZ: 'nzd',
  JP: 'jpy',
  SG: 'sgd',
  HK: 'hkd',
  CH: 'chf',
  SE: 'sek',
  NO: 'nok',
  DK: 'dkk',
  PL: 'pln',
  CZ: 'czk',
  MX: 'mxn',
  BR: 'brl',
  IN: 'inr',
  AE: 'aed',
  MY: 'myr',
  TH: 'thb',
  AT: 'eur',
  BE: 'eur',
  CY: 'eur',
  DE: 'eur',
  EE: 'eur',
  ES: 'eur',
  FI: 'eur',
  FR: 'eur',
  GR: 'eur',
  HR: 'eur',
  IE: 'eur',
  IT: 'eur',
  LT: 'eur',
  LU: 'eur',
  LV: 'eur',
  MT: 'eur',
  NL: 'eur',
  PT: 'eur',
  SI: 'eur',
  SK: 'eur',
};

export const BASE_ONBOARDING_REQUIREMENTS = [
  'business_profile.mcc',
  'business_profile.url',
  'external_account',
  'representative.dob.day',
  'representative.dob.month',
  'representative.dob.year',
  'representative.email',
  'representative.first_name',
  'representative.last_name',
  'tos_acceptance.date',
  'tos_acceptance.ip',
] as const;

/** Account Link validity window in Stripe: 5 minutes (300 seconds). */
export const ACCOUNT_LINK_TTL_SECONDS = 300;

export function emptyRequirements(): StripeAccountRequirements {
  return {
    alternatives: [],
    current_deadline: null,
    currently_due: [],
    disabled_reason: null,
    errors: [],
    eventually_due: [],
    past_due: [],
    pending_verification: [],
  };
}

export function parseBoolFlag(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return undefined;
}

export function normalizeCountry(raw?: string): string {
  const country = (raw ?? 'US').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) {
    throw new StripeWireError(
      400,
      `Invalid country code '${raw}'. Expected a two-letter ISO 3166-1 alpha-2 country code.`,
      'invalid_request_error',
      'parameter_invalid_string_empty',
      'country',
    );
  }
  return country;
}

export function normalizeCurrency(raw: string | undefined, country: string): string {
  if (raw === undefined || raw === '') {
    return COUNTRY_DEFAULT_CURRENCY[country] ?? 'usd';
  }
  const currency = raw.trim().toLowerCase();
  if (!/^[a-z]{3}$/.test(currency)) {
    throw new StripeWireError(
      400,
      `Invalid currency '${raw}'. Expected a three-letter ISO currency code.`,
      'invalid_request_error',
      'parameter_invalid_string_empty',
      'default_currency',
    );
  }
  return currency;
}

export function validateHttpUrl(raw: unknown, param: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new StripeWireError(
      400,
      `Missing required param: ${param}.`,
      'invalid_request_error',
      'parameter_missing',
      param,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new StripeWireError(
      400,
      `Not a valid URL: ${raw}`,
      'invalid_request_error',
      'url_invalid',
      param,
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new StripeWireError(
      400,
      `Invalid URL protocol for ${param}: expected http or https.`,
      'invalid_request_error',
      'url_invalid',
      param,
    );
  }
  return raw.trim();
}

export function resolveAccountTypeAndController(
  typeInput?: string,
  controllerInput?: CreateAccountInput['controller'],
): { type: StripeAccountType; controller: StripeAccountController } {
  if (typeInput !== undefined && controllerInput !== undefined) {
    throw new StripeWireError(
      400,
      'You cannot specify both `type` and `controller`.',
      'invalid_request_error',
      'parameter_invalid_empty',
      'controller',
    );
  }

  if (typeInput === undefined && controllerInput === undefined) {
    throw new StripeWireError(
      400,
      'You cannot create a connected account without specifying `controller` or `type`.',
      'invalid_request_error',
      'parameter_missing',
      'type',
    );
  }

  if (typeInput !== undefined) {
    if (!VALID_ACCOUNT_TYPES.has(typeInput)) {
      throw new StripeWireError(
        400,
        `Invalid account type: ${typeInput}. Must be one of: express, standard, custom.`,
        'invalid_request_error',
        'parameter_invalid_string_empty',
        'type',
      );
    }
    if (typeInput === 'express') {
      return {
        type: 'express',
        controller: {
          fees: { payer: 'application' },
          is_controller: true,
          losses: { payments: 'application' },
          requirement_collection: 'stripe',
          stripe_dashboard: { type: 'express' },
          type: 'application',
        },
      };
    }
    if (typeInput === 'custom') {
      return {
        type: 'custom',
        controller: {
          fees: { payer: 'application' },
          is_controller: true,
          losses: { payments: 'application' },
          requirement_collection: 'application',
          stripe_dashboard: { type: 'none' },
          type: 'application',
        },
      };
    }
    return {
      type: 'standard',
      controller: {
        is_controller: false,
        type: 'account',
      },
    };
  }

  const feesPayer = controllerInput?.fees?.payer ?? 'account';
  if (!VALID_FEE_PAYERS.has(feesPayer)) {
    throw new StripeWireError(
      400,
      `Invalid controller[fees][payer]: ${feesPayer}`,
      'invalid_request_error',
      'parameter_invalid_string_empty',
      'controller[fees][payer]',
    );
  }
  const lossesPayments = controllerInput?.losses?.payments ?? 'stripe';
  if (!VALID_LOSS_PAYMENTS.has(lossesPayments)) {
    throw new StripeWireError(
      400,
      `Invalid controller[losses][payments]: ${lossesPayments}`,
      'invalid_request_error',
      'parameter_invalid_string_empty',
      'controller[losses][payments]',
    );
  }
  const requirementCollection = controllerInput?.requirement_collection ?? 'stripe';
  if (!VALID_REQUIREMENT_COLLECTIONS.has(requirementCollection)) {
    throw new StripeWireError(
      400,
      `Invalid controller[requirement_collection]: ${requirementCollection}`,
      'invalid_request_error',
      'parameter_invalid_string_empty',
      'controller[requirement_collection]',
    );
  }
  const dashboardType = controllerInput?.stripe_dashboard?.type ?? 'full';
  if (!VALID_DASHBOARD_TYPES.has(dashboardType)) {
    throw new StripeWireError(
      400,
      `Invalid controller[stripe_dashboard][type]: ${dashboardType}`,
      'invalid_request_error',
      'parameter_invalid_string_empty',
      'controller[stripe_dashboard][type]',
    );
  }

  const controllerType =
    requirementCollection === 'application' ||
    lossesPayments === 'application' ||
    feesPayer !== 'account'
      ? 'application'
      : 'account';

  return {
    type: 'none',
    controller: {
      fees: { payer: feesPayer as NonNullable<StripeAccountController['fees']>['payer'] },
      is_controller: controllerType === 'application',
      losses: { payments: lossesPayments as NonNullable<StripeAccountController['losses']>['payments'] },
      requirement_collection: requirementCollection as StripeAccountController['requirement_collection'],
      stripe_dashboard: { type: dashboardType as NonNullable<StripeAccountController['stripe_dashboard']>['type'] },
      type: controllerType,
    },
  };
}

export function normalizeBusinessType(raw: unknown): StripeBusinessType | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const value = String(raw);
  if (!VALID_BUSINESS_TYPES.has(value as StripeBusinessType)) {
    throw new StripeWireError(
      400,
      `Invalid business_type: ${value}`,
      'invalid_request_error',
      'parameter_invalid_string_empty',
      'business_type',
    );
  }
  return value as StripeBusinessType;
}

export function validateRejectReason(reason: unknown): string {
  if (typeof reason !== 'string' || !reason.trim()) {
    throw new StripeWireError(
      400,
      'Missing required param: reason.',
      'invalid_request_error',
      'parameter_missing',
      'reason',
    );
  }
  if (!VALID_REJECT_REASONS.has(reason)) {
    throw new StripeWireError(
      400,
      `Invalid reject reason: ${reason}.`,
      'invalid_request_error',
      'parameter_invalid_string_empty',
      'reason',
    );
  }
  return reason;
}

export function disabledReasonForReject(reason: string): string {
  if (reason.startsWith('fraud_')) return 'rejected.fraud';
  if (reason === 'terms_of_service') return 'rejected.terms_of_service';
  return 'rejected.other';
}

export function buildInitialRequirements(account: Pick<StripeAccount, 'business_profile' | 'tos_acceptance'>): StripeAccountRequirements {
  const due = BASE_ONBOARDING_REQUIREMENTS.filter((req) => {
    if (req === 'business_profile.mcc' && account.business_profile.mcc) return false;
    if (req === 'business_profile.url' && account.business_profile.url) return false;
    if (req === 'tos_acceptance.date' && account.tos_acceptance.date !== null) return false;
    if (req === 'tos_acceptance.ip' && account.tos_acceptance.ip !== null) return false;
    return true;
  });
  return {
    alternatives: [],
    current_deadline: null,
    currently_due: [...due],
    disabled_reason: due.length > 0 ? 'requirements.past_due' : null,
    errors: [],
    eventually_due: [...due],
    past_due: [...due],
    pending_verification: [],
  };
}

export function applyPresetAccountState(
  account: StripeAccount,
  state: StripeAccountPresetState,
  overrides?: {
    disabledReason?: string | null;
    currentlyDue?: string[];
    pastDue?: string[];
    pendingVerification?: string[];
    capabilities?: Record<string, StripeCapabilityStatus>;
    chargesEnabled?: boolean;
    payoutsEnabled?: boolean;
    detailsSubmitted?: boolean;
  },
): void {
  const capNames = Object.keys(account.capabilities);

  if (state === 'ready') {
    account.details_submitted = true;
    account.charges_enabled = true;
    account.payouts_enabled = true;
    for (const cap of capNames) account.capabilities[cap] = 'active';
    account.requirements = emptyRequirements();
  } else if (state === 'card-only') {
    account.details_submitted = true;
    account.charges_enabled = true;
    account.payouts_enabled = false;
    for (const cap of capNames) {
      account.capabilities[cap] = cap === 'card_payments' ? 'active' : 'inactive';
    }
    if (!('card_payments' in account.capabilities)) {
      account.capabilities.card_payments = 'active';
    }
    account.requirements = {
      alternatives: [],
      current_deadline: null,
      currently_due: ['external_account'],
      disabled_reason: 'requirements.past_due',
      errors: [],
      eventually_due: ['external_account'],
      past_due: [],
      pending_verification: [],
    };
  } else if (state === 'pending') {
    account.details_submitted = true;
    account.charges_enabled = false;
    account.payouts_enabled = false;
    for (const cap of capNames) account.capabilities[cap] = 'pending';
    account.requirements = {
      alternatives: [],
      current_deadline: null,
      currently_due: [],
      disabled_reason: 'requirements.pending_verification',
      errors: [],
      eventually_due: [],
      past_due: [],
      pending_verification: ['individual.verification.document'],
    };
  } else if (state === 'restricted') {
    account.charges_enabled = false;
    account.payouts_enabled = false;
    for (const cap of capNames) account.capabilities[cap] = 'inactive';
    const due = overrides?.currentlyDue ?? ['external_account', 'individual.verification.document'];
    account.requirements = {
      alternatives: [],
      current_deadline: null,
      currently_due: [...due],
      disabled_reason: overrides?.disabledReason ?? 'requirements.past_due',
      errors: [],
      eventually_due: [...due],
      past_due: [...(overrides?.pastDue ?? due)],
      pending_verification: [...(overrides?.pendingVerification ?? [])],
    };
  } else if (state === 'rejected') {
    account.charges_enabled = false;
    account.payouts_enabled = false;
    for (const cap of capNames) account.capabilities[cap] = 'inactive';
    account.requirements = {
      alternatives: [],
      current_deadline: null,
      currently_due: [],
      disabled_reason: overrides?.disabledReason ?? 'rejected.fraud',
      errors: [],
      eventually_due: [],
      past_due: [],
      pending_verification: [],
    };
  } else if (state === 'unverified') {
    account.details_submitted = false;
    account.charges_enabled = false;
    account.payouts_enabled = false;
    for (const cap of capNames) account.capabilities[cap] = 'inactive';
    account.requirements = buildInitialRequirements(account);
  }

  if (overrides?.capabilities) {
    for (const [cap, status] of Object.entries(overrides.capabilities)) {
      account.capabilities[cap] = status;
    }
  }
  if (overrides?.chargesEnabled !== undefined) account.charges_enabled = overrides.chargesEnabled;
  if (overrides?.payoutsEnabled !== undefined) account.payouts_enabled = overrides.payoutsEnabled;
  if (overrides?.detailsSubmitted !== undefined) account.details_submitted = overrides.detailsSubmitted;
  if (overrides?.currentlyDue !== undefined) account.requirements.currently_due = [...overrides.currentlyDue];
  if (overrides?.pastDue !== undefined) account.requirements.past_due = [...overrides.pastDue];
  if (overrides?.pendingVerification !== undefined) {
    account.requirements.pending_verification = [...overrides.pendingVerification];
  }
  if (overrides?.disabledReason !== undefined) {
    account.requirements.disabled_reason = overrides.disabledReason;
  }
}

export function buildBusinessProfile(
  input?: CreateAccountInput['business_profile'],
): StripeAccountBusinessProfile {
  return {
    annual_revenue: null,
    estimated_worker_count: null,
    mcc: input?.mcc?.trim() || null,
    minority_owned_business_designation: null,
    name: input?.name?.trim() || null,
    product_description: input?.product_description?.trim() || null,
    support_address: toStripeAddress(input?.support_address),
    support_email: input?.support_email?.trim() || null,
    support_phone: input?.support_phone?.trim() || null,
    support_url: input?.support_url?.trim() || null,
    url: input?.url?.trim() || null,
  };
}

/**
 * Computes Stripe-style `data.previous_attributes` between two snapshots of an
 * Account (or Capability), returning only attributes that changed.
 */
export function computePreviousAttributes(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): Record<string, unknown> {
  const diff: Record<string, unknown> = {};
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    const prev = before[key];
    const next = after[key];
    if (JSON.stringify(prev) === JSON.stringify(next)) continue;
    if (
      prev !== null &&
      next !== null &&
      typeof prev === 'object' &&
      typeof next === 'object' &&
      !Array.isArray(prev) &&
      !Array.isArray(next)
    ) {
      const nested = computePreviousAttributes(
        prev as Record<string, unknown>,
        next as Record<string, unknown>,
      );
      if (Object.keys(nested).length > 0) {
        diff[key] = nested;
      }
    } else {
      diff[key] = structuredClone(prev);
    }
  }
  return diff;
}
