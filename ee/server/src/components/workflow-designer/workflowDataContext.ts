import type {
  WorkflowDefinition,
  Step,
  NodeStep,
  IfBlock,
  ForEachBlock,
  TryCatchBlock,
} from '@alga-psa/workflows/runtime/client';
import type { TFunction } from 'i18next';
import { WORKFLOW_CAUGHT_ERROR_SCHEMA } from '@alga-psa/workflows/authoring';
import {
  isWorkflowAiInferAction,
  resolveWorkflowAiSchemaFromConfig,
  isWorkflowComposeTextAction,
  resolveComposeTextOutputSchemaFromConfig,
} from '@alga-psa/workflows/authoring';

import {
  englishText,
  getWorkflowCaughtErrorFields,
  getWorkflowCaughtErrorSchema,
  getWorkflowMetaDescriptions,
} from './expression-editor/workflowMetaDescriptions';
import { resolveLocalJsonSchemaRef } from './jsonSchemaRefs';

export type ActionRegistryItem = {
  id: string;
  version: number;
  ui?: {
    label?: string;
    description?: string;
    category?: string;
    icon?: string;
  };
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
};

export type JsonSchema = {
  type?: string | string[];
  title?: string;
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  enum?: Array<string | number | boolean | null>;
  items?: JsonSchema;
  additionalProperties?: boolean | JsonSchema;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  default?: unknown;
  $ref?: string;
  definitions?: Record<string, JsonSchema>;
};

export type SchemaField = {
  name: string;
  type: string;
  required: boolean;
  nullable: boolean;
  description?: string;
  defaultValue?: unknown;
  children?: SchemaField[];
  constraints?: {
    enum?: unknown[];
    minimum?: number;
    maximum?: number;
    minLength?: number;
    maxLength?: number;
    pattern?: string;
    format?: string;
    examples?: unknown[];
  };
};

type StepOutputContext = {
  stepId: string;
  stepName: string;
  saveAs: string;
  outputSchema: JsonSchema;
  fields: SchemaField[];
};

export type DataContext = {
  payload: SchemaField[];
  payloadSchema: JsonSchema | null;
  steps: StepOutputContext[];
  globals: {
    env: SchemaField[];
    secrets: SchemaField[];
    meta: SchemaField[];
    error: SchemaField[];
  };
  forEach?: {
    itemVar: string;
    indexVar: string;
    itemType?: string;
    /** The loop's items expression, used to preview with its first item. */
    itemsExpr?: string;
  };
  inCatchBlock?: boolean;
};

type BlockContext = {
  forEach?: { itemVar: string; indexVar: string; itemType?: string; itemsExpr?: string };
  inCatchBlock?: boolean;
};

type AssignedVarMeta = {
  lastStepId: string;
  lastStepName: string;
  nestedPaths: string[][];
  /** Schema of the variable itself when it holds one value (`vars.senderEmail`), when known. */
  rootSchema?: JsonSchema;
};

/**
 * Variables set by "Set variables" (and the wait steps) are listed as pseudo-steps whose id is
 * `<step id>:<variable>`; a real step result keeps its own step id. Their shape is only as known as
 * the assignment, so consumers treat them more loosely than an action's declared output.
 */
export const isAssignedVarStepId = (stepId: string | undefined): boolean => Boolean(stepId?.includes(':'));

const metaGlobalSchema: JsonSchema = {
  type: 'object',
  properties: {
    state: { type: 'string', description: 'Workflow state' },
    traceId: { type: 'string', description: 'Trace ID' },
    tags: { type: 'object', description: 'Workflow tags' }
  }
};

const errorGlobalSchema = WORKFLOW_CAUGHT_ERROR_SCHEMA as unknown as JsonSchema;

