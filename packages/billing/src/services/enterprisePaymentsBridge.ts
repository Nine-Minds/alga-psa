/**
 * The single CE-safe door from packages/billing into the EE payments module.
 *
 * Every billing call site that needs `@enterprise/lib/payments` (PaymentService,
 * AutopayService, SavedPaymentMethodService, the terminal-status handler
 * registration) goes through here, so the edition check and the guarded dynamic
 * import live in exactly one place. Nothing else in the shared billing code may
 * import `@enterprise`, `ee/` or `@alga-psa/ee` (a CE contract test enforces it).
 *
 * Not a 'use server' module: its exports are plain helpers, not server actions.
 *
 * packages/clients and packages/integrations keep their own loaders because
 * billing depends on both of them (clients -> billing / integrations -> billing
 * would be a package cycle).
 */

export function isEnterpriseBuild(): boolean {
  const edition = process.env.EDITION;
  return edition === 'ee' || edition === 'enterprise' || process.env.NEXT_PUBLIC_EDITION === 'enterprise';
}

/**
 * The one guarded dynamic import. Rejects when the module cannot be loaded;
 * callers decide whether that is an error (EE) or an expected absence (CE).
 */
function importEnterprisePayments(): Promise<Record<string, any>> {
  return import('@enterprise/lib/payments') as Promise<Record<string, any>>;
}

/**
 * The EE payments module, or `null` in a CE build. In an EE build a failed
 * import rejects, exactly as the per-file loaders it replaces did.
 */
export async function loadEnterprisePaymentsModule(): Promise<Record<string, any> | null> {
  if (!isEnterpriseBuild()) return null;
  return importEnterprisePayments();
}

/**
 * Loads the module regardless of edition and swallows failure. Used only to make
 * sure EE-side registrations (terminal-status handler) have run; the CE stub
 * registers nothing and an unresolved alias is a logged no-op for the caller.
 */
export async function preloadEnterprisePaymentsModule(): Promise<{ loaded: true } | { loaded: false; error: unknown }> {
  try {
    await importEnterprisePayments();
    return { loaded: true };
  } catch (error) {
    return { loaded: false, error };
  }
}
