'use server';

import { z } from 'zod';
import { createHash } from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { RateLimiterMemory } from 'rate-limiter-flexible';
import type { Knex } from 'knex';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { deleteEntityWithValidation } from '@alga-psa/core/server';
import { preCheckDeletion } from '@alga-psa/auth';
import { withAuth, hasPermission, getCurrentUser } from '@alga-psa/auth';
import {
  getActionRegistryV2,
  getNodeTypeRegistry,
  getSchemaRegistry,
  initializeWorkflowRuntimeV2,
  applyRedactions,
  isWorkflowEventTrigger,
  isWorkflowOneTimeScheduleTrigger,
  isWorkflowRecurringScheduleTrigger,
  isWorkflowTimeTrigger,
  resolveActionCallOutputSchema,
  buildWorkflowDesignerActionCatalog,
  getWorkflowIntegrationModuleRegistry,
  resolveAvailableIntegrationModuleKeys,
  zodToJsonSchemaDocument,
  zodToWorkflowJsonSchema,
  validateWorkflowDefinition,
  validateInputMapping,
  resolveInputMapping,
  createSecretResolverFromProvider,
  verifySecretsExist,
  simulateWorkflowDefinition,
  applyTriggerPayloadMapping,
  buildSampleFromJsonSchema,
  buildWorkflowAuthoringGuide,
  didYouMean,
  inferExpressionResultTypes,
  type WorkflowEventTrigger,
  type WorkflowTrigger,
  type PublishError
} from '@alga-psa/workflows/runtime';
import { createTenantSecretProvider } from '@alga-psa/workflows/secrets';
import {
  WorkflowActionInvocationModelV2,
  WorkflowDataStoreModel,
  WorkflowDefinitionModelV2,
  WorkflowDefinitionVersionModelV2,
  WorkflowEntityLinkModel,
  WorkflowRunLogModelV2,
  WorkflowRunModelV2,
  WorkflowRunSnapshotModelV2,
  WorkflowRunStepModelV2,
  WorkflowRunWaitModelV2,
  WorkflowRuntimeEventModelV2,
  buildAutoPauseStatePatch,
  type WorkflowDefinitionRecord,
  type WorkflowDefinitionVersionRecord,
  type WorkflowScheduleStateRecord,
} from '@alga-psa/workflows/persistence';
import { auditLog } from '@alga-psa/db';
import { analytics } from '@alga-psa/analytics';
import { EventCatalogModel } from '../models/eventCatalog';
import {
  filterConversationWorkflowSchemaRefs,
  filterVisibleWorkflowEvents,
  getHiddenConversationWorkflowEventNames,
  isConversationWorkflowContractVisible,
  isConversationWorkflowSchemaVisible,
} from '../lib/featureGatedEvents';
import {
  buildDesiredWorkflowSchedule,
  deleteWorkflowScheduleState,
  revalidateExternalWorkflowSchedulesForPublishedVersion,
  syncWorkflowScheduleState
} from '../lib/workflowScheduleLifecycle';
import {
  INTERACTIVE_ENGINE_CONNECT_TIMEOUT_MS,
  isWorkflowRunLaunchError,
  launchPublishedWorkflowRun,
  recordFailedWorkflowRunLaunch,
  type WorkflowRunLaunchFailureReason
} from '../lib/workflowRunLauncher';
import { buildEventTriggerFireKey } from '../lib/workflowEventTriggerFireKey';
import {
  cancelWorkflowRuntimeV2TemporalRun,
  signalWorkflowRuntimeV2Event,
  signalWorkflowRuntimeV2HumanTask,
  signalWorkflowRuntimeV2QuotaResume
} from '../lib/workflowRuntimeV2Temporal';
import { getDateTriggerSourceDefinition } from '@alga-psa/event-schemas';
import { resolveWorkflowEventCorrelation } from '../lib/workflowEventCorrelation';
import type { DeletionValidationResult } from '@alga-psa/types';
import {
  CreateWorkflowDefinitionInput,
  DeleteWorkflowDefinitionInput,
  GetWorkflowDefinitionVersionInput,
  ListWorkflowDefinitionsPagedInput,
  PublishWorkflowDefinitionInput,
  RunIdInput,
  RunActionInput,
  ReplayWorkflowRunInput,
  SimulateWorkflowDefinitionInput,
  EventIdInput,
  GetLatestWorkflowRunInput,
  SchemaRefInput,
  ListWorkflowRunsInput,
  ListWorkflowRunSummaryInput,
  ListWorkflowRunLogsInput,
  ListWorkflowAuditLogsInput,
  ListWorkflowEventsInput,
  ListWorkflowEventsPagedInput,
  ListWorkflowDeadLetterInput,
  StartWorkflowRunInput,
  SubmitWorkflowEventInput,
  UpdateWorkflowDefinitionInput,
  UpdateWorkflowDefinitionMetadataInput,
  WorkflowIdInput
} from './workflow-runtime-v2-schemas';
import {
  WORKFLOW_AUDIT_CSV_HEADERS,
  buildActorMap,
  buildCsv as buildWorkflowAuditCsv,
  formatActorName,
  buildWorkflowAuditCsvRows
} from './workflow-audit-csv';
import { workflowTenantDb, workflowTenantTable } from '../lib/workflowTenantDb';
import { runWithEvaluationRequestBudget } from '@alga-psa/workflows/runtime/expressionEngine';
import { installExpressionAdmissionTelemetry } from '../runtime/expressionAdmissionTelemetry';
import { isActionMessageError, type ActionMessageError } from '@alga-psa/ui/lib/errorHandling';
import { workflowTagRefusal } from '../lib/workflowTagRefusal';
import { consumeWorkflowSimulationQuota, WorkflowSimulationRateLimitError } from '../lib/workflowSimulationRateLimit';
import { describeManualRunPayloadFailure, type WorkflowPayloadValidationFailure } from '../authoring/payloadIssues';

installExpressionAdmissionTelemetry();

const throwHttpError = (status: number, message: string, details?: unknown, retryAfterSeconds?: number): never => {
  const error = new Error(message) as Error & { status?: number; details?: unknown; retryAfterSeconds?: number };
  error.status = status;
  if (retryAfterSeconds !== undefined) {
    error.retryAfterSeconds = retryAfterSeconds;
  }
  if (details) {
    error.details = details;
  }
  throw error;
};

const WORKFLOW_EVENT_INGESTION_FAILED_MESSAGE = 'Workflow event could not be processed.';
const WORKFLOW_EVENT_DELIVERY_FAILED_MESSAGE = 'Workflow event was recorded but delivery failed.';

const EXPORT_RUNS_LIMIT = 1000;
const EXPORT_EVENTS_LIMIT = 1000;
const EXPORT_AUDIT_LIMIT = 5000;
const EXPORT_LOGS_LIMIT = 5000;

const extractQuotaPauseSummary = (waits: Array<{ wait_type?: string | null; status?: string | null; payload?: any }>) => {
  const quotaWait = waits.find((wait) => wait.wait_type === 'quota' && wait.status === 'WAITING');
  const payload = quotaWait?.payload;
  if (!payload || typeof payload !== 'object') return null;
  return {
    reason: payload.reason ?? 'workflow_step_quota_exceeded',
    periodStart: payload.periodStart ?? null,
    periodEnd: payload.periodEnd ?? null,
    usedCount: payload.usedCount ?? null,
    effectiveLimit: payload.effectiveLimit ?? null,
    periodSource: payload.periodSource ?? null,
    limitSource: payload.limitSource ?? null,
  };
};

const csvEscape = (value: unknown) => {
  if (value === null || value === undefined) return '';
  const text = String(value);
  if (/[",\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
};

const buildCsv = (headers: string[], rows: Array<Array<unknown>>) =>
  [headers.join(','), ...rows.map((row) => row.map(csvEscape).join(','))].join('\n');

const hashDefinition = (definition: Record<string, unknown>) => {
  try {
    return createHash('sha256').update(JSON.stringify(definition)).digest('hex');
  } catch {
    return null;
  }
};

const normalizeInstalledAppSlug = (value: string | null | undefined): string =>
  String(value ?? '').trim().toLowerCase();

const getInstalledWorkflowDesignerAppKeys = (publisher: string | null | undefined, name: string | null | undefined): string[] => {
  const normalizedName = normalizeInstalledAppSlug(name);
  if (!normalizedName) return [];

  const candidates = new Set<string>([`app:${normalizedName}`]);
  const nameSegments = normalizedName.split('.').filter(Boolean);
  const leafName = nameSegments[nameSegments.length - 1];
  if (leafName && leafName !== normalizedName) {
    candidates.add(`app:${leafName}`);
  }

  const normalizedPublisher = normalizeInstalledAppSlug(publisher);
  if (normalizedPublisher) {
    candidates.add(`app:${normalizedPublisher}.${normalizedName}`);
  }

  return Array.from(candidates);
};

const loadAvailableWorkflowDesignerAppKeys = async (
  knex: Knex,
  tenantId: string | null | undefined
): Promise<Set<string>> => {
  if (!tenantId) return new Set();

  const [hasInstallTable, hasRegistryTable] = await Promise.all([
    knex.schema.hasTable('tenant_extension_install'),
    knex.schema.hasTable('extension_registry')
  ]);
  if (!hasInstallTable || !hasRegistryTable) {
    return new Set();
  }

  const rows = await tenantDb(knex, tenantId).table('tenant_extension_install as install')
    .innerJoin('extension_registry as registry', 'registry.id', 'install.registry_id')
    .andWhere((builder) => {
      builder.where('install.is_enabled', true).orWhere('install.status', 'enabled');
    })
    .select<{ publisher: string | null; name: string | null }[]>([
      'registry.publisher as publisher',
      'registry.name as name'
    ]);

  const availableKeys = new Set<string>();
  for (const row of rows) {
    for (const appKey of getInstalledWorkflowDesignerAppKeys(row.publisher, row.name)) {
      availableKeys.add(appKey);
    }
  }

  return availableKeys;
};

const loadAvailableFirstPartyIntegrationAppKeys = async (
  knex: Knex,
  tenantId: string | null | undefined
): Promise<Set<string>> => {
  return resolveAvailableIntegrationModuleKeys(knex, tenantId);
};

const isEnterpriseEdition = (): boolean => {
  const edition = (process.env.EDITION ?? '').toLowerCase();
  const publicEdition = (process.env.NEXT_PUBLIC_EDITION ?? '').toLowerCase();
  return edition === 'ee' || edition === 'enterprise' || publicEdition === 'enterprise';
};

const isObjectRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const schemaDeclaresTopLevelProperty = (
  schemaInput: unknown,
  propertyName: string,
  rootInput: unknown = schemaInput
): boolean => {
  if (!isObjectRecord(schemaInput) || !isObjectRecord(rootInput)) {
    return false;
  }

  const resolved = resolveJsonSchemaRef(schemaInput, rootInput);
  const properties = resolved.properties;
  if (isObjectRecord(properties) && Object.prototype.hasOwnProperty.call(properties, propertyName)) {
    return true;
  }

  const variants = [
    ...(Array.isArray(resolved.anyOf) ? resolved.anyOf : []),
    ...(Array.isArray(resolved.oneOf) ? resolved.oneOf : []),
  ];
  return variants.some((variant) => schemaDeclaresTopLevelProperty(variant, propertyName, rootInput));
};

const stripImplicitTenantIdFromManualRunPayload = (
  payload: Record<string, unknown>,
  payloadSchemaJson: unknown
): Record<string, unknown> => {
  if (!Object.prototype.hasOwnProperty.call(payload, 'tenantId')) {
    return payload;
  }
  if (!isObjectRecord(payloadSchemaJson)) {
    return payload;
  }
  if (schemaDeclaresTopLevelProperty(payloadSchemaJson, 'tenantId')) {
    return payload;
  }

  const { tenantId: _tenantId, ...rest } = payload;
  return rest;
};

const formatSchedulePayloadValidationMessage = (issues: ReadonlyArray<{ path?: ReadonlyArray<PropertyKey>; message?: string }>): string => {
  if (!issues.length) {
    return 'Schedule payload failed validation against the latest published workflow schema.';
  }

  return issues
    .slice(0, 5)
    .map((issue) => {
      const path = Array.isArray(issue.path) && issue.path.length > 0 ? issue.path.join('.') : 'payload';
      const message = typeof issue.message === 'string' && issue.message.trim()
        ? issue.message.trim()
        : 'Invalid value';
      return `${path}: ${message}`;
    })
    .join('; ');
};

type ValidationStatus = 'valid' | 'warning' | 'error';

const deriveValidationStatus = (errors: PublishError[], warnings: PublishError[]): ValidationStatus => {
  if (errors.length > 0) return 'error';
  if (warnings.length > 0) return 'warning';
  return 'valid';
};

const buildUnknownPayloadSchemaRefError = (schemaRef: string, suggestions: string[]): PublishError => ({
  severity: 'error',
  stepPath: 'root',
  code: 'UNKNOWN_PAYLOAD_SCHEMA_REF',
  message: suggestions.length
    ? `Unknown payload schema ref "${schemaRef}". Did you mean: ${suggestions.join(', ')}?`
    : `Unknown payload schema ref "${schemaRef}".`,
  ...(suggestions.length ? { suggestion: `Did you mean "${suggestions[0]}"?` } : {})
});

const buildTimeTriggerMissingRunAtError = (): PublishError => ({
  severity: 'error',
  stepPath: 'root.trigger.runAt',
  code: 'TIME_TRIGGER_RUN_AT_REQUIRED',
  message: 'One-time schedule triggers require a runAt timestamp.'
});

const buildTimeTriggerInvalidRunAtError = (message: string): PublishError => ({
  severity: 'error',
  stepPath: 'root.trigger.runAt',
  code: 'TIME_TRIGGER_INVALID_RUN_AT',
  message
});

const buildTimeTriggerInvalidCronError = (message: string): PublishError => ({
  severity: 'error',
  stepPath: 'root.trigger.cron',
  code: 'TIME_TRIGGER_INVALID_CRON',
  message
});

const buildTimeTriggerInvalidTimezoneError = (): PublishError => ({
  severity: 'error',
  stepPath: 'root.trigger.timezone',
  code: 'TIME_TRIGGER_INVALID_TIMEZONE',
  message: 'Recurring schedule triggers require a valid IANA timezone.'
});

const validateTimeTriggerTimezone = (timezone: string): boolean => {
  try {
    // eslint-disable-next-line no-new
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date());
    return true;
  } catch {
    return false;
  }
};

const validateFiveFieldCron = (cron: string): { ok: true; value: string } | { ok: false; message: string } => {
  const value = String(cron || '').trim();
  if (!value) {
    return { ok: false, message: 'Recurring schedule triggers require a cron expression.' };
  }
  if (value.length > 128) {
    return { ok: false, message: 'Cron expression too long.' };
  }
  const parts = value.split(/\s+/).filter(Boolean);
  if (parts.length !== 5) {
    return { ok: false, message: 'Recurring schedule triggers require a 5-field cron expression (minute hour day-of-month month day-of-week).' };
  }
  for (const part of parts) {
    if (!/^[0-9*/,-]+$/.test(part)) {
      return { ok: false, message: 'Cron expression contains unsupported characters.' };
    }
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts;
  const domIsSet = dayOfMonth !== '*';
  const dowIsSet = dayOfWeek !== '*';
  if (domIsSet && dowIsSet) {
    return { ok: false, message: 'Cron cannot set both day-of-month and day-of-week.' };
  }
  const allOtherStars = hour === '*' && dayOfMonth === '*' && month === '*' && dayOfWeek === '*';
  if (allOtherStars && (minute === '*' || minute === '*/1' || minute === '*/2' || minute === '*/3' || minute === '*/4')) {
    return { ok: false, message: 'Cron too frequent (minimum interval is 5 minutes).' };
  }
  return { ok: true, value };
};

const collectTimeTriggerValidationErrors = (trigger: WorkflowTrigger | null | undefined): PublishError[] => {
  if (isWorkflowOneTimeScheduleTrigger(trigger)) {
    if (!trigger.runAt || !String(trigger.runAt).trim()) {
      return [buildTimeTriggerMissingRunAtError()];
    }
    const runAtDate = new Date(trigger.runAt);
    if (Number.isNaN(runAtDate.getTime())) {
      return [buildTimeTriggerInvalidRunAtError('One-time schedule triggers require a valid ISO 8601 timestamp.')];
    }
    if (runAtDate.getTime() <= Date.now()) {
      return [buildTimeTriggerInvalidRunAtError('One-time schedule triggers must be scheduled in the future.')];
    }
    return [];
  }

  if (isWorkflowRecurringScheduleTrigger(trigger)) {
    const cronResult = validateFiveFieldCron(trigger.cron);
    if (!cronResult.ok) {
      return [buildTimeTriggerInvalidCronError('message' in cronResult ? cronResult.message : 'Recurring schedule triggers require a valid cron expression.')];
    }
    if (!trigger.timezone || !validateTimeTriggerTimezone(trigger.timezone)) {
      return [buildTimeTriggerInvalidTimezoneError()];
    }
  }

  return [];
};

const getLatestPublishedWorkflowVersion = async (
  knex: Awaited<ReturnType<typeof createTenantKnex>>['knex'],
  workflowId: string,
  tenant?: string | null
): Promise<WorkflowDefinitionVersionRecord | null> => {
  const versions = await WorkflowDefinitionVersionModelV2.listByWorkflow(knex, workflowId, tenant);
  return versions[0] ?? null;
};

const normalizeTimeTriggerDraftContract = <T extends Record<string, unknown>>(params: {
  definition: T;
  payloadSchemaMode: 'inferred' | 'pinned';
  pinnedPayloadSchemaRef: string | null;
}): {
  definition: T;
  payloadSchemaMode: 'inferred' | 'pinned';
  pinnedPayloadSchemaRef: string | null;
  payloadSchemaProvenance: 'inferred' | 'pinned';
} => {
  const trigger = params.definition.trigger;
  if (!isWorkflowTimeTrigger(trigger as any)) {
    const payloadSchemaMode = params.payloadSchemaMode;
    return {
      definition: params.definition,
      payloadSchemaMode,
      pinnedPayloadSchemaRef: params.pinnedPayloadSchemaRef,
      payloadSchemaProvenance: payloadSchemaMode === 'pinned' ? 'pinned' : 'inferred'
    };
  }

  return {
    definition: {
      ...params.definition,
      trigger: undefined
    },
    payloadSchemaMode: params.payloadSchemaMode,
    pinnedPayloadSchemaRef: params.pinnedPayloadSchemaRef,
    payloadSchemaProvenance: params.payloadSchemaMode === 'pinned' ? 'pinned' : 'inferred'
  };
};

const buildUnknownTriggerSourceSchemaRefError = (eventName: string): PublishError => ({
  severity: 'error',
  stepPath: 'root.trigger',
  code: 'UNKNOWN_TRIGGER_SOURCE_SCHEMA_REF',
  message: `Unknown trigger source schema ref for event "${eventName}". Set trigger.sourcePayloadSchemaRef or register payload_schema_ref in the event catalog.`
});

const buildTriggerMappingRequiredError = (eventName: string, sourceRef: string, payloadRef: string): PublishError => ({
  severity: 'error',
  stepPath: 'root.trigger.payloadMapping',
  code: 'TRIGGER_MAPPING_REQUIRED',
  message: `Trigger mapping is required for "${eventName}" because source schema "${sourceRef}" differs from workflow payload schema "${payloadRef}".`
});

const buildTriggerMappingPayloadRootError = (expr: string, path: string): PublishError => ({
  severity: 'error',
  stepPath: `root.trigger.payloadMapping${path}`,
  code: 'TRIGGER_MAPPING_INVALID_ROOT',
  message: `Trigger mapping expressions must use "event.payload" (not "payload"): ${expr}`
});

const resolveJsonSchemaRef = (schema: any, root: any): any => {
  if (!schema || typeof schema !== 'object') return schema;
  if (schema.$ref && typeof schema.$ref === 'string' && schema.$ref.startsWith('#/')) {
    const parts = schema.$ref.slice(2).split('/');
    let cursor: any = root;
    for (const part of parts) {
      if (!cursor || typeof cursor !== 'object') return schema;
      cursor = cursor[part];
    }
    return cursor ?? schema;
  }
  return schema;
};

const collectRequiredPathsFromJsonSchema = (schema: any, root: any, prefix = ''): string[] => {
  const resolved = resolveJsonSchemaRef(schema, root);
  if (!resolved || typeof resolved !== 'object') return [];

  const list: string[] = [];

  const maybeAllOf = Array.isArray(resolved.allOf) ? resolved.allOf : null;
  if (maybeAllOf) {
    for (const entry of maybeAllOf) {
      list.push(...collectRequiredPathsFromJsonSchema(entry, root, prefix));
    }
    return Array.from(new Set(list));
  }

  const type = Array.isArray(resolved.type)
    ? (resolved.type.includes('object') ? 'object' : resolved.type[0])
    : resolved.type;

  if (type !== 'object' || !resolved.properties || typeof resolved.properties !== 'object') {
    return [];
  }

  const required = Array.isArray(resolved.required) ? resolved.required.filter((v: any) => typeof v === 'string') : [];
  for (const prop of required) {
    const nextPrefix = prefix ? `${prefix}.${prop}` : prop;
    list.push(nextPrefix);
    const propSchema = resolved.properties[prop];
    list.push(...collectRequiredPathsFromJsonSchema(propSchema, root, nextPrefix));
  }

  return Array.from(new Set(list));
};

const collectTriggerMappingExprPaths = (value: any, jsonPointerPath = ''): Array<{ expr: string; path: string }> => {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) => collectTriggerMappingExprPaths(item, `${jsonPointerPath}/${idx}`));
  }
  if (typeof value !== 'object') return [];

  if ('$expr' in value && typeof (value as any).$expr === 'string') {
    return [{ expr: String((value as any).$expr), path: jsonPointerPath }];
  }

  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
    collectTriggerMappingExprPaths(child, `${jsonPointerPath}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`)
  );
};