const resolveSchema = (schema: JsonSchema, root?: JsonSchema, seenRefs = new Set<string>()): JsonSchema => {
  const rootSchema = root ?? schema;

  if (schema.$ref) {
    const refKey = schema.$ref;
    if (!seenRefs.has(refKey)) {
      seenRefs.add(refKey);
      const resolved = resolveLocalJsonSchemaRef(refKey, rootSchema);
      if (resolved) return resolveSchema(resolved, rootSchema, seenRefs);
    }
  }

  if (schema.anyOf?.length) {
    const nonNullVariant = schema.anyOf.find(
      (variant) => variant.type !== 'null' && !(Array.isArray(variant.type) && variant.type.length === 1 && variant.type[0] === 'null')
    );
    if (nonNullVariant) {
      const resolved = resolveSchema(nonNullVariant, rootSchema, seenRefs);
      return {
        ...resolved,
        type: Array.isArray(resolved.type) ? resolved.type : resolved.type ? [resolved.type, 'null'] : ['null']
      };
    }
  }

  return schema;
};

const normalizeSchemaType = (schema?: JsonSchema): string | undefined => {
  if (!schema?.type) return undefined;
  if (Array.isArray(schema.type)) {
    return schema.type.find((t) => t !== 'null') ?? schema.type[0];
  }
  return schema.type;
};

