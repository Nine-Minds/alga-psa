import { z } from 'zod';
import type { WorkflowDefinition, PublishError, Step, NodeStep, InputMapping } from '../types';
import { workflowDefinitionSchema } from '../types';
import { dateTriggerPayloadSchemaRefs, getDateTriggerSourceByCatalogEvent, getDateTriggerSourceDefinition } from '@alga-psa/event-schemas';
import { validateDateTriggerParams } from '../dateTriggerParams';
import { getNodeTypeRegistry } from '../registries/nodeTypeRegistry';
import { getActionRegistryV2 } from '../registries/actionRegistry';
import { validateExpressionSource, describeExpressionError } from '../expressionEngine';
import { WORKFLOW_RUNTIME_ALLOWED_FUNCTIONS } from '../expressionFunctions';
import { zodToWorkflowJsonSchema } from '@alga-psa/event-schemas';
import { didYouMean } from './didYouMean';
import { validateInputMapping, validateInputMappingSchema, collectSecretRefsFromConfig } from './mappingValidator';
import {
  WORKFLOW_TAG_TARGET_MISMATCH, workflowTagArray, workflowTagSelectionMatchesTypes, workflowTagTypes,
} from '../actions/workflowTagMappings';
import { getWorkflowEventCorrelationPaths } from '../correlationDefaults';
import {
  isWorkflowAiInferAction,
  resolveWorkflowAiSchemaFromConfig,
} from '../ai/aiSchema';

export type PublishValidationResult = {
  ok: boolean;
  errors: PublishError[];
  warnings: PublishError[];
  /**
   * Set of secret names referenced in the workflow.
   * Can be used to verify all secrets exist before publishing.
   */
  secretRefs: Set<string>;
};