const mappingSatisfiesRequiredPaths = (mapping: any, requiredPaths: string[]): boolean => {
  if (!mapping || typeof mapping !== 'object') return false;

  const mappedPaths = new Set<string>();

  const addPathWithPrefixes = (path: string) => {
    if (!path) return;
    const parts = path.split('.').filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      const prefix = parts.slice(0, i + 1).join('.');
      mappedPaths.add(prefix);
    }
  };

  const visit = (node: any, prefix = '') => {
    if (node === null || node === undefined) return;
    if (typeof node !== 'object' || Array.isArray(node)) {
      if (prefix) addPathWithPrefixes(prefix);
      return;
    }

    if ('$expr' in node || '$secret' in node) {
      if (prefix) addPathWithPrefixes(prefix);
      return;
    }

    const entries = Object.entries(node as Record<string, unknown>);
    if (entries.length === 0) {
      if (prefix) addPathWithPrefixes(prefix);
      return;
    }

    for (const [key, child] of entries) {
      const nextPrefix = prefix ? `${prefix}.${key}` : key;
      visit(child, nextPrefix);
    }
  };

  visit(mapping, '');

  const mapped = Array.from(mappedPaths);
  return requiredPaths.every((req) => {
    return mapped.some((path) => path === req || (req.startsWith(path) && req.charAt(path.length) === '.'));
  });
};

const listSecretNames = async (knex: Awaited<ReturnType<typeof createTenantKnex>>['knex'], tenant?: string | null): Promise<Set<string> | null> => {
  if (!tenant) return null;
  const provider = createTenantSecretProvider(knex, tenant);
  const secrets = await provider.list();
  return new Set(secrets.map((secret: { name: string }) => secret.name));
};

const stableJson = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(stableJson);
  if (!value || typeof value !== 'object') return value;
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    out[key] = stableJson(obj[key]);
  }
  return out;
};

const stableStringify = (value: unknown): string => JSON.stringify(stableJson(value));

const unavailableConversationWorkflowContract = {
  severity: 'error' as const,
  stepPath: 'root',
  code: 'WORKFLOW_EVENT_CONTRACT_UNAVAILABLE',
  message: 'The selected workflow event or payload schema is unavailable.',
};

const readVisiblePayloadSchema = async (ref: string | undefined, tenant: string | null | undefined) => {
  const registry = getSchemaRegistry();
  return ref && await isConversationWorkflowSchemaVisible(ref, tenant ?? undefined) && registry.has(ref)
    ? registry.toJsonSchema(ref)
    : null;
};

const computeValidation = async (params: {
  definition: Record<string, unknown>;
  payloadSchemaRef?: string | null;
  payloadSchemaJson?: Record<string, unknown> | null;
  knex: Awaited<ReturnType<typeof createTenantKnex>>['knex'];
  tenant?: string | null;
  pinnedPayloadSchemaRef?: string | null;
}) => {
  const { definition, payloadSchemaRef, payloadSchemaJson, knex, tenant } = params;
  const trigger = definition.trigger as WorkflowTrigger | undefined;
  const eventTrigger = isWorkflowEventTrigger(trigger) ? trigger : null;
  if (!await isConversationWorkflowContractVisible(tenant, [eventTrigger?.eventName], [
    payloadSchemaRef, params.pinnedPayloadSchemaRef, eventTrigger?.sourcePayloadSchemaRef,
  ])) {
    return { status: 'error' as const, errors: [unavailableConversationWorkflowContract], warnings: [],
      contextJson: null, payloadSchemaHash: null };
  }
  const validation = validateWorkflowDefinition(
    definition as any,
    payloadSchemaJson ?? undefined
  );

  const errors = [...validation.errors];
  const warnings = [...validation.warnings];
  errors.push(...collectTimeTriggerValidationErrors((definition as any)?.trigger));

  if (!payloadSchemaRef || !String(payloadSchemaRef).trim()) {
    errors.push({
      severity: 'error',
      stepPath: 'root.payloadSchemaRef',
      code: 'PAYLOAD_SCHEMA_REF_MISSING',
      message: 'Workflow payload schema ref is required before publishing or running.'
    });
  } else if (!payloadSchemaJson) {
    errors.push({
      severity: 'error',
      stepPath: 'root.payloadSchemaRef',
      code: 'PAYLOAD_SCHEMA_REF_UNKNOWN',
      message: `Workflow payload schema ref "${String(payloadSchemaRef)}" is not present in the schema registry.`
    });
  }

  const payloadSchemaHash =
    payloadSchemaJson
      ? createHash('sha256').update(stableStringify(payloadSchemaJson)).digest('hex')
      : null;
  let triggerSourceSchemaRef: string | null = null;
  let triggerSchemaRefStatus: 'known' | 'missing' | 'unknown' = 'missing';

  const normalizeTypes = (schema: any): Set<string> => {
    if (!schema || typeof schema !== 'object') return new Set(['unknown']);
    const typeVal = schema.type;
    const base = new Set<string>();
    const add = (t: unknown) => {
      if (typeof t !== 'string') return;
      if (t === 'integer') base.add('number');
      else base.add(t);
    };
    if (Array.isArray(typeVal)) typeVal.forEach(add);
    else add(typeVal);
    if (schema.anyOf && Array.isArray(schema.anyOf)) {
      // Prefer the non-null option, but keep null if present.
      schema.anyOf.forEach((s: any) => {
        const t = normalizeTypes(s);
        t.forEach((x) => base.add(x));
      });
    }
    if (base.size === 0) base.add('unknown');
    return base;
  };

  const decodeJsonPointerSegment = (segment: string): string =>
    segment.replace(/~1/g, '/').replace(/~0/g, '~');

  const resolveLocalSchemaRef = (ref: string | undefined, rootSchema: any): any | null => {
    if (!ref || !rootSchema || typeof rootSchema !== 'object') return null;
    if (ref === '#') return rootSchema;
    if (!ref.startsWith('#/')) return null;

    const parts = ref.slice(2).split('/').map(decodeJsonPointerSegment);
    let current: any = rootSchema;
    for (const part of parts) {
      if (!current || typeof current !== 'object') return null;
      current = current[part];
    }
    return current && typeof current === 'object' ? current : null;
  };

  const resolveSchemaNode = (node: any, rootSchema: any, seenRefs = new Set<string>()): any => {
    if (!node || typeof node !== 'object') return node;
    if (node.$ref && typeof node.$ref === 'string' && !seenRefs.has(node.$ref)) {
      seenRefs.add(node.$ref);
      const resolved = resolveLocalSchemaRef(node.$ref, rootSchema);
      if (resolved) return resolveSchemaNode(resolved, rootSchema, seenRefs);
    }
    return node;
  };

  const resolveSchemaAtPath = (schema: any, path: string[]): any | null => {
    if (!schema || typeof schema !== 'object') return null;
    const root = schema;

    const descend = (node: any, remaining: string[]): any | null => {
      const current = resolveSchemaNode(node, root);
      if (!current) return null;
      if (remaining.length === 0) return current;

      if (current.anyOf && Array.isArray(current.anyOf)) {
        for (const variant of current.anyOf) {
          const resolved = descend(variant, remaining);
          if (resolved) return resolved;
        }
        return null;
      }

      const [seg, ...rest] = remaining;
      if (current.type === 'object' && current.properties && typeof current.properties === 'object') {
        return descend((current.properties as any)[seg] ?? null, rest);
      }
      if (current.type === 'array' && current.items) {
        // Only support `.items.<prop>` lookup if seg is 'items'
        if (seg === 'items') {
          return descend(current.items, rest);
        }
        return null;
      }
      return null;
    };

    return descend(schema, path);
  };

  const literalTypes = (value: unknown): Set<string> => {
    if (value === null) return new Set(['null']);
    if (Array.isArray(value)) return new Set(['array']);
    switch (typeof value) {
      case 'string':
        return new Set(['string']);
      case 'number':
        return new Set(['number']);
      case 'boolean':
        return new Set(['boolean']);
      case 'object':
        return new Set(['object']);
      default:
        return new Set(['unknown']);
    }
  };

  const cloneJsonSchema = (schema: any): any => JSON.parse(JSON.stringify(schema ?? {}));

  const normalizeAssignmentPath = (path: string): string => {
    const trimmed = path.trim();
    if (!trimmed) return trimmed;
    const scoped = trimmed.startsWith('payload.')
      || trimmed.startsWith('vars.')
      || trimmed.startsWith('meta.')
      || trimmed.startsWith('error.')
      || trimmed.startsWith('/');
    return scoped ? trimmed : `vars.${trimmed}`;
  };

  const assignmentPathParts = (path: string): { scope: 'payload' | 'vars' | 'meta' | 'error'; parts: string[] } | null => {
    const normalized = normalizeAssignmentPath(path);
    if (normalized.startsWith('/')) {
      return {
        scope: 'payload',
        parts: normalized
          .replace(/^\//, '')
          .split('/')
          .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))
          .filter(Boolean),
      };
    }

    const [scope, ...parts] = normalized.split('.').filter(Boolean);
    if (scope === 'payload' || scope === 'vars' || scope === 'meta' || scope === 'error') {
      return { scope, parts };
    }
    return null;
  };

  const setSchemaAtPath = (root: any, parts: string[], schema: any): void => {
    if (!root || typeof root !== 'object' || parts.length === 0) return;
    root.type = 'object';
    root.properties = root.properties && typeof root.properties === 'object' ? root.properties : {};
    let cursor = root;
    parts.forEach((part, index) => {
      cursor.properties = cursor.properties && typeof cursor.properties === 'object' ? cursor.properties : {};
      const isLeaf = index === parts.length - 1;
      if (isLeaf) {
        cursor.properties[part] = cloneJsonSchema(schema);
        return;
      }
      const existing = cursor.properties[part];
      if (!existing || typeof existing !== 'object' || existing.type !== 'object') {
        cursor.properties[part] = { type: 'object', properties: {} };
      }
      cursor = cursor.properties[part];
    });
  };

  const inferredPayloadSchemaJson = payloadSchemaJson ? cloneJsonSchema(payloadSchemaJson) : null;

  // Infers what an expression produces: operators and function calls are typed by the
  // shared inference, and field paths resolve against the schemas in scope here.
  const exprPathToSchemaTypes = (expr: string, ctx: { payload?: any | null; eventPayload?: any | null; vars?: Map<string, any> }): Set<string> =>
    inferExpressionResultTypes(expr, (segments) => {
      // Array indexes resolve through the array's `items` schema.
      const parts = segments.map((segment) => (segment.kind === 'index' ? 'items' : segment.name));
      const [root, ...rest] = parts;
      const resolveTypes = (schema: any, path: string[]): Set<string> => {
        const resolved = resolveSchemaAtPath(schema, path);
        return resolved ? normalizeTypes(resolved) : new Set(['unknown']);
      };

      if (root === 'event' && rest[0] === 'payload' && ctx.eventPayload) {
        return resolveTypes(ctx.eventPayload, rest.slice(1));
      }
      if (root === 'payload' && ctx.payload) {
        return resolveTypes(ctx.payload, rest);
      }
      if (root === 'vars') {
        const [saveAs, ...sub] = rest;
        const baseSchema = saveAs ? ctx.vars?.get(saveAs) ?? null : null;
        if (!baseSchema) return new Set(['unknown']);
        return sub.length === 0 ? normalizeTypes(baseSchema) : resolveTypes(baseSchema, sub);
      }
      // meta.*, error.*, and secrets are not typed here.
      return new Set(['unknown']);
    });

  const isCompatible = (expected: Set<string>, actual: Set<string>): { ok: boolean; known: boolean } => {
    // Any 'unknown' member means the inference is partial (e.g. a nullable
    // field whose non-null side could not be resolved) — downgrade to the
    // warning path instead of failing validation on a guess.
    const expectedKnown = !expected.has('unknown');
    const actualKnown = !actual.has('unknown');
    const known = expectedKnown && actualKnown;
    if (!known) return { ok: true, known: false };
    // Nullability: if expected includes null, allow actual null; otherwise normal check.
    for (const a of actual) {
      if (expected.has(a)) return { ok: true, known: true };
      // allow number into integer already normalized
    }
    // expected "object" should accept "array"? no.
    return { ok: false, known: true };
  };

  const validateMappingTypesAgainstSchema = (params: {
    mapping: any;
    targetSchema: any;
    options: { stepPath: string; stepId: string; fieldName: string };
    ctx: { payload?: any | null; eventPayload?: any | null; vars?: Map<string, any> };
  }): void => {
    const { mapping, targetSchema, options, ctx } = params;
    if (!mapping || typeof mapping !== 'object') return;
    if (!targetSchema || typeof targetSchema !== 'object') return;

    for (const [field, value] of Object.entries(mapping as Record<string, unknown>)) {
      const targetFieldSchema = resolveSchemaAtPath(targetSchema, [field]);
      if (!targetFieldSchema) continue;
      const expected = normalizeTypes(targetFieldSchema);

      let actual: Set<string>;
      if (value && typeof value === 'object' && '$expr' in (value as any)) {
        const exprSource = String((value as any).$expr ?? '');
        if (!exprSource.trim()) continue;
        actual = exprPathToSchemaTypes(exprSource, ctx);
      } else if (value && typeof value === 'object' && '$secret' in (value as any)) {
        actual = new Set(['string']);
      } else {
        actual = literalTypes(value);
      }

      const compat = isCompatible(expected, actual);
      if (!compat.ok && compat.known) {
        errors.push({
          severity: 'error',
          stepPath: options.stepPath,
          stepId: options.stepId,
          code: 'MAPPING_TYPE_INCOMPATIBLE',
          message: `Type "${Array.from(actual).join('|')}" is incompatible with expected "${Array.from(expected).join('|')}" for "${options.fieldName}.${field}".`
        });
      } else if (!compat.known && (expected.size === 1 && !expected.has('unknown'))) {
        warnings.push({
          severity: 'warning',
          stepPath: options.stepPath,
          stepId: options.stepId,
          code: 'MAPPING_TYPE_UNKNOWN',
          message: `Can't check that "${options.fieldName}.${field}" produces a ${Array.from(expected).join(' or ')}: the value's type isn't known until the workflow runs. Make sure the expression returns a ${Array.from(expected).join(' or ')}.`
        });
      }
    }
  };

  if (isWorkflowEventTrigger(trigger) && trigger.eventName.length > 0) {
    const eventName = String(trigger.eventName);
    const schemaRegistry = getSchemaRegistry();
    const overrideSource = typeof trigger.sourcePayloadSchemaRef === 'string' && trigger.sourcePayloadSchemaRef.trim()
      ? String(trigger.sourcePayloadSchemaRef).trim()
      : null;
    const catalog = tenant ? await EventCatalogModel.getByEventType(knex, eventName, tenant) : null;
    if (tenant && !catalog && !overrideSource) {
      const knownEvents = await EventCatalogModel.getAll(knex, tenant, { limit: 2000, offset: 0 });
      const visibleEvents = await filterVisibleWorkflowEvents(knownEvents, { tenantId: tenant });
      const suggestion = didYouMean(
        eventName,
        visibleEvents
          .map((entry: { event_type?: unknown }) => (typeof entry.event_type === 'string' ? entry.event_type : ''))
          .filter(Boolean)
      );
      errors.push({
        severity: 'error',
        stepPath: 'root.trigger.eventName',
        code: 'UNKNOWN_TRIGGER_EVENT',
        message: suggestion
          ? `Event "${eventName}" is not in the event catalog. ${suggestion}`
          : `Event "${eventName}" is not in the event catalog. List known events via GET /api/workflow/registry/events.`,
        ...(suggestion ? { suggestion } : {})
      });
    }
    const catalogRef = typeof (catalog as any)?.payload_schema_ref === 'string' ? String((catalog as any).payload_schema_ref) : null;
    const candidateSourceRef = overrideSource ?? catalogRef;
    const sourceRef = candidateSourceRef && await isConversationWorkflowSchemaVisible(candidateSourceRef, tenant ?? undefined)
      ? candidateSourceRef : null;
    const sourceSchemaJson = sourceRef && schemaRegistry.has(sourceRef) ? (schemaRegistry.toJsonSchema(sourceRef) as any) : null;
    triggerSourceSchemaRef = sourceRef ?? null;
    if (!sourceRef) triggerSchemaRefStatus = 'missing';
    else triggerSchemaRefStatus = schemaRegistry.has(sourceRef) ? 'known' : 'unknown';

    if (!sourceRef || !schemaRegistry.has(sourceRef)) {
      errors.push(buildUnknownTriggerSourceSchemaRefError(eventName));
    }

    const mapping = trigger.payloadMapping;
    const mappingProvided = mapping && typeof mapping === 'object' && Object.keys(mapping).length > 0;
    const refsMatch = !!payloadSchemaRef && !!sourceRef && sourceRef === payloadSchemaRef;

    if (!refsMatch && !mappingProvided && sourceRef) {
      errors.push(buildTriggerMappingRequiredError(eventName, sourceRef, String(payloadSchemaRef ?? '')));
    }

    if (mappingProvided) {
      // Validate mapping expressions + secret refs using existing mapping validator.
      const mappingValidation = validateInputMapping(mapping as any, {
        stepPath: 'root.trigger.payloadMapping',
        stepId: 'trigger',
        fieldName: 'payloadMapping'
      });
      errors.push(...mappingValidation.errors);
      warnings.push(...mappingValidation.warnings);
      mappingValidation.secretRefs.forEach((ref) => validation.secretRefs.add(ref));

      // Enforce trigger mapping root: event.payload only (no payload alias).
      for (const item of collectTriggerMappingExprPaths(mapping)) {
        const expr = item.expr ?? '';
        if (/(^|[^A-Za-z0-9_$.])payload\./.test(expr)) {
          errors.push(buildTriggerMappingPayloadRootError(expr, item.path));
        }
      }

      // Deep nested required field validation against workflow payload schema.
      if (payloadSchemaJson) {
        const requiredPaths = collectRequiredPathsFromJsonSchema(payloadSchemaJson, payloadSchemaJson);
        if (requiredPaths.length > 0) {
          const ok = mappingSatisfiesRequiredPaths(mapping, requiredPaths);
          if (!ok) {
            errors.push({
              severity: 'error',
              stepPath: 'root.trigger.payloadMapping',
              code: 'TRIGGER_MAPPING_MISSING_REQUIRED_FIELDS',
              message: 'Trigger mapping does not provide values for all required fields in the workflow payload schema.'
            });
          }
        }
      }

      // Type compatibility (best-effort): compare mapping value types to workflow payload schema types.
      if (payloadSchemaJson && sourceSchemaJson) {
        validateMappingTypesAgainstSchema({
          mapping,
          targetSchema: payloadSchemaJson,
          options: { stepPath: 'root.trigger.payloadMapping', stepId: 'trigger', fieldName: 'payloadMapping' },
          ctx: { eventPayload: sourceSchemaJson, payload: payloadSchemaJson, vars: new Map() }
        });
      }
    }
  }

  // Type compatibility for action.call input mappings (best-effort)
  try {
    const registry = getActionRegistryV2();
    const steps = (definition as any)?.steps;
    if (Array.isArray(steps)) {
      const varsSchemas = new Map<string, any>();

      const walk = (list: any[]): void => {
        for (const step of list) {
          if (!step || typeof step !== 'object') continue;
          if (step.type === 'control.if') {
            walk(Array.isArray(step.then) ? step.then : []);
            if (Array.isArray(step.else)) walk(step.else);
            continue;
          }
          if (step.type === 'control.tryCatch') {
            walk(Array.isArray(step.try) ? step.try : []);
            walk(Array.isArray(step.catch) ? step.catch : []);
            continue;
          }
          if (step.type === 'control.forEach') {
            walk(Array.isArray(step.body) ? step.body : []);
            continue;
          }

          const cfg = (step as any).config ?? null;
          const saveAs = typeof cfg?.saveAs === 'string' ? cfg.saveAs : null;
          const actionId = step.type === 'action.call' ? (typeof cfg?.actionId === 'string' ? cfg.actionId : null) : null;
          const actionVersion = typeof cfg?.version === 'number' ? cfg.version : undefined;

          // Validate action.call inputMapping
          if (step.type === 'action.call' && actionId) {
            const defn = registry.get(actionId, actionVersion ?? 1);
            const inputSchemaJson = defn?.inputSchema ? (zodToJsonSchemaDocument(defn.inputSchema, { name: `${actionId}@${actionVersion ?? 1}.input` }) as any) : null;
            const inputMapping = cfg?.inputMapping ?? null;
            if (inputSchemaJson && inputMapping && typeof inputMapping === 'object') {
              validateMappingTypesAgainstSchema({
                mapping: inputMapping,
                targetSchema: inputSchemaJson,
                options: { stepPath: `root.steps.${String(step.id)}.config.inputMapping`, stepId: String(step.id), fieldName: 'inputMapping' },
                ctx: { payload: inferredPayloadSchemaJson, vars: varsSchemas, eventPayload: null }
              });
            }
          }

          // Track outputs for downstream type checks. Unscoped saveAs values remain vars.* for compatibility.
          if (saveAs && step.type === 'action.call' && actionId) {
            const out = resolveActionCallOutputSchema(registry as any, cfg as any);
            const parsedSaveAs = assignmentPathParts(saveAs);
            if (out && parsedSaveAs?.scope === 'vars' && parsedSaveAs.parts.length === 1) {
              varsSchemas.set(parsedSaveAs.parts[0], out);
            } else if (out && parsedSaveAs?.scope === 'payload' && inferredPayloadSchemaJson) {
              setSchemaAtPath(inferredPayloadSchemaJson, parsedSaveAs.parts, out);
            }
          }
        }
      };

      walk(steps);
    }
  } catch {
    // best-effort; do not break validation
  }

  if (!payloadSchemaJson && payloadSchemaRef) {
    const registry = getSchemaRegistry();
    const refs = await filterConversationWorkflowSchemaRefs(registry.listRefs(), tenant ?? undefined);
    const queryLower = payloadSchemaRef.toLowerCase();
    const suggestions = refs
      .filter((ref) => ref.toLowerCase().includes(queryLower) || ref.toLowerCase().endsWith(queryLower))
      .slice(0, 5);
    errors.push(buildUnknownPayloadSchemaRefError(payloadSchemaRef, suggestions));
  }

  if (validation.secretRefs.size > 0) {
    const knownSecrets = await listSecretNames(knex, tenant);
    if (knownSecrets) {
      const secretErrors = verifySecretsExist(validation.secretRefs, knownSecrets);
      errors.push(...secretErrors);
    }
  }

  const status = deriveValidationStatus(errors, warnings);
  return {
    ...validation,
    errors,
    warnings,
    status,
    payloadSchemaHash,
    contextJson: {
      payloadSchemaRef: payloadSchemaRef ?? null,
      payloadSchemaHash,
      triggerSourceSchemaRef,
      triggerSchemaRefStatus
    } as Record<string, unknown>
  };
};

