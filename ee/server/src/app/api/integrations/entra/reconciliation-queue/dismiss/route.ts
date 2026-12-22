import { badRequest, conflict, dynamic, ok, runtime } from '../../_responses';
import { requireEntraAccess } from '../../_guards';
import {
  dismissEntraQueueItem,
  isEntraReconciliationQueueError,
} from '@ee/lib/integrations/entra/reconciliationQueueService';
import { isEntraContactLinkGuardError } from '@ee/lib/integrations/entra/sync/contactLinkRepository';

export { dynamic, runtime };

export async function POST(request: Request): Promise<Response> {
  const accessGate = await requireEntraAccess('update');
  if (accessGate instanceof Response) {
    return accessGate;
  }

  const body = await request.json().catch(() => null);
  const queueItemId = typeof body?.queueItemId === 'string' ? body.queueItemId.trim() : '';
  const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';

  if (!queueItemId) {
    return badRequest('queueItemId is required.');
  }

  try {
    const dismissed = await dismissEntraQueueItem({
      tenantId: accessGate.tenantId,
      queueItemId,
      userId: accessGate.userId,
      reason: reason || null,
    });

    return ok(dismissed);
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Queue item does not exist for this tenant.') {
      return badRequest(error.message);
    }
    if (isEntraReconciliationQueueError(error)) {
      return error.httpStatus === 400
        ? badRequest(error.message)
        : conflict(error.message, error.code);
    }
    if (isEntraContactLinkGuardError(error)) {
      return error.code === 'MISSING_CLIENT_ID'
        ? badRequest(error.message)
        : conflict(error.message, error.code);
    }
    throw error;
  }
}