export function validateWorkflowDefinition(
  definition: WorkflowDefinition,
  payloadSchemaJson?: Record<string, unknown>,
  knownSecrets?: Set<string>
): PublishValidationResult {
  const errors: PublishError[] = [];
  const warnings: PublishError[] = [];
  const secretRefs = new Set<string>();

  try {
    workflowDefinitionSchema.parse(definition);
  } catch (error) {
    if (error instanceof z.ZodError) {
      for (const issue of error.issues) {
        errors.push({
          severity: 'error',
          stepPath: 'root',
          code: 'INVALID_WORKFLOW_DEFINITION',
          message: issue.message
        });
      }
    } else {
      errors.push({
        severity: 'error',
        stepPath: 'root',
        code: 'INVALID_WORKFLOW_DEFINITION',
        message: 'Workflow definition failed schema validation'
      });
    }
  }

  if (definition.trigger?.type === 'event') {
    // The catalog row of a date source documents its payload but is never published as an event.
    const dateSource = getDateTriggerSourceByCatalogEvent(definition.trigger.eventName);
    if (dateSource) {
      errors.push({
        severity: 'error',
        stepPath: 'trigger',
        code: 'EVENT_TRIGGER_IS_DATE_SOURCE',
        message: `"${definition.trigger.eventName}" is never published as an event, so this workflow would never run. Use a date trigger with the "${dateSource.id}" source instead.`
      });
    }
  }

  if (definition.trigger?.type === 'date') {
    const expectedSchemaRef = dateTriggerPayloadSchemaRefs[definition.trigger.source];
    if (definition.payloadSchemaRef !== expectedSchemaRef) {
      errors.push({
        severity: 'error',
        stepPath: 'trigger',
        code: 'DATE_TRIGGER_SCHEMA_MISMATCH',
        message: `Date trigger source "${definition.trigger.source}" requires payload schema "${expectedSchemaRef}".`
      });
    }
    const paramsResult = validateDateTriggerParams(definition.trigger.source, definition.trigger.params);
    if (!paramsResult.ok) {
      for (const issue of paramsResult.issues) {
        errors.push({
          severity: 'error',
          stepPath: 'trigger',
          code: 'DATE_TRIGGER_PARAMS_INVALID',
          message: `Date trigger "${definition.trigger.source}": ${issue}.`
        });
      }
    }
    if (getDateTriggerSourceDefinition(definition.trigger.source)?.usesOffset === false && definition.trigger.offsetDays !== 0) {
      errors.push({
        severity: 'error',
        stepPath: 'trigger',
        code: 'DATE_TRIGGER_OFFSET_NOT_SUPPORTED',
        message: `Date trigger source "${definition.trigger.source}" does not use an offset; offsetDays must be 0.`
      });
    }
    if (definition.trigger.timezone) {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: definition.trigger.timezone });
      } catch {
        errors.push({
          severity: 'error',
          stepPath: 'trigger',
          code: 'INVALID_TRIGGER_TIMEZONE',
          message: `Date trigger timezone "${definition.trigger.timezone}" is not a valid IANA timezone.`,
        });
      }
    }
  }

  try {
    JSON.stringify(definition);
  } catch (error) {
    errors.push({
      severity: 'error',
      stepPath: 'root',
      code: 'NON_SERIALIZABLE',
      message: 'Workflow definition is not JSON-serializable'
    });
  }

  const stepIds = new Set<string>();
  const nodeRegistry = getNodeTypeRegistry();
  const actionRegistry = getActionRegistryV2();

  if (!Array.isArray(definition.steps)) {
    return {
      ok: errors.length === 0,
      errors,
      warnings,
      secretRefs
    };
  }

  const visitSteps = (steps: Step[] | undefined | null, prefix: string) => {
    if (!Array.isArray(steps)) return;
    steps.forEach((step, index) => {
      const stepPath = `${prefix}.steps[${index}]`;

      if (stepIds.has(step.id)) {
        errors.push({
          severity: 'error',
          stepPath,
          stepId: step.id,
          code: 'DUPLICATE_STEP_ID',
          message: `Duplicate step id ${step.id}`
        });
      } else {
        stepIds.add(step.id);
      }

      if (step.type === 'control.if') {
        const ifStep = step as Step & { type: 'control.if'; condition: { $expr: string }; then: Step[]; else?: Step[] };
        validateExpr(ifStep.condition, stepPath, step.id, errors);
        visitSteps(ifStep.then, `${stepPath}.then`);
        if (ifStep.else) {
          visitSteps(ifStep.else, `${stepPath}.else`);
        }
        return;
      }

      if (step.type === 'control.forEach') {
        const forEachStep = step as Step & { type: 'control.forEach'; items: { $expr: string }; body: Step[] };
        validateExpr(forEachStep.items, stepPath, step.id, errors);
        visitSteps(forEachStep.body, `${stepPath}.body`);
        return;
      }

      if (step.type === 'control.tryCatch') {
        const tryCatchStep = step as Step & { type: 'control.tryCatch'; try: Step[]; catch: Step[] };
        visitSteps(tryCatchStep.try, `${stepPath}.try`);
        visitSteps(tryCatchStep.catch, `${stepPath}.catch`);
        return;
      }

      if (step.type === 'control.callWorkflow') {
        const callStep = step as Step & { type: 'control.callWorkflow'; inputMapping?: Record<string, { $expr: string }>; outputMapping?: Record<string, { $expr: string }> };
        if (callStep.inputMapping) {
          Object.values(callStep.inputMapping).forEach((expr) => validateExpr(expr, stepPath, step.id, errors));
        }
        if (callStep.outputMapping) {
          Object.values(callStep.outputMapping).forEach((expr) => validateExpr(expr, stepPath, step.id, errors));
        }
        return;
      }

      if (step.type === 'control.return') {
        return;
      }

      validateNodeStep(step, stepPath, errors, warnings, secretRefs, knownSecrets, payloadSchemaJson, nodeRegistry, actionRegistry);
    });
  };

  visitSteps(definition.steps, 'root');

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    secretRefs
  };
}

function validateExpr(expr: { $expr: string } | undefined | null, stepPath: string, stepId: string, errors: PublishError[]) {
  if (!expr?.$expr || expr.$expr.trim() === '') {
    errors.push({
      severity: 'error',
      stepPath,
      stepId,
      code: 'INVALID_EXPR',
      message: 'Expression is empty. Pick a source field or enter an expression.'
    });
    return;
  }
  try {
    validateExpressionSource(expr.$expr);
  } catch (error) {
    const reason = describeExpressionError(error);
    const message = error instanceof Error ? reason! : reason ? `Invalid expression: ${reason}` : 'Invalid expression';
    const disallowedFn = /disallowed function: (\S+)/.exec(message)?.[1];
    const suggestion = disallowedFn ? didYouMean(disallowedFn, WORKFLOW_RUNTIME_ALLOWED_FUNCTIONS) : null;
    errors.push({
      severity: 'error',
      stepPath,
      stepId,
      code: 'INVALID_EXPR',
      message: suggestion ? `${message} in "${expr.$expr}". ${suggestion}` : message,
      ...(suggestion ? { suggestion } : {})
    });
  }
}