const SENSITIVE_KEY_PATTERN = /(secret|token|password|api[_-]?key|authorization)/i;

const WORKFLOW_RUN_RATE_LIMIT_POINTS = Number(process.env.WORKFLOW_RUN_RATE_LIMIT_POINTS ?? 60);
const WORKFLOW_RUN_RATE_LIMIT_DURATION = Number(process.env.WORKFLOW_RUN_RATE_LIMIT_DURATION ?? 60);
const DEFAULT_WORKFLOW_RUN_PAYLOAD_BYTES = 512 * 1024;
const WORKFLOW_RUN_PAYLOAD_MAX_BYTES = Number(process.env.WORKFLOW_RUN_PAYLOAD_MAX_BYTES ?? DEFAULT_WORKFLOW_RUN_PAYLOAD_BYTES);
const WORKFLOW_RUN_PAYLOAD_LIMIT = Number.isFinite(WORKFLOW_RUN_PAYLOAD_MAX_BYTES)
  ? WORKFLOW_RUN_PAYLOAD_MAX_BYTES
  : DEFAULT_WORKFLOW_RUN_PAYLOAD_BYTES;

const workflowRunStartLimiter = new RateLimiterMemory({
  points: Number.isFinite(WORKFLOW_RUN_RATE_LIMIT_POINTS) ? WORKFLOW_RUN_RATE_LIMIT_POINTS : 60,
  duration: Number.isFinite(WORKFLOW_RUN_RATE_LIMIT_DURATION) ? WORKFLOW_RUN_RATE_LIMIT_DURATION : 60
});

const measurePayloadBytes = (payload: unknown) => {
  try {
    const serialized = JSON.stringify(payload ?? {});
    return Buffer.byteLength(serialized, 'utf8');
  } catch {
    return null;
  }
};

const expandDottedKeys = (input: Record<string, unknown>): Record<string, unknown> => {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!key.includes('.')) {
      result[key] = value;
      continue;
    }
    const parts = key.split('.').filter(Boolean);
    if (parts.length === 0) continue;
    let cursor: Record<string, unknown> = result;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      const isLeaf = i === parts.length - 1;
      if (isLeaf) {
        cursor[part] = value;
        continue;
      }
      const existing = cursor[part];
      if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
        cursor = existing as Record<string, unknown>;
        continue;
      }
      const next: Record<string, unknown> = {};
      cursor[part] = next;
      cursor = next;
    }
  }
  return result;
};

const redactSensitiveValues = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map((entry) => redactSensitiveValues(entry));
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).map(([key, val]) => {
      if (key === 'secretRef' || SENSITIVE_KEY_PATTERN.test(key)) {
        return [key, '***'];
      }
      return [key, redactSensitiveValues(val)];
    });
    return Object.fromEntries(entries);
  }
  return value;
};

type AuthUser = NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>;

const requireUser = async () => {
  const user = await getCurrentUser();
  if (!user) {
    throwHttpError(401, 'Unauthorized');
  }
  return user!;
};

type TenantRedactionConfig = {
  pointerRedactions: string[];
  keyPatterns: RegExp[];
};

const REDACTED_VALUE = '[REDACTED]';

const compileKeyPatterns = (patterns: string[]): RegExp[] => {
  const compiled: RegExp[] = [];
  patterns.forEach((pattern) => {
    if (!pattern) return;
    try {
      if (pattern.startsWith('/') && pattern.endsWith('/') && pattern.length > 2) {
        compiled.push(new RegExp(pattern.slice(1, -1), 'i'));
      } else {
        compiled.push(new RegExp(pattern, 'i'));
      }
    } catch {
      // ignore invalid patterns
    }
  });
  return compiled;
};

const loadTenantRedactionConfig = async (
  knex: Awaited<ReturnType<typeof createTenantKnex>>['knex'],
  tenant?: string | null
): Promise<TenantRedactionConfig> => {
  if (!tenant) {
    return { pointerRedactions: [], keyPatterns: [] };
  }
  try {
    const row = await tenantDb(knex, tenant).table('tenant_settings')
      .select('settings')
      .first();
    const settings = (row?.settings ?? {}) as any;
    const cfg = settings?.workflowRunStudio ?? {};
    const pointerRedactions = Array.isArray(cfg?.redactionPointers) ? cfg.redactionPointers.filter((v: any) => typeof v === 'string') : [];
    const keyPatternStrings = Array.isArray(cfg?.redactionKeyPatterns) ? cfg.redactionKeyPatterns.filter((v: any) => typeof v === 'string') : [];
    return {
      pointerRedactions,
      keyPatterns: compileKeyPatterns(keyPatternStrings)
    };
  } catch {
    return { pointerRedactions: [], keyPatterns: [] };
  }
};

const maskSensitiveKeysByPattern = (value: unknown, patterns: RegExp[]): unknown => {
  if (!value) return value;
  if (Array.isArray(value)) {
    return value.map((entry) => maskSensitiveKeysByPattern(entry, patterns));
  }
  if (typeof value !== 'object') return value;
  const obj = value as Record<string, unknown>;
  if ('$secret' in obj && typeof (obj as any).$secret === 'string') {
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (key === 'secretRef') {
      result[key] = val;
      continue;
    }
    if (SENSITIVE_KEY_PATTERN.test(key) || patterns.some((pattern) => pattern.test(key))) {
      result[key] = REDACTED_VALUE;
      continue;
    }
    result[key] = maskSensitiveKeysByPattern(val, patterns);
  }
  return result;
};

const applyRunStudioRedactions = (value: unknown, cfg: TenantRedactionConfig): unknown => {
  const withKeyMask = maskSensitiveKeysByPattern(value, cfg.keyPatterns);
  return applyRedactions(withKeyMask, cfg.pointerRedactions);
};

const requireRunTenantAccess = async (
  knex: Awaited<ReturnType<typeof createTenantKnex>>['knex'],
  runId: string,
  tenant?: string | null
) => {
  const run = await WorkflowRunModelV2.getById(knex, runId, tenant);
  if (!run) {
    return throwHttpError(404, 'Not found');
  }
  if (tenant) {
    if (!run.tenant || run.tenant !== tenant) {
      return throwHttpError(404, 'Not found');
    }
  }
  return run;
};

const requireWorkflowPermission = async (
  user: AuthUser,
  action: 'read' | 'manage' | 'publish' | 'admin',
  knex?: Awaited<ReturnType<typeof createTenantKnex>>['knex']
) => {
  const allowed = await hasPermission(user, 'workflow', action, knex);
  if (allowed) return;
  if (action === 'read') {
    const viewAllowed = await hasPermission(user, 'workflow', 'view', knex);
    if (viewAllowed) return;
    const manageAllowed = await hasPermission(user, 'workflow', 'manage', knex);
    if (manageAllowed) return;
    const adminAllowed = await hasPermission(user, 'workflow', 'admin', knex);
    if (adminAllowed) return;
  }
  if (action === 'manage') {
    const adminAllowed = await hasPermission(user, 'workflow', 'admin', knex);
    if (adminAllowed) return;
  }
  if (action === 'publish') {
    const adminAllowed = await hasPermission(user, 'workflow', 'admin', knex);
    if (adminAllowed) return;
  }
  throwHttpError(403, 'Forbidden');
};

const hasWorkflowScheduleTable = async (
  knex: Awaited<ReturnType<typeof createTenantKnex>>['knex']
): Promise<boolean> => knex.schema.hasTable('tenant_workflow_schedule');

const loadWorkflowScheduleStateMap = async (
  knex: Awaited<ReturnType<typeof createTenantKnex>>['knex'],
  workflowIds: string[],
  tenant?: string | null
): Promise<Map<string, WorkflowScheduleStateRecord>> => {
  if (!workflowIds.length) return new Map();
  if (!(await hasWorkflowScheduleTable(knex))) {
    return new Map();
  }

  const query = workflowTenantTable(knex, tenant, 'tenant_workflow_schedule')
    .select('*')
    .whereIn('workflow_id', workflowIds);

  const rows = await query as WorkflowScheduleStateRecord[];
  return new Map(rows.map((row) => [row.workflow_id, row]));
};

const auditWorkflowEvent = async (
  knex: Awaited<ReturnType<typeof createTenantKnex>>['knex'],
  user: AuthUser,
  tenant: string,
  params: {
    operation: string;
    tableName: 'workflow_definitions' | 'workflow_runs';
    recordId: string;
    changedData?: Record<string, unknown>;
    details?: Record<string, unknown>;
    source?: string | null;
  }
) => {
  const roleNames = user.roles?.map((role) => role.role_name) ?? [];
  await auditLog(knex, {
    tenant,
    userId: user.user_id,
    operation: params.operation,
    tableName: params.tableName,
    recordId: params.recordId,
    changedData: params.changedData ?? {},
    details: {
      ...params.details,
      actorRoles: roleNames,
      source: params.source ?? 'api'
    }
  });
};

export const listWorkflowDefinitionsAction = withAuth(async (user, { tenant }) => {
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);
  const records = await WorkflowDefinitionModelV2.list(knex, tenant);
  const workflowIds = records.map((record) => record.workflow_id);
  const publishedVersionMap = new Map<string, number | null>();
  const scheduleStateMap = await loadWorkflowScheduleStateMap(knex, workflowIds, tenant);
  if (workflowIds.length) {
    const rows = await tenantDb(knex, tenant).table('workflow_definition_versions')
      .select('workflow_id')
      .max('version as published_version')
      .whereIn('workflow_id', workflowIds)
      .groupBy('workflow_id') as Array<{ workflow_id: string; published_version: number | string | null }>;
    rows.forEach((row) => {
      const value = row.published_version == null ? null : Number(row.published_version);
      publishedVersionMap.set(row.workflow_id, Number.isNaN(value as number) ? null : value);
    });
  }

  const enrichedRecords = records.map((record) => ({
    ...record,
    published_version: publishedVersionMap.get(record.workflow_id) ?? null,
    schedule_state: scheduleStateMap.get(record.workflow_id) ?? null
  }));
  const canAdmin = await hasPermission(user, 'workflow', 'admin', knex);
  if (canAdmin) {
    return enrichedRecords;
  }
  return enrichedRecords.filter((record) => record.is_visible !== false);
});

export const listWorkflowDefinitionsPagedAction = withAuth(async (user, { tenant }, input: unknown) => {
  const parsed = ListWorkflowDefinitionsPagedInput.parse(input);
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);

  const canAdmin = await hasPermission(user, 'workflow', 'admin', knex);

  const pageSize = parsed.pageSize;
  const page = parsed.page;
  const offset = (page - 1) * pageSize;

  const search = typeof parsed.search === 'string' ? parsed.search.trim() : '';
  const status = parsed.status ?? 'all';
  const trigger = parsed.trigger ?? 'all';
  const sortBy = parsed.sortBy ?? 'updated_at';
  const sortDirection = parsed.sortDirection ?? 'desc';

  const tenantId = String(tenant ?? '').trim();
  if (!tenantId) {
    throwHttpError(400, 'Tenant is required');
  }

  const applyVisibilityFilter = (qb: any) => {
    if (!canAdmin) {
      qb.whereRaw('coalesce(wd.is_visible, true) = true');
    }
  };

  const applyFilters = (qb: any) => {
    applyVisibilityFilter(qb);

    if (search) {
      qb.andWhere(function whereSearch(this: any) {
        this.whereRaw('wd.name ilike ?', [`%${search}%`]).orWhereRaw('wd.description ilike ?', [`%${search}%`]);
      });
    }

    if (status !== 'all') {
      if (status === 'paused') {
        qb.andWhereRaw('coalesce(wd.is_paused, false) = true');
      } else if (status === 'active') {
        qb.andWhereIn('wd.status', ['active', 'published']).andWhereRaw('coalesce(wd.is_paused, false) = false');
      } else if (status === 'draft') {
        qb.andWhere('wd.status', 'draft').andWhereRaw('coalesce(wd.is_paused, false) = false');
      }
    }

    if (trigger !== 'all') {
      const triggerTypeExpr = "coalesce(wd.trigger->>'type', '')";
      if (trigger === 'manual') {
        qb.andWhereRaw(`${triggerTypeExpr} = ''`);
      } else if (trigger === 'scheduled') {
        qb.andWhereRaw(`${triggerTypeExpr} in (?, ?)`, ['schedule', 'recurring']);
      } else {
        qb.andWhereRaw(`${triggerTypeExpr} = ?`, [trigger]);
      }
    }
  };

  const db = tenantDb(knex, tenantId);
  const countQuery = db.table('workflow_definitions as wd');
  applyFilters(countQuery);
  const countRow = await countQuery.count<{ count: number | string }[]>({ count: '*' }).first();
  const totalItems = countRow?.count == null ? 0 : Number(countRow.count);

  // Join each workflow's latest published version. Publishing copies the published definition
  // into the draft with the next version number, so the draft only has unpublished changes when
  // its content (ignoring id and version) differs from that published definition.
  const itemsQuery = db.table('workflow_definitions as wd')
    .select('wd.*')
    .select(knex.raw('pv.version as published_version'))
    .select(knex.raw(
      `case when pv.version is null then null
        when pv.legacy_tag_bindings ->> 'draft_comparison_digest' is not null then
          md5((wd.draft_definition - 'id' - 'version')::text) is distinct from
            (pv.legacy_tag_bindings ->> 'draft_comparison_digest')
        else (wd.draft_definition - 'id' - 'version') is distinct from (pv.definition_json - 'id' - 'version')
      end as has_unpublished_changes`
    ));
  db.tenantJoinFirstMatching(itemsQuery, 'workflow_definition_versions', 'pv', 'wd.workflow_id', 'workflow_id', {
    type: 'left',
    rootTenantColumn: 'wd.tenant',
    where: () => {},
    orderBy: [{ column: 'version', order: 'desc' }],
  });

  applyFilters(itemsQuery);

  if (sortBy === 'name') {
    itemsQuery.orderByRaw(`lower(wd.name) ${sortDirection}`);
  } else if (sortBy === 'created_at') {
    itemsQuery.orderBy('wd.created_at', sortDirection);
  } else if (sortBy === 'status') {
    itemsQuery.orderByRaw(
      `case
        when coalesce(wd.is_paused, false) then 'paused'
        when wd.status in ('active', 'published') then 'active'
        else coalesce(wd.status, '')
      end ${sortDirection}`
    );
  } else {
    itemsQuery.orderBy('wd.updated_at', sortDirection);
  }
  itemsQuery.orderBy('wd.workflow_id', 'asc');

  const rows = await itemsQuery.limit(pageSize).offset(offset);
  const scheduleStateMap = await loadWorkflowScheduleStateMap(
    knex,
    (rows as any[]).map((row) => row.workflow_id),
    tenant
  );
  const items = (rows as any[]).map((row) => ({
    ...row,
    published_version: row.published_version == null ? null : Number(row.published_version),
    has_unpublished_changes: row.has_unpublished_changes == null ? null : Boolean(row.has_unpublished_changes),
    schedule_state: scheduleStateMap.get(row.workflow_id) ?? null
  }));

  // Aggregate counts (unfiltered, but respecting visibility rules) in a single pass.
  const countBase = tenantDb(knex, tenantId).table('workflow_definitions as wd');
  applyVisibilityFilter(countBase);

  const countsRow = await countBase
    .select(
      knex.raw('count(*) as total'),
      knex.raw("count(*) FILTER (WHERE wd.status IN ('active', 'published') AND coalesce(wd.is_paused, false) = false) as active"),
      knex.raw("count(*) FILTER (WHERE wd.status = 'draft' AND coalesce(wd.is_paused, false) = false) as draft"),
      knex.raw('count(*) FILTER (WHERE coalesce(wd.is_paused, false) = true) as paused')
    )
    .first<{ total: number | string; active: number | string; draft: number | string; paused: number | string }>();

  return {
    items,
    totalItems,
    counts: {
      total: countsRow?.total == null ? 0 : Number(countsRow.total),
      active: countsRow?.active == null ? 0 : Number(countsRow.active),
      draft: countsRow?.draft == null ? 0 : Number(countsRow.draft),
      paused: countsRow?.paused == null ? 0 : Number(countsRow.paused)
    }
  };
});

export const listWorkflowDefinitionVersionsAction = withAuth(async (user, { tenant }, input: unknown) => {
  const parsed = WorkflowIdInput.parse(input);
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);

  const workflow = await WorkflowDefinitionModelV2.getById(knex, tenant, parsed.workflowId);
  if (!workflow) {
    return throwHttpError(404, 'Not found');
  }

  const rows = await tenantDb(knex, tenant).table('workflow_definition_versions')
    .select('version', 'published_at', 'created_at')
    .where({ workflow_id: parsed.workflowId })
    .orderBy('version', 'desc');

  return { versions: rows };
});

export const createWorkflowDefinitionAction = withAuth(async (user, { tenant }, input: unknown) => {
  initializeWorkflowRuntimeV2();
  const parsed = CreateWorkflowDefinitionInput.parse(input);

  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'manage', knex);
  const workflowId = uuidv4();
  const normalizedDraft = normalizeTimeTriggerDraftContract({
    definition: { ...parsed.definition, id: workflowId },
    payloadSchemaMode: parsed.payloadSchemaMode ?? 'pinned',
    pinnedPayloadSchemaRef: parsed.pinnedPayloadSchemaRef ?? null
  });
  const definition = normalizedDraft.definition;
  const payloadSchemaMode = normalizedDraft.payloadSchemaMode;
  const pinnedPayloadSchemaRef = normalizedDraft.pinnedPayloadSchemaRef;
  const payloadSchemaProvenance = normalizedDraft.payloadSchemaProvenance;

  const payloadSchemaJson = await readVisiblePayloadSchema(definition.payloadSchemaRef, tenant);
  const validation = await computeValidation({
    definition,
    payloadSchemaRef: definition.payloadSchemaRef,
    payloadSchemaJson,
    knex,
    tenant,
    pinnedPayloadSchemaRef
  });

  const record = await WorkflowDefinitionModelV2.create(knex, tenant, {
    workflow_id: workflowId,
    key: parsed.key?.trim() ?? null,
    name: definition.name,
    description: definition.description ?? null,
    payload_schema_ref: definition.payloadSchemaRef,
    payload_schema_mode: payloadSchemaMode,
    pinned_payload_schema_ref: pinnedPayloadSchemaRef,
    payload_schema_provenance: payloadSchemaProvenance,
    trigger: definition.trigger ?? null,
    draft_definition: definition,
    draft_version: definition.version,
    status: 'draft',
    validation_status: validation.status,
    validation_errors: validation.errors,
    validation_warnings: validation.warnings,
    validation_context_json: (validation as any).contextJson ?? null,
    validation_payload_schema_hash: (validation as any).payloadSchemaHash ?? null,
    validated_at: new Date().toISOString(),
    created_by: user.user_id,
    updated_by: user.user_id
  }).catch(workflowTagRefusal);
  if (isActionMessageError(record)) return record as ActionMessageError;

  await auditWorkflowEvent(knex, user, tenant, {
    operation: 'workflow_definition_create',
    tableName: 'workflow_definitions',
    recordId: record.workflow_id,
    changedData: {
      name: definition.name,
      payloadSchemaRef: definition.payloadSchemaRef,
      status: 'draft'
    },
    details: {
      draftVersion: definition.version,
      trigger: definition.trigger ?? null,
      definitionHash: hashDefinition(record.draft_definition)
    },
    source: 'api'
  });

  return { workflowId: record.workflow_id, draftVersion: Number(record.draft_version), definition: record.draft_definition };
});

