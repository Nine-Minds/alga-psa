/**
 * Monaco Hover Provider for JSONata Workflow Expressions
 *
 * Provides hover information for:
 * - Context roots (payload, vars, meta, error)
 * - Field paths with type information from schema
 * - Built-in functions with documentation
 * - Operators with descriptions
 */

import type { TFunction } from 'i18next';
import type * as monaco from 'monaco-editor';
import { describeFunction, findFunction, findRuntimeFunction, type FunctionDefinition } from './functionDefinitions';
import { LANGUAGE_ID } from './jsonataLanguage';
import { getExpressionEditorTranslator, getWorkflowCaughtErrorFields } from './workflowMetaDescriptions';
import type { ExpressionContext, JsonSchema } from './completionProvider';

/**
 * Extract the word/path at a given position
 */
function getWordAtPosition(
  model: monaco.editor.ITextModel,
  position: monaco.Position
): { word: string; startColumn: number; endColumn: number } | null {
  const line = model.getLineContent(position.lineNumber);
  const column = position.column - 1; // 0-based

  // Find word boundaries including dots for paths
  let start = column;
  let end = column;

  // Expand left
  while (start > 0 && /[a-zA-Z0-9_.$]/.test(line[start - 1])) {
    start--;
  }

  // Expand right
  while (end < line.length && /[a-zA-Z0-9_]/.test(line[end])) {
    end++;
  }

  if (start === end) return null;

  return {
    word: line.slice(start, end),
    startColumn: start + 1,
    endColumn: end + 1,
  };
}

/**
 * Resolve a JSON Schema, handling $ref and anyOf
 */
function resolveSchema(schema: JsonSchema | undefined, rootSchema?: JsonSchema): JsonSchema | undefined {
  if (!schema) return undefined;

  // Handle $ref
  if (schema.$ref && rootSchema?.definitions) {
    const refKey = schema.$ref.replace('#/definitions/', '');
    const resolved = rootSchema.definitions[refKey];
    if (resolved) return resolveSchema(resolved, rootSchema);
  }

  // Handle anyOf (used for nullable types)
  if (schema.anyOf?.length) {
    const nonNullVariant = schema.anyOf.find(
      (variant) => variant.type !== 'null' && !(Array.isArray(variant.type) && variant.type.length === 1 && variant.type[0] === 'null')
    );
    if (nonNullVariant) {
      return resolveSchema(nonNullVariant, rootSchema);
    }
  }

  return schema;
}

/**
 * Get schema at a specific path
 */
function getSchemaAtPath(schema: JsonSchema | undefined, path: string[], rootSchema?: JsonSchema): JsonSchema | undefined {
  if (!schema || path.length === 0) return resolveSchema(schema, rootSchema);

  const resolved = resolveSchema(schema, rootSchema);
  if (!resolved) return undefined;

  const [head, ...rest] = path;

  if (resolved.properties?.[head]) {
    return getSchemaAtPath(resolved.properties[head], rest, rootSchema || schema);
  }

  if (resolved.items && !isNaN(Number(head))) {
    return getSchemaAtPath(resolved.items, rest, rootSchema || schema);
  }

  if (resolved.additionalProperties && typeof resolved.additionalProperties === 'object') {
    return getSchemaAtPath(resolved.additionalProperties, rest, rootSchema || schema);
  }

  return undefined;
}

/**
 * Get type string for display
 */
function getTypeString(schema: JsonSchema | undefined): string {
  if (!schema) return 'unknown';
  if (Array.isArray(schema.type)) {
    return schema.type.filter(t => t !== 'null').join(' | ') || 'unknown';
  }
  if (schema.type) return schema.type;
  if (schema.anyOf) return schema.anyOf.map(s => getTypeString(s)).filter(t => t !== 'null').join(' | ');
  if (schema.oneOf) return schema.oneOf.map(s => getTypeString(s)).join(' | ');
  if (schema.enum) return schema.enum.map(v => JSON.stringify(v)).join(' | ');
  return 'unknown';
}

/**
 * Format schema as markdown for hover display
 */
