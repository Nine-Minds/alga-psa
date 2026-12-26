import { getCurrentUserWithRevocationCheck } from '@alga-psa/auth';
import { runWithTenant } from '@alga-psa/db';
import { CalendarProviderService } from '@alga-psa/ee-calendar/lib/services/calendar/CalendarProviderService';
import type { CalendarOAuthState, CalendarProviderConfig } from '@alga-psa/types';
import { CalendarCallbackError } from './callbackErrors';

export type CalendarCallbackBindingResult =
  | { ok: true }
  | { ok: false; error: 'invalid_state' | 'forbidden'; description: string };

const reject = (error: 'invalid_state' | 'forbidden', description: string): CalendarCallbackBindingResult => ({
  ok: false,
  error,
  description,
});

const STALE_PROVIDER = 'The calendar provider is no longer valid for this authorization.';

function isBoundProvider(provider: CalendarProviderConfig | null, state: CalendarOAuthState): boolean {
  return (
    !!provider &&
    provider.id === state.calendarProviderId &&
    provider.tenant === state.tenant &&
    provider.user_id === state.userId &&
    provider.provider_type === state.provider
  );
}

function loadProvider(state: CalendarOAuthState): Promise<CalendarProviderConfig | null> {
  return runWithTenant(state.tenant, () =>
    new CalendarProviderService().getProvider(state.calendarProviderId!, state.tenant, { includeSecrets: false })
  );
}

/**
 * Run before any token exchange. The callback must be completed by the signed-in
 * user (and tenant) recorded in the server-side state, for a provider of the
 * expected type that the same user still owns.
 */
export async function authorizeCalendarCallback(state: CalendarOAuthState): Promise<CalendarCallbackBindingResult> {
  if (!state.userId || !state.calendarProviderId) {
    return reject('invalid_state', 'OAuth state is incomplete. Please restart the authorization.');
  }

  const sessionUser = await getCurrentUserWithRevocationCheck();
  if (!sessionUser) {
    return reject('forbidden', 'Your session has expired. Please sign in and retry.');
  }
  if (sessionUser.tenant !== state.tenant || sessionUser.user_id !== state.userId) {
    return reject('forbidden', 'This authorization was started by a different user.');
  }

  if (!isBoundProvider(await loadProvider(state), state)) {
    return reject('invalid_state', STALE_PROVIDER);
  }
  return { ok: true };
}

/** Run immediately before saving: ownership can change while the provider APIs are being called. */
export async function assertCalendarProviderStillBound(state: CalendarOAuthState): Promise<void> {
  if (!isBoundProvider(await loadProvider(state), state)) {
    throw new CalendarCallbackError('invalid_state', STALE_PROVIDER);
  }
}
