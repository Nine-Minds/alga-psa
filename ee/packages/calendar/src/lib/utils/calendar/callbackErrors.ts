/**
 * Errors from the calendar OAuth exchange and save steps can carry the token
 * request body (client secret, authorization code) or SQL with column values.
 * Callbacks log and display only what these helpers return.
 */

/** A failure raised by the callback itself; its message is safe to log and display. */
export class CalendarCallbackError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'CalendarCallbackError';
  }
}

/** Remove known secrets from text supplied by the identity provider. */
export function redactSecrets(text: string | undefined, secrets: Array<string | null>): string | undefined {
  return secrets.reduce<string | undefined>(
    (result, secret) => (secret ? result?.split(secret).join('[redacted]') : result),
    text
  );
}

export function toSafeCalendarCallbackFailure(error: unknown) {
  const e = error as any;
  const status: number | undefined = e?.response?.status ?? e?.status;
  const rawCode = e?.response?.data?.error ?? e?.code;
  const code = /^[\w.-]{1,64}$/.test(String(rawCode ?? '')) ? String(rawCode) : undefined;
  const message =
    e instanceof CalendarCallbackError
      ? e.message
      : status
        ? `Request failed with status ${status}`
        : `Unexpected ${e?.name || 'error'}`;
  return { status, code, message };
}
