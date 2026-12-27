import type {
  TemplateAggregateTransform,
  TemplateAst,
  TemplateComputationExpression,
  TemplateFilterTransform,
  TemplateGroupTransform,
  TemplatePredicate,
  TemplateSortTransform,
} from '@alga-psa/types';
import {
  executeTemplateStrategy,
  isAllowlistedTemplateStrategy,
  resolveTemplateStrategy,
} from './strategies';
import { validateTemplateAst } from './schema';
import { neutralizeTimePresentation } from './timePresentationLocalization';

type UnknownRecord = Record<string, unknown>;

export interface TemplateEvaluationOptions {
  bindingAliases?: Record<string, string>;
}

export interface TemplateEvaluatedGroup {
  key: string;
  items: UnknownRecord[];
  aggregates?: Record<string, number>;
}

export interface TemplateEvaluationResult {
  sourceCollection: UnknownRecord[];
  output: UnknownRecord[] | TemplateEvaluatedGroup[];
  groups: TemplateEvaluatedGroup[] | null;
  aggregates: Record<string, number>;
  totals: Record<string, number>;
  bindings: Record<string, unknown>;
}

export interface TemplateEvaluationIssue {
  code:
    | 'SCHEMA_VALIDATION_FAILED'
    | 'INVALID_SOURCE_COLLECTION'
    | 'MISSING_BINDING'
    | 'INVALID_TRANSFORM_INPUT'
    | 'UNKNOWN_STRATEGY'
    | 'STRATEGY_EXECUTION_FAILED'
    | 'INVALID_OPERAND';
  message: string;
  path?: string;
  operationId?: string;
}

export class TemplateEvaluationError extends Error {
  public readonly code: TemplateEvaluationIssue['code'];
  public readonly operationId?: string;
  public readonly issues: TemplateEvaluationIssue[];

  constructor(
    code: TemplateEvaluationIssue['code'],
    message: string,
    operationId?: string,
    issues: TemplateEvaluationIssue[] = [{ code, message, operationId }]
  ) {
    super(message);
    this.name = 'TemplateEvaluationError';
    this.code = code;
    this.operationId = operationId;
    this.issues = issues;
  }
}

const isRecord = (value: unknown): value is UnknownRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const cloneRecordArray = (value: unknown): UnknownRecord[] => {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map((item) => (isRecord(item) ? { ...item } : {}));
};

const getPathValue = (target: unknown, path: string): unknown => {
  if (!path || path.trim().length === 0) {
    return target;
  }

  return path.split('.').reduce<unknown>((current, segment) => {
    if (current === null || current === undefined) {
      return undefined;
    }

    if (Array.isArray(current) && /^\d+$/.test(segment)) {
      return current[Number(segment)];
    }

    if (typeof current === 'object') {
      return (current as Record<string, unknown>)[segment];
    }

    return undefined;
  }, target);
};

const resolveBindingPath = (path: string, bindingAliases?: Record<string, string>): string => {
  const normalized = path.trim();
  if (!normalized) {
    return normalized;
  }
  return bindingAliases?.[normalized] ?? normalized;
};

const safeNumber = (value: unknown): number => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return 0;
};

const compareValues = (left: unknown, right: unknown): number => {
  if (left === right) {
    return 0;
  }

  if (left === null || left === undefined) {
    return -1;
  }
  if (right === null || right === undefined) {
    return 1;
  }

  if (typeof left === 'number' && typeof right === 'number') {
    return left - right;
  }

  return String(left).localeCompare(String(right));
};

const resolveBindingValue = (
  ast: TemplateAst,
  bindingId: string,
  invoiceData: UnknownRecord,
  bindingAliases?: Record<string, string>
): unknown => {
  const valueBinding = ast.bindings?.values?.[bindingId];
  if (valueBinding) {
    const resolved = getPathValue(invoiceData, resolveBindingPath(valueBinding.path, bindingAliases));
    return resolved === undefined ? valueBinding.fallback : resolved;
  }

  const collectionBinding = ast.bindings?.collections?.[bindingId];
  if (collectionBinding) {
    return getPathValue(invoiceData, resolveBindingPath(collectionBinding.path, bindingAliases));
  }

  return getPathValue(invoiceData, resolveBindingPath(bindingId, bindingAliases));
};

