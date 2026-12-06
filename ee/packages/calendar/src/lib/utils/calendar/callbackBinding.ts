import type { CalendarOAuthState } from '@alga-psa/types';

export type CalendarCallbackBindingResult =
  | { ok: true }
  | { ok: false; error: 'invalid_state' | 'forbidden'; description: string };

/**
 * Enforces the relationships bound into the server-side calendar OAuth state
 * before any token exchange or write: the callback must be completed by the
 * authenticated user (and tenant) that initiated the flow, and the provider
 * record must still belong to that user, in the same tenant, with the same
 * provider type. Fails closed when the state carries no initiator.
 */
export function evaluateCalendarCallbackBinding(input: {
  storedState: Pick<CalendarOAuthState, 'tenant' | 'provider' | 'calendarProviderId' | 'userId'>;
  sessionUser: { user_id?: string | null; tenant?: string | null } | null | undefined;
  provider: { id?: string; tenant?: string; user_id?: string; provider_type?: string } | null | undefined;
}): CalendarCallbackBindingResult {
  const { storedState, sessionUser, provider } = input;
  const reject = (error: 'invalid_state' | 'forbidden', description: string): CalendarCallbackBindingResult => ({
    ok: false,
    error,
    description,
  });

  if (!storedState.userId) {
    return reject('invalid_state', 'OAuth state is not bound to a user. Please restart the authorization.');
  }
  if (!sessionUser?.user_id || !sessionUser.tenant) {
    return reject('forbidden', 'Your session has expired. Please sign in and retry.');
  }
  if (sessionUser.tenant !== storedState.tenant) {
    return reject('forbidden', 'Your session does not match the requested tenant.');
  }
  if (sessionUser.user_id !== storedState.userId) {
    return reject('forbidden', 'This authorization was started by a different user.');
  }
  if (storedState.calendarProviderId) {
    if (
      !provider ||
      provider.id !== storedState.calendarProviderId ||
      provider.tenant !== storedState.tenant ||
      provider.user_id !== storedState.userId ||
      provider.provider_type !== storedState.provider
    ) {
      return reject('invalid_state', 'The calendar provider is no longer valid for this authorization.');
    }
  }
  return { ok: true };
}
