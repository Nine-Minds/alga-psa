import type { ProductCode } from '@alga-psa/types';

// Define ISO8601String locally to avoid import issues
export type ISO8601String = string;

export type BillingSource = 'stripe' | 'apple_iap' | 'manual';

// Billing address captured from Stripe (checkout session customer_details or
// the customer record), used to seed the default client location.
export interface TenantBillingAddress {
  line1?: string;
  line2?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  countryCode?: string; // ISO-3166 alpha-2
  phone?: string;
}

export interface AppleIapTenantInput {
  originalTransactionId: string;
  productId: string;
  bundleId: string;
  environment: 'Production' | 'Sandbox';
  appAccountToken?: string;
  latestTransactionId?: string;
  expiresAt?: ISO8601String;
  originalPurchaseAt?: ISO8601String;
}

export interface TenantCreationInput {
  tenantName: string;
  adminUser: {
    firstName: string;
    lastName: string;
    email: string;
    // Pre-set admin password (appliance install: the operator chose it during
    // setup). Omitted => a temporary password is generated.
    password?: string;
  };
  // Pre-minted tenant id to adopt (appliance install-code redemption mints the
  // id in the registry before the tenant exists). Omitted => DB-generated.
  tenantId?: string;
  // Appliance installs have no nineminds management tenant, no Stripe, and the
  // operator already knows their password — skip the hosted-only steps.
  skipCustomerTracking?: boolean;
  skipWelcomeEmail?: boolean;
  companyName?: string;
  clientName?: string;
  contractLine?: string;
  emailProvider?: 'smtp' | 'resend';
  licenseCount?: number; // Number of licenses for the tenant
  checkoutSessionId?: string; // Stripe checkout session ID for status updates

  // Billing source — defaults to 'stripe' when omitted so existing flows are unchanged.
  billingSource?: BillingSource;

  // Plan override. Used when the plan cannot be resolved from a Stripe product
  // (e.g. IAP flows), so createTenant can set tenants.plan directly.
  plan?: 'solo' | 'pro';
  // Optional product entitlement seam, orthogonal to billing tier.
  productCode?: 'psa' | 'algadesk';

  // Apple IAP fields — only set when billingSource === 'apple_iap'.
  appleIap?: AppleIapTenantInput;

  // Stripe integration fields
  stripeCustomerId?: string;        // Stripe customer ID (cus_...)
  stripeSubscriptionId?: string;    // Stripe subscription ID (sub_...)
  stripeSubscriptionItemId?: string; // Per-user subscription item ID (si_...)
  stripePriceId?: string;           // Per-user price ID (price_...)
  stripeBaseItemId?: string;        // Base fee subscription item ID (si_...) — multi-item only
  stripeBasePriceId?: string;       // Base fee price ID (price_...) — multi-item only

  // Billing address for the default client location; normally fetched from the
  // checkout session, but callers may pass it directly.
  billingAddress?: TenantBillingAddress;

  // Add-ons purchased with this subscription
  addons?: string[];                // Add-on codes (e.g. ['ai-addon'])
}

export interface TenantCreationResult {
  tenantId: string;
  adminUserId: string;
  clientId?: string;
  temporaryPassword: string;
  emailSent: boolean;
  success: boolean;
  createdAt: ISO8601String;
  // Customer tracking information
  customerClientId?: string;
  customerContactId?: string;
}

export interface CreateTenantActivityInput {
  tenantName: string;
  email: string;
  // Pre-minted tenant id to adopt; omitted => DB-generated.
  tenantId?: string;
  companyName?: string;
  clientName?: string;
  licenseCount?: number; // Number of licenses for the tenant

  // Billing source — defaults to 'stripe' when omitted.
  billingSource?: BillingSource;

  // Plan override. Used when plan cannot be resolved from a Stripe product
  // (e.g. IAP flows); set tenants.plan directly if provided.
  plan?: 'solo' | 'pro';
  // Optional product entitlement seam, orthogonal to billing tier.
  productCode?: ProductCode;

  // Apple IAP data — only set when billingSource === 'apple_iap'.
  appleIap?: AppleIapTenantInput;

  // Stripe integration fields
  stripeCustomerId?: string;        // Stripe customer ID (cus_...)
  stripeSubscriptionId?: string;    // Stripe subscription ID (sub_...)
  stripeSubscriptionItemId?: string; // Per-user subscription item ID (si_...)
  stripePriceId?: string;           // Per-user price ID (price_...)
  stripeBaseItemId?: string;        // Base fee subscription item ID (si_...) — multi-item only
  stripeBasePriceId?: string;       // Base fee price ID (price_...) — multi-item only

  // Billing address from Stripe used to seed the default client location.
  billingAddress?: TenantBillingAddress;

  // Add-ons purchased with this subscription
  addons?: string[];                // Add-on codes (e.g. ['ai-addon'])
}

export interface CreateTenantActivityResult {
  tenantId: string;
  clientId?: string;
}

export interface CreateAdminUserActivityInput {
  tenantId: string;
  firstName: string;
  lastName: string;
  email: string;
  clientId?: string;
  // Pre-set password (appliance install). Omitted => generated.
  password?: string;
}