const hasBindingReference = (ast: TemplateAst, bindingId: string): boolean =>
  Boolean(ast.bindings?.values?.[bindingId] || ast.bindings?.collections?.[bindingId]);

const evaluatePredicate = (predicate: TemplatePredicate, item: UnknownRecord): boolean => {
  if (predicate.type === 'comparison') {
    const left = getPathValue(item, predicate.path);
    const right = predicate.value;

    switch (predicate.op) {
      case 'eq':
        return left === right;
      case 'neq':
        return left !== right;
      case 'gt':
        return safeNumber(left) > safeNumber(right);
      case 'gte':
        return safeNumber(left) >= safeNumber(right);
      case 'lt':
        return safeNumber(left) < safeNumber(right);
      case 'lte':
        return safeNumber(left) <= safeNumber(right);
      case 'in':
        return Array.isArray(right) ? right.includes(left as never) : false;
      default:
        return false;
    }
  }

  if (predicate.type === 'logical') {
    return predicate.op === 'and'
      ? predicate.conditions.every((condition) => evaluatePredicate(condition, item))
      : predicate.conditions.some((condition) => evaluatePredicate(condition, item));
  }

  return !evaluatePredicate(predicate.condition, item);
};

const applyFilterTransform = (
  items: UnknownRecord[],
  operation: TemplateFilterTransform
): UnknownRecord[] => items.filter((item) => evaluatePredicate(operation.predicate, item));

const applySortTransform = (
  items: UnknownRecord[],
  operation: TemplateSortTransform
): UnknownRecord[] => {
  const indexed = items.map((item, index) => ({ item, index }));
  indexed.sort((leftEntry, rightEntry) => {
    for (const key of operation.keys) {
      const left = getPathValue(leftEntry.item, key.path);
      const right = getPathValue(rightEntry.item, key.path);
      const leftMissing = left === null || left === undefined;
      const rightMissing = right === null || right === undefined;

      if (leftMissing || rightMissing) {
        if (leftMissing && rightMissing) {
          continue;
        }
        const nullOrder = key.nulls ?? 'last';
        const missingWins = nullOrder === 'first' ? -1 : 1;
        return leftMissing ? missingWins : -missingWins;
      }

      const compared = compareValues(left, right);
      if (compared !== 0) {
        return key.direction === 'desc' ? -compared : compared;
      }
    }
    return leftEntry.index - rightEntry.index;
  });
  return indexed.map(({ item }) => item);
};

const applyGroupTransform = (
  items: UnknownRecord[],
  operation: TemplateGroupTransform
): TemplateEvaluatedGroup[] => {
  const groups = new Map<string, UnknownRecord[]>();

  for (const item of items) {
    let groupKey: string;
    if (operation.strategyId) {
      if (!isAllowlistedTemplateStrategy(operation.strategyId)) {
        throw new TemplateEvaluationError(
          'UNKNOWN_STRATEGY',
          `Unknown strategy "${operation.strategyId}" for group operation "${operation.id}".`,
          operation.id
        );
      }
      try {
        const value = executeTemplateStrategy(operation.strategyId, { item, items, keyPath: operation.key });
        groupKey = String(value ?? 'ungrouped');
      } catch (error) {
        throw new TemplateEvaluationError(
          'STRATEGY_EXECUTION_FAILED',
          `Strategy "${operation.strategyId}" failed for group operation "${operation.id}": ${
            error instanceof Error ? error.message : String(error)
          }`,
          operation.id
        );
      }
    } else {
      const value = getPathValue(item, operation.key);
      groupKey = String(value ?? 'ungrouped');
    }

    const existing = groups.get(groupKey);
    if (existing) {
      existing.push(item);
    } else {
      groups.set(groupKey, [item]);
    }
  }

  return [...groups.entries()].map(([key, groupedItems]) => ({
    key,
    items: groupedItems,
  }));
};