function formatSchemaHover(path: string, schema: JsonSchema | undefined): string {
  const t = getExpressionEditorTranslator();
  if (!schema) {
    return `**${path}**: \`unknown\``;
  }

  const resolved = resolveSchema(schema, schema);
  const typeStr = getTypeString(resolved);
  const isNullable = Array.isArray(resolved?.type) && resolved.type.includes('null');

  let content = `**${path}**: \`${typeStr}\``;

  if (isNullable) {
    content += ` *${t('expressionEditor.hover.nullable', { defaultValue: '(nullable)' })}*`;
  }

  if (resolved?.description) {
    content += `\n\n${resolved.description}`;
  }

  // Show object properties
  if (resolved?.properties) {
    const props = Object.keys(resolved.properties).slice(0, 5);
    if (props.length > 0) {
      content += `\n\n**${t('expressionEditor.hover.properties', { defaultValue: 'Properties:' })}** ${props.join(', ')}`;
      if (Object.keys(resolved.properties).length > 5) {
        content += `, ...`;
      }
    }
  }

  // Show array item type
  if (resolved?.items) {
    const itemType = getTypeString(resolved.items);
    content += `\n\n**${t('expressionEditor.hover.items', { defaultValue: 'Items:' })}** \`${itemType}\``;
  }

  // Show enum values
  if (resolved?.enum && resolved.enum.length <= 5) {
    content += `\n\n**${t('expressionEditor.hover.values', { defaultValue: 'Values:' })}** ${resolved.enum.map(v => `\`${JSON.stringify(v)}\``).join(', ')}`;
  }

  return content;
}

/**
 * Documentation of one function, headed by the name the author typed (with or without the $ prefix)
 */
function formatFunctionHover(definition: FunctionDefinition, word: string): string {
  const t = getExpressionEditorTranslator();
  const fn = describeFunction(definition, t);
  const examples = fn.examples?.map(e => `  ${e}`).join('\n') || '';
  const optional = ` *${t('expressionEditor.hover.optional', { defaultValue: '(optional)' })}*`;

  return [
    `**${word}**`,
    '',
    '```',
    word.startsWith('$') ? fn.signature : fn.signature.replace(/^\$/, ''),
    '```',
    '',
    fn.description,
    '',
    fn.parameters.length > 0 ? `**${t('expressionEditor.hover.parameters', { defaultValue: 'Parameters:' })}**` : '',
    ...fn.parameters.map(p => `- \`${p.name}\`: ${p.type}${p.optional ? optional : ''} - ${p.description}`),
    '',
    `**${t('expressionEditor.hover.returns', { defaultValue: 'Returns:' })}** \`${fn.returnType}\``,
    examples ? `\n**${t('expressionEditor.hover.examples', { defaultValue: 'Examples:' })}**\n\`\`\`\n${examples}\n\`\`\`` : '',
  ].filter(Boolean).join('\n');
}

/**
 * Get hover content for context roots
 */
function getContextRootHover(root: string, ctx: ExpressionContext): string | null {
  const t = getExpressionEditorTranslator();
  const properties = `**${t('expressionEditor.hover.properties', { defaultValue: 'Properties:' })}**`;
  const describe = (type: string, ...paragraphs: string[]) => [`**${root}**: \`${type}\``, ...paragraphs].join('\n\n');

  switch (root) {
    case 'payload':
      if (ctx.allowPayloadRoot === false) {
        return [
          t('expressionEditor.hover.payload.unavailable', { defaultValue: '**payload** is not available in this context.' }),
          t('expressionEditor.hover.payload.useEvent', { defaultValue: 'Use `event.payload` instead.' }),
        ].join('\n\n');
      }
      return describe(
        'object',
        t('expressionEditor.hover.payload.summary', { defaultValue: 'Workflow input data (trigger payload).' }),
        t('expressionEditor.hover.payload.usage', { defaultValue: 'Access fields with dot notation: `payload.fieldName`' })
      );
    case 'event':
      return describe(
        'object',
        t('expressionEditor.hover.event.summary', { defaultValue: 'Incoming trigger event.' }),
        t('expressionEditor.hover.event.usage', { defaultValue: 'Source payload is at `event.payload`.' })
      );
    case 'vars':
      return describe(
        'object',
        t('expressionEditor.hover.vars.summary', { defaultValue: 'Workflow variables set by previous steps.' }),
        t('expressionEditor.hover.vars.usage', {
          defaultValue: 'Each step with `saveAs` creates a variable accessible here.',
        })
      );
    case 'meta': {
      const fields = [
        `- \`state\`: ${t('expressionEditor.hover.meta.state', { defaultValue: 'Current workflow state' })}`,
        `- \`traceId\`: ${t('expressionEditor.hover.meta.traceId', { defaultValue: 'Trace identifier' })}`,
        `- \`tags\`: ${t('expressionEditor.metaFields.tags', { defaultValue: 'Workflow tags' })}`,
      ];
      return describe(
        'object',
        t('expressionEditor.hover.meta.summary', { defaultValue: 'Workflow metadata.' }),
        [properties, ...fields].join('\n')
      );
    }
    case 'error': {
      if (!ctx.inCatchBlock) {
        const onlyInCatch = t('expressionEditor.hover.error.onlyInCatch', { defaultValue: '(only available in catch blocks)' });
        return [
          `**error**: \`object\` *${onlyInCatch}*`,
          t('expressionEditor.hover.error.object', { defaultValue: 'The caught error object.' }),
        ].join('\n\n');
      }
      const fields = getWorkflowCaughtErrorFields(t).map((field) => `- \`${field.name}\`: ${field.description}`);
      return describe(
        'object',
        t('expressionEditor.hover.error.summary', { defaultValue: 'The error caught by this try/catch.' }),
        [properties, ...fields].join('\n')
      );
    }
    default:
      // Check for forEach item variable
      if (ctx.forEachItemVar && root === ctx.forEachItemVar) {
        return describe(
          ctx.forEachItemSchema ? getTypeString(ctx.forEachItemSchema) : 'unknown',
          t('expressionEditor.hover.forEach.item', { defaultValue: 'Current item in forEach loop.' })
        );
      }
      if (ctx.forEachIndexVar && root === ctx.forEachIndexVar) {
        return describe(
          'number',
          t('expressionEditor.hover.forEach.index', { defaultValue: 'Current index in forEach loop (0-based).' })
        );
      }
      return null;
  }
}

