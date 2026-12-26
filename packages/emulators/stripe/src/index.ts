import type { EmulatorPackage } from '@alga-psa/emulator-host';
import { StripeEmulatorCore } from './core';
import { register } from './register';
import { wire } from './wire';

const stripeEmulator: EmulatorPackage<StripeEmulatorCore> = {
  id: 'stripe',
  displayName: 'Stripe',
  defaultPort: 4050,
  createCore: (env) => new StripeEmulatorCore(env),
  wire,
  register,
};

export default stripeEmulator;
export { stripeEmulator as emulator };
export { StripeEmulatorCore, StripeWireError, toStripeAddress } from './core';
export type { StripeAddress, StripeAddressInput, StripeBillingDetailsInput } from './core';
export { signStripePayload, deliverEvent } from './notifier';
export { OPERATIONS } from './operations';
export type { StripeOperation } from './operations';
export type { StripeErrorType, StripeEventObject } from './core';
export type {
  StripeConfirmationToken,
  StripeMandate,
  StripeMethodOutcome,
  StripePaymentMethod,
  StripeSavedMethodType,
  StripeSetupIntent,
} from './savedMethods';
export type {
  StripeApplicationFee,
  StripeBalanceTransaction,
  StripeCharge,
  StripeDispute,
  StripeDisputeStatus,
  StripeFeeRefund,
  StripeRefund,
  StripeRefundStatus,
} from './corrections';
export type {
  StripeCheckoutSession,
  StripeCustomer,
  StripePaymentIntent,
  StripeEvent,
  WebhookDelivery,
} from './core';
export type {
  StripeAccount,
  StripeAccountController,
  StripeAccountLink,
  StripeAccountPresetState,
  StripeAccountRequirements,
  StripeCapability,
  StripeLoginLink,
} from './connect';
