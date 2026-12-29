import { redactText } from '@ee/lib/integrations/entra/diagnostics/redaction';
import { isEntraOperatorError } from '@ee/lib/integrations/entra/entraOperatorError';

/**
 * What of a failure is safe, and useful, to put in front of an operator.
 *
 * Anything thrown as an EntraOperatorError was written for a person and passes
 * through. The string list below is the legacy form of the same idea, kept
 * because those messages are raised from places that do not import the class.
 * Everything else collapses to the caller's fallback, so driver internals and
 * stack detail stay off the screen.
 */
const OPERATOR_READABLE_MESSAGES = new Set([
  'No active Entra connection exists for this tenant.',
  'Microsoft credentials are not configured for direct Entra token refresh.',
  'No direct Entra refresh token is stored for this tenant.',
  'Direct Entra token refresh response was missing required fields.',
]);

export function entraRouteErrorMessage(
  error: unknown,
  fallback: string,
  context: { tenantId: string; route: string }
): string {
  if (isEntraOperatorError(error) && error.message) {
    return error.message;
  }

  const exception = error instanceof Error ? error : null;
  const message = exception?.message ?? (typeof error === 'string' ? error : '');
  if (OPERATOR_READABLE_MESSAGES.has(message)) {
    return message;
  }

  // Only log redacted strings. HTTP errors can carry credentials in their
  // request configuration, response, cause and custom serialization.
  const name = redactText(exception?.name ?? 'NonErrorThrown', true);
  const safeMessage = redactText(message, true);
  const stack = typeof exception?.stack === 'string' ? exception.stack : undefined;
  const header = `${exception?.name}: ${message}`;
  const safeStack = stack?.startsWith(header + '\n')
    ? `${name}: ${safeMessage}\n${redactText(stack.slice(header.length + 1), true)}`
    : stack && redactText(stack, true);
  console.error('[integrations/entra] Route failed', {
    ...context,
    fallback,
    name,
    message: safeMessage || `Thrown value type: ${typeof error}`,
    stack: safeStack,
  });
  return fallback;
}