export const validateWorkflowDefinitionDraftAction = withAuth(async (user, { tenant }, input: unknown) => {
  initializeWorkflowRuntimeV2();
  const parsed = CreateWorkflowDefinitionInput.pick({
    definition: true,
    payloadSchemaMode: true,
    pinnedPayloadSchemaRef: true
  }).parse(input);

  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'manage', knex);

  const definition = parsed.definition;
  const payloadSchemaJson = await readVisiblePayloadSchema(definition.payloadSchemaRef, tenant);

  return computeValidation({
    definition,
    payloadSchemaRef: definition.payloadSchemaRef,
    payloadSchemaJson,
    knex,
    tenant,
    pinnedPayloadSchemaRef: parsed.pinnedPayloadSchemaRef
  });
});

type StoredEventRef = { event_id: string; event_type: string; occurred_at: string };

type StoredEventReplay =
  | { kind: 'no-event' }
  | { kind: 'wrong-event-type'; event: StoredEventRef; actualEventName: string }
  | {
    kind: 'would-skip';
    reason: 'schema-ref-mismatch' | 'missing-source-ref' | 'mapping-failed' | 'payload-invalid';
    message: string;
    issues: unknown[];
    payload: Record<string, unknown>;
    event: StoredEventRef;
  }
  | { kind: 'ok'; payload: Record<string, unknown>; mappingApplied: boolean; event: StoredEventRef };

const toReplayPayloadRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

// Production launch paths resolve { $secret } mappings against the tenant
// vault. Simulation must not throw on them, but the simulated payload is
// echoed back to the caller, so resolve to a placeholder instead of the
// real secret material.
const simulationSecretResolver = {
  resolve: async (name: string): Promise<string> => `[secret:${name}]`,
};

/**
 * Replays a stored workflow runtime event against a definition, mirroring the
 * event stream worker's launch gate (source ref known, mapping or matching
 * refs, mapping succeeds, mapped payload satisfies payloadSchemaRef).
 * Used by simulate (replay) and by the non-blocking publish-time check.
 */
async function replayStoredEventAgainstDefinition(params: {
  knex: Knex;
  tenant: string;
  definition: Parameters<typeof applyTriggerPayloadMapping>[0]['definition'];
  eventTrigger: WorkflowEventTrigger;
  eventId?: string;
}): Promise<StoredEventReplay> {
  const { knex, tenant, definition, eventTrigger, eventId } = params;
  const replayEventName = eventTrigger.eventName;

  const event = eventId
    ? await WorkflowRuntimeEventModelV2.getById(knex, eventId, tenant)
    : await WorkflowRuntimeEventModelV2.getLatestByEventName(knex, tenant, replayEventName);
  if (!event || !await isConversationWorkflowContractVisible(tenant, [event.event_name], [
    event.payload_schema_ref, eventTrigger.sourcePayloadSchemaRef, definition.payloadSchemaRef,
  ])) {
    return { kind: 'no-event' };
  }
  const ref: StoredEventRef = {
    event_id: event.event_id,
    event_type: event.event_name,
    occurred_at: event.created_at
  };
  if (event.event_name !== replayEventName) {
    return { kind: 'wrong-event-type', event: ref, actualEventName: event.event_name };
  }

  const eventPayload = toReplayPayloadRecord(event.payload);
  const skip = (
    reason: 'schema-ref-mismatch' | 'missing-source-ref' | 'mapping-failed' | 'payload-invalid',
    message: string,
    payload: Record<string, unknown>,
    issues: unknown[] = []
  ): StoredEventReplay => ({ kind: 'would-skip', reason, message, issues, payload, event: ref });

  const effectiveSourceSchemaRef = eventTrigger.sourcePayloadSchemaRef ?? event.payload_schema_ref ?? null;
  const triggerMapping = eventTrigger.payloadMapping;
  const mappingProvided = Boolean(
    triggerMapping && typeof triggerMapping === 'object' && Object.keys(triggerMapping).length > 0
  );
  const definitionSchemaRef = typeof definition.payloadSchemaRef === 'string' ? definition.payloadSchemaRef : null;

  // The worker skips when no source ref is known, even if a mapping exists.
  if (!effectiveSourceSchemaRef) {
    return skip(
      'missing-source-ref',
      'Production would skip this event: no source payload schema is known for it (the stored event has no payload_schema_ref and the trigger sets no sourcePayloadSchemaRef). Set trigger.sourcePayloadSchemaRef or fix the event catalog schema ref.',
      eventPayload
    );
  }
  // With no trigger mapping the worker only launches when the refs match.
  if (!mappingProvided && definitionSchemaRef && effectiveSourceSchemaRef !== definitionSchemaRef) {
    return skip(
      'schema-ref-mismatch',
      `Production would skip this event: the definition has no trigger payloadMapping and its payloadSchemaRef "${definitionSchemaRef}" does not match the event's source schema ref "${effectiveSourceSchemaRef}". Add a payloadMapping or align the schema refs.`,
      eventPayload
    );
  }

  let mapped: Awaited<ReturnType<typeof applyTriggerPayloadMapping>>;
  try {
    mapped = await applyTriggerPayloadMapping({
      definition,
      eventName: replayEventName,
      eventPayload,
      correlationKey: event.correlation_key ?? null,
      sourcePayloadSchemaRef: effectiveSourceSchemaRef,
      secretResolver: simulationSecretResolver
    });
  } catch (err) {
    return skip(
      'mapping-failed',
      `Production would skip this event: trigger payload mapping failed: ${err instanceof Error ? err.message : String(err)}`,
      eventPayload
    );
  }

  const schemaRegistry = getSchemaRegistry();
  if (definitionSchemaRef && schemaRegistry.has(definitionSchemaRef)) {
    const validation = schemaRegistry.get(definitionSchemaRef).safeParse(mapped.payload);
    if (!validation.success) {
      const issueSummary = validation.error.issues
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ');
      return skip(
        'payload-invalid',
        `Replayed event payload failed workflow payload schema "${definitionSchemaRef}" validation${issueSummary ? `: ${issueSummary}` : '.'}`,
        mapped.payload,
        validation.error.issues
      );
    }
  }

  return { kind: 'ok', payload: mapped.payload, mappingApplied: mapped.mappingApplied, event: ref };
}

const SIMULATION_REQUEST_BUDGET = { cpuBudgetMs: 5_000, wallBudgetMs: 20_000 } as const;

export const simulateWorkflowDefinitionDraftAction = withAuth(async (user, { tenant }, input: unknown) => {
  initializeWorkflowRuntimeV2();
  const parsed = SimulateWorkflowDefinitionInput.parse(input);

  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'manage', knex);
  const definition = parsed.definition;
  const trigger = definition.trigger;
  const eventTrigger = isWorkflowEventTrigger(trigger) ? trigger : null;
  const eventName = parsed.eventType ?? eventTrigger?.eventName ?? null;
  const replayEventName = eventTrigger?.eventName ?? null;
  if (!await isConversationWorkflowContractVisible(tenant, [eventName, replayEventName], [
    definition.payloadSchemaRef, eventTrigger?.sourcePayloadSchemaRef,
  ])) {
    return throwHttpError(404, 'Workflow event or payload schema not found');
  }

  if (tenant) {
    // Per-user and per-tenant buckets, consumed before any expression slot is requested.
    try {
      await consumeWorkflowSimulationQuota({ tenant, userId: user.user_id, action: 'simulateWorkflowDefinitionDraft' });
    } catch (error) {
      if (error instanceof WorkflowSimulationRateLimitError) {
        throwHttpError(429, error.message, undefined, error.retryAfterSeconds);
      }
      throw error;
    }
  }

  for (const candidate of [parsed.payload, parsed.eventPayload, parsed.fixtures]) {
    if (candidate === undefined) continue;
    const bytes = measurePayloadBytes(candidate);
    if (bytes === null) {
      return throwHttpError(400, 'Simulation payload must be JSON serializable');
    }
    if (bytes > WORKFLOW_RUN_PAYLOAD_LIMIT) {
      return throwHttpError(413, 'Simulation payload exceeds maximum size');
    }
  }

  const schemaRegistry = getSchemaRegistry();

  // Resolve the workflow payload the simulation runs against:
  // explicit payload > replayed event > event payload through the trigger mapping > synthesized.
  let payload: Record<string, unknown> = {};
  let payloadSource: 'provided' | 'replayed-event' | 'event-mapped' | 'synthesized-from-event' | 'synthesized-from-schema' | 'empty' = 'empty';
  let mappingApplied = false;
  let replayedEvent: { event_id: string; event_type: string; occurred_at: string } | null = null;

  const resolveSourceSchemaRef = async (): Promise<string | null> => {
    if (typeof eventTrigger?.sourcePayloadSchemaRef === 'string' && eventTrigger.sourcePayloadSchemaRef.trim()) {
      return eventTrigger.sourcePayloadSchemaRef.trim();
    }
    if (tenant && eventName) {
      const catalog = await EventCatalogModel.getByEventType(knex, eventName, tenant);
      const catalogRef = (catalog as { payload_schema_ref?: unknown } | null)?.payload_schema_ref;
      if (typeof catalogRef === 'string' && catalogRef.trim()) {
        if (!await isConversationWorkflowSchemaVisible(catalogRef, tenant)) {
          return throwHttpError(404, 'Workflow event or payload schema not found');
        }
        return catalogRef.trim();
      }
    }
    return null;
  };

  let replayFailure: { message: string } | null = null;

  if (parsed.payload !== undefined) {
    payload = parsed.payload;
    payloadSource = 'provided';
  } else if (parsed.eventId !== undefined || parsed.useLatestEvent === true) {
    if (!tenant) {
      return throwHttpError(400, 'Workflow event replay requires tenant context');
    }
    if (!eventTrigger || !replayEventName) {
      return throwHttpError(400, 'Workflow event replay requires an event trigger');
    }
    const replay = await replayStoredEventAgainstDefinition({
      knex,
      tenant,
      definition,
      eventTrigger,
      eventId: parsed.eventId
    });
    if (replay.kind === 'no-event') {
      return throwHttpError(
        404,
        parsed.eventId
          ? 'Workflow runtime event not found'
          : `No stored workflow runtime event found for event type "${replayEventName}"`
      );
    }
    if (replay.kind === 'wrong-event-type') {
      return throwHttpError(400, `Workflow runtime event "${replay.event.event_id}" is "${replay.actualEventName}", expected "${replayEventName}"`);
    }
    payload = replay.payload;
    payloadSource = 'replayed-event';
    replayedEvent = replay.event;
    if (replay.kind === 'ok') {
      mappingApplied = replay.mappingApplied;
    } else {
      replayFailure = { message: replay.message };
    }
  } else if (parsed.eventPayload !== undefined && eventTrigger && eventName) {
    const sourceRef = await resolveSourceSchemaRef();
    const mapped = await applyTriggerPayloadMapping({
      definition,
      eventName,
      eventPayload: parsed.eventPayload,
      sourcePayloadSchemaRef: sourceRef,
      secretResolver: simulationSecretResolver
    });
    payload = mapped.payload;
    mappingApplied = mapped.mappingApplied;
    payloadSource = 'event-mapped';
  } else {
    const sourceRef = eventTrigger && eventName ? await resolveSourceSchemaRef() : null;
    if (sourceRef && schemaRegistry.has(sourceRef) && eventName) {
      const sampleEventPayload = buildSampleFromJsonSchema(
        schemaRegistry.toJsonSchema(sourceRef) as Record<string, unknown>
      );
      const mapped = await applyTriggerPayloadMapping({
        definition,
        eventName,
        eventPayload: (sampleEventPayload ?? {}) as Record<string, unknown>,
        sourcePayloadSchemaRef: sourceRef,
        secretResolver: simulationSecretResolver
      });
      payload = mapped.payload;
      mappingApplied = mapped.mappingApplied;
      payloadSource = 'synthesized-from-event';
    } else if (definition.payloadSchemaRef && schemaRegistry.has(definition.payloadSchemaRef)) {
      payload = (buildSampleFromJsonSchema(
        schemaRegistry.toJsonSchema(definition.payloadSchemaRef) as Record<string, unknown>
      ) ?? {}) as Record<string, unknown>;
      payloadSource = 'synthesized-from-schema';
    } else {
      payload = {};
      payloadSource = 'empty';
    }
  }

  if (replayFailure) {
    return {
      status: 'failed',
      trace: [],
      finalVars: {},
      finalPayload: payload,
      invocations: [],
      errors: [{ message: replayFailure.message }],
      warnings: [{ message: replayFailure.message }],
      simulatedPayload: payload,
      payloadSource,
      triggerMappingApplied: mappingApplied,
      replayedEvent
    };
  }

  // One simulation's total expression work is capped as a whole (per-evaluation limits still apply):
  // 5s CPU is 20 worst-case evaluations or thousands of ordinary ones; 20s wall stays under the
  // typical 30s HTTP timeout so the caller gets the step error instead of a gateway timeout.
  const result = await runWithEvaluationRequestBudget(SIMULATION_REQUEST_BUDGET, () =>
    simulateWorkflowDefinition({
      definition,
      payload,
      fixtures: parsed.fixtures,
      options: {
        ...parsed.options,
        tenantId: tenant ?? null
      }
    })
  );

  return {
    ...result,
    warnings: payloadSource === 'synthesized-from-event' || payloadSource === 'synthesized-from-schema'
      ? [
        ...result.warnings,
        {
          message: 'payload synthesized from schema; no real event of this type has been validated against this definition — consider useLatestEvent: true'
        }
      ]
      : result.warnings,
    simulatedPayload: payload,
    payloadSource,
    triggerMappingApplied: mappingApplied,
    replayedEvent
  };
});

export const getWorkflowAuthoringGuideAction = withAuth(async (user) => {
  initializeWorkflowRuntimeV2();
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);
  return buildWorkflowAuthoringGuide();
});

export const getWorkflowDefinitionVersionAction = withAuth(async (user, { tenant }, input: unknown) => {
  const parsed = GetWorkflowDefinitionVersionInput.parse(input);
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);
  const workflow = await WorkflowDefinitionModelV2.getById(knex, tenant, parsed.workflowId);
  if (!workflow) {
    return throwHttpError(404, 'Not found');
  }

  const record = await WorkflowDefinitionVersionModelV2.getByWorkflowAndVersion(
    knex,
    parsed.workflowId,
    parsed.version,
    tenant
  );
  if (!record) {
    // Drafts have no published version row yet; the authoring update loop
    // (GET -> edit -> PUT with expectedDraftVersion) still needs to read them.
    if (Number((workflow as any).draft_version) === parsed.version && (workflow as any).draft_definition) {
      return {
        workflow_id: parsed.workflowId,
        version: parsed.version,
        definition_json: (workflow as any).draft_definition,
        draft_version: (workflow as any).draft_version,
        is_draft: true,
        published_at: null
      };
    }
    return throwHttpError(404, 'Not found');
  }
  return record;
});

export const updateWorkflowDefinitionDraftAction = withAuth(async (user, { tenant }, input: unknown) => {
  initializeWorkflowRuntimeV2();
  const parsed = UpdateWorkflowDefinitionInput.parse(input);

  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'manage', knex);
  const current = await WorkflowDefinitionModelV2.getById(knex, tenant, parsed.workflowId);
  if (!current) {
    return throwHttpError(404, 'Not found');
  }
  if (parsed.expectedDraftVersion !== undefined && Number((current as any).draft_version) !== parsed.expectedDraftVersion) {
    return throwHttpError(409, `Draft version mismatch. Expected ${parsed.expectedDraftVersion}, found ${(current as any).draft_version}.`);
  }
  const normalizedDraft = normalizeTimeTriggerDraftContract({
    definition: { ...parsed.definition, id: parsed.workflowId },
    payloadSchemaMode: parsed.payloadSchemaMode ?? (typeof (current as any)?.payload_schema_mode === 'string' ? (current as any).payload_schema_mode : 'pinned'),
    pinnedPayloadSchemaRef: parsed.pinnedPayloadSchemaRef ?? (typeof (current as any)?.pinned_payload_schema_ref === 'string' ? (current as any).pinned_payload_schema_ref : null)
  });
  const definition = normalizedDraft.definition;
  const payloadSchemaMode = normalizedDraft.payloadSchemaMode;
  const pinnedPayloadSchemaRef = normalizedDraft.pinnedPayloadSchemaRef;
  const payloadSchemaProvenance = normalizedDraft.payloadSchemaProvenance;

  const payloadSchemaJson = await readVisiblePayloadSchema(definition.payloadSchemaRef, tenant);
  const validation = await computeValidation({
    definition,
    payloadSchemaRef: definition.payloadSchemaRef,
    payloadSchemaJson,
    knex,
    tenant,
    pinnedPayloadSchemaRef
  });

  const updated = await WorkflowDefinitionModelV2.update(knex, tenant, parsed.workflowId, {
    draft_definition: definition,
    draft_version: definition.version,
    updated_by: user.user_id,
    name: definition.name,
    description: definition.description ?? null,
    payload_schema_ref: definition.payloadSchemaRef,
    payload_schema_mode: payloadSchemaMode,
    pinned_payload_schema_ref: pinnedPayloadSchemaRef,
    payload_schema_provenance: payloadSchemaProvenance,
    trigger: definition.trigger ?? null,
    validation_status: validation.status,
    validation_errors: validation.errors,
    validation_warnings: validation.warnings,
    validation_context_json: (validation as any).contextJson ?? null,
    validation_payload_schema_hash: (validation as any).payloadSchemaHash ?? null,
    validated_at: new Date().toISOString()
  }, parsed.expectedDraftVersion !== undefined ? { expectedDraftVersion: parsed.expectedDraftVersion } : undefined)
    .catch(workflowTagRefusal);
  if (isActionMessageError(updated)) return updated as ActionMessageError;

  if (!updated) {
    if (parsed.expectedDraftVersion !== undefined) {
      // The pre-check passed but the guarded write matched no row: either a
      // concurrent writer bumped draft_version or the workflow disappeared.
      const latest = await WorkflowDefinitionModelV2.getById(knex, tenant, parsed.workflowId);
      if (latest) {
        return throwHttpError(409, `Draft version mismatch. Expected ${parsed.expectedDraftVersion}, found ${(latest as any).draft_version}.`);
      }
    }
    return throwHttpError(404, 'Not found');
  }

  await auditWorkflowEvent(knex, user, tenant, {
    operation: 'workflow_definition_update',
    tableName: 'workflow_definitions',
    recordId: parsed.workflowId,
    changedData: {
      name: definition.name,
      payloadSchemaRef: definition.payloadSchemaRef,
      draftVersion: definition.version
    },
    details: {
      definitionHash: hashDefinition(updated.draft_definition)
    },
    source: 'api'
  });

  return updated;
});

export const updateWorkflowDefinitionMetadataAction = withAuth(async (user, { tenant }, input: unknown) => {
  const parsed = UpdateWorkflowDefinitionMetadataInput.parse(input);
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'manage', knex);

  const current = await WorkflowDefinitionModelV2.getById(knex, tenant, parsed.workflowId);
  if (!current) {
    return throwHttpError(404, 'Not found');
  }
  const nextIsPaused = parsed.isPaused ?? current.is_paused ?? false;
  const nextAutoPauseOnFailure = parsed.autoPauseOnFailure ?? current.auto_pause_on_failure ?? false;

  // Auto-pause counts only runs started after the window opens; the shared helper
  // keeps resuming/enabling here identical to every other writer of these columns.
  const isResuming = (current.is_paused ?? false) && !nextIsPaused;
  const autoPauseStateReset: Partial<WorkflowDefinitionRecord> = buildAutoPauseStatePatch({
    wasPaused: current.is_paused,
    nextPaused: nextIsPaused,
    wasEnabled: current.auto_pause_on_failure,
    nextEnabled: nextAutoPauseOnFailure
  });

  const updated = await WorkflowDefinitionModelV2.update(knex, tenant, parsed.workflowId, {
    ...(parsed.key ? { key: parsed.key.trim() } : {}),
    is_visible: parsed.isVisible ?? current.is_visible ?? true,
    is_paused: nextIsPaused,
    // undefined keeps the stored value; null clears it (e.g. an emptied concurrency limit means unlimited).
    concurrency_limit: parsed.concurrencyLimit !== undefined ? parsed.concurrencyLimit : current.concurrency_limit ?? null,
    auto_pause_on_failure: nextAutoPauseOnFailure,
    failure_rate_threshold: parsed.failureRateThreshold !== undefined ? parsed.failureRateThreshold : current.failure_rate_threshold ?? null,
    failure_rate_min_runs: parsed.failureRateMinRuns !== undefined ? parsed.failureRateMinRuns : current.failure_rate_min_runs ?? null,
    retention_policy_override: parsed.retentionPolicyOverride ?? current.retention_policy_override ?? null,
    ...autoPauseStateReset,
    updated_by: user.user_id
  });

  if (tenant && current.status === 'published') {
    const latestVersion = await getLatestPublishedWorkflowVersion(knex, parsed.workflowId, tenant);
    const publishedDefinition = latestVersion?.definition_json as WorkflowDefinitionVersionRecord['definition_json'] | undefined;
    const desired = latestVersion && publishedDefinition
      ? buildDesiredWorkflowSchedule(publishedDefinition as any, latestVersion.version, !nextIsPaused)
      : null;
    await syncWorkflowScheduleState(knex, {
      tenantId: tenant,
      workflowId: parsed.workflowId,
      desired
    });
  }

  await auditWorkflowEvent(knex, user, tenant, {
    operation: 'workflow_definition_metadata_update',
    tableName: 'workflow_definitions',
    recordId: parsed.workflowId,
    changedData: {
      key: parsed.key,
      isVisible: parsed.isVisible,
      isPaused: parsed.isPaused,
      concurrencyLimit: parsed.concurrencyLimit,
      autoPauseOnFailure: parsed.autoPauseOnFailure,
      failureRateThreshold: parsed.failureRateThreshold,
      failureRateMinRuns: parsed.failureRateMinRuns,
      autoPauseEvalFrom: autoPauseStateReset.auto_pause_eval_from,
      autoPauseCleared: isResuming ? true : undefined
    },
    details: {
      retentionPolicyOverride: parsed.retentionPolicyOverride ?? null
    },
    source: 'api'
  });

  return updated;
});