/** What the operators and literals mean, by the word the author typed */
function getOperatorDocs(t: TFunction): Record<string, string[]> {
  return {
    and: [
      t('expressionEditor.hover.operators.and.summary', { defaultValue: 'Logical AND operator.' }),
      t('expressionEditor.hover.operators.and.usage', {
        defaultValue: '`a and b` returns `true` if both `a` and `b` are truthy.',
      }),
    ],
    or: [
      t('expressionEditor.hover.operators.or.summary', { defaultValue: 'Logical OR operator.' }),
      t('expressionEditor.hover.operators.or.usage', {
        defaultValue: '`a or b` returns `true` if either `a` or `b` is truthy.',
      }),
    ],
    not: [
      t('expressionEditor.hover.operators.not.summary', { defaultValue: 'Logical NOT operator.' }),
      t('expressionEditor.hover.operators.not.usage', { defaultValue: '`not a` returns `true` if `a` is falsy.' }),
    ],
    in: [
      t('expressionEditor.hover.operators.in.summary', { defaultValue: 'Membership operator.' }),
      t('expressionEditor.hover.operators.in.usage', {
        defaultValue: '`a in b` returns `true` if `a` is contained in array `b`.',
      }),
    ],
    true: [t('expressionEditor.hover.literals.true', { defaultValue: 'Boolean literal representing truth.' })],
    false: [t('expressionEditor.hover.literals.false', { defaultValue: 'Boolean literal representing falsehood.' })],
    null: [t('expressionEditor.hover.literals.null', { defaultValue: 'Null literal representing absence of a value.' })],
  };
}

/**
 * Create the hover provider
 */
export function createHoverProvider(
  monacoInstance: typeof monaco,
  getContext: () => ExpressionContext
): monaco.languages.HoverProvider {
  return {
    provideHover: (
      model: monaco.editor.ITextModel,
      position: monaco.Position,
      _token: monaco.CancellationToken
    ): monaco.languages.ProviderResult<monaco.languages.Hover> => {
      const wordInfo = getWordAtPosition(model, position);
      if (!wordInfo) return null;

      const { word, startColumn, endColumn } = wordInfo;
      const ctx = getContext();

      const range: monaco.IRange = {
        startLineNumber: position.lineNumber,
        startColumn,
        endLineNumber: position.lineNumber,
        endColumn,
      };

      // Check if it's a function call
      if (word.startsWith('$')) {
        const fn = findFunction(word);
        if (fn) {
          return {
            range,
            contents: [{ value: formatFunctionHover(fn, word) }],
          };
        }
      }

      // Runtime functions written without the $ prefix (truncate(...), coalesce(...)).
      const helperDoc = /^[A-Za-z_][A-Za-z0-9_]*$/.test(word) ? findRuntimeFunction(`$${word}`) : undefined;
      if (helperDoc) {
        return {
          range,
          contents: [{ value: formatFunctionHover(helperDoc, word) }],
        };
      }

      // Check for context root
      const parts = word.split('.');
      const root = parts[0];

      // Check if it's just the root
      if (parts.length === 1) {
        const rootHover = getContextRootHover(root, ctx);
        if (rootHover) {
          return {
            range,
            contents: [{ value: rootHover }],
          };
        }
      }

      // Check for path into schema
      let schema: JsonSchema | undefined;
      if (root === 'payload') schema = ctx.payloadSchema;
      else if (root === 'event') schema = ctx.eventSchema;
      else if (root === 'vars') schema = ctx.varsSchema;
      else if (root === 'meta') schema = ctx.metaSchema;
      else if (root === 'error') schema = ctx.errorSchema;
      else if (ctx.forEachItemVar && root === ctx.forEachItemVar) schema = ctx.forEachItemSchema;

      if (schema) {
        const restPath = parts.slice(1);
        const targetSchema = getSchemaAtPath(schema, restPath, schema);
        const hoverContent = formatSchemaHover(word, targetSchema);
        return {
          range,
          contents: [{ value: hoverContent }],
        };
      }

      // Operator descriptions
      const operatorDocs = getOperatorDocs(getExpressionEditorTranslator());
      if (Object.hasOwn(operatorDocs, word)) {
        return {
          range,
          contents: [{ value: [`**${word}**`, ...operatorDocs[word]].join('\n\n') }],
        };
      }

      return null;
    },
  };
}

/**
 * Register the hover provider with Monaco
 */
export function registerHoverProvider(
  monacoInstance: typeof monaco,
  getContext: () => ExpressionContext
): monaco.IDisposable {
  return monacoInstance.languages.registerHoverProvider(
    LANGUAGE_ID,
    createHoverProvider(monacoInstance, getContext)
  );
}
