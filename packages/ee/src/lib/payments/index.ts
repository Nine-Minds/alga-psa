/**
 * Empty Payment Provider Module for Community Edition
 *
 * Payment provider functionality is only available in the Enterprise Edition.
 */

import type { AutopayOverviewResult } from '@alga-psa/types';

// Core interfaces (re-exported from types package)
export type {
  PaymentProvider,
  PaymentProviderCapabilities,
  CreatePaymentLinkRequest,
  PaymentLinkResult,
  PaymentWebhookEvent,
  WebhookProcessingResult,
  PaymentDetails,
  PaymentStatus,
  PaymentLinkStatus,
  PaymentCustomer,
  PaymentSettings,
  RecordPaymentResult,
  IPaymentProviderConfig,
  IClientPaymentCustomer,
  IInvoicePaymentLink,
  IPaymentWebhookEvent,
  IBillingProfileAutopay,
  IInvoiceAutopayAttempt,
} from '@alga-psa/types';

export { DEFAULT_PAYMENT_SETTINGS } from '@alga-psa/types';

// Registry stub
export const PAYMENT_PROVIDER_TYPES = {
  STRIPE: 'stripe',
} as const;

export type PaymentProviderType = typeof PAYMENT_PROVIDER_TYPES[keyof typeof PAYMENT_PROVIDER_TYPES];

export class PaymentProviderRegistry {
  static getAvailableProviders(): string[] {
    return [];
  }

  static isProviderAvailable(_providerType: string): boolean {
    return false;
  }
}

// Stripe provider stub
export class StripePaymentProvider {
  constructor(_tenantId: string) {}

  parseWebhookEvent(_rawBody: string): any {
    return null;
  }

  async createPaymentLink(): Promise<any> {
    return {
      success: false,
      error: 'Payment provider is only available in Enterprise Edition',
    };
  }
}

export function createStripePaymentProvider(tenantId: string): StripePaymentProvider {
  return new StripePaymentProvider(tenantId);
}

// Payment service stub
export class PaymentService {
  private tenantId: string;

  private constructor(tenantId: string) {
    this.tenantId = tenantId;
  }

  static async create(tenantId: string): Promise<PaymentService> {
    return new PaymentService(tenantId);
  }

  async isPaymentProviderConfigured(): Promise<boolean> {
    return false;
  }

  async getPaymentSettings(): Promise<any> {
    return null;
  }

  async createPaymentLink(): Promise<any> {
    return {
      success: false,
      error: 'Payment provider is only available in Enterprise Edition',
    };
  }

  async processWebhookEvent(): Promise<any> {
    return {
      success: false,
      error: 'Payment provider is only available in Enterprise Edition',
    };
  }
}

export class SavedPaymentMethodService {
  static async create(_tenantId: string): Promise<SavedPaymentMethodService> { return new SavedPaymentMethodService(); }
  async startSetup(): Promise<never> { throw new Error('Saved payment methods require Enterprise Edition'); }
  async completeSetup(): Promise<never> { throw new Error('Saved payment methods require Enterprise Edition'); }
  async removeMethod(): Promise<never> { throw new Error('Saved payment methods require Enterprise Edition'); }
}

export class AutopayService {
  static async create(_tenantId: string): Promise<AutopayService> { return new AutopayService(); }
  static async startInvoiceAutopay(): Promise<void> {}
  async getProfileOverview(_billingProfileId: string): Promise<AutopayOverviewResult> {
    return { enabled: false, status: 'unavailable' };
  }
  async enroll(): Promise<never> { throw new Error('Auto-pay requires Enterprise Edition'); }
  async disenroll(): Promise<never> { throw new Error('Auto-pay requires Enterprise Edition'); }
}

/** CE no-op: on-demand Stripe webhook endpoint migration is Enterprise-only. */
export async function migrateStripeWebhookEndpointOnDemand(_tenantId: string): Promise<void> {}

export async function startLegacyStripeKeyring(): Promise<void> {}