const computeAggregateFromItems = (
  items: UnknownRecord[],
  operation: TemplateAggregateTransform
): Record<string, number> => {
  const result: Record<string, number> = {};

  for (const aggregation of operation.aggregations) {
    if (operation.strategyId) {
      if (!isAllowlistedTemplateStrategy(operation.strategyId)) {
        throw new TemplateEvaluationError(
          'UNKNOWN_STRATEGY',
          `Unknown strategy "${operation.strategyId}" for aggregate operation "${operation.id}".`,
          operation.id
        );
      }
      try {
        const value = executeTemplateStrategy(operation.strategyId, {
          items,
          path: aggregation.path,
          aggregateOp: aggregation.op,
        });
        result[aggregation.id] = safeNumber(value);
      } catch (error) {
        throw new TemplateEvaluationError(
          'STRATEGY_EXECUTION_FAILED',
          `Strategy "${operation.strategyId}" failed for aggregate operation "${operation.id}": ${
            error instanceof Error ? error.message : String(error)
          }`,
          operation.id
        );
      }
      continue;
    }

    const values = aggregation.path
      ? items.map((item) => safeNumber(getPathValue(item, aggregation.path as string)))
      : items.map(() => 1);

    switch (aggregation.op) {
      case 'count':
        result[aggregation.id] = items.length;
        break;
      case 'sum':
        result[aggregation.id] = values.reduce((sum, value) => sum + value, 0);
        break;
      case 'avg':
        result[aggregation.id] =
          values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
        break;
      case 'min':
        result[aggregation.id] = values.length > 0 ? Math.min(...values) : 0;
        break;
      case 'max':
        result[aggregation.id] = values.length > 0 ? Math.max(...values) : 0;
        break;
      default:
        result[aggregation.id] = 0;
    }
  }

  return result;
};

const evaluateComputationExpression = (
  expression: TemplateComputationExpression,
  context: {
    invoiceData: UnknownRecord;
    item?: UnknownRecord;
    aggregates: Record<string, number>;
    operationId?: string;
  }
): number => {
  switch (expression.type) {
    case 'literal':
      return safeNumber(expression.value);
    case 'path': {
      const source = context.item ?? context.invoiceData;
      return safeNumber(getPathValue(source, expression.path));
    }
    case 'aggregate-ref':
      if (!(expression.aggregateId in context.aggregates)) {
        throw new TemplateEvaluationError(
          'INVALID_OPERAND',
          `Aggregate reference "${expression.aggregateId}" was not produced before use.`,
          context.operationId
        );
      }
      return safeNumber(context.aggregates[expression.aggregateId]);
    case 'binary': {
      const left = evaluateComputationExpression(expression.left, context);
      const right = evaluateComputationExpression(expression.right, context);
      switch (expression.op) {
        case 'add':
          return left + right;
        case 'subtract':
          return left - right;
        case 'multiply':
          return left * right;
        case 'divide':
          return right === 0 ? 0 : left / right;
        default:
          return 0;
      }
    }
    default:
      return 0;
  }
};

const flattenGroups = (groups: TemplateEvaluatedGroup[]): UnknownRecord[] =>
  groups.flatMap((group) => group.items);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;

const deepSortObjectKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map((entry) => deepSortObjectKeys(entry));
  }

  if (!isPlainObject(value)) {
    return value;
  }

  const sortedEntries = Object.entries(value)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entryValue]) => [key, deepSortObjectKeys(entryValue)] as const);

  return Object.fromEntries(sortedEntries);
};

