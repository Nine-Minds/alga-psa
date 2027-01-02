import {
  getCoManagedSeatContactAuthorityGuard,
  registerCoManagedSeatContactAuthorityGuard,
  type CoManagedSeatContactAuthorityGuard,
} from '@alga-psa/co-managed/seatInvitationContactAuthority';

export const ENTRA_CO_MANAGED_CONTACT_AUTHORITY_GUARD_NAME =
  'entra_contact_authority' as const;

export interface EntraCoManagedAuthorityRegistrationModule {
  readonly registerEntraCoManagedContactAuthorityGuard?: () => unknown;
}

export interface RegisterEntraCoManagedContactAuthorityAtBootOptions {
  readonly loadRegistration?: () => Promise<EntraCoManagedAuthorityRegistrationModule | void>;
  readonly logError?: (message: string, error: unknown) => void;
  readonly guardName?: string;
}

export interface RegisterEntraCoManagedContactAuthorityAtBootResult {
  readonly registered: boolean;
  readonly failClosed: boolean;
  readonly error?: unknown;
}

export class CoManagedSeatContactAuthorityRegistrationError extends Error {
  public readonly code = 'CONTACT_AUTHORITY_GUARD_UNAVAILABLE' as const;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CoManagedSeatContactAuthorityRegistrationError';
  }
}

const defaultLoadRegistration = (): Promise<EntraCoManagedAuthorityRegistrationModule> =>
  import('@enterprise/lib/integrations/entra/sync/coManagedSeatAuthorityRegistration');

/**
 * Bootstraps the Entra co-managed contact-authority admission guard from
 * Next.js instrumentation (`server/src/instrumentation.ts` and
 * `ee/server/src/instrumentation.ts`).
 *
 * - In CE, `@enterprise/lib/integrations/entra/sync/coManagedSeatAuthorityRegistration`
 *   resolves to a no-op stub, succeeds without throwing, and leaves the guard
 *   registry empty (`[]`).
 * - In EE, a successful import registers `'entra_contact_authority'` on the
 *   guard registry.
 * - If registration throws, this helper logs the error and immediately installs
 *   a fail-closed recovery guard under the same guard name. When seat
 *   invitation admission evaluates the recovery guard, it retries loading the
 *   real guard; if retry installs a distinct real guard it delegates to it,
 *   otherwise it throws and rolls back the invitation transaction rather than
 *   admitting an unguarded seat invitation.
 * - If installing the fail-closed guard itself fails, the error propagates out
 *   of `register()` so the process never boots unguarded.
 */
export async function registerEntraCoManagedContactAuthorityAtBoot(
  options?: RegisterEntraCoManagedContactAuthorityAtBootOptions
): Promise<RegisterEntraCoManagedContactAuthorityAtBootResult> {
  const loadRegistration = options?.loadRegistration ?? defaultLoadRegistration;
  const logError = options?.logError ?? ((message, error) => console.error(message, error));
  const guardName = options?.guardName ?? ENTRA_CO_MANAGED_CONTACT_AUTHORITY_GUARD_NAME;

  try {
    await loadRegistration();
    return { registered: true, failClosed: false };
  } catch (bootError) {
    logError(
      'Failed to register the Entra co-managed contact authority guard; installing fail-closed recovery guard:',
      bootError
    );

    const failClosedGuard: CoManagedSeatContactAuthorityGuard = async (trx, context) => {
      let retryError: unknown = undefined;
      try {
        const mod = await loadRegistration();
        if (
          mod &&
          typeof mod === 'object' &&
          typeof mod.registerEntraCoManagedContactAuthorityGuard === 'function'
        ) {
          mod.registerEntraCoManagedContactAuthorityGuard();
        }
      } catch (err) {
        retryError = err;
        logError(
          'Retry of Entra co-managed contact authority guard registration failed; refusing invitation admission (fail-closed):',
          err
        );
      }

      const activeGuard = getCoManagedSeatContactAuthorityGuard(guardName);
      if (activeGuard && activeGuard !== failClosedGuard) {
        return activeGuard(trx, context);
      }

      const cause = retryError !== undefined ? retryError : bootError;
      throw new CoManagedSeatContactAuthorityRegistrationError(
        'Entra co-managed contact authority guard failed to register; refusing invitation admission (fail-closed).',
        cause !== undefined ? { cause } : undefined
      );
    };

    // Intentionally not caught: if installing the fail-closed guard itself
    // fails, rethrow from instrumentation register() so boot fails closed.
    registerCoManagedSeatContactAuthorityGuard(guardName, failClosedGuard);

    return { registered: false, failClosed: true, error: bootError };
  }
}