function validateNodeStep(
  step: NodeStep,
  stepPath: string,
  errors: PublishError[],
  warnings: PublishError[],
  secretRefs: Set<string>,
  knownSecrets: Set<string> | undefined,
  payloadSchemaJson: Record<string, unknown> | undefined,
  nodeRegistry: ReturnType<typeof getNodeTypeRegistry>,
  actionRegistry: ReturnType<typeof getActionRegistryV2>
) {
  const nodeType = nodeRegistry.get(step.type);
  if (!nodeType) {
    const suggestion = didYouMean(step.type, nodeRegistry.list().map((node) => node.id));
    errors.push({
      severity: 'error',
      stepPath,
      stepId: step.id,
      code: 'UNKNOWN_NODE_TYPE',
      message: suggestion ? `Unknown node type: ${step.type}. ${suggestion}` : `Unknown node type: ${step.type}`,
      ...(suggestion ? { suggestion } : {})
    });
    return;
  }

  if (step.config) {
    const result = nodeType.configSchema.safeParse(step.config);
    if (!result.success) {
      errors.push({
        severity: 'error',
        stepPath,
        stepId: step.id,
        code: 'INVALID_CONFIG',
        message: result.error.issues.map((issue) => issue.message).join('; ')
      });
    }

    // action.call inputMapping is validated by validateInputMapping below; skip it here so one bad value is reported once.
    const { inputMapping: _inputMapping, ...configWithoutMapping } = step.config as Record<string, unknown>;
    collectExprs(step.type === 'action.call' ? configWithoutMapping : step.config).forEach((expr) => validateExpr(expr, stepPath, step.id, errors));

    if (step.type === 'action.call') {
      const config = step.config as { actionId?: string; version?: number; inputMapping?: InputMapping };
      if (!config || !config.actionId || !config.version) {
        errors.push({
          severity: 'error',
          stepPath,
          stepId: step.id,
          code: 'INVALID_ACTION_CONFIG',
          message: 'action.call requires actionId and version'
        });
      } else {
        const action = actionRegistry.get(config.actionId, config.version);
        if (!action) {
          const knownIds = new Set(actionRegistry.list().map((meta) => meta.id));
          const versionsOfAction = actionRegistry.listById(config.actionId);
          const suggestion = versionsOfAction.length > 0
            ? `Action "${config.actionId}" exists at version${versionsOfAction.length > 1 ? 's' : ''} ${versionsOfAction.map((def) => def.version).join(', ')}.`
            : didYouMean(config.actionId, knownIds);
          errors.push({
            severity: 'error',
            stepPath,
            stepId: step.id,
            code: 'UNKNOWN_ACTION',
            message: suggestion
              ? `Unknown action ${config.actionId}@${config.version}. ${suggestion}`
              : `Unknown action ${config.actionId}@${config.version}`,
            ...(suggestion ? { suggestion } : {})
          });
        } else {
          // Validate inputMapping if present
          if (config.inputMapping) {
            const mappingResult = validateInputMapping(config.inputMapping, {
              stepPath,
              stepId: step.id,
              fieldName: 'inputMapping',
              knownSecrets
            });
            errors.push(...mappingResult.errors);
            warnings.push(...mappingResult.warnings);
            mappingResult.secretRefs.forEach((ref) => secretRefs.add(ref));

            const types = workflowTagTypes(config.actionId, config.inputMapping.entity_type);
            if (types && workflowTagArray(config.actionId, config.inputMapping)?.some((tag) =>
              tag && typeof tag === 'object' && 'tag_ids' in tag && tag.tag_ids && typeof tag.tag_ids === 'object'
              && !workflowTagSelectionMatchesTypes(tag.tag_ids as Record<string, unknown>, types)
            )) {
              errors.push({
                severity: 'error',
                stepPath,
                stepId: step.id,
                code: 'WORKFLOW_TAG_TARGET_MISMATCH',
                message: WORKFLOW_TAG_TARGET_MISMATCH,
              });
            }
          }

          if (isWorkflowAiInferAction(config.actionId)) {
            const resolvedAiSchema = resolveWorkflowAiSchemaFromConfig(config);
            if (!resolvedAiSchema.mode) {
              errors.push({
                severity: 'error',
                stepPath,
                stepId: step.id,
                code: 'INVALID_AI_OUTPUT_SCHEMA',
                message: 'AI inference steps require aiOutputSchemaMode and an inline aiOutputSchema.',
              });
            } else if (resolvedAiSchema.errors.length > 0 || !resolvedAiSchema.schema) {
              errors.push({
                severity: 'error',
                stepPath,
                stepId: step.id,
                code: 'INVALID_AI_OUTPUT_SCHEMA',
                message: resolvedAiSchema.errors[0] ?? 'AI inference output schema is invalid.',
              });
            }
          }

          const actionSchemaJson = zodToWorkflowJsonSchema(action.inputSchema, `${action.id}@${action.version}.input`);
          const requiredErrors = validateInputMappingSchema(config.inputMapping, actionSchemaJson, {
            stepPath,
            stepId: step.id,
            fieldName: 'inputMapping',
            knownSecrets
          });
          errors.push(...requiredErrors);
        }
      }

      // Collect secret refs from the entire config (in case there are secrets in other fields)
      const configSecrets = collectSecretRefsFromConfig(config);
      configSecrets.forEach((ref) => secretRefs.add(ref));
    }

    if (step.type === 'transform.assign') {
      const config = step.config as { assign?: Record<string, { $expr: string }> };
      if (config?.assign) {
        for (const path of Object.keys(config.assign)) {
          validateAssignmentPath(path, stepPath, step.id, errors);
        }
      }
      if (config?.assign && payloadSchemaJson) {
        for (const path of Object.keys(config.assign)) {
          if (!isAllowedAssignPath(path, payloadSchemaJson)) {
            warnings.push({
              severity: 'warning',
              stepPath,
              stepId: step.id,
              code: 'ASSIGN_PATH_UNKNOWN',
              message: `Assign path may be invalid: ${path}`
            });
          }
        }
      }
    }

    if (step.type === 'event.wait') {
      const config = step.config as { eventName?: string; assign?: Record<string, { $expr: string }> };
      if (config?.assign) {
        for (const path of Object.keys(config.assign)) {
          validateAssignmentPath(path, stepPath, step.id, errors);
        }
      }
      if (config?.eventName) {
        const correlation = getWorkflowEventCorrelationPaths(config.eventName);
        if (correlation.paths.length === 0) {
          errors.push({
            severity: 'error',
            stepPath,
            stepId: step.id,
            code: 'EVENT_WAIT_UNCORRELATABLE',
            message: `event.wait on "${config.eventName}" can never resume: no correlation derivation paths are configured for this event (event-specific or wildcard). The wait would always run to timeout.`
          });
        } else {
          warnings.push({
            severity: 'warning',
            stepPath,
            stepId: step.id,
            code: 'EVENT_WAIT_CORRELATION_CONTRACT',
            message: `event.wait on "${config.eventName}" resumes only if the wait's correlationKey equals a value the event derives from [${correlation.paths.join(', ')}] (${correlation.source} config). Ensure the correlationKey expression yields one of these payload values.`
          });
        }
      }
    }

    if (step.type === 'time.wait') {
      const config = step.config as { assign?: Record<string, { $expr: string }> };
      if (config?.assign) {
        for (const path of Object.keys(config.assign)) {
          validateAssignmentPath(path, stepPath, step.id, errors);
        }
      }
      if (config?.assign && payloadSchemaJson) {
        for (const path of Object.keys(config.assign)) {
          if (!isAllowedAssignPath(path, payloadSchemaJson)) {
            warnings.push({
              severity: 'warning',
              stepPath,
              stepId: step.id,
              code: 'ASSIGN_PATH_UNKNOWN',
              message: `Assign path may be invalid: ${path}`
            });
          }
        }
      }
    }
  }
}

