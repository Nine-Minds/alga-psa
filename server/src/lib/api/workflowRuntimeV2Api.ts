import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { ZodError } from 'zod';
import type { IUserWithRoles } from '@alga-psa/types';
import { runWithApiKeyUser } from '@alga-psa/auth';
import { getActionErrorMessageKey, isActionMessageError } from '@alga-psa/ui/lib/errorHandling';
import { runWithWriteOrigin } from '@alga-psa/db/writeOrigin';
import { authenticateApiKeyRequest } from 'server/src/lib/api/middleware/apiAuthMiddleware';
import { apiWriteOrigin } from 'server/src/lib/api/middleware/apiWriteOrigin';

type StatusError = Error & { status?: number; statusCode?: number; details?: unknown; retryAfterSeconds?: number };

/**
 * Run a workflow-surface route action with dual authentication: browser/MSP
 * tooling authenticates via the NextAuth session (the withAuth wrapper inside
 * the action resolves it), while API-key callers — notably the MCP connector
 * driving the workflow authoring loop — are validated here and the action
 * runs with the key's user as the effective identity.
 */
export async function runWorkflowV2RouteWithAuth<T>(req: NextRequest, fn: () => Promise<T>): Promise<T> {
  const apiKey = req.headers.get('x-api-key');
  if (!apiKey) {
    return fn();
  }
  const apiRequest = await authenticateApiKeyRequest(req);
  const user = apiRequest.context!.user as unknown as IUserWithRoles;
  return runWithWriteOrigin(apiWriteOrigin(apiRequest.context!), () => runWithApiKeyUser(user, fn));
}

/** Actions return an expected refusal as data, which must not reach an API caller as a success. */
export function workflowV2ActionResponse(result: unknown, init?: ResponseInit) {
  if (isActionMessageError(result)) {
    return NextResponse.json(
      { error: result.actionError, messageKey: getActionErrorMessageKey(result) },
      { status: 400 }
    );
  }
  return NextResponse.json(result, init);
}

export function handleWorkflowV2ApiError(error: unknown) {
  if (error instanceof ZodError) {
    return NextResponse.json({ error: 'Invalid request', details: error.issues }, { status: 400 });
  }

  const err = error as StatusError;
  const status = typeof err.status === 'number'
    ? err.status
    : typeof err.statusCode === 'number'
      ? err.statusCode
      : undefined;
  const message = err instanceof Error ? err.message : 'Unexpected error';

  if (typeof status === 'number') {
    // 429s from the rate limiters and from EvaluationBusyError carry retryAfterSeconds.
    const retryAfter = status === 429 && typeof err.retryAfterSeconds === 'number' ? Math.max(1, Math.ceil(err.retryAfterSeconds)) : undefined;
    return NextResponse.json(
      { error: message, ...(err.details ? { details: err.details } : {}) },
      { status, ...(retryAfter !== undefined ? { headers: { 'Retry-After': String(retryAfter) } } : {}) }
    );
  }

  if (
    message.toLowerCase().includes('unauthorized') ||
    message.toLowerCase().includes('not authenticated') ||
    (err instanceof Error && err.name === 'AuthenticationError')
  ) {
    return NextResponse.json({ error: message }, { status: 401 });
  }

  if (message.toLowerCase().includes('not found')) {
    return NextResponse.json({ error: message }, { status: 404 });
  }

  return NextResponse.json({ error: message, ...(err.details ? { details: err.details } : {}) }, { status: 500 });
}