export const preCheckWorkflowDefinitionDeletion = withAuth(async (
  user,
  { tenant },
  input: unknown
): Promise<DeletionValidationResult> => {
  const parsed = DeleteWorkflowDefinitionInput.parse(input);
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);

  const current = await WorkflowDefinitionModelV2.getById(knex, tenant, parsed.workflowId);
  if (!current) {
    return {
      canDelete: false,
      code: 'NOT_FOUND',
      message: 'Workflow not found.',
      dependencies: [],
      alternatives: []
    };
  }

  const base = await preCheckDeletion('workflow', parsed.workflowId);
  if (!base.canDelete) {
    return base;
  }

  const activeRuns = await tenantDb(knex, tenant).table('workflow_runs')
    .where({ workflow_id: parsed.workflowId })
    .whereIn('status', ['RUNNING', 'WAITING'])
    .count('* as count')
    .first();

  const activeRunCount = Number(activeRuns?.count ?? 0);
  if (activeRunCount > 0) {
    return {
      ...base,
      canDelete: false,
      code: 'DEPENDENCIES_EXIST',
      message: 'Cannot delete workflow with active runs. Cancel all runs first.',
      dependencies: [
        {
          type: 'workflow_run',
          count: activeRunCount,
          label: 'active workflow run'
        }
      ]
    };
  }

  return base;
});

export const deleteWorkflowDefinitionAction = withAuth(async (
  user,
  { tenant },
  input: unknown
): Promise<DeletionValidationResult & { success: boolean; deleted?: boolean }> => {
  const parsed = DeleteWorkflowDefinitionInput.parse(input);
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'manage', knex);

  const current = await WorkflowDefinitionModelV2.getById(knex, tenant, parsed.workflowId);
  if (!current) {
    return {
      success: false,
      canDelete: false,
      code: 'NOT_FOUND',
      message: 'Workflow not found.',
      dependencies: [],
      alternatives: []
    };
  }

  const base = await preCheckDeletion('workflow', parsed.workflowId);
  if (!base.canDelete) {
    return { ...base, success: false };
  }

  const activeRuns = await tenantDb(knex, tenant).table('workflow_runs')
    .where({ workflow_id: parsed.workflowId })
    .whereIn('status', ['RUNNING', 'WAITING'])
    .count('* as count')
    .first();

  const activeRunCount = Number(activeRuns?.count ?? 0);
  if (activeRunCount > 0) {
    return {
      success: false,
      canDelete: false,
      code: 'DEPENDENCIES_EXIST',
      message: 'Cannot delete workflow with active runs. Cancel all runs first.',
      dependencies: [
        {
          type: 'workflow_run',
          count: activeRunCount,
          label: 'active workflow run'
        }
      ],
      alternatives: base.alternatives
    };
  }

  if (tenant) {
    await deleteWorkflowScheduleState(knex, {
      tenantId: tenant,
      workflowId: parsed.workflowId
    });
  }

  const result = await deleteEntityWithValidation('workflow', parsed.workflowId, knex, tenant, async (trx) => {
    const db = tenantDb(trx, tenant);
    const runIds = await db.table('workflow_runs')
      .where({ workflow_id: parsed.workflowId })
      .pluck('run_id');

    if (runIds.length > 0) {
      await db.table('workflow_run_logs').whereIn('run_id', runIds).del();
      await db.table('workflow_action_invocations').whereIn('run_id', runIds).del();
      await db.table('workflow_run_snapshots').whereIn('run_id', runIds).del();
      await db.table('workflow_run_waits').whereIn('run_id', runIds).del();
      await db.table('workflow_run_steps').whereIn('run_id', runIds).del();
      await db.table('workflow_runs').whereIn('run_id', runIds).del();
    }

    await db.table('workflow_definitions').where({ workflow_id: parsed.workflowId }).forUpdate().first();
    const versions = await db.table('workflow_definition_versions')
      .where({ workflow_id: parsed.workflowId })
      .del().returning('version_id');
    await WorkflowDefinitionModelV2.releaseTags(trx, tenant, parsed.workflowId, versions.map(({ version_id }) => version_id));

    await db.table('tenant_workflow_schedule')
      .where({ workflow_id: parsed.workflowId })
      .del();

    // No FK to workflow_definitions (CE/EE PK shapes differ), so clean up explicitly.
    await db.table('workflow_event_launch_skips')
      .where({ workflow_id: parsed.workflowId })
      .del();

    await db.table('workflow_definitions')
      .where({ workflow_id: parsed.workflowId })
      .del();
  });

  if (!result.deleted) {
    return {
      ...result,
      success: false
    };
  }

  await auditWorkflowEvent(knex, user, tenant, {
    operation: 'workflow_definition_delete',
    tableName: 'workflow_definitions',
    recordId: parsed.workflowId,
    changedData: {
      name: current.name,
      status: current.status
    },
    details: {
      deletedAt: new Date().toISOString()
    },
    source: 'api'
  });

  return { ...result, success: true, deleted: true };
});

export const publishWorkflowDefinitionAction = withAuth(async (user, { tenant }, input: unknown) => {
  initializeWorkflowRuntimeV2();
  const parsed = PublishWorkflowDefinitionInput.parse(input);

  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'publish', knex);
  const workflow = await WorkflowDefinitionModelV2.getById(knex, tenant, parsed.workflowId);
  if (!workflow) {
    return throwHttpError(404, 'Not found');
  }
  const maxVersionRow = await tenantDb(knex, tenant).table('workflow_definition_versions')
    .where({ workflow_id: parsed.workflowId })
    .max('version as max_version')
    .first() as { max_version: number | string | null } | undefined;
  const maxPublishedVersion = maxVersionRow?.max_version == null ? null : Number(maxVersionRow.max_version);
  const expectedNextVersion = (maxPublishedVersion ?? 0) + 1;
  const requestedVersion = parsed.version;
  const versionToPublish = requestedVersion < expectedNextVersion ? expectedNextVersion : requestedVersion;

  const definition = { ...(parsed.definition as any ?? workflow.draft_definition), id: parsed.workflowId, version: versionToPublish };
  if (!definition) {
    return throwHttpError(400, 'No definition to publish');
  }

  const draftEventTrigger = isWorkflowEventTrigger(definition.trigger) ? definition.trigger : null;
  if (!await isConversationWorkflowContractVisible(tenant, [draftEventTrigger?.eventName], [
    definition.payloadSchemaRef, draftEventTrigger?.sourcePayloadSchemaRef,
  ])) {
    return { ok: false, errors: [unavailableConversationWorkflowContract], warnings: [] };
  }

  // Publish-time inference: for inferred mode, prefer the trigger event's schemaRef as the workflow payload contract.
  const schemaRegistry = getSchemaRegistry();
  const dateTrigger = (definition as any)?.trigger;
  if (dateTrigger?.type === 'date' && getDateTriggerSourceDefinition(dateTrigger.source)?.payloadSchemaRef !== definition.payloadSchemaRef) {
    return {
      ok: false,
      errors: [{ severity: 'error', stepPath: 'root.payloadSchemaRef', code: 'DATE_TRIGGER_SCHEMA_MISMATCH', message: 'Date trigger payload schema must match its selected source.' }],
      warnings: [],
    };
  }
  const payloadSchemaMode = typeof (workflow as any)?.payload_schema_mode === 'string' ? String((workflow as any).payload_schema_mode) : 'pinned';
  const payloadSchemaProvenance = payloadSchemaMode === 'pinned' ? 'pinned' : 'inferred';
  if (isWorkflowTimeTrigger((definition as any)?.trigger)) {
    delete (definition as any).trigger;
  }
  if (payloadSchemaMode === 'inferred') {
    const trigger = (definition as any)?.trigger;
    if (!isWorkflowEventTrigger(trigger) || trigger.eventName.length === 0) {
      return {
        ok: false,
        errors: [{
          severity: 'error',
          stepPath: 'root.payloadSchemaRef',
          code: 'PAYLOAD_SCHEMA_INFERENCE_UNSUPPORTED_TRIGGER',
          message: 'Workflow payload schema inference is only supported for event-triggered workflows. Pin a payload schema to publish.'
        }],
        warnings: []
      };
    }
    const eventName = String(trigger.eventName);
    const overrideSource = typeof trigger.sourcePayloadSchemaRef === 'string' && trigger.sourcePayloadSchemaRef.trim()
      ? String(trigger.sourcePayloadSchemaRef).trim()
      : null;
    const catalog = tenant ? await EventCatalogModel.getByEventType(knex, eventName, tenant) : null;
    const catalogRef = typeof (catalog as any)?.payload_schema_ref === 'string' ? String((catalog as any).payload_schema_ref) : null;
    const sourceRef = overrideSource ?? catalogRef;
    if (sourceRef && typeof sourceRef === 'string' && sourceRef.trim()) {
      (definition as any).payloadSchemaRef = sourceRef.trim();
    }
  }

  const payloadSchemaJsonRaw = await readVisiblePayloadSchema(definition.payloadSchemaRef, tenant);
  const payloadSchemaJson = payloadSchemaJsonRaw ? (stableJson(payloadSchemaJsonRaw) as Record<string, unknown>) : null;
  const validation = await computeValidation({
    definition,
    payloadSchemaRef: definition.payloadSchemaRef,
    payloadSchemaJson,
    knex,
    tenant
  });
  if (validation.errors.length > 0) {
    return { ok: false, errors: validation.errors, warnings: validation.warnings };
  }

  // Non-blocking: replay the latest stored event against the definition about
  // to be published. A would-skip is reported in the response only; it
  // describes one point-in-time event, so it is never persisted on the version
  // record and never affects `ok`.
  let latestEventReplay: 'ok' | 'would-skip' | 'no-event' | 'error' = 'no-event';
  let latestEventWarning: PublishError | null = null;
  const publishEventTrigger = (definition as any)?.trigger;
  if (tenant && isWorkflowEventTrigger(publishEventTrigger) && publishEventTrigger.eventName.length > 0) {
    try {
      const replay = await replayStoredEventAgainstDefinition({
        knex,
        tenant,
        definition,
        eventTrigger: publishEventTrigger
      });
      if (replay.kind === 'would-skip') {
        latestEventReplay = 'would-skip';
        latestEventWarning = {
          severity: 'warning',
          stepPath: 'root.trigger',
          code: 'LATEST_EVENT_WOULD_SKIP',
          message: `${replay.message} (latest stored "${publishEventTrigger.eventName}" event ${replay.event.event_id} at ${replay.event.occurred_at})`
        };
      } else if (replay.kind === 'ok') {
        latestEventReplay = 'ok';
      }
    } catch (err) {
      latestEventReplay = 'error';
      console.error('[workflow-publish] latest event replay check failed', err);
    }
  }
  const responseWarnings = latestEventWarning ? [...validation.warnings, latestEventWarning] : validation.warnings;

  const nextDraftVersion = versionToPublish + 1;
  let record: WorkflowDefinitionVersionRecord;
  try {
    record = await withTransaction(knex, async (trx) => {
      const current = await tenantDb(trx, tenant).table('workflow_definitions')
        .where({ workflow_id: parsed.workflowId }).forUpdate().first('draft_version', 'draft_definition');
      if (!current || Number(current.draft_version) !== Number(workflow.draft_version)
        || JSON.stringify(current.draft_definition) !== JSON.stringify(workflow.draft_definition)) {
        return throwHttpError(409, 'The workflow draft changed. Refresh and retry.');
      }
      const published = await WorkflowDefinitionVersionModelV2.create(trx, {
        workflow_id: parsed.workflowId,
        tenant: workflow.tenant ?? tenant ?? null,
        version: versionToPublish,
        definition_json: definition,
        payload_schema_json: payloadSchemaJson as Record<string, unknown> | null,
        validation_status: validation.status,
        validation_errors: validation.errors,
        validation_warnings: validation.warnings,
        validated_at: new Date().toISOString(),
        published_by: user.user_id,
        published_at: new Date().toISOString()
      });
      const nextDraftDefinition = { ...published.definition_json, version: nextDraftVersion };
      await WorkflowDefinitionModelV2.update(trx, tenant, parsed.workflowId, {
        status: 'published',
        draft_definition: nextDraftDefinition,
        draft_version: nextDraftVersion,
        name: definition.name,
        description: definition.description ?? null,
        trigger: definition.trigger ?? null,
        payload_schema_ref: definition.payloadSchemaRef,
        pinned_payload_schema_ref: (workflow as any).pinned_payload_schema_ref,
        payload_schema_provenance: payloadSchemaProvenance,
        validation_status: validation.status,
        validation_errors: validation.errors,
        validation_warnings: validation.warnings,
        validation_context_json: (validation as any).contextJson ?? null,
        validation_payload_schema_hash: (validation as any).payloadSchemaHash ?? null,
        validated_at: new Date().toISOString(),
        updated_by: user.user_id
      });
      return published;
    });
  } catch (err: any) {
    if (err?.code === '23505' && /^workflow_definition_versions_workflow_version_unique(?:_\d+)?$/.test(err?.constraint)) {
      return throwHttpError(409, `Workflow version ${versionToPublish} already exists. Refresh and retry.`);
    }
    return workflowTagRefusal(err);
  }

  if (tenant && await hasWorkflowScheduleTable(knex)) {
    const nextTriggerIsTimeTrigger = isWorkflowTimeTrigger((definition as any)?.trigger);
    const previousTriggerIsTimeTrigger = isWorkflowTimeTrigger((workflow as any)?.trigger);

    if (nextTriggerIsTimeTrigger || previousTriggerIsTimeTrigger) {
      await syncWorkflowScheduleState(knex, {
        tenantId: tenant,
        workflowId: parsed.workflowId,
        desired: buildDesiredWorkflowSchedule(
          definition as any,
          record.version,
          !(workflow.is_paused ?? false)
        )
      });
    }

    if (!nextTriggerIsTimeTrigger) {
      await revalidateExternalWorkflowSchedulesForPublishedVersion(knex, {
        tenantId: tenant,
        workflowId: parsed.workflowId,
        workflowVersion: record.version,
        validatePayload: async (payload) => {
          const validationResult = schemaRegistry.get(definition.payloadSchemaRef).safeParse(payload);
          if (validationResult.success) {
            return { ok: true };
          }

          return {
            ok: false,
            message: formatSchedulePayloadValidationMessage(validationResult.error.issues)
          };
        }
      });
    }
  }

  await auditWorkflowEvent(knex, user, tenant, {
    operation: 'workflow_definition_publish',
    tableName: 'workflow_definitions',
    recordId: parsed.workflowId,
    changedData: {
      publishedVersion: record.version,
      status: 'published'
    },
    details: {
      definitionHash: hashDefinition(record.definition_json),
      payloadSchemaRef: definition.payloadSchemaRef,
      payloadSchemaMode: payloadSchemaMode,
      payloadSchemaProvenance,
      warnings: validation.warnings?.length ?? 0,
      latestEventReplay
    },
    source: 'api'
  });

  return { ok: true, publishedVersion: record.version, definition: record.definition_json, errors: [], warnings: responseWarnings };
});

export type StartWorkflowRunResult = {
  runId: string;
  status?: string;
  /** Present when the run record was created but the workflow engine did not accept it. */
  launchFailure?: {
    reason: WorkflowRunLaunchFailureReason;
    message: string;
  };
  /** Present (with `reportPayloadIssues`) when the payload did not fit the workflow's schema. */
  payloadValidation?: WorkflowPayloadValidationFailure;
};

