import { actionError, type ActionMessageError } from '@alga-psa/ui/lib/errorHandling';
import { isWorkflowTagError, type WorkflowTagErrorCode } from '@alga-psa/workflows/runtime/client';

const MESSAGE_KEYS: Record<WorkflowTagErrorCode, string> = {
  WORKFLOW_TAG_TARGET_MISMATCH: 'msp/workflows:inputMappingEditor.tagTargetMismatch',
  WORKFLOW_TAG_INVALID_NAME: 'msp/workflows:serverErrors.tagInvalidName',
  WORKFLOW_TAG_DEFINITION_DELETED: 'msp/workflows:serverErrors.tagDefinitionDeleted',
};

/**
 * Returns a tag refusal as data, because Next.js strips thrown messages. Anything else is rethrown.
 * Apply it outside the write's transaction, so the refused write has already rolled back.
 */
export function workflowTagRefusal(error: unknown): ActionMessageError {
  if (!isWorkflowTagError(error)) throw error;
  return actionError(error.message, MESSAGE_KEYS[error.code]);
}