function collectExprs(value: unknown): Array<{ $expr: string }> {
  const exprs: Array<{ $expr: string }> = [];
  if (!value) return exprs;

  if (Array.isArray(value)) {
    value.forEach((item) => exprs.push(...collectExprs(item)));
    return exprs;
  }

  if (typeof value === 'object') {
    if ('$expr' in (value as Record<string, unknown>)) {
      exprs.push(value as { $expr: string });
      return exprs;
    }
    Object.values(value as Record<string, unknown>).forEach((val) => exprs.push(...collectExprs(val)));
  }

  return exprs;
}

function isAllowedAssignPath(path: string, payloadSchemaJson: Record<string, unknown>): boolean {
  if (!path) return false;
  if (path.startsWith('vars.') || path.startsWith('meta.') || path.startsWith('error.')) {
    return true;
  }
  if (path.startsWith('payload.')) {
    return pathExistsInSchema(path.replace(/^payload\./, ''), payloadSchemaJson);
  }
  if (path.startsWith('/')) {
    return pathExistsInSchema(path.replace(/^\//, ''), payloadSchemaJson);
  }
  return true;
}

function validateAssignmentPath(path: string, stepPath: string, stepId: string, errors: PublishError[]): void {
  if (!path || typeof path !== 'string') {
    errors.push({
      severity: 'error',
      stepPath,
      stepId,
      code: 'INVALID_ASSIGN_PATH',
      message: 'Assignment path must be a non-empty string'
    });
    return;
  }
  const allowed = path.startsWith('payload.')
    || path.startsWith('vars.')
    || path.startsWith('meta.')
    || path.startsWith('error.')
    || path.startsWith('/');
  if (!allowed) {
    errors.push({
      severity: 'error',
      stepPath,
      stepId,
      code: 'INVALID_ASSIGN_PATH',
      message: `Assignment path must be scoped (payload/vars/meta/error or JSON pointer): ${path}`
    });
    return;
  }

  const segments = path.replace(/^\/?/, '').split(/[./]/).filter(Boolean);
  const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
  for (const segment of segments) {
    if (forbidden.has(segment)) {
      errors.push({
        severity: 'error',
        stepPath,
        stepId,
        code: 'INVALID_ASSIGN_PATH',
        message: `Assignment path contains forbidden segment: ${segment}`
      });
      return;
    }
  }
}

function pathExistsInSchema(path: string, payloadSchemaJson: Record<string, unknown>): boolean {
  if (!path) return true;
  const parts = path.split('.').filter(Boolean);
  let cursor: any = payloadSchemaJson;
  for (const part of parts) {
    if (!cursor || typeof cursor !== 'object') return false;
    const properties = (cursor as any).properties;
    if (!properties || typeof properties !== 'object' || !(part in properties)) {
      return false;
    }
    cursor = properties[part];
  }
  return true;
}

/**
 * Verify that all referenced secrets exist.
 * Call this after validateWorkflowDefinition with the secretRefs.
 *
 * @param secretRefs - Set of secret names referenced in the workflow
 * @param existingSecrets - Set of secret names that actually exist
 * @returns Validation errors for missing secrets
 */
export function verifySecretsExist(
  secretRefs: Set<string>,
  existingSecrets: Set<string>
): PublishError[] {
  const errors: PublishError[] = [];

  for (const secretName of secretRefs) {
    if (!existingSecrets.has(secretName)) {
      errors.push({
        severity: 'error',
        stepPath: 'workflow',
        code: 'SECRET_NOT_FOUND',
        message: `Secret "${secretName}" is referenced but does not exist. Create it in Settings → Secrets.`
      });
    }
  }

  return errors;
}

/**
 * Check if any referenced secrets haven't been accessed recently.
 * Returns warnings for potentially stale secrets.
 *
 * @param secretRefs - Set of secret names referenced in the workflow
 * @param secretLastAccessed - Map of secret name to last accessed timestamp (or undefined if never accessed)
 * @param staleThresholdDays - Number of days after which a secret is considered stale (default: 90)
 * @returns Validation warnings for stale secrets
 */
export function checkStaleSecrets(
  secretRefs: Set<string>,
  secretLastAccessed: Map<string, string | undefined>,
  staleThresholdDays = 90
): PublishError[] {
  const warnings: PublishError[] = [];
  const now = Date.now();
  const staleThreshold = staleThresholdDays * 24 * 60 * 60 * 1000;

  for (const secretName of secretRefs) {
    const lastAccessed = secretLastAccessed.get(secretName);

    if (!lastAccessed) {
      warnings.push({
        severity: 'warning',
        stepPath: 'workflow',
        code: 'SECRET_NEVER_ACCESSED',
        message: `Secret "${secretName}" has never been accessed. Verify it contains the correct value.`
      });
      continue;
    }

    const lastAccessedTime = new Date(lastAccessed).getTime();
    if (now - lastAccessedTime > staleThreshold) {
      const daysSinceAccess = Math.floor((now - lastAccessedTime) / (24 * 60 * 60 * 1000));
      warnings.push({
        severity: 'warning',
        stepPath: 'workflow',
        code: 'SECRET_STALE',
        message: `Secret "${secretName}" hasn't been accessed in ${daysSinceAccess} days. Verify it's still valid.`
      });
    }
  }

  return warnings;
}