export const startWorkflowRunAction = withAuth(async (user, { tenant }, input: unknown) => {
  initializeWorkflowRuntimeV2();
  const parsed = StartWorkflowRunInput.parse(input);

  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'manage', knex);
  if (tenant) {
    try {
      await workflowRunStartLimiter.consume(tenant);
    } catch {
      throwHttpError(429, 'Workflow run rate limit exceeded');
    }
  }

  const payloadSize = measurePayloadBytes(parsed.payload);
  if (payloadSize === null) {
    return throwHttpError(400, 'Payload must be JSON serializable');
  }
  if (payloadSize > WORKFLOW_RUN_PAYLOAD_LIMIT) {
    return throwHttpError(413, 'Payload exceeds maximum size');
  }

  const workflow = await WorkflowDefinitionModelV2.getById(knex, tenant, parsed.workflowId);
  if (!workflow) {
    return throwHttpError(404, 'Workflow not found');
  }
  if (workflow.is_paused) {
    return throwHttpError(409, 'Workflow is paused');
  }
  if (workflow.concurrency_limit) {
    const activeCount = await tenantDb(knex, tenant).table('workflow_runs')
      .where({ workflow_id: parsed.workflowId })
      .whereIn('status', ['RUNNING', 'WAITING'])
      .count('* as count')
      .first();
    const current = Number((activeCount as any)?.count ?? 0);
    if (current >= workflow.concurrency_limit) {
      return throwHttpError(429, 'Workflow concurrency limit reached');
    }
  }

  let versionRecord: WorkflowDefinitionVersionRecord | null = null;
  if (parsed.workflowVersion) {
    versionRecord = await WorkflowDefinitionVersionModelV2.getByWorkflowAndVersion(
      knex,
      parsed.workflowId,
      parsed.workflowVersion,
      tenant
    );
    if (!versionRecord) {
      return throwHttpError(404, 'Workflow version not found');
    }
  } else {
    const versions = await WorkflowDefinitionVersionModelV2.listByWorkflow(knex, parsed.workflowId, tenant);
    versionRecord = versions[0] ?? null;
    if (!versionRecord) {
      return throwHttpError(409, 'Workflow has no published versions');
    }
  }

  const schemaRegistry = getSchemaRegistry();
  const definition = versionRecord.definition_json as Record<string, unknown> | null;
  const schemaRefFromDefinition = (definition as Record<string, unknown> | null)?.payloadSchemaRef;
  const schemaRef =
    typeof schemaRefFromDefinition === 'string'
      ? schemaRefFromDefinition
      : (typeof workflow.payload_schema_ref === 'string' ? workflow.payload_schema_ref : null);

  const trigger = (definition as any)?.trigger ?? workflow.trigger ?? null;
  const eventTrigger = isWorkflowEventTrigger(trigger) ? trigger : null;
  const triggerMapping = eventTrigger?.payloadMapping as any | undefined;
  const triggerMappingProvided = triggerMapping && typeof triggerMapping === 'object' && Object.keys(triggerMapping).length > 0;
  const inputIsSourcePayload = typeof (parsed as any).sourcePayloadSchemaRef === 'string' && String((parsed as any).sourcePayloadSchemaRef).trim().length > 0;

  if (!await isConversationWorkflowContractVisible(tenant, [parsed.eventType, eventTrigger?.eventName], [
    schemaRef, parsed.sourcePayloadSchemaRef, eventTrigger?.sourcePayloadSchemaRef,
  ])) {
    return throwHttpError(404, 'Workflow event or payload schema not found');
  }

  let effectiveSourceSchemaRef: string | null = null;
  if (inputIsSourcePayload) {
    effectiveSourceSchemaRef = String((parsed as any).sourcePayloadSchemaRef).trim();
  } else if (typeof eventTrigger?.sourcePayloadSchemaRef === 'string' && eventTrigger.sourcePayloadSchemaRef.trim()) {
    effectiveSourceSchemaRef = String(eventTrigger.sourcePayloadSchemaRef).trim();
  } else if (tenant && parsed.eventType) {
    try {
      const entry = await EventCatalogModel.getByEventType(knex, parsed.eventType, tenant);
      const ref = (entry as any)?.payload_schema_ref;
      effectiveSourceSchemaRef = typeof ref === 'string' && ref ? ref : null;
    } catch {
      effectiveSourceSchemaRef = null;
    }
  }

  if (effectiveSourceSchemaRef && !await isConversationWorkflowSchemaVisible(effectiveSourceSchemaRef, tenant ?? undefined)) {
    return throwHttpError(404, 'Workflow event or payload schema not found');
  }

  let finalPayload: Record<string, unknown> = parsed.payload ?? {};
  let triggerMappingApplied = false;
  if (inputIsSourcePayload) {
    if (!schemaRef) {
      return throwHttpError(409, 'Workflow has no payload schema ref');
    }
    if (!effectiveSourceSchemaRef) {
      return throwHttpError(400, 'Missing sourcePayloadSchemaRef for event payload');
    }
    const refsMatch = effectiveSourceSchemaRef === schemaRef;
    if (!refsMatch && !triggerMappingProvided) {
      return throwHttpError(409, 'Trigger mapping is required for this run', {
        sourcePayloadSchemaRef: effectiveSourceSchemaRef,
        payloadSchemaRef: schemaRef
      });
    }
    if (triggerMappingProvided) {
      const provider = tenant ? createTenantSecretProvider(knex, tenant) : null;
      const secretResolver = provider
        ? createSecretResolverFromProvider((name, workflowRunId) => provider.getValue(name, workflowRunId))
        : undefined;
      const resolved = await resolveInputMapping(triggerMapping, {
        expressionContext: {
          event: {
            name: parsed.eventType ?? eventTrigger?.eventName ?? null,
            correlationKey: 'manual',
            payload: parsed.payload ?? {},
            payloadSchemaRef: effectiveSourceSchemaRef
          }
        },
        secretResolver
      });
      finalPayload = expandDottedKeys((resolved ?? {}) as Record<string, unknown>);
      triggerMappingApplied = true;
    } else {
      finalPayload = parsed.payload ?? {};
    }
  }

  const payloadSchemaJson = versionRecord.payload_schema_json
    ?? (schemaRef && schemaRegistry.has(schemaRef) ? schemaRegistry.toJsonSchema(schemaRef) : null);

  if (!inputIsSourcePayload) {
    // Manual runs already carry authoritative tenant context outside payload; only keep a top-level
    // tenantId when the workflow schema explicitly declares it as part of the business contract.
    finalPayload = stripImplicitTenantIdFromManualRunPayload(finalPayload, payloadSchemaJson);
  }

  if (!versionRecord.validation_status || versionRecord.validation_status === 'error') {
    const validation = await computeValidation({
      definition: definition ?? {},
      payloadSchemaRef: schemaRef ?? undefined,
      payloadSchemaJson,
      knex,
      tenant
    });
    await WorkflowDefinitionVersionModelV2.update(knex, parsed.workflowId, versionRecord.version, {
      validation_status: validation.status,
      validation_errors: validation.errors,
      validation_warnings: validation.warnings,
      validated_at: new Date().toISOString()
    }, tenant);
    if (validation.errors.length > 0) {
      return throwHttpError(409, 'Workflow validation failed', { errors: validation.errors, warnings: validation.warnings });
    }
  }

  if (schemaRef && schemaRegistry.has(schemaRef)) {
    const validation = schemaRegistry.get(schemaRef).safeParse(finalPayload);
    if (!validation.success) {
      const failedRun = await recordFailedWorkflowRunLaunch(knex, {
        workflowId: parsed.workflowId,
        workflowVersion: versionRecord.version,
        tenantId: tenant,
        payload: finalPayload,
        eventType: parsed.eventType ?? null,
        sourcePayloadSchemaRef: inputIsSourcePayload ? effectiveSourceSchemaRef : null,
        triggerMappingApplied,
        message: 'Payload failed validation',
        details: {
          issues: validation.error.issues
        }
      });
      if (parsed.reportPayloadIssues) {
        const invalidPayload: StartWorkflowRunResult = {
          runId: failedRun.runId,
          status: 'FAILED',
          payloadValidation: describeManualRunPayloadFailure({
            mappedIssues: validation.error.issues,
            submittedPayload: parsed.payload ?? {},
            submittedIsMapped: inputIsSourcePayload && triggerMappingApplied,
            sourceSchema: effectiveSourceSchemaRef && schemaRegistry.has(effectiveSourceSchemaRef)
              ? schemaRegistry.get(effectiveSourceSchemaRef)
              : null,
          }),
        };
        return invalidPayload;
      }
      return throwHttpError(400, 'Payload failed validation', { issues: validation.error.issues });
    }
  }

  let launchResult: Awaited<ReturnType<typeof launchPublishedWorkflowRun>>;
  try {
    launchResult = await launchPublishedWorkflowRun(knex, {
      workflowId: parsed.workflowId,
      workflowVersion: versionRecord.version,
      payload: finalPayload,
      tenantId: tenant,
      eventType: parsed.eventType ?? null,
      sourcePayloadSchemaRef: inputIsSourcePayload ? effectiveSourceSchemaRef : null,
      triggerMappingApplied: triggerMappingApplied,
      // Someone is waiting in the Run dialog: report an unreachable engine fast.
      engineConnectTimeoutMs: INTERACTIVE_ENGINE_CONNECT_TIMEOUT_MS
    });
  } catch (error) {
    if (!isWorkflowRunLaunchError(error)) {
      throw error;
    }
    // The run row exists (marked FAILED) but the engine never accepted it. Return it
    // instead of throwing: thrown server-action errors lose custom fields, and the
    // caller needs the run id to send people to the failed run.
    console.error('[startWorkflowRunAction] workflow run launch failed', {
      runId: error.runId,
      workflowId: parsed.workflowId,
      reason: error.reason,
      message: error.message
    });
    await auditWorkflowEvent(knex, user, tenant, {
      operation: 'workflow_run_start',
      tableName: 'workflow_runs',
      recordId: error.runId,
      changedData: { status: 'FAILED' },
      details: {
        workflowId: parsed.workflowId,
        workflowVersion: versionRecord.version,
        eventType: parsed.eventType ?? null,
        launchFailureReason: error.reason
      },
      source: 'ui'
    });
    const failedLaunch: StartWorkflowRunResult = {
      runId: error.runId,
      status: 'FAILED',
      launchFailure: {
        reason: error.reason,
        message: error.message
      }
    };
    return failedLaunch;
  }

  try {
    void analytics.capture('workflow.trigger.mapping_applied', {
      workflowId: parsed.workflowId,
      workflowVersion: versionRecord.version,
      eventType: parsed.eventType ?? null,
      workflowPayloadSchemaRef: schemaRef ?? null,
      sourcePayloadSchemaRef: inputIsSourcePayload ? effectiveSourceSchemaRef : null,
      triggerMappingApplied,
      triggerMappingProvided: triggerMappingProvided,
      schemaRefsMatch: Boolean(inputIsSourcePayload && effectiveSourceSchemaRef && schemaRef && effectiveSourceSchemaRef === schemaRef),
      startedFrom: inputIsSourcePayload ? 'run_dialog_event_payload' : 'run_dialog_payload'
    }, user.user_id);
  } catch {
    // best-effort telemetry
  }

  const run = await WorkflowRunModelV2.getById(knex, launchResult.runId, tenant);
  await auditWorkflowEvent(knex, user, tenant, {
    operation: 'workflow_run_start',
    tableName: 'workflow_runs',
    recordId: launchResult.runId,
    changedData: { status: run?.status ?? 'RUNNING' },
    details: {
      workflowId: parsed.workflowId,
      workflowVersion: versionRecord.version,
      eventType: parsed.eventType ?? null
    },
    source: 'ui'
  });
  const startedRun: StartWorkflowRunResult = { runId: launchResult.runId, status: run?.status };
  return startedRun;
});

export const getWorkflowRunAction = withAuth(async (user, { tenant }, input: unknown) => {
  const parsed = RunIdInput.parse(input);
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);
  const run = await requireRunTenantAccess(knex, parsed.runId, tenant);
  const cfg = await loadTenantRedactionConfig(knex, tenant);
  return {
    ...run,
    input_json: applyRunStudioRedactions(run.input_json ?? null, cfg) as any,
    resume_event_payload: applyRunStudioRedactions(run.resume_event_payload ?? null, cfg) as any,
    resume_error: applyRunStudioRedactions(run.resume_error ?? null, cfg) as any,
    error_json: applyRunStudioRedactions(run.error_json ?? null, cfg) as any
  };
});

export const getWorkflowScheduleStateAction = withAuth(async (user, { tenant }, input: unknown) => {
  const parsed = WorkflowIdInput.parse(input);
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);

  const workflow = await WorkflowDefinitionModelV2.getById(knex, tenant, parsed.workflowId);
  if (!workflow) {
    return throwHttpError(404, 'Not found');
  }

  const scheduleStateMap = await loadWorkflowScheduleStateMap(knex, [parsed.workflowId], tenant);
  return scheduleStateMap.get(parsed.workflowId) ?? null;
});

export const listWorkflowRunsAction = withAuth(async (user, { tenant }, input: unknown) => {
  const parsed = ListWorkflowRunsInput.parse(input);
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);

  const [sortField, sortDir] = parsed.sort.split(':') as ['started_at' | 'updated_at', 'asc' | 'desc'];

  const db = workflowTenantDb(knex, tenant);
  const query = workflowTenantTable(knex, tenant, 'workflow_runs')
    .select(
      'workflow_runs.run_id',
      'workflow_runs.workflow_id',
      'workflow_runs.workflow_version',
      'workflow_runs.tenant',
      'workflow_runs.status',
      'workflow_runs.node_path',
      'workflow_runs.trigger_type',
      'workflow_runs.trigger_metadata_json',
      'workflow_runs.source_payload_schema_ref',
      'workflow_runs.trigger_mapping_applied',
      'workflow_runs.started_at',
      'workflow_runs.completed_at',
      'workflow_runs.updated_at',
      'workflow_definitions.name as workflow_name'
    );

  db.tenantJoin(query, 'workflow_definitions', 'workflow_runs.workflow_id', 'workflow_definitions.workflow_id', {
    type: 'left',
    rootTenantColumn: 'workflow_runs.tenant',
  });
  if (parsed.status?.length) {
    query.whereIn('workflow_runs.status', parsed.status);
  }
  if (parsed.workflowId) {
    query.where('workflow_runs.workflow_id', parsed.workflowId);
  }
  if (parsed.version) {
    query.where('workflow_runs.workflow_version', parsed.version);
  }
  if (parsed.runId) {
    query.where('workflow_runs.run_id', parsed.runId);
  }
  if (parsed.search) {
    const searchValue = `%${parsed.search}%`;
    query.where((builder) => {
      const waitSearch = workflowTenantTable(knex, tenant, 'workflow_run_waits')
        .select(1)
        .whereRaw('workflow_run_waits.run_id = workflow_runs.run_id')
        .where('workflow_run_waits.key', 'ilike', searchValue);
      if (!tenant) {
        db.tenantWhereColumn(waitSearch, 'workflow_run_waits.tenant', 'workflow_runs.tenant');
      }
      builder
        .whereRaw('workflow_runs.run_id::text ilike ?', [searchValue])
        .orWhereExists(waitSearch);
    });
  }
  if (parsed.from) {
    query.where('workflow_runs.started_at', '>=', parsed.from);
  }
  if (parsed.to) {
    query.where('workflow_runs.started_at', '<=', parsed.to);
  }

  const rows = await query
    .orderBy(`workflow_runs.${sortField}`, sortDir)
    .orderBy('workflow_runs.run_id', 'desc')
    .limit(parsed.limit + 1)
    .offset(parsed.cursor);

  const hasMore = rows.length > parsed.limit;
  const runs = hasMore ? rows.slice(0, parsed.limit) : rows;
  const nextCursor = hasMore ? parsed.cursor + parsed.limit : null;

  return { runs, nextCursor };
});

export async function exportWorkflowRunsAction(input: unknown) {
  const rawInput = (input ?? {}) as Record<string, unknown>;
  const result = await listWorkflowRunsAction({
    ...rawInput,
    limit: rawInput.limit ?? EXPORT_RUNS_LIMIT,
    cursor: 0
  });

  const headers = [
    'run_id',
    'workflow_name',
    'workflow_id',
    'workflow_version',
    'status',
    'tenant',
    'started_at',
    'updated_at',
    'completed_at'
  ];

  const rows = result.runs.map((run: any) => [
    run.run_id,
    run.workflow_name ?? '',
    run.workflow_id,
    run.workflow_version,
    run.status,
    run.tenant ?? '',
    run.started_at,
    run.updated_at,
    run.completed_at ?? ''
  ]);

  const csv = buildCsv(headers, rows);
  return { body: csv, contentType: 'text/csv', filename: 'workflow-runs.csv' };
}

export const listWorkflowDeadLetterRunsAction = withAuth(async (user, { tenant }, input: unknown) => {
  const parsed = ListWorkflowDeadLetterInput.parse(input);
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'admin', knex);

  const query = workflowTenantTable(knex, tenant, 'workflow_runs as runs')
    .where('runs.status', 'FAILED')
    .select(
      'runs.run_id',
      'runs.workflow_id',
      'runs.workflow_version',
      'runs.tenant',
      'runs.status',
      'runs.started_at',
      'runs.updated_at',
      'runs.completed_at',
      'defs.name as workflow_name',
      knex.raw('max(steps.attempt) as max_attempt'),
      knex.raw("count(case when steps.status = 'FAILED' then 1 end) as failed_steps")
    )
    .groupBy(
      'runs.run_id',
      'runs.workflow_id',
      'runs.workflow_version',
      'runs.tenant',
      'runs.status',
      'runs.started_at',
      'runs.updated_at',
      'runs.completed_at',
      'defs.name'
    )
    .havingRaw('max(steps.attempt) >= ?', [parsed.minRetries]);

  const db = workflowTenantDb(knex, tenant);
  db.tenantJoin(query, 'workflow_definitions as defs', 'runs.workflow_id', 'defs.workflow_id', {
    type: 'left',
    rootTenantColumn: 'runs.tenant'
  });
  db.tenantJoin(query, 'workflow_run_steps as steps', 'runs.run_id', 'steps.run_id', {
    type: 'left',
    rootTenantColumn: 'runs.tenant'
  });

  const rows = await query
    .orderBy('runs.updated_at', 'desc')
    .orderBy('runs.run_id', 'desc')
    .limit(parsed.limit + 1)
    .offset(parsed.cursor);

  const hasMore = rows.length > parsed.limit;
  const runs = hasMore ? rows.slice(0, parsed.limit) : rows;
  const nextCursor = hasMore ? parsed.cursor + parsed.limit : null;

  return { runs, nextCursor };
});

export const listWorkflowRunSummaryAction = withAuth(async (user, { tenant }, input: unknown) => {
  const parsed = ListWorkflowRunSummaryInput.parse(input);
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);

  const query = workflowTenantTable(knex, tenant, 'workflow_runs')
    .select('status')
    .count('* as count');
  if (parsed.workflowId) {
    query.where('workflow_id', parsed.workflowId);
  }
  if (parsed.version) {
    query.where('workflow_version', parsed.version);
  }
  if (parsed.from) {
    query.where('started_at', '>=', parsed.from);
  }
  if (parsed.to) {
    query.where('started_at', '<=', parsed.to);
  }

  const rows = await query.groupBy('status');
  const summary: Record<string, number> = {};
  let total = 0;
  rows.forEach((row: any) => {
    const count = Number(row.count ?? 0);
    summary[row.status] = count;
    total += count;
  });

  return { total, byStatus: summary };
});

export const getWorkflowStepQuotaSummaryAction = withAuth(async (user, { tenant }) => {
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);
  if (!tenant) {
    return throwHttpError(400, 'Tenant context required');
  }

  const { workflowStepQuotaService } = await import('@alga-psa/workflows/runtime/core');
  const summary = await workflowStepQuotaService.resolveQuotaSummary(knex, tenant);
  return {
    periodStart: summary.periodStart,
    periodEnd: summary.periodEnd,
    periodSource: summary.periodSource,
    effectiveLimit: summary.effectiveLimit,
    usedCount: summary.usedCount,
    remaining: summary.remaining,
    tier: summary.tier,
    limitSource: summary.limitSource,
  };
});

export const getWorkflowRunSummaryMetadataAction = withAuth(async (user, { tenant }, input: unknown) => {
  const parsed = RunIdInput.parse(input);
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);

  const run = await requireRunTenantAccess(knex, parsed.runId, tenant);
  const runTenant = run.tenant ?? tenant ?? null;
  const runSteps = workflowTenantTable(knex, runTenant, 'workflow_run_steps');
  const runLogs = workflowTenantTable(knex, runTenant, 'workflow_run_logs');
  const runWaits = workflowTenantTable(knex, runTenant, 'workflow_run_waits');

  const [stepsCount, logsCount, waitsCount] = await Promise.all([
    runSteps.where({ run_id: parsed.runId }).count<{ count: string }>('step_id as count').first(),
    runLogs.where({ run_id: parsed.runId }).count<{ count: string }>('log_id as count').first(),
    runWaits.where({ run_id: parsed.runId }).count<{ count: string }>('wait_id as count').first()
  ]);

  const durationMs = run.completed_at
    ? new Date(run.completed_at).getTime() - new Date(run.started_at).getTime()
    : null;

  return {
    runId: run.run_id,
    status: run.status,
    workflowId: run.workflow_id,
    workflowVersion: run.workflow_version,
    eventType: run.event_type ?? null,
    startedAt: run.started_at,
    completedAt: run.completed_at,
    durationMs: durationMs != null && durationMs >= 0 ? durationMs : null,
    stepsCount: Number(stepsCount?.count ?? 0),
    logsCount: Number(logsCount?.count ?? 0),
    waitsCount: Number(waitsCount?.count ?? 0)
  };
});

export const getLatestWorkflowRunAction = withAuth(async (user, { tenant }, input: unknown) => {
  const parsed = GetLatestWorkflowRunInput.parse(input);
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);

  const query = workflowTenantTable(knex, tenant, 'workflow_runs')
    .where({ workflow_id: parsed.workflowId })
    .orderBy('started_at', 'desc')
    .limit(1);

  if (parsed.eventType) {
    query.where('event_type', parsed.eventType);
  }

  const latest = await query.first();
  if (!latest) {
    return { run: null };
  }

  return { run: latest };
});

export const listWorkflowRunLogsAction = withAuth(async (user, { tenant }, input: unknown) => {
  const parsed = ListWorkflowRunLogsInput.parse(input);
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);
  const run = await requireRunTenantAccess(knex, parsed.runId, tenant);
  const runTenant = run.tenant ?? tenant ?? null;

  const cfg = await loadTenantRedactionConfig(knex, runTenant);
  const result = await WorkflowRunLogModelV2.listByRun(knex, parsed.runId, {
    level: parsed.level,
    search: parsed.search,
    limit: parsed.limit,
    cursor: parsed.cursor
  }, runTenant);
  return {
    ...result,
    logs: result.logs.map((log) => ({
      ...log,
      context_json: log.context_json ? (applyRunStudioRedactions(log.context_json, cfg) as any) : null
    }))
  };
});

export const listWorkflowRunTimelineEventsAction = withAuth(async (user, { tenant }, input: unknown) => {
  const parsed = RunIdInput.parse(input);
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);
  const run = await requireRunTenantAccess(knex, parsed.runId, tenant);
  const runTenant = run.tenant ?? tenant ?? null;

  const steps = await WorkflowRunStepModelV2.listByRun(knex, parsed.runId, runTenant);
  const waits = await WorkflowRunWaitModelV2.listByRun(knex, parsed.runId, runTenant);

  const stepEvents = steps.map((step) => ({
    type: 'step',
    step_id: step.step_id,
    step_path: step.step_path,
    definition_step_id: step.definition_step_id,
    status: step.status,
    attempt: step.attempt,
    duration_ms: step.duration_ms ?? null,
    started_at: step.started_at,
    completed_at: step.completed_at ?? null,
    timestamp: step.started_at
  }));

  const waitEvents = waits.map((wait) => ({
    type: 'wait',
    wait_id: wait.wait_id,
    step_path: wait.step_path,
    wait_type: wait.wait_type,
    status: wait.status,
    event_name: wait.event_name ?? null,
    key: wait.key ?? null,
    timeout_at: wait.timeout_at ?? null,
    created_at: wait.created_at,
    resolved_at: wait.resolved_at ?? null,
    timestamp: wait.created_at
  }));

  const events = [...stepEvents, ...waitEvents].sort((a, b) => (
    new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
  ));

  return { events };
});

export async function exportWorkflowRunLogsAction(input: unknown) {
  const rawInput = (input ?? {}) as Record<string, unknown>;
  const parsed = ListWorkflowRunLogsInput.parse({
    ...rawInput,
    limit: rawInput.limit ?? EXPORT_LOGS_LIMIT,
    cursor: 0
  });
  const result = await listWorkflowRunLogsAction(parsed);

  const headers = ['created_at', 'level', 'message', 'step_path', 'event_name', 'correlation_key', 'source'];
  const rows = result.logs.map((log: any) => [
    log.created_at,
    log.level,
    log.message,
    log.step_path ?? '',
    log.event_name ?? '',
    log.correlation_key ?? '',
    log.source ?? ''
  ]);

  return {
    body: buildCsv(headers, rows),
    contentType: 'text/csv',
    filename: `workflow-run-${parsed.runId}-logs.csv`
  };
}

export const listWorkflowAuditLogsAction = withAuth(async (user, { tenant }, input: unknown) => {
  const parsed = ListWorkflowAuditLogsInput.parse(input);
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'admin', knex);

  if (parsed.tableName === 'workflow_definitions') {
    const workflow = await WorkflowDefinitionModelV2.getById(knex, tenant, parsed.recordId);
    if (!workflow) {
      return throwHttpError(404, 'Not found');
    }
  }
  if (parsed.tableName === 'workflow_runs') {
    const run = await WorkflowRunModelV2.getById(knex, parsed.recordId, tenant);
    if (!run || (tenant && run.tenant !== tenant)) {
      return throwHttpError(404, 'Not found');
    }
  }

  const rows = await workflowTenantTable(knex, tenant, 'audit_logs')
    .where({ table_name: parsed.tableName, record_id: parsed.recordId })
    .orderBy('timestamp', 'desc')
    .orderBy('audit_id', 'desc')
    .limit(parsed.limit + 1)
    .offset(parsed.cursor);

  const hasMore = rows.length > parsed.limit;
  const logs = hasMore ? rows.slice(0, parsed.limit) : rows;
  const nextCursor = hasMore ? parsed.cursor + parsed.limit : null;

  // Name the acting user so lists don't show a raw user id.
  const userNameById = await buildActorMap(
    knex,
    logs.map((log: any) => String(log.user_id ?? '')).filter(Boolean),
    tenant,
    formatActorName
  );

  const sanitized = logs.map((log: any) => ({
    ...log,
    changed_data: redactSensitiveValues(log.changed_data),
    details: redactSensitiveValues(log.details),
    user_name: log.user_id ? userNameById.get(String(log.user_id)) ?? null : null
  }));

  return { logs: sanitized, nextCursor };
});