const cloneSchema = (schema?: JsonSchema | null): JsonSchema => {
  if (!schema) return {};
  return JSON.parse(JSON.stringify(schema)) as JsonSchema;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isExpressionValue = (value: unknown): value is { $expr: string } =>
  isPlainObject(value) && typeof value.$expr === 'string';

const isSecretValue = (value: unknown): value is { $secret: string } =>
  isPlainObject(value) && typeof value.$secret === 'string';

const directReferencePattern = /^(?:\$index|[A-Za-z_$][\w$]*)(?:\.[A-Za-z_$][\w$]*)*$/;

const extractDirectReferencePath = (value: unknown): string | null => {
  if (!isExpressionValue(value)) return null;
  const trimmed = value.$expr.trim();
  if (!trimmed) return null;
  return directReferencePattern.test(trimmed) ? trimmed : null;
};

const normalizeAssignmentPath = (path: string): string => {
  const trimmed = path.trim();
  if (!trimmed) return trimmed;
  const scoped = trimmed.startsWith('payload.')
    || trimmed.startsWith('vars.')
    || trimmed.startsWith('meta.')
    || trimmed.startsWith('error.')
    // The runtime writes `local.*` into the surrounding loop's scope, not a workflow variable.
    || trimmed.startsWith('local.')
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

const setSchemaAtPath = (root: JsonSchema, parts: string[], schema: JsonSchema) => {
  if (parts.length === 0) return;
  root.type = 'object';
  root.properties ??= {};
  let cursor = root;
  parts.forEach((part, index) => {
    cursor.properties ??= {};
    const isLeaf = index === parts.length - 1;
    if (isLeaf) {
      cursor.properties[part] = cloneSchema(schema);
      return;
    }

    const existing = cursor.properties[part];
    if (!existing || normalizeSchemaType(existing) !== 'object') {
      cursor.properties[part] = { type: 'object', properties: {} };
    }
    cursor = cursor.properties[part] as JsonSchema;
    cursor.properties ??= {};
  });
};

const descendSchema = (schema: JsonSchema | null | undefined, parts: string[]): JsonSchema | null => {
  if (!schema) return null;

  const root = schema;
  let current: JsonSchema | null = resolveSchema(schema, root);

  for (const part of parts) {
    if (!current) return null;
    const resolved = resolveSchema(current, root);
    const type = normalizeSchemaType(resolved);
    if (type !== 'object' || !resolved.properties || !(part in resolved.properties)) {
      return null;
    }
    current = resolved.properties[part] ?? null;
  }

  return current ? resolveSchema(current, root) : null;
};

const inferSchemaFromLiteralValue = (
  value: unknown,
  resolveReferenceSchema: (referencePath: string) => JsonSchema | null
): JsonSchema => {
  const directReferencePath = extractDirectReferencePath(value);
  if (directReferencePath) {
    return cloneSchema(resolveReferenceSchema(directReferencePath));
  }

  if (isSecretValue(value)) {
    return {};
  }

  if (value === null) {
    return { type: 'null' };
  }

  if (Array.isArray(value)) {
    return {
      type: 'array',
      items:
        value.length === 0 ? {} : inferSchemaFromLiteralValue(value[0], resolveReferenceSchema)
    };
  }

  if (isPlainObject(value)) {
    return {
      type: 'object',
      properties: Object.fromEntries(
        Object.entries(value).map(([key, nestedValue]) => [
          key,
          inferSchemaFromLiteralValue(nestedValue, resolveReferenceSchema)
        ])
      )
    };
  }

  switch (typeof value) {
    case 'string':
      return { type: 'string' };
    case 'number':
      return { type: Number.isInteger(value) ? 'integer' : 'number' };
    case 'boolean':
      return { type: 'boolean' };
    default:
      return {};
  }
};

const createObjectTransformOutputSchema = (
  properties: Record<string, JsonSchema>,
  description: string,
  additionalProperties?: boolean
): JsonSchema => ({
  type: 'object',
  properties: {
    object: {
      type: 'object',
      description,
      properties,
      ...(additionalProperties === undefined ? {} : { additionalProperties })
    }
  }
});

export const extractSchemaFields = (schema: JsonSchema, root?: JsonSchema): SchemaField[] => {
  const resolved = schema ? resolveSchema(schema, root) : schema;
  if (!resolved?.properties) return [];

  const requiredFields = resolved.required ?? [];
  return Object.entries(resolved.properties).map(([name, propSchema]) => {
    const resolvedProp = resolveSchema(propSchema, root);
    const type = normalizeSchemaType(resolvedProp) ?? 'unknown';
    const isNullable = Array.isArray(resolvedProp.type) && resolvedProp.type.includes('null');
    const isFieldRequired = requiredFields.includes(name);

    let children: SchemaField[] | undefined;
    if (type === 'object' && resolvedProp.properties) {
      children = extractSchemaFields(resolvedProp, root);
    } else if (type === 'array' && resolvedProp.items) {
      const itemSchema = resolveSchema(resolvedProp.items, root);
      if (itemSchema.properties) {
        children = extractSchemaFields(itemSchema, root);
      }
    }

    const prop = resolvedProp as JsonSchema & {
      minimum?: number;
      maximum?: number;
      minLength?: number;
      maxLength?: number;
      pattern?: string;
      format?: string;
      examples?: unknown[];
    };
    const constraints: SchemaField['constraints'] = {};
    if (prop.enum) constraints.enum = prop.enum;
    if (typeof prop.minimum === 'number') constraints.minimum = prop.minimum;
    if (typeof prop.maximum === 'number') constraints.maximum = prop.maximum;
    if (typeof prop.minLength === 'number') constraints.minLength = prop.minLength;
    if (typeof prop.maxLength === 'number') constraints.maxLength = prop.maxLength;
    if (typeof prop.pattern === 'string') constraints.pattern = prop.pattern;
    if (typeof prop.format === 'string') constraints.format = prop.format;
    if (Array.isArray(prop.examples)) constraints.examples = prop.examples;
    const hasConstraints = Object.keys(constraints).length > 0;

    return {
      name,
      type,
      description: resolvedProp.description,
      required: isFieldRequired,
      nullable: isNullable,
      defaultValue: resolvedProp.default,
      children,
      constraints: hasConstraints ? constraints : undefined,
    };
  });
};

export const buildDataContext = (
  definition: WorkflowDefinition,
  currentStepId: string,
  actionRegistry: ActionRegistryItem[],
  payloadSchema: JsonSchema | null,
  t: TFunction = englishText
): DataContext => {
  const metaDescriptions = getWorkflowMetaDescriptions(t);
  const caughtErrorSchema = getWorkflowCaughtErrorSchema(t) as unknown as JsonSchema;
  const transformedObjectDescription = t('designer.dataContext.transformedObject', { defaultValue: 'Transformed object output' });
  const workingPayloadSchema = payloadSchema ? cloneSchema(payloadSchema) : null;

  const context: DataContext = {
    payload: workingPayloadSchema ? extractSchemaFields(workingPayloadSchema, workingPayloadSchema) : [],
    payloadSchema: workingPayloadSchema,
    steps: [],
    globals: {
      env: [{ name: 'env', type: 'object', required: false, nullable: false, description: t('designer.dataContext.environmentVariables', { defaultValue: 'Environment variables' }) }],
      secrets: [{ name: 'secrets', type: 'object', required: false, nullable: false, description: t('designer.dataContext.workflowSecrets', { defaultValue: 'Workflow secrets' }) }],
      meta: [
        { name: 'state', type: 'string', required: false, nullable: true, description: metaDescriptions.state },
        { name: 'traceId', type: 'string', required: false, nullable: true, description: metaDescriptions.traceId },
        { name: 'tags', type: 'object', required: false, nullable: true, description: metaDescriptions.tags }
      ],
      error: getWorkflowCaughtErrorFields(t).map((field) => ({
        name: field.name,
        type: field.type,
        required: field.alwaysPresent,
        nullable: !field.alwaysPresent,
        description: field.description,
      }))
    }
  };

  const assignedVars = new Map<string, AssignedVarMeta>();

  const recordScopedAssignmentSchema = (assignmentPath: string, outputSchema: JsonSchema) => {
    const parsed = assignmentPathParts(assignmentPath);
    if (!parsed || parsed.parts.length === 0) return;

    if (parsed.scope === 'payload') {
      context.payloadSchema ??= { type: 'object', properties: {} };
      setSchemaAtPath(context.payloadSchema, parsed.parts, outputSchema);
      context.payload = extractSchemaFields(context.payloadSchema, context.payloadSchema);
    }
  };

  const recordAssignedVarPath = (
    assignmentPath: string,
    step: Step,
    assignedValue: unknown,
    blockCtx: BlockContext
  ) => {
    // The runtime reads an unscoped key as a workflow variable (`senderEmail` → `vars.senderEmail`),
    // so the pickers have to list it the same way; payload/meta/error/pointer targets aren't variables.
    const parsed = assignmentPathParts(assignmentPath);
    if (parsed?.scope !== 'vars' || parsed.parts.length === 0) return;

    const [rootName, ...nested] = parsed.parts;
    if (!rootName) return;

    const nodeStep = step as NodeStep;
    const stepName = nodeStep.name || t(`designer.palette.nodes.${step.type}.label`, {
      defaultValue: step.type === 'transform.assign' ? 'Set variables' : step.type,
    });

    const existing = assignedVars.get(rootName) ?? {
      lastStepId: step.id,
      lastStepName: stepName,
      nestedPaths: []
    };

    existing.lastStepId = step.id;
    existing.lastStepName = stepName;
    if (nested.length > 0) {
      existing.nestedPaths.push(nested);
    } else {
      // The variable holds one value, so it has no fields of its own; its type is the assigned
      // reference's, which is what makes `vars.senderEmail` pickable at all.
      const referencePath = extractDirectReferencePath(assignedValue);
      existing.rootSchema = referencePath
        ? cloneSchema(resolveReferenceSchema(referencePath, blockCtx))
        : {};
    }

    assignedVars.set(rootName, existing);
  };

  const buildAssignedVarSchema = ({ nestedPaths, rootSchema }: AssignedVarMeta): JsonSchema => {
    if (!nestedPaths.length) {
      return cloneSchema(rootSchema);
    }

    const root: JsonSchema = { type: 'object', properties: {} };

    const ensureObjectProperty = (schema: JsonSchema, key: string): JsonSchema => {
      schema.properties ??= {};
      const existing = schema.properties[key] as JsonSchema | undefined;
      if (existing && typeof existing === 'object') {
        if (normalizeSchemaType(existing) !== 'object') {
          schema.properties[key] = { type: 'object', properties: {} };
        } else {
          (schema.properties[key] as JsonSchema).properties ??= {};
        }
      } else {
        schema.properties[key] = { type: 'object', properties: {} };
      }
      return schema.properties[key] as JsonSchema;
    };

    const ensureLeafProperty = (schema: JsonSchema, key: string) => {
      schema.properties ??= {};
      if (!(key in schema.properties)) {
        schema.properties[key] = {};
      }
    };

    for (const pathParts of nestedPaths) {
      let cursor = root;
      pathParts.forEach((segment, idx) => {
        const isLeaf = idx === pathParts.length - 1;
        if (isLeaf) {
          ensureLeafProperty(cursor, segment);
        } else {
          cursor = ensureObjectProperty(cursor, segment);
        }
      });
    }

    return root;
  };

  const resolveReferenceSchema = (referencePath: string, blockCtx: BlockContext): JsonSchema | null => {
    const parts = referencePath.split('.').filter(Boolean);
    if (parts.length === 0) return null;

    if (parts[0] === 'payload') {
      return descendSchema(context.payloadSchema, parts.slice(1));
    }

    if (parts[0] === 'vars' && parts.length >= 2) {
      const stepOutput = context.steps.find((candidate) => candidate.saveAs === parts[1]);
      return descendSchema(stepOutput?.outputSchema ?? null, parts.slice(2));
    }

    if (parts[0] === 'meta') {
      return descendSchema(metaGlobalSchema, parts.slice(1));
    }

    if (parts[0] === 'error' && blockCtx.inCatchBlock) {
      return descendSchema(errorGlobalSchema, parts.slice(1));
    }

    if (blockCtx.forEach?.itemVar && parts[0] === blockCtx.forEach.itemVar) {
      const itemSchema =
        blockCtx.forEach.itemType && blockCtx.forEach.itemType !== 'any'
          ? ({ type: blockCtx.forEach.itemType } as JsonSchema)
          : {};
      return descendSchema(itemSchema, parts.slice(1));
    }

    if (blockCtx.forEach?.indexVar && parts[0] === blockCtx.forEach.indexVar) {
      return parts.length === 1 ? { type: 'number' } : null;
    }

    return null;
  };

  const inferTransformObjectOutputSchema = (
    step: NodeStep,
    actionId: string,
    fallbackOutputSchema: JsonSchema,
    blockCtx: BlockContext
  ): JsonSchema => {
    if (isWorkflowComposeTextAction(actionId)) {
      return (resolveComposeTextOutputSchemaFromConfig(step.config) as JsonSchema | null) ?? fallbackOutputSchema;
    }

    const config = (step.config ?? {}) as { inputMapping?: Record<string, unknown> };
    const inputMapping = config.inputMapping ?? {};
    const resolveForValue = (value: unknown) => {
      const directReferencePath = extractDirectReferencePath(value);
      return directReferencePath ? resolveReferenceSchema(directReferencePath, blockCtx) : null;
    };

    if (actionId === 'transform.build_object') {
      const fields = Array.isArray(inputMapping.fields) ? inputMapping.fields : [];
      const properties: Record<string, JsonSchema> = {};

      fields.forEach((field) => {
        if (!isPlainObject(field) || typeof field.key !== 'string') return;
        const key = field.key.trim();
        if (!key) return;
        properties[key] = inferSchemaFromLiteralValue(field.value, resolveReferenceSchemaForValue =>
          resolveReferenceSchema(resolveReferenceSchemaForValue, blockCtx)
        );
      });

      return Object.keys(properties).length > 0
        ? createObjectTransformOutputSchema(properties, transformedObjectDescription, false)
        : fallbackOutputSchema;
    }

    if (actionId === 'transform.pick_fields') {
      const selectedFields = Array.isArray(inputMapping.fields)
        ? inputMapping.fields.filter((field): field is string => typeof field === 'string' && field.trim().length > 0)
        : [];
      if (selectedFields.length === 0) {
        return fallbackOutputSchema;
      }

      const sourceSchema = resolveForValue(inputMapping.source);
      const sourceObjectSchema =
        normalizeSchemaType(sourceSchema ?? undefined) === 'object' ? sourceSchema : null;
      const properties = Object.fromEntries(
        selectedFields.map((fieldName) => [
          fieldName,
          cloneSchema(sourceObjectSchema?.properties?.[fieldName])
        ])
      );

      return createObjectTransformOutputSchema(properties, transformedObjectDescription, !sourceObjectSchema);
    }

    if (actionId === 'transform.rename_fields') {
      const sourceSchema = resolveForValue(inputMapping.source);
      const sourceObjectSchema =
        normalizeSchemaType(sourceSchema ?? undefined) === 'object' ? sourceSchema : null;
      const properties = sourceObjectSchema?.properties
        ? Object.fromEntries(
            Object.entries(sourceObjectSchema.properties).map(([key, schema]) => [key, cloneSchema(schema)])
          )
        : {};

      const renames = Array.isArray(inputMapping.renames) ? inputMapping.renames : [];
      renames.forEach((renameEntry) => {
        if (!isPlainObject(renameEntry)) return;
        if (typeof renameEntry.from !== 'string' || typeof renameEntry.to !== 'string') return;
        const from = renameEntry.from.trim();
        const to = renameEntry.to.trim();
        if (!from || !to) return;

        const nextSchema = cloneSchema(properties[from]);
        properties[to] = nextSchema;
        if (to !== from) {
          delete properties[from];
        }
      });

      return Object.keys(properties).length > 0
        ? createObjectTransformOutputSchema(properties, transformedObjectDescription, !sourceObjectSchema)
        : fallbackOutputSchema;
    }

    return fallbackOutputSchema;
  };

  // Reachability: which earlier results a step can read. This walk is the one place it's decided;
  // the reference model, Insert field, the value-source chooser, condition fields and suggestions
  // all read the context it builds.
  type ReachableSnapshot = {
    stepCount: number;
    assigned: Map<string, AssignedVarMeta>;
  };
  const cloneAssigned = () =>
    new Map(Array.from(assignedVars.entries()).map(([key, value]) => [key, { ...value, nestedPaths: [...value.nestedPaths] }]));
  const snapshotReachable = (): ReachableSnapshot => ({ stepCount: context.steps.length, assigned: cloneAssigned() });
  const takeResultsSince = (snapshot: ReachableSnapshot) => ({
    steps: context.steps.slice(snapshot.stepCount),
    assigned: cloneAssigned(),
  });
  const restoreReachable = (snapshot: ReachableSnapshot) => {
    context.steps.splice(snapshot.stepCount);
    assignedVars.clear();
    for (const [key, value] of snapshot.assigned) assignedVars.set(key, value);
  };
  const mergeResults = (snapshot: ReachableSnapshot, branch: ReturnType<typeof takeResultsSince>) => {
    const laterSteps = context.steps.splice(snapshot.stepCount);
    context.steps.push(...branch.steps, ...laterSteps);
    for (const [key, value] of branch.assigned) {
      const existing = assignedVars.get(key);
      if (!existing) {
        assignedVars.set(key, value);
      } else {
        const known = new Set(existing.nestedPaths.map((path) => path.join('.')));
        existing.nestedPaths.push(...value.nestedPaths.filter((path) => !known.has(path.join('.'))));
      }
    }
  };

  const walkSteps = (steps: Step[], stopAtId: string, blockCtx: BlockContext): BlockContext | null => {
    for (const step of steps) {
      if (step.id === stopAtId) {
        return blockCtx;
      }

      if (!step.type.startsWith('control.')) {
        const nodeStep = step as NodeStep;
        const config = nodeStep.config as { actionId?: string; version?: number; saveAs?: string } | undefined;

        if (config?.saveAs) {
          const saveAsPath = assignmentPathParts(config.saveAs);
          const varsSaveAs = saveAsPath?.scope === 'vars' && saveAsPath.parts.length === 1
            ? saveAsPath.parts[0]
            : null;

          if (step.type === 'action.call' && config?.actionId) {
            const action = actionRegistry.find(a =>
              a.id === config.actionId &&
              (config.version === undefined || a.version === config.version)
            );
            if (action?.outputSchema) {
              const outputSchema =
                config.actionId.startsWith('transform.')
                  ? inferTransformObjectOutputSchema(nodeStep, config.actionId, action.outputSchema, blockCtx)
                  : isWorkflowAiInferAction(config.actionId)
                    ? ((resolveWorkflowAiSchemaFromConfig(config).schema ?? {}) as JsonSchema)
                    : action.outputSchema;
              recordScopedAssignmentSchema(config.saveAs, outputSchema);
              if (varsSaveAs) {
                context.steps.push({
                  stepId: step.id,
                  stepName: nodeStep.name || action.ui?.label || config.actionId,
                  saveAs: varsSaveAs,
                  outputSchema,
                  fields: extractSchemaFields(outputSchema, outputSchema)
                });
              }
            }
          } else {
            const action = actionRegistry.find(a => a.id === step.type);
            const outputSchema = action?.outputSchema ?? {};
            recordScopedAssignmentSchema(config.saveAs, outputSchema);
            if (varsSaveAs) {
              context.steps.push({
                stepId: step.id,
                stepName: nodeStep.name || action?.ui?.label || step.type,
                saveAs: varsSaveAs,
                outputSchema,
                fields: extractSchemaFields(outputSchema, outputSchema)
              });
            }
          }
        }
      }

      if (step.type === 'transform.assign' || step.type === 'event.wait' || step.type === 'time.wait') {
        const config = (step as NodeStep).config as { assign?: Record<string, { $expr: string }> } | undefined;
        if (config?.assign) {
          for (const [path, assignedValue] of Object.entries(config.assign)) {
            recordAssignedVarPath(path, step, assignedValue, blockCtx);
          }
        }
      }

      if (step.type === 'control.if') {
        const ifBlock = step as IfBlock;
        const beforeBranches = snapshotReachable();
        const found = walkSteps(ifBlock.then, stopAtId, blockCtx);
        if (found) return found;
        // Then and Else never both run: a step in Else can't read what Then saved.
        const thenResults = takeResultsSince(beforeBranches);
        restoreReachable(beforeBranches);
        if (ifBlock.else) {
          const foundElse = walkSteps(ifBlock.else, stopAtId, blockCtx);
          if (foundElse) return foundElse;
        }
        // After the If, either branch's results may exist.
        mergeResults(beforeBranches, thenResults);
      } else if (step.type === 'control.forEach') {
        const forEachBlock = step as ForEachBlock;
        const forEachCtx: BlockContext = {
          ...blockCtx,
          forEach: {
            itemVar: forEachBlock.itemVar,
            // The runtime exposes the loop position as the bare local `index` (also `local.index`).
            indexVar: 'index',
            itemType: 'any',
            itemsExpr: forEachBlock.items?.$expr,
          }
        };
        const stepCountBeforeBody = context.steps.length;
        const found = walkSteps(forEachBlock.body, stopAtId, forEachCtx);
        if (found) return found;
        // Results saved inside the loop body only hold the last item's result once the loop ends,
        // so steps after the loop aren't offered them.
        context.steps.splice(stepCountBeforeBody);
      } else if (step.type === 'control.tryCatch') {
        const tryCatchBlock = step as TryCatchBlock;
        const foundTry = walkSteps(tryCatchBlock.try, stopAtId, blockCtx);
        if (foundTry) return foundTry;
        const catchCtx: BlockContext = { ...blockCtx, inCatchBlock: true };
        // Inside the Catch, the runtime binds the caught error to `error` and, when named, to
        // vars.<captureErrorAs>; list the named one first so it's the obvious choice there.
        const captureAs = tryCatchBlock.captureErrorAs?.trim();
        const captureEntry = captureAs
          ? {
              stepId: `${tryCatchBlock.id}:caught-error`,
              stepName: t('designer.dataContext.caughtErrorStep', { defaultValue: 'Error caught by this try/catch' }),
              saveAs: captureAs,
              outputSchema: caughtErrorSchema,
              fields: extractSchemaFields(caughtErrorSchema, caughtErrorSchema),
            }
          : null;
        if (captureEntry) context.steps.unshift(captureEntry);
        const foundCatch = walkSteps(tryCatchBlock.catch, stopAtId, catchCtx);
        if (foundCatch) return foundCatch;
        // After the Catch the named error is only set when the Try failed, so it isn't offered there.
        if (captureEntry) {
          context.steps.splice(context.steps.indexOf(captureEntry), 1);
        }
      }
    }
    return null;
  };

  const foundBlockCtx = walkSteps(definition.steps, currentStepId, {});

  if (foundBlockCtx) {
    if (foundBlockCtx.forEach) {
      context.forEach = foundBlockCtx.forEach;
    }
    if (foundBlockCtx.inCatchBlock) {
      context.inCatchBlock = true;
    }
  }

  const existingSaveAs = new Set(context.steps.map((entry) => entry.saveAs));
  for (const [saveAs, meta] of assignedVars.entries()) {
    if (existingSaveAs.has(saveAs)) continue;
    const outputSchema = buildAssignedVarSchema(meta);
    context.steps.push({
      stepId: `${meta.lastStepId}:${saveAs}`,
      stepName: meta.lastStepName,
      saveAs,
      outputSchema,
      fields: extractSchemaFields(outputSchema, outputSchema)
    });
  }

  return context;
};
