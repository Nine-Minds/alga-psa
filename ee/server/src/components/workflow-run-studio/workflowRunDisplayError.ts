export type WorkflowDisplayError = {
  message: string;
  category?: string | null;
  code?: string | null;
  at?: string | null;
  technicalMessage?: string | null;
  actionId?: string | null;
  stepPath?: string | null;
};

type WorkflowRunLike = {
  node_path?: string | null;
  error_json?: Record<string, unknown> | null;
};

type WorkflowRunStepLike = {
  step_path: string;
  status: string;
  error_json?: Record<string, unknown> | null;
};

type WorkflowActionInvocationLike = {
  step_path: string;
  action_id: string;
  error_message?: string | null;
  error_json?: Record<string, unknown> | null;
};

type ErrorTranslator = (key: string, options?: Record<string, unknown>) => string;

/** Translate the quote refusal retained by the worker, including cadence labels. */
export function localizeWorkflowCadenceError(
  errorJson: Record<string, unknown> | null | undefined,
  fallback: string,
  t?: ErrorTranslator,
): string {
  if (!t || errorJson?.code !== 'CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED') return fallback;
  const details = errorJson.details as Record<string, any> | undefined;
  if (typeof details?.messageKey !== 'string') return fallback;
  const params = Object.fromEntries(Object.entries(details.messageParams ?? {}).map(([key, value]) => {
    const label = value as { messageKey?: string; defaultValue?: string };
    return [key, typeof label?.messageKey === 'string'
      ? t(label.messageKey, { defaultValue: label.defaultValue }) : value];
  }));
  return t(details.messageKey, { ...params, defaultValue: fallback });
}

export function localizeWorkflowActionError(
  errorJson: Record<string, unknown> | null | undefined,
  fallback: string,
  t?: ErrorTranslator,
): string {
  const details = errorJson?.details as Record<string, unknown> | undefined;
  if (t && details?.reason === 'INVALID_INTERACTION_TYPE') {
    return t('runDetails.invalidInteractionType', { defaultValue: fallback });
  }
  return localizeWorkflowCadenceError(errorJson, fallback, t);
}

const getErrorJsonMessage = (errorJson?: Record<string, unknown> | null): string | null => {
  const message = errorJson?.message;
  return typeof message === 'string' && message.trim().length > 0 ? message : null;
};

export const getWorkflowErrorCode = (errorJson?: Record<string, unknown> | null): string | null => {
  const code = errorJson?.code;
  if (typeof code === 'string' && code.trim().length > 0) return code.trim();
  const category = errorJson?.category;
  if (typeof category === 'string' && category.trim().length > 0) return category.trim();
  return null;
};

export const buildStepDisplayError = (
  step: WorkflowRunStepLike | null | undefined,
  stepInvocations: WorkflowActionInvocationLike[],
  t?: ErrorTranslator,
): WorkflowDisplayError | null => {
  if (!step) return null;

  const failedInvocation = stepInvocations.find((invocation) =>
    typeof invocation.error_message === 'string' && invocation.error_message.trim().length > 0
  );
  const stepMessage = getErrorJsonMessage(step.error_json);

  if (failedInvocation?.error_message) {
    return {
      message: localizeWorkflowActionError(failedInvocation.error_json, failedInvocation.error_message, t),
      category: failedInvocation.action_id,
      code: getWorkflowErrorCode(failedInvocation.error_json),
      technicalMessage: stepMessage && stepMessage !== failedInvocation.error_message ? stepMessage : null,
      actionId: failedInvocation.action_id,
      stepPath: step.step_path,
    };
  }

  if (stepMessage) {
    return {
      message: localizeWorkflowActionError(step.error_json, stepMessage, t),
      category: typeof step.error_json?.category === 'string' ? step.error_json.category : null,
      code: getWorkflowErrorCode(step.error_json),
      at: typeof step.error_json?.at === 'string' ? step.error_json.at : null,
      stepPath: step.step_path,
    };
  }

  return null;
};

export const buildRunDisplayError = (
  run: WorkflowRunLike | null,
  steps: WorkflowRunStepLike[],
  invocations: WorkflowActionInvocationLike[],
  t?: ErrorTranslator,
): WorkflowDisplayError | null => {
  const rawMessage = getErrorJsonMessage(run?.error_json);
  const runMessage = rawMessage && localizeWorkflowActionError(run?.error_json, rawMessage, t);
  const preferredStepPath = run?.node_path ?? steps.find((step) => step.status === 'FAILED')?.step_path ?? null;
  const preferredStep = preferredStepPath
    ? steps.find((step) => step.step_path === preferredStepPath) ?? null
    : null;
  const preferredStepError = buildStepDisplayError(
    preferredStep,
    preferredStepPath ? invocations.filter((invocation) => invocation.step_path === preferredStepPath) : [],
    t,
  );

  if (preferredStepError) {
    return {
      ...preferredStepError,
      technicalMessage: runMessage && runMessage !== preferredStepError.message
        ? runMessage
        : preferredStepError.technicalMessage,
    };
  }

  const failedInvocation = invocations.find((invocation) =>
    typeof invocation.error_message === 'string' && invocation.error_message.trim().length > 0
  );
  if (failedInvocation?.error_message) {
    return {
      message: localizeWorkflowActionError(failedInvocation.error_json, failedInvocation.error_message, t),
      category: failedInvocation.action_id,
      code: getWorkflowErrorCode(failedInvocation.error_json),
      technicalMessage: runMessage && rawMessage !== failedInvocation.error_message ? runMessage : null,
      actionId: failedInvocation.action_id,
      stepPath: failedInvocation.step_path,
    };
  }

  if (runMessage) {
    return {
      message: runMessage,
      category: typeof run?.error_json?.category === 'string' ? run.error_json.category : null,
      code: getWorkflowErrorCode(run?.error_json),
      at: typeof run?.error_json?.at === 'string' ? run.error_json.at : null,
      stepPath: typeof run?.error_json?.nodePath === 'string' ? run.error_json.nodePath : null,
    };
  }

  return null;
};

export type WorkflowRunLaunchFailure = {
  reason: 'runtime_unavailable' | 'launch_failed';
  message: string;
};

/**
 * A run whose launch failed before the workflow engine took it (the launcher records
 * error_json.stage = 'launch'). Classified the same way the Run dialog classifies a failed start,
 * so Run Studio can show the same plain-language explanation instead of a raw socket error.
 */
export const getWorkflowRunLaunchFailure = (
  run: WorkflowRunLike | null | undefined,
  isEngineUnavailableMessage: (message: string) => boolean
): WorkflowRunLaunchFailure | null => {
  if (run?.error_json?.stage !== 'launch') return null;
  const message = getErrorJsonMessage(run.error_json) ?? '';
  return {
    reason: message && isEngineUnavailableMessage(message) ? 'runtime_unavailable' : 'launch_failed',
    message,
  };
};