export async function exportWorkflowAuditLogsAction(input: unknown) {
  const rawInput = (input ?? {}) as Record<string, unknown>;
  const format = String(rawInput.format ?? 'csv').toLowerCase() === 'json' ? 'json' : 'csv';
  const parsed = ListWorkflowAuditLogsInput.parse({
    ...rawInput,
    limit: rawInput.limit ?? EXPORT_AUDIT_LIMIT,
    cursor: 0
  });

  const result = await listWorkflowAuditLogsAction(parsed);
  const filenamePrefix = parsed.tableName === 'workflow_definitions' ? 'workflow-definition' : 'workflow-run';
  const filename = `${filenamePrefix}-${parsed.recordId}-audit.${format === 'json' ? 'json' : 'csv'}`;

  if (format === 'json') {
    return {
      body: JSON.stringify(result.logs, null, 2),
      contentType: 'application/json',
      filename
    };
  }

  const { knex, tenant } = await createTenantKnex();
  const tenantFromLogs =
    typeof result.logs[0]?.tenant === 'string' && result.logs[0].tenant.trim().length
      ? result.logs[0].tenant
      : null;
  const tenantForEnrichment = typeof tenant === 'string' && tenant.trim().length ? tenant : tenantFromLogs;
  const actorByUserId = await buildActorMap(
    knex,
    result.logs.map((log: any) => String(log.user_id ?? '')).filter(Boolean),
    tenantForEnrichment
  );

  const context = {
    workflowId: null as string | null,
    runId: null as string | null,
    workflowName: null as string | null,
    workflowKey: null as string | null,
    workflowVersion: null as number | string | null,
    runStatus: null as string | null
  };

  if (parsed.tableName === 'workflow_definitions') {
    const workflow = await workflowTenantTable(knex, tenantForEnrichment, 'workflow_definitions')
      .where({ workflow_id: parsed.recordId })
      .first();
    if (workflow) {
      context.workflowId = workflow.workflow_id;
      context.workflowName = workflow.name ?? null;
      context.workflowKey = workflow.key ?? null;
      context.workflowVersion = workflow.published_version ?? workflow.draft_version ?? null;
    } else {
      context.workflowId = parsed.recordId;
    }
  } else {
    const run = await WorkflowRunModelV2.getById(knex, parsed.recordId, tenantForEnrichment);
    if (run) {
      context.runId = run.run_id;
      context.workflowId = run.workflow_id;
      context.workflowVersion = run.workflow_version ?? null;
      context.runStatus = run.status ?? null;
    } else {
      context.runId = parsed.recordId;
    }
    if (context.workflowId) {
      const workflow = await workflowTenantTable(knex, tenantForEnrichment, 'workflow_definitions')
        .where({ workflow_id: context.workflowId })
        .first();
      if (workflow) {
        context.workflowName = workflow.name ?? null;
        context.workflowKey = workflow.key ?? null;
      }
    }
  }

  const csvRows = buildWorkflowAuditCsvRows(result.logs as any, { actorByUserId, context });
  const rows = csvRows.map((row) => WORKFLOW_AUDIT_CSV_HEADERS.map((header) => row[header]));
  return {
    body: buildWorkflowAuditCsv(WORKFLOW_AUDIT_CSV_HEADERS, rows),
    contentType: 'text/csv',
    filename
  };
}

// For viewers who get fully-redacted input/output, error_json must not carry
// data either: details/message echo the failing input. Keep only the
// classification fields the error badge renders.
function stripInvocationErrorForRestrictedViewer(
  errorJson: Record<string, unknown>
): Record<string, unknown> {
  const stripped: Record<string, unknown> = { redacted: true };
  for (const field of ['category', 'code', 'nodePath', 'at'] as const) {
    if (typeof errorJson[field] === 'string') {
      stripped[field] = errorJson[field];
    }
  }
  return stripped;
}

export const listWorkflowRunStepsAction = withAuth(async (user, { tenant }, input: unknown) => {
  const parsed = RunIdInput.parse(input);
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);
  const run = await requireRunTenantAccess(knex, parsed.runId, tenant);
  const runTenant = run.tenant ?? tenant ?? null;
  const steps = await WorkflowRunStepModelV2.listByRun(knex, parsed.runId, runTenant);
  const snapshots = await WorkflowRunSnapshotModelV2.listByRun(knex, parsed.runId, runTenant);
  const invocations = await WorkflowActionInvocationModelV2.listByRun(knex, parsed.runId, runTenant);
  const waits = await WorkflowRunWaitModelV2.listByRun(knex, parsed.runId, runTenant);
  const canManage = await hasPermission(user, 'workflow', 'manage', knex);
  const canAdmin = await hasPermission(user, 'workflow', 'admin', knex);
  const canViewSensitive = canManage || canAdmin;
  const cfg = await loadTenantRedactionConfig(knex, runTenant);

  const redactedInvocations = canViewSensitive
    ? invocations.map((invocation) => ({
        ...invocation,
        input_json: invocation.input_json ? (applyRunStudioRedactions(invocation.input_json, cfg) as any) : null,
        output_json: invocation.output_json ? (applyRunStudioRedactions(invocation.output_json, cfg) as any) : null,
        error_json: invocation.error_json ? (applyRunStudioRedactions(invocation.error_json, cfg) as any) : null
      }))
    : invocations.map((invocation) => ({
        ...invocation,
        error_message: null,
        input_json: invocation.input_json ? { redacted: true } : null,
        output_json: invocation.output_json ? { redacted: true } : null,
        error_json: invocation.error_json ? (stripInvocationErrorForRestrictedViewer(invocation.error_json) as any) : null
      }));

  const sanitizedSnapshots = snapshots.map((snapshot) => ({
    ...snapshot,
    envelope_json: applyRunStudioRedactions(snapshot.envelope_json, cfg) as any
  }));

  return {
    steps,
    snapshots: sanitizedSnapshots,
    invocations: redactedInvocations,
    waits,
    quotaPause: extractQuotaPauseSummary(waits),
  };
});

export const exportWorkflowRunDetailAction = withAuth(async (user, { tenant }, input: unknown) => {
  const parsed = RunIdInput.parse(input);
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);

  const run = await requireRunTenantAccess(knex, parsed.runId, tenant);

  const runTenant = run.tenant ?? tenant ?? null;
  const steps = await WorkflowRunStepModelV2.listByRun(knex, parsed.runId, runTenant);
  const snapshots = await WorkflowRunSnapshotModelV2.listByRun(knex, parsed.runId, runTenant);
  const invocations = await WorkflowActionInvocationModelV2.listByRun(knex, parsed.runId, runTenant);
  const waits = await WorkflowRunWaitModelV2.listByRun(knex, parsed.runId, runTenant);
  const canManage = await hasPermission(user, 'workflow', 'manage', knex);
  const canAdmin = await hasPermission(user, 'workflow', 'admin', knex);
  const canViewSensitive = canManage || canAdmin;

  const cfg = await loadTenantRedactionConfig(knex, runTenant);
  const sanitizedInvocations = canViewSensitive
    ? invocations.map((invocation) => ({
        ...invocation,
        input_json: invocation.input_json ? (applyRunStudioRedactions(invocation.input_json, cfg) as any) : null,
        output_json: invocation.output_json ? (applyRunStudioRedactions(invocation.output_json, cfg) as any) : null,
        error_json: invocation.error_json ? (applyRunStudioRedactions(invocation.error_json, cfg) as any) : null
      }))
    : invocations.map((invocation) => ({
        ...invocation,
        error_message: null,
        input_json: invocation.input_json ? { redacted: true } : null,
        output_json: invocation.output_json ? { redacted: true } : null,
        error_json: invocation.error_json ? (stripInvocationErrorForRestrictedViewer(invocation.error_json) as any) : null
      }));

  const sanitizedSnapshots = snapshots.map((snapshot) => ({
    ...snapshot,
    envelope_json: applyRunStudioRedactions(snapshot.envelope_json, cfg)
  }));

  const sanitizedRun = {
    ...run,
    input_json: applyRunStudioRedactions(run.input_json, cfg),
    resume_event_payload: applyRunStudioRedactions(run.resume_event_payload, cfg),
    resume_error: applyRunStudioRedactions(run.resume_error, cfg),
    error_json: applyRunStudioRedactions(run.error_json, cfg)
  };

  return {
    run: sanitizedRun,
    steps,
    snapshots: sanitizedSnapshots,
    invocations: sanitizedInvocations,
    waits,
    quotaPause: extractQuotaPauseSummary(waits),
  };
});

export const cancelWorkflowRunAction = withAuth(async (user, { tenant }, input: unknown) => {
  const parsed = RunActionInput.parse(input);
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'admin', knex);

  const runRecord = await requireRunTenantAccess(knex, parsed.runId, tenant);
  try {
    await cancelWorkflowRuntimeV2TemporalRun({
      runId: parsed.runId,
    });
  } catch {
    return throwHttpError(
      409,
      'Failed to cancel Temporal-backed workflow run',
      {
        code: 'WORKFLOW_TEMPORAL_CANCEL_FAILED',
        action: 'cancel',
        engine: 'temporal',
        runId: parsed.runId,
        reason: parsed.reason ?? null,
        hint: 'Cancel is Temporal-authoritative; projection state was not updated because Temporal cancel did not succeed.',
        error: 'Unable to cancel the workflow run right now.'
      }
    );
  }

  await WorkflowRunModelV2.update(knex, parsed.runId, {
    status: 'CANCELED',
    node_path: null,
    completed_at: new Date().toISOString()
  }, runRecord.tenant ?? tenant);

  const runTenant = runRecord.tenant ?? tenant ?? null;
  const waits = await workflowTenantTable(knex, runTenant, 'workflow_run_waits')
    .where({ run_id: parsed.runId, status: 'WAITING' });
  for (const wait of waits) {
    await WorkflowRunWaitModelV2.update(knex, wait.wait_id, {
      status: 'CANCELED',
      resolved_at: new Date().toISOString()
    }, runTenant);
  }

  await WorkflowRunLogModelV2.create(knex, {
    run_id: parsed.runId,
    tenant: runRecord?.tenant ?? null,
    level: 'WARN',
    message: 'Run canceled by operator',
    context_json: { reason: parsed.reason },
    source: parsed.source ?? 'api'
  });

  await auditWorkflowEvent(knex, user, tenant, {
    operation: 'workflow_run_cancel',
    tableName: 'workflow_runs',
    recordId: parsed.runId,
    changedData: { status: 'CANCELED' },
    details: { reason: parsed.reason },
    source: parsed.source ?? 'api'
  });

  return { ok: true };
});

export const resumeWorkflowRunFromQuotaPauseAction = withAuth(async (user, { tenant }, input: unknown) => {
  initializeWorkflowRuntimeV2();
  const parsed = RunActionInput.parse(input);
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'admin', knex);
  const runRecord = await requireRunTenantAccess(knex, parsed.runId, tenant);
  const runTenant = runRecord.tenant ?? tenant;
  if (!runTenant) {
    return throwHttpError(400, 'Tenant context required');
  }

  if (runRecord.status !== 'WAITING') {
    return throwHttpError(409, 'Run is not waiting');
  }

  const quotaWait = await tenantDb(knex, runTenant).table('workflow_run_waits')
    .where({
      run_id: parsed.runId,
      wait_type: 'quota',
      status: 'WAITING',
    })
    .orderBy('created_at', 'asc')
    .first<{ wait_id: string; step_path: string | null }>();

  if (!quotaWait) {
    return throwHttpError(409, 'Run is not quota-paused');
  }
  if (!quotaWait.step_path || runRecord.node_path !== quotaWait.step_path) {
    return throwHttpError(409, 'Quota pause is stale for this run');
  }

  const { workflowStepQuotaService } = await import('@alga-psa/workflows/runtime/core');
  const quotaSummary = await workflowStepQuotaService.resolveQuotaSummary(knex, runTenant);
  const quotaExhausted = quotaSummary.effectiveLimit != null && quotaSummary.usedCount >= quotaSummary.effectiveLimit;

  if (quotaExhausted) {
    return {
      ok: false,
      resumed: false,
      reason: 'quota_exhausted',
      quota: {
        usedCount: quotaSummary.usedCount,
        effectiveLimit: quotaSummary.effectiveLimit,
        periodEnd: quotaSummary.periodEnd,
        periodStart: quotaSummary.periodStart,
        periodSource: quotaSummary.periodSource,
        limitSource: quotaSummary.limitSource,
      },
    };
  }

  await WorkflowRunWaitModelV2.update(knex, quotaWait.wait_id, {
    status: 'RESOLVED',
    resolved_at: new Date().toISOString(),
  }, runTenant);

  const resumePayload = {
    __admin_override: true,
    reason: parsed.reason,
    waitId: quotaWait.wait_id,
    waitType: 'quota',
    quotaResume: true,
  };

  await WorkflowRunModelV2.update(knex, parsed.runId, {
    status: 'RUNNING',
    resume_event_name: null,
    resume_event_payload: null,
    resume_error: null,
    error_json: null,
  }, runTenant);

  await WorkflowRunLogModelV2.create(knex, {
    run_id: parsed.runId,
    tenant: runTenant,
    step_path: quotaWait.step_path ?? null,
    level: 'INFO',
    message: 'Quota-paused run resumed by operator',
    context_json: {
      reason: parsed.reason,
      waitId: quotaWait.wait_id,
      waitType: 'quota',
    },
    source: parsed.source ?? 'api',
  });

  await auditWorkflowEvent(knex, user, tenant, {
    operation: 'workflow_run_resume',
    tableName: 'workflow_runs',
    recordId: parsed.runId,
    changedData: { status: 'RUNNING' },
    details: { reason: parsed.reason, waitType: 'quota' },
    source: parsed.source ?? 'api'
  });

  await signalWorkflowRuntimeV2QuotaResume({
    runId: parsed.runId,
    waitId: quotaWait.wait_id,
    reason: parsed.reason,
    resumedBy: `admin-${user.user_id}`,
  });

  return { ok: true, resumed: true };
});

export const replayWorkflowRunAction = withAuth(async (user, { tenant }, input: unknown) => {
  const parsed = ReplayWorkflowRunInput.parse(input);
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'admin', knex);

  const run = await requireRunTenantAccess(knex, parsed.runId, tenant);
  const replayPayload = parsed.payload !== undefined
    ? parsed.payload
    : (isObjectRecord(run.input_json) ? run.input_json : {});
  const launched = await launchPublishedWorkflowRun(knex, {
    workflowId: run.workflow_id,
    workflowVersion: run.workflow_version,
    payload: replayPayload,
    tenantId: run.tenant ?? tenant,
    triggerType: null,
    triggerMetadata: {
      replayOfRunId: run.run_id,
      reason: parsed.reason,
    },
    eventType: run.event_type ?? null,
    sourcePayloadSchemaRef: run.source_payload_schema_ref ?? null,
    triggerMappingApplied: run.trigger_mapping_applied ?? false,
    engineConnectTimeoutMs: INTERACTIVE_ENGINE_CONNECT_TIMEOUT_MS,
  });
  const newRunId = launched.runId;

  await WorkflowRunLogModelV2.create(knex, {
    run_id: newRunId,
    tenant: run.tenant ?? tenant,
    level: 'INFO',
    message: 'Run replayed from previous run',
    context_json: { sourceRunId: run.run_id, reason: parsed.reason },
    source: parsed.source ?? 'api'
  });

  await WorkflowRunLogModelV2.create(knex, {
    run_id: run.run_id,
    tenant: run.tenant ?? null,
    level: 'INFO',
    message: 'Run replay created',
    context_json: { newRunId, reason: parsed.reason },
    source: parsed.source ?? 'api'
  });

  await auditWorkflowEvent(knex, user, tenant, {
    operation: 'workflow_run_replay',
    tableName: 'workflow_runs',
    recordId: run.run_id,
    changedData: { replayedRunId: newRunId },
    details: { reason: parsed.reason, newRunId },
    source: parsed.source ?? 'api'
  });

  return { ok: true, runId: newRunId };
});

export const listWorkflowRegistryNodesAction = withAuth(async (user, { tenant }) => {
  initializeWorkflowRuntimeV2();
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);
  const registry = getNodeTypeRegistry();
  return registry.list().map((node) => ({
    id: node.id,
    ui: node.ui,
    configSchema: zodToJsonSchemaDocument(node.configSchema, { name: node.id }),
    examples: node.examples ?? null,
    defaultRetry: node.defaultRetry ?? null
  }));
});

// Designer soft-enum support: the namespace combobox suggests namespaces already
// used by this tenant across both the data-store and entity-link tables.
export const listWorkflowDataStoreNamespacesAction = withAuth(async (user, { tenant }): Promise<string[]> => {
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);
  const [storeNamespaces, linkNamespaces] = await Promise.all([
    WorkflowDataStoreModel.listNamespaces(knex, tenant),
    WorkflowEntityLinkModel.listNamespaces(knex, tenant),
  ]);
  const namespaces = new Set<string>();
  for (const entry of storeNamespaces) namespaces.add(entry.namespace);
  for (const entry of linkNamespaces) namespaces.add(entry.namespace);
  return Array.from(namespaces).sort((a, b) => a.localeCompare(b));
});

const applyWorkflowDesignerInputPresentationMetadata = (
  actionId: string,
  version: number,
  inputSchema: Record<string, unknown>
): Record<string, unknown> => {
  if (actionId !== 'ai.infer' || version !== 1) {
    return inputSchema;
  }

  const properties = inputSchema.properties;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) {
    return inputSchema;
  }

  const prompt = (properties as Record<string, unknown>).prompt;
  if (!prompt || typeof prompt !== 'object' || Array.isArray(prompt)) {
    return inputSchema;
  }

  return {
    ...inputSchema,
    properties: {
      ...(properties as Record<string, unknown>),
      prompt: {
        ...(prompt as Record<string, unknown>),
        'x-workflow-input-control': 'multiline',
      },
    },
  };
};

const serializeWorkflowRegistryAction = (
  action: ReturnType<ReturnType<typeof getActionRegistryV2>['list']>[number]
) => ({
  id: action.id,
  version: action.version,
  sideEffectful: action.sideEffectful,
  retryHint: action.retryHint ?? null,
  idempotency: action.idempotency,
  ui: action.ui,
  inputSchema: applyWorkflowDesignerInputPresentationMetadata(
    action.id,
    action.version,
    zodToWorkflowJsonSchema(action.inputSchema, { name: `${action.id}@${action.version}.input` })
  ),
  outputSchema: zodToWorkflowJsonSchema(action.outputSchema, { name: `${action.id}@${action.version}.output` }),
  examples: action.examples ?? null
});

export const listWorkflowRegistryActionsAction = withAuth(async (user, { tenant }) => {
  initializeWorkflowRuntimeV2();
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);
  const registry = getActionRegistryV2();
  return registry.list().map(serializeWorkflowRegistryAction);
});

export const listWorkflowDesignerActionCatalogAction = withAuth(async (user, { tenant }) => {
  initializeWorkflowRuntimeV2();
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);
  const registry = getActionRegistryV2();
  const integrationModules = getWorkflowIntegrationModuleRegistry().list();
  const catalog = buildWorkflowDesignerActionCatalog(
    registry.list().map(serializeWorkflowRegistryAction),
    { modules: integrationModules }
  );
  const availableAppKeys = await loadAvailableWorkflowDesignerAppKeys(knex, tenant);
  const availableFirstPartyKeys = await loadAvailableFirstPartyIntegrationAppKeys(knex, tenant);
  const firstPartyModuleKeys: Set<string> = new Set(integrationModules.map((module) => module.groupKey));
  return catalog.flatMap((record) => {
    if (record.tileKind !== 'app') return [record];
    // First-party integration records stay in the catalog when disconnected,
    // flagged unavailable: the palette hides them, but existing steps keep
    // their group context so the editor can explain the disconnected state.
    if (firstPartyModuleKeys.has(record.groupKey)) {
      return [{ ...record, available: availableFirstPartyKeys.has(record.groupKey) }];
    }
    return availableAppKeys.has(record.groupKey) ? [record] : [];
  });
});

export const getWorkflowSchemaAction = withAuth(async (user, { tenant }, input: unknown) => {
  initializeWorkflowRuntimeV2();
  const parsed = SchemaRefInput.parse(input);
  const registry = getSchemaRegistry();
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);
  if (!registry.has(parsed.schemaRef) || !await isConversationWorkflowSchemaVisible(parsed.schemaRef, tenant ?? undefined)) {
    return throwHttpError(404, 'Not found');
  }
  return { ref: parsed.schemaRef, schema: registry.toJsonSchema(parsed.schemaRef) };
});

export const listWorkflowSchemaRefsAction = withAuth(async (user, { tenant }) => {
  initializeWorkflowRuntimeV2();
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);
  const registry = getSchemaRegistry();
  return { refs: await filterConversationWorkflowSchemaRefs(registry.listRefs(), tenant ?? undefined) };
});

export const searchWorkflowSchemaRefsAction = withAuth(async (user, { tenant }, input: unknown) => {
  initializeWorkflowRuntimeV2();
  const parsed = z
    .object({ query: z.string().trim().min(1), limit: z.number().int().min(1).max(500).optional() })
    .parse(input);
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);
  const registry = getSchemaRegistry();
  const queryLower = parsed.query.toLowerCase();
  const refs = await filterConversationWorkflowSchemaRefs(registry.listRefs(), tenant ?? undefined);
  const matches = refs
    .filter((ref) => ref.toLowerCase().includes(queryLower))
    .slice(0, parsed.limit ?? 100);
  return { refs: matches };
});