export const evaluateTemplateAst = (
  ast: TemplateAst,
  invoiceDataInput: UnknownRecord,
  options?: TemplateEvaluationOptions
): TemplateEvaluationResult => {
  const astValidation = validateTemplateAst(ast);
  if (!astValidation.success) {
    // Old stored templates can still evaluate. The renderer independently
    // validates every declaration and image before it can emit markup.
    const validationErrors = astValidation.errors.filter(({ path }) => {
      const parts = path.split('.');
      return parts[0] !== 'styles' &&
        !parts.some((part) => /^(?:style|labelStyle|headingStyle|rowStyle|headerStyle|cellStyle)$/.test(part)) &&
        parts.at(-1) !== 'src';
    });
    if (validationErrors.length) {
      const issues: TemplateEvaluationIssue[] = validationErrors.map((error) => ({
        code: 'SCHEMA_VALIDATION_FAILED',
        message: error.message,
        path: error.path,
      }));
      const details = issues.map((i) => `${i.path ?? '<root>'}: ${i.message}`).join('; ');
      console.error('[evaluateTemplateAst] Schema validation failed:', details);
      throw new TemplateEvaluationError(
        'SCHEMA_VALIDATION_FAILED',
        `Invoice template AST schema validation failed: ${details}`,
        undefined,
        issues
      );
    }
  }

  const invoiceData = isRecord(invoiceDataInput) ? neutralizeTimePresentation(invoiceDataInput) : {};
  const bindings: Record<string, unknown> = {
    invoice: invoiceData,
  };

  for (const [bindingId, binding] of Object.entries(ast.bindings?.values ?? {})) {
    const resolved = getPathValue(invoiceData, resolveBindingPath(binding.path, options?.bindingAliases));
    bindings[bindingId] = resolved === undefined ? binding.fallback : resolved;
  }
  for (const [bindingId, binding] of Object.entries(ast.bindings?.collections ?? {})) {
    const path = resolveBindingPath(binding.path, options?.bindingAliases);
    const value = getPathValue(invoiceData, path);
    // Only the documented optional historical/snapshot collections may be absent.
    // Preserve scalar/missing custom bindings for diagnostics at their use site.
    bindings[bindingId] = value == null && ['timeEntries', 'ticketGroups', 'ticketPresentationRows', 'licenseBreakdown'].includes(path)
      ? [] : Array.isArray(value) ? cloneRecordArray(value) : value;
  }

  if (!ast.transforms) {
    return {
      sourceCollection: [],
      output: [],
      groups: null,
      aggregates: {},
      totals: {},
      bindings,
    };
  }

  const sourcePath = resolveBindingPath(
    ast.bindings?.collections?.[ast.transforms.sourceBindingId]?.path ?? ast.transforms.sourceBindingId,
    options?.bindingAliases
  );
  const optionalHistoricalSource = !ast.bindings?.values?.[ast.transforms.sourceBindingId] &&
    ['timeEntries', 'ticketGroups', 'ticketPresentationRows', 'licenseBreakdown'].includes(sourcePath);
  if (
    !hasBindingReference(ast, ast.transforms.sourceBindingId) &&
    !optionalHistoricalSource &&
    getPathValue(
      invoiceData,
      resolveBindingPath(ast.transforms.sourceBindingId, options?.bindingAliases)
    ) === undefined
  ) {
    throw new TemplateEvaluationError(
      'MISSING_BINDING',
      `Transform source binding "${ast.transforms.sourceBindingId}" is not defined in bindings and did not resolve from invoice data.`
    );
  }

  let sourceValue = resolveBindingValue(
    ast,
    ast.transforms.sourceBindingId,
    invoiceData,
    options?.bindingAliases
  );
  // Billed-time collections are optional on legacy invoices. An explicitly
  // supported collection has zero rows when no snapshot data exists, whether
  // the designer references its data path directly or through a binding ID.
  // Invalid values and unknown binding IDs still fail with a diagnostic.
  if (sourceValue == null && optionalHistoricalSource) {
    sourceValue = [];
  }
  if (!Array.isArray(sourceValue)) {
    throw new TemplateEvaluationError(
      'INVALID_SOURCE_COLLECTION',
      `Transform source binding "${ast.transforms.sourceBindingId}" must resolve to an array.`
    );
  }

  const sourceCollection = cloneRecordArray(sourceValue);
  let currentItems = sourceCollection;
  let groups: TemplateEvaluatedGroup[] | null = null;
  let aggregates: Record<string, number> = {};
  let totals: Record<string, number> = {};

  for (const operation of ast.transforms.operations) {
    if (groups && (operation.type === 'filter' || operation.type === 'sort' || operation.type === 'computed-field')) {
      throw new TemplateEvaluationError(
        'INVALID_TRANSFORM_INPUT',
        `Operation "${operation.id}" (${operation.type}) cannot run after grouped output without an ungroup step.`,
        operation.id
      );
    }

    switch (operation.type) {
      case 'filter':
        currentItems = applyFilterTransform(currentItems, operation);
        groups = null;
        break;
      case 'sort':
        currentItems = applySortTransform(currentItems, operation);
        groups = null;
        break;
      case 'computed-field': {
        currentItems = currentItems.map((item) => {
          const next = { ...item };
          for (const field of operation.fields) {
            next[field.id] = evaluateComputationExpression(field.expression, {
              invoiceData,
              item: next,
              aggregates,
              operationId: operation.id,
            });
          }
          return next;
        });
        groups = null;
        break;
      }
      case 'group':
        groups = applyGroupTransform(currentItems, operation);
        break;
      case 'aggregate': {
        const aggregateSource = groups ? flattenGroups(groups) : currentItems;
        if (!Array.isArray(aggregateSource)) {
          throw new TemplateEvaluationError(
            'INVALID_TRANSFORM_INPUT',
            `Aggregate operation "${operation.id}" requires array input.`,
            operation.id
          );
        }
        const nextAggregates = computeAggregateFromItems(aggregateSource, operation);
        aggregates = {
          ...aggregates,
          ...nextAggregates,
        };
        if (groups) {
          groups = groups.map((group) => ({
            ...group,
            aggregates: {
              ...(group.aggregates ?? {}),
              ...computeAggregateFromItems(group.items, operation),
            },
          }));
        }
        break;
      }
      case 'totals-compose': {
        totals = {};
        for (const total of operation.totals) {
          if (operation.strategyId) {
            if (!isAllowlistedTemplateStrategy(operation.strategyId)) {
              throw new TemplateEvaluationError(
                'UNKNOWN_STRATEGY',
                `Unknown strategy "${operation.strategyId}" for totals operation "${operation.id}".`,
                operation.id
              );
            }
            try {
              const strategy = resolveTemplateStrategy(operation.strategyId);
              totals[total.id] = safeNumber(
                strategy({
                  totalId: total.id,
                  totals,
                  aggregates,
                  invoice: invoiceData,
                  expression: total.value,
                })
              );
            } catch (error) {
              throw new TemplateEvaluationError(
                'STRATEGY_EXECUTION_FAILED',
                `Strategy "${operation.strategyId}" failed for totals operation "${operation.id}": ${
                  error instanceof Error ? error.message : String(error)
                }`,
                operation.id
              );
            }
          } else {
            totals[total.id] = evaluateComputationExpression(total.value, {
              invoiceData,
              aggregates,
              operationId: operation.id,
            });
          }
        }
        break;
      }
      default:
        break;
    }
  }

  const output = groups ?? currentItems;
  bindings[ast.transforms.outputBindingId] = output;
  bindings[`${ast.transforms.outputBindingId}.aggregates`] = aggregates;
  bindings[`${ast.transforms.outputBindingId}.totals`] = totals;

  const deterministicOutput = deepSortObjectKeys(output) as
    | UnknownRecord[]
    | TemplateEvaluatedGroup[];
  const deterministicBindings = deepSortObjectKeys(bindings) as Record<string, unknown>;
  const deterministicAggregates = deepSortObjectKeys(aggregates) as Record<string, number>;
  const deterministicTotals = deepSortObjectKeys(totals) as Record<string, number>;
  const deterministicGroups = groups
    ? (deepSortObjectKeys(groups) as TemplateEvaluatedGroup[])
    : null;

  return {
    sourceCollection,
    output: deterministicOutput,
    groups: deterministicGroups,
    aggregates: deterministicAggregates,
    totals: deterministicTotals,
    bindings: deterministicBindings,
  };
};

export const evaluateAstTransforms = (
  ast: TemplateAst,
  invoiceData: UnknownRecord
): TemplateEvaluationResult => evaluateTemplateAst(ast, invoiceData);
