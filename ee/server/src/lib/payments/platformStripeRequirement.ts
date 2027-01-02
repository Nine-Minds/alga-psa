import { isSelfHostLicensing } from '@alga-psa/licensing';
import { getOperatorStripeSecretKey } from './operatorStripeConfig';

/**
 * Whether this installation must name its platform Stripe account before a tenant can use Stripe.
 * Only a self-hosted installation with no platform key may go without. A key lookup that fails
 * leaves the answer unknown, which counts as required.
 *
 * Answers yes or no: the platform key never leaves this module.
 */
export async function isPlatformStripeAccountIdRequired(): Promise<boolean> {
  // A configured setting is always enforced, whatever the installation looks like.
  if (process.env.STRIPE_PLATFORM_ACCOUNT_ID?.trim()) return true;
  if (!(await isSelfHostLicensing())) return true;
  try {
    return Boolean(await getOperatorStripeSecretKey({ strict: true }));
  } catch {
    return true;
  }
}