export const listWorkflowSchemasMetaAction = withAuth(async (user, { tenant }) => {
  initializeWorkflowRuntimeV2();
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);
  const registry = getSchemaRegistry();
  const refs = await filterConversationWorkflowSchemaRefs(registry.listRefs(), tenant ?? undefined);
  const items = refs.map((ref) => {
    const schema = registry.toJsonSchema(ref) as any;
    return {
      ref,
      title: typeof schema?.title === 'string' ? schema.title : null,
      description: typeof schema?.description === 'string' ? schema.description : null
    };
  });
  return { schemas: items };
});

// Internal job-forwarding / plumbing events (e.g. the Temporal maintenance-job
// forwarder's MAINTENANCE_JOB_REQUESTED) are published to the event bus but are not
// domain workflow triggers. They must not be ingested into the workflow runtime /
// event catalog, where they would otherwise accumulate as uncorrelated noise.
const INTERNAL_RUNTIME_EVENT_NAMES = new Set<string>(['MAINTENANCE_JOB_REQUESTED']);

export const submitWorkflowEventAction = withAuth(async (user, { tenant }, input: unknown) => {
  initializeWorkflowRuntimeV2();
  const parsed = SubmitWorkflowEventInput.parse(input);
  if (INTERNAL_RUNTIME_EVENT_NAMES.has(parsed.eventName)) {
    return { status: 'skipped', runId: null, startedRuns: [], eventId: null };
  }
  const payload = parsed.payload ?? {};
  const correlation = resolveWorkflowEventCorrelation({
    eventName: parsed.eventName,
    payload,
    explicitCorrelationKey: parsed.workflowCorrelationKey ?? parsed.correlationKey ?? null,
  });

  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'manage', knex);
  if (!await isConversationWorkflowContractVisible(tenant, [parsed.eventName], [parsed.payloadSchemaRef])) {
    return throwHttpError(404, 'Workflow event or payload schema not found');
  }
  if (parsed.eventId && tenant) {
    const existingEvent = await WorkflowRuntimeEventModelV2.getById(knex, parsed.eventId, tenant).catch(() => null);
    if (existingEvent) {
      if (!await isConversationWorkflowContractVisible(tenant, [existingEvent.event_name], [existingEvent.payload_schema_ref])) {
        return throwHttpError(404, 'Workflow event or payload schema not found');
      }
      return {
        status: 'duplicate',
        runId: existingEvent.matched_run_id ?? null,
        startedRuns: existingEvent.matched_run_id ? [existingEvent.matched_run_id] : [],
        eventId: existingEvent.event_id,
      };
    }
  }
  let eventId: string | null = null;
  let ingestionError: string | null = null;
  let ingestionErrorStatus = 500;
  let missingCorrelationWarning: string | null = null;
  const temporalEventSignals: Array<{ runId: string }> = [];
  const temporalHumanSignals: Array<{ runId: string; taskId: string }> = [];
  const signaledTemporalRuns = new Set<string>();
  const processedAt = new Date().toISOString();

  const catalogEntry = tenant ? await EventCatalogModel.getByEventType(knex, parsed.eventName, tenant) : null;
  const catalogSchemaRef = typeof (catalogEntry as any)?.payload_schema_ref === 'string'
    ? String((catalogEntry as any).payload_schema_ref)
    : null;
  const submissionSchemaRef = parsed.payloadSchemaRef ? String(parsed.payloadSchemaRef) : null;
  const sourcePayloadSchemaRef = submissionSchemaRef ?? catalogSchemaRef;
  if (sourcePayloadSchemaRef && !await isConversationWorkflowSchemaVisible(sourcePayloadSchemaRef, tenant ?? undefined)) {
    return throwHttpError(404, 'Workflow event or payload schema not found');
  }
  const schemaRefConflict =
    submissionSchemaRef && catalogSchemaRef && submissionSchemaRef !== catalogSchemaRef
      ? { submission: submissionSchemaRef, catalog: catalogSchemaRef }
      : null;

  if (schemaRefConflict) {
    try {
      void analytics.capture('workflow.event.schema_ref_conflict', {
        eventType: parsed.eventName,
        submissionPayloadSchemaRef: schemaRefConflict.submission,
        catalogPayloadSchemaRef: schemaRefConflict.catalog
      }, user.user_id);
    } catch {
      // best-effort telemetry
    }
  }

  await knex.transaction(async (trx) => {
    const createdEventRecord = await WorkflowRuntimeEventModelV2.create(trx, {
      ...(parsed.eventId ? { event_id: parsed.eventId } : {}),
      tenant: tenant,
      event_name: parsed.eventName,
      correlation_key: correlation.key,
      payload,
      payload_schema_ref: sourcePayloadSchemaRef,
      schema_ref_conflict: schemaRefConflict,
      processed_at: processedAt
    });

    try {
      eventId = createdEventRecord.event_id;

      if (!correlation.key) {
        missingCorrelationWarning = `Missing workflow correlation key (${correlation.detail})`;
        return;
      }

      const waits = await WorkflowRunWaitModelV2.listEventWaitCandidates(
        trx,
        parsed.eventName,
        correlation.key,
        tenant,
        ['event', 'human']
      );
      const waitsByRun = new Map<string, Awaited<ReturnType<typeof WorkflowRunModelV2.getById>>>();
      const getRun = async (candidateRunId: string) => {
        if (!waitsByRun.has(candidateRunId)) {
          waitsByRun.set(candidateRunId, await WorkflowRunModelV2.getById(trx, candidateRunId, tenant));
        }
        return waitsByRun.get(candidateRunId) ?? null;
      };

      for (const wait of waits) {
        const matchedRun = await getRun(wait.run_id);
        if (!matchedRun) {
          continue;
        }
        if (wait.wait_type === 'human') {
          const taskId = typeof (wait.payload as Record<string, unknown> | null | undefined)?.taskId === 'string'
            ? String((wait.payload as Record<string, unknown>).taskId)
            : '';
          if (taskId) {
            temporalHumanSignals.push({ runId: wait.run_id, taskId });
          }
          continue;
        }
        temporalEventSignals.push({ runId: wait.run_id });
      }
    } catch {
      ingestionError = WORKFLOW_EVENT_INGESTION_FAILED_MESSAGE;
      if (eventId) {
        await WorkflowRuntimeEventModelV2.update(trx, eventId, {
          error_message: ingestionError,
          processed_at: processedAt
        }, tenant);
      }
    }
  });

  if (ingestionError) {
    return throwHttpError(ingestionErrorStatus, 'Failed to process workflow event', { error: ingestionError });
  }

  let deliveryError: string | null = null;

  for (const signal of temporalEventSignals) {
    if (!eventId) {
      continue;
    }
    try {
      await signalWorkflowRuntimeV2Event({
        runId: signal.runId,
        eventId,
        eventName: parsed.eventName,
        correlationKey: correlation.key,
        payload,
        receivedAt: processedAt,
      });
      signaledTemporalRuns.add(signal.runId);
    } catch {
      deliveryError = WORKFLOW_EVENT_DELIVERY_FAILED_MESSAGE;
      break;
    }
  }

  if (!deliveryError) {
    for (const signal of temporalHumanSignals) {
      try {
        await signalWorkflowRuntimeV2HumanTask({
          runId: signal.runId,
          taskId: signal.taskId,
          eventName: parsed.eventName,
          payload,
        });
        signaledTemporalRuns.add(signal.runId);
      } catch {
        deliveryError = WORKFLOW_EVENT_DELIVERY_FAILED_MESSAGE;
        break;
      }
    }
  }

  const triggered = await WorkflowDefinitionModelV2.list(knex, tenant);
  const matching = triggered.filter((workflow) => {
    const trigger = workflow.trigger as WorkflowTrigger | null | undefined;
    return isWorkflowEventTrigger(trigger) && trigger.eventName === parsed.eventName && workflow.status === 'published';
  });

  const schemaRegistry = getSchemaRegistry();
  const startedRuns: string[] = [];
  for (const workflow of matching) {
    if (deliveryError) {
      break;
    }
    const versions = await WorkflowDefinitionVersionModelV2.listByWorkflow(knex, workflow.workflow_id, tenant);
    const latest = versions[0];
    if (!latest) continue;

    const latestDefinition = latest.definition_json as any;
    const workflowPayloadSchemaRef: string | null =
      (typeof latestDefinition?.payloadSchemaRef === 'string' ? latestDefinition.payloadSchemaRef : null)
      ?? (typeof workflow.payload_schema_ref === 'string' ? workflow.payload_schema_ref : null);
    if (!workflowPayloadSchemaRef) {
      continue;
    }
    if (!schemaRegistry.has(workflowPayloadSchemaRef)) {
      continue;
    }

    const trigger = (latestDefinition?.trigger ?? workflow.trigger ?? null) as WorkflowTrigger | null;
    const eventTrigger = isWorkflowEventTrigger(trigger) ? trigger : null;
    const overrideSourceSchemaRef = typeof eventTrigger?.sourcePayloadSchemaRef === 'string' ? eventTrigger.sourcePayloadSchemaRef : null;
    const effectiveSourceSchemaRef = overrideSourceSchemaRef ?? sourcePayloadSchemaRef;

    if (!effectiveSourceSchemaRef) {
      continue;
    }

    const payloadMapping = eventTrigger?.payloadMapping as any | undefined;
    const mappingProvided = payloadMapping && typeof payloadMapping === 'object' && Object.keys(payloadMapping).length > 0;
    const refsMatch = !!workflowPayloadSchemaRef && effectiveSourceSchemaRef === workflowPayloadSchemaRef;
    if (!mappingProvided && !refsMatch) {
      continue;
    }

    let workflowPayload: Record<string, unknown> = parsed.payload ?? {};
    let mappingApplied = false;
    if (mappingProvided) {
      try {
        const provider = tenant ? createTenantSecretProvider(knex, tenant) : null;
        const secretResolver = provider
          ? createSecretResolverFromProvider((name, workflowRunId) => provider.getValue(name, workflowRunId))
          : undefined;
        const resolved = await resolveInputMapping(payloadMapping, {
          expressionContext: {
            event: {
              name: parsed.eventName,
              correlationKey: correlation.key,
              payload,
              payloadSchemaRef: effectiveSourceSchemaRef
            }
          },
          secretResolver
        });
        const flat = resolved ?? {};
        workflowPayload = expandDottedKeys(flat);
        mappingApplied = true;
      } catch (error) {
        continue;
      }
    }

    if (workflowPayloadSchemaRef && schemaRegistry.has(workflowPayloadSchemaRef)) {
      const validation = schemaRegistry.get(workflowPayloadSchemaRef).safeParse(workflowPayload);
      if (!validation.success) {
        continue;
      }
    }

    try {
      const triggerFireKey = buildEventTriggerFireKey({
        tenantId: tenant,
        workflowId: workflow.workflow_id,
        eventId,
        payload,
      });
      const launched = await launchPublishedWorkflowRun(knex, {
        workflowId: workflow.workflow_id,
        workflowVersion: latest.version,
        payload: workflowPayload,
        tenantId: tenant,
        triggerType: 'event',
        ...(triggerFireKey ? { triggerFireKey } : {}),
        triggerMetadata: {
          eventType: parsed.eventName,
          sourcePayloadSchemaRef: effectiveSourceSchemaRef,
          triggerMappingApplied: mappingApplied
        },
        eventType: parsed.eventName,
        sourcePayloadSchemaRef: effectiveSourceSchemaRef,
        triggerMappingApplied: mappingApplied,
        executionKey: `event-${Date.now()}`
      });
      startedRuns.push(launched.runId);
    } catch {
      deliveryError = WORKFLOW_EVENT_DELIVERY_FAILED_MESSAGE;
      break;
    }

    try {
      void analytics.capture('workflow.trigger.mapping_applied', {
        workflowId: workflow.workflow_id,
        workflowVersion: latest.version,
        eventType: parsed.eventName,
        workflowPayloadSchemaRef: workflowPayloadSchemaRef ?? null,
        sourcePayloadSchemaRef: effectiveSourceSchemaRef,
        triggerMappingApplied: mappingApplied,
        triggerMappingProvided: mappingProvided,
        schemaRefsMatch: refsMatch,
        startedFrom: 'event_ingestion'
      }, user.user_id);
    } catch {
      // best-effort telemetry
    }

  }

  const firstSignaledRunId = Array.from(signaledTemporalRuns)[0] ?? null;
  const resolvedRunId = signaledTemporalRuns.size === 1 ? firstSignaledRunId : null;
  const matchedRunId = firstSignaledRunId ?? startedRuns[0] ?? null;
  if (matchedRunId && eventId) {
    await WorkflowRuntimeEventModelV2.update(knex, eventId, {
      matched_run_id: matchedRunId,
      processed_at: processedAt
    }, tenant);
  }
  if (deliveryError && eventId) {
    await WorkflowRuntimeEventModelV2.update(knex, eventId, {
      error_message: deliveryError,
      processed_at: processedAt
    }, tenant);
    return throwHttpError(500, 'Failed to process workflow event', { error: deliveryError });
  }
  const status = signaledTemporalRuns.size > 0 ? 'resumed' : 'no_wait';
  // An event with no correlation key can't match a running workflow's event-wait —
  // normal for the vast majority of events. Keep it as an unmatched record
  // (error_message stays null, already persisted by the create above) instead of
  // surfacing this benign warning as an "Error" in the event catalog. The warning is
  // returned on the result for callers that want it, but never stored as an error.
  return { status, runId: resolvedRunId, startedRuns, eventId, warning: missingCorrelationWarning ?? undefined };
});

export const listWorkflowEventsAction = withAuth(async (user, { tenant }, input: unknown) => {
  const parsed = ListWorkflowEventsInput.parse(input ?? {});
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);

  // Default the catalog view to the last 30 days rather than loading the full
  // unbounded history (it accumulates every published event for audit). The UI date
  // filter can pass an explicit `from` to look further back.
  const defaultFrom = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

  const rows = await WorkflowRuntimeEventModelV2.list(knex, {
    tenantId: tenant ?? null,
    eventName: parsed.eventName,
    excludedEventNames: await getHiddenConversationWorkflowEventNames(tenant),
    correlationKey: parsed.correlationKey,
    from: parsed.from ?? defaultFrom,
    to: parsed.to,
    status: parsed.status,
    limit: parsed.limit,
    cursor: parsed.cursor
  });

  const hasMore = rows.length > parsed.limit;
  const events = hasMore ? rows.slice(0, parsed.limit) : rows;
  const nextCursor = hasMore ? parsed.cursor + parsed.limit : null;

  const sanitized = events.map((event) => ({
    ...event,
    payload: redactSensitiveValues(event.payload),
    status: event.error_message
      ? 'error'
      : event.matched_run_id
        ? 'matched'
        : 'unmatched'
  }));

  return { events: sanitized, nextCursor };
});

export const listWorkflowEventsPagedAction = withAuth(async (user, { tenant }, input: unknown) => {
  const parsed = ListWorkflowEventsPagedInput.parse(input ?? {});
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);

  const query = workflowTenantTable(knex, tenant, 'workflow_runtime_events').select(
    'event_id',
    'tenant',
    'event_name',
    'correlation_key',
    'payload',
    'payload_schema_ref',
    'schema_ref_conflict',
    'created_at',
    'processed_at',
    'matched_run_id',
    'matched_wait_id',
    'matched_step_path',
    'error_message'
  );

  const excludedEventNames = await getHiddenConversationWorkflowEventNames(tenant);
  if (excludedEventNames.length) query.whereNotIn('event_name', excludedEventNames);
  if (parsed.eventName) {
    query.where('event_name', parsed.eventName);
  }
  if (parsed.correlationKey) {
    query.where('correlation_key', parsed.correlationKey);
  }
  if (parsed.from) {
    query.where('created_at', '>=', parsed.from);
  }
  if (parsed.to) {
    query.where('created_at', '<=', parsed.to);
  }
  if (parsed.status && parsed.status !== 'all') {
    if (parsed.status === 'matched') {
      query.whereNotNull('matched_run_id').whereNull('error_message');
    }
    if (parsed.status === 'unmatched') {
      query.whereNull('matched_run_id').whereNull('error_message');
    }
    if (parsed.status === 'error') {
      query.whereNotNull('error_message');
    }
  }

  const [{ count }] = await query
    .clone()
    .clearSelect()
    .clearOrder()
    .count('* as count') as unknown as Array<{ count: string | number }>;
  const totalItems = Number(count ?? 0);

  const sortBy = parsed.sortBy ?? 'created_at';
  const sortDirection = parsed.sortDirection ?? 'desc';

  if (sortBy === 'status') {
    query.orderByRaw(
      `case when error_message is not null then 2 when matched_run_id is not null then 1 else 0 end ${sortDirection}`
    );
  } else {
    query.orderBy(sortBy, sortDirection);
  }
  query.orderBy('event_id', 'desc');

  const offset = (parsed.page - 1) * parsed.pageSize;
  const rows = await query.limit(parsed.pageSize).offset(offset);

  const items = rows.map((event: any) => ({
    ...event,
    payload: redactSensitiveValues(event.payload),
    status: event.error_message
      ? 'error'
      : event.matched_run_id
        ? 'matched'
        : 'unmatched'
  }));

  return { items, totalItems };
});

export async function exportWorkflowEventsAction(input: unknown) {
  const rawInput = (input ?? {}) as Record<string, unknown>;
  const format = String(rawInput.format ?? 'csv').toLowerCase() === 'json' ? 'json' : 'csv';
  const result = await listWorkflowEventsAction({
    ...rawInput,
    limit: rawInput.limit ?? EXPORT_EVENTS_LIMIT,
    cursor: 0
  });

  if (format === 'json') {
    return {
      body: JSON.stringify(result.events, null, 2),
      contentType: 'application/json',
      filename: 'workflow-events.json'
    };
  }

  const headers = [
    'event_id',
    'event_name',
    'correlation_key',
    'payload_schema_ref',
    'schema_ref_conflict',
    'status',
    'matched_run_id',
    'matched_wait_id',
    'matched_step_path',
    'error_message',
    'created_at',
    'processed_at',
    'payload'
  ];

  const rows = result.events.map((event: any) => [
    event.event_id,
    event.event_name,
    event.correlation_key ?? '',
    event.payload_schema_ref ?? '',
    event.schema_ref_conflict ? JSON.stringify(event.schema_ref_conflict) : '',
    event.status,
    event.matched_run_id ?? '',
    event.matched_wait_id ?? '',
    event.matched_step_path ?? '',
    event.error_message ?? '',
    event.created_at,
    event.processed_at ?? '',
    event.payload ? JSON.stringify(event.payload) : ''
  ]);

  return {
    body: buildCsv(headers, rows),
    contentType: 'text/csv',
    filename: 'workflow-events.csv'
  };
}

export const listWorkflowEventSummaryAction = withAuth(async (user, { tenant }, input: unknown) => {
  const parsed = ListWorkflowEventsInput.parse(input);
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);

  const query = workflowTenantTable(knex, tenant, 'workflow_runtime_events')
    .select(
      knex.raw('count(*) as total'),
      knex.raw('count(case when matched_run_id is not null and error_message is null then 1 end) as matched'),
      knex.raw("count(case when matched_run_id is null and error_message is null then 1 end) as unmatched"),
      knex.raw('count(case when error_message is not null then 1 end) as error')
    );

  const excludedEventNames = await getHiddenConversationWorkflowEventNames(tenant);
  if (excludedEventNames.length) query.whereNotIn('event_name', excludedEventNames);
  if (parsed.eventName) {
    query.where('event_name', parsed.eventName);
  }
  if (parsed.correlationKey) {
    query.where('correlation_key', parsed.correlationKey);
  }
  if (parsed.from) {
    query.where('created_at', '>=', parsed.from);
  }
  if (parsed.to) {
    query.where('created_at', '<=', parsed.to);
  }

  const row = await query.first() as unknown as { total: string | number; matched: string | number; unmatched: string | number; error: string | number } | undefined;
  return {
    total: Number(row?.total ?? 0),
    matched: Number(row?.matched ?? 0),
    unmatched: Number(row?.unmatched ?? 0),
    error: Number(row?.error ?? 0)
  };
});

export const getWorkflowEventAction = withAuth(async (user, { tenant }, input: unknown) => {
  const parsed = EventIdInput.parse(input);
  const { knex } = await createTenantKnex();
  await requireWorkflowPermission(user, 'read', knex);

  const excludedEventNames = await getHiddenConversationWorkflowEventNames(tenant);
  const event = await WorkflowRuntimeEventModelV2.getById(knex, parsed.eventId, tenant, excludedEventNames);
  if (!event) {
    return throwHttpError(404, 'Event not found');
  }
  if (tenant && event.tenant && event.tenant !== tenant) {
    return throwHttpError(404, 'Event not found');
  }

  const eventTenant = event.tenant ?? tenant ?? null;
  const wait = event.matched_wait_id
    ? await workflowTenantTable(knex, eventTenant, 'workflow_run_waits')
      .where({ wait_id: event.matched_wait_id })
      .first()
    : null;
  const run = event.matched_run_id ? await WorkflowRunModelV2.getById(knex, event.matched_run_id, eventTenant) : null;

  return {
    event: {
      ...event,
      payload: redactSensitiveValues(event.payload),
      status: event.error_message
        ? 'error'
        : event.matched_run_id
          ? 'matched'
          : 'unmatched'
    },
    wait,
    run
  };
});
