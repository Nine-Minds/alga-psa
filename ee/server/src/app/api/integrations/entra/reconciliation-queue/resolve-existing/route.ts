import { badRequest, conflict, dynamic, ok, runtime } from '../../_responses';
import { requireEntraAccess } from '../../_guards';
import {
  isEntraReconciliationQueueError,
  resolveEntraQueueToExistingContact,
} from '@enterprise/lib/integrations/entra/reconciliationQueueService';
import { isEntraContactLinkGuardError } from '@enterprise/lib/integrations/entra/sync/contactLinkRepository';

export { dynamic, runtime };

export async function POST(request: Request): Promise<Response> {
  const accessGate = await requireEntraAccess('update');
  if (accessGate instanceof Response) {
    return accessGate;
  }

  const body = await request.json().catch(() => null);
  const queueItemId = typeof body?.queueItemId === 'string' ? body.queueItemId.trim() : '';
  const contactNameId = typeof body?.contactNameId === 'string' ? body.contactNameId.trim() : '';

  if (!queueItemId) {
    return badRequest('queueItemId is required.');
  }
  if (!contactNameId) {
    return badRequest('contactNameId is required.');
  }

  try {
    const resolved = await resolveEntraQueueToExistingContact({
      tenantId: accessGate.tenantId,
      queueItemId,
      contactNameId,
      resolvedBy: accessGate.userId,
    });

    return ok(resolved);
  } catch (error: unknown) {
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