export interface CreateAdminUserActivityResult {
  userId: string;
  roleId: string;
  temporaryPassword: string;
}

export interface SetupTenantDataActivityInput {
  tenantId: string;
  adminUserId?: string;
  clientId?: string;
  contractLine?: string;
  emailProvider?: 'smtp' | 'resend';
}

export interface SetupTenantDataActivityResult {
  setupSteps: string[];
}

// Outcome of provisioning the customer's Nine Minds Support Portal account.
// `existing` means a portal account for the email was already present and was
// reused without touching its password or roles.
export type PortalProvisioningStatus = 'created' | 'existing' | 'failed' | 'skipped';

export interface SendWelcomeEmailActivityInput {
  tenantId: string;
  tenantName: string;
  adminUser: {
    userId: string;
    firstName: string;
    lastName: string;
    email: string;
  };
  temporaryPassword: string;
  clientName?: string;
  companyName?: string;
  productCode?: 'psa' | 'algadesk';
  // Optional so existing callers (e.g. tenant-administration resend flow) keep
  // working. When omitted the email is deliberately conservative: the
  // temporary password is only claimed for the workspace, never the portal.
  portalStatus?: PortalProvisioningStatus;
}

export interface SendWelcomeEmailActivityResult {
  emailSent: boolean;
  messageId?: string;
  error?: string;
}

// Workflow execution state for queries
export interface CustomerTrackingState {
  clientReused?: boolean;
  clientId?: string;
  clientError?: string;
  contactReused?: boolean;
  contactId?: string;
  contactError?: string;
  portalStatus?: PortalProvisioningStatus;
  portalError?: string;
}

export interface TenantCreationWorkflowState {
  step: 'initializing' | 'fetching_stripe_details' | 'creating_tenant' | 'creating_admin_user' | 'creating_customer_tracking' | 'setting_up_data' | 'running_onboarding_seeds' | 'sending_welcome_email' | 'completed' | 'failed';
  tenantId?: string;
  adminUserId?: string;
  clientId?: string;
  emailSent?: boolean;
  trialReminderScheduled?: boolean;
  error?: string;
  progress: number; // 0-100
  customerTracking?: CustomerTrackingState;
  /** Whether tenant_id was stamped on the bound Stripe customer. */
  stripeCustomerStamp?: {
    status: 'stamped' | 'already_stamped' | 'refused' | 'failed';
    reason?: string;
    error?: string;
  };
}

// Signals for workflow control
export interface TenantCreationCancelSignal {
  reason: string;
  cancelledBy: string;
}

export interface TenantCreationUpdateSignal {
  field: string;
  value: any;
}

// Trial Payment Reminder Types
//
// Scheduled as an abandoned child of tenant creation: it waits until two days
// before the Stripe trial converts to a paid subscription, re-checks that the
// tenant is still billable, and only then emails the admin. AlgaPSA only —
// AlgaDesk is sold without a trial, so no reminder is scheduled for it.
export interface TrialPaymentReminderWorkflowInput {
  tenantId: string;
  stripeSubscriptionId: string; // Stripe external id (sub_...)
  tenantName: string;
  companyName?: string;
}

export type TrialPaymentReminderSkipReason =
  | 'no_trial'
  | 'trial_already_ended'
  | 'tenant_missing'
  | 'tenant_suspended'
  | 'subscription_cancelled'
  | 'cancellation_scheduled'
  | 'trial_end_unstable'
  | 'unverifiable';

export interface TrialPaymentReminderWorkflowResult {
  emailSent: boolean;
  skipped?: TrialPaymentReminderSkipReason;
  trialEnd?: ISO8601String;
  messageId?: string;
  error?: string;
}

export interface ResolveTrialEndActivityInput {
  stripeSubscriptionId: string;
}

export interface ResolveTrialEndActivityResult {
  // null when the subscription never had a trial.
  trialEndIso: ISO8601String | null;
}

export interface VerifyTrialReminderActivityInput {
  tenantId: string;
  stripeSubscriptionId: string;
}

export interface VerifyTrialReminderActivityResult {
  sendable: boolean;
  reason?: TrialPaymentReminderSkipReason;
  // Live trial end, so the workflow can detect a trial that moved later.
  currentTrialEndIso?: ISO8601String | null;
}

export interface SendTrialPaymentReminderActivityInput {
  tenantId: string;
  tenantName: string;
  trialEndIso: ISO8601String;
  companyName?: string;
}

export interface SendTrialPaymentReminderActivityResult {
  emailSent: boolean;
  messageId?: string;
  error?: string;
}

// Portal User Creation Types
export interface CreatePortalUserActivityInput {
  tenantId: string;
  email: string;
  password?: string; // Optional - will generate if not provided
  contactId: string;
  clientId: string;
  firstName?: string;
  lastName?: string;
  roleId?: string; // Optional specific role ID
  isClientAdmin?: boolean; // Whether the user should be a client admin
}

export interface CreatePortalUserActivityResult {
  userId: string;
  roleId: string;
  temporaryPassword?: string; // Only set if password was generated
  // `existing` means a client portal user for this email already existed in the
  // tenant and was reused (no password re-hash, no role change; reactivated if
  // tenant deletion had deactivated it).
  status: 'created' | 'existing';
}
