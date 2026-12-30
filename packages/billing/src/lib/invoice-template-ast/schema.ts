import { z } from 'zod';
import { normalizeImageSrc } from './documentImageReference';
import { isTemplateStyleToken, isTemplateStyleValue, TEMPLATE_CSS_IDENTIFIER } from './templateCss';
import { LABEL_CLASSES, LABEL_HIDEABLE_FIELDS, type TemplateAst } from '@alga-psa/types';
import {
  CUSTOM_PAGE_SIZE_UNITS,
  INVOICE_PRINT_MARGIN_MM_RANGE,
  INVOICE_PAPER_PRESET_IDS,
  TEMPLATE_AST_VERSION,
  validateCustomPageSize,
} from '@alga-psa/types';

// Conservative allowlist for any identifier we emit into CSS selectors or custom property names.
// Note: these are embedded into selectors with a prefix (`.ast-...`) and custom properties with `--...`.
const cssIdentifierSchema = z
  .string()
  .min(1)
  .regex(TEMPLATE_CSS_IDENTIFIER, { message: 'Invalid CSS identifier.' });

// Display strings are key-or-literal: a bare string is used exactly as written,
// a key reference is resolved against the recipient's locale at render time.
// Additive on purpose — every AST authored before this still validates.
const i18nRefSchema = z.object({
  i18nKey: z.string().min(1),
  defaultValue: z.string(),
}).strict();

const i18nTextSchema = z.union([z.string(), i18nRefSchema]);

/** Wording for specific values, keyed by `String(value)`; an empty label prints nothing. */
const valueLabelsSchema = z.record(z.string(), i18nTextSchema);
const nonEmptyI18nTextSchema = z.union([z.string().min(1), i18nRefSchema]);

const valueFormatSchema = z.enum(['text', 'number', 'currency', 'date']);
const fieldDisplayFormatSchema = z.enum(['single-line', 'multiline', 'raw']);
const fieldBorderStyleSchema = z.enum(['underline', 'box', 'none']);
const paperPresetSchema = z.enum(INVOICE_PAPER_PRESET_IDS);
const customPageSizeSchema = z.object({
  width: z.number().positive(),
  height: z.number().positive(),
  unit: z.enum(CUSTOM_PAGE_SIZE_UNITS),
}).strict().superRefine((size, ctx) => {
  const problem = validateCustomPageSize(size);
  if (problem) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
  }
});
const printSettingsSchema = z.object({
  paperPreset: paperPresetSchema,
  marginMm: z.number().min(INVOICE_PRINT_MARGIN_MM_RANGE.min).max(INVOICE_PRINT_MARGIN_MM_RANGE.max),
  customPageSize: customPageSizeSchema.optional(),
}).strict();

const optionalCssIssue = { omittableCss: true };

const styleDeclarationSchema = z.object({
  display: z.string().optional(),
  flexDirection: z.string().optional(),
  width: z.string().optional(),
  height: z.string().optional(),
  minWidth: z.string().optional(),
  minHeight: z.string().optional(),
  maxWidth: z.string().optional(),
  maxHeight: z.string().optional(),
  flexGrow: z.union([z.string(), z.number()]).optional(),
  flexShrink: z.union([z.string(), z.number()]).optional(),
  flexBasis: z.string().optional(),
  padding: z.string().optional(),
  margin: z.string().optional(),
  border: z.string().optional(),
  borderRadius: z.string().optional(),
  gap: z.string().optional(),
  justifyContent: z.string().optional(),
  alignItems: z.string().optional(),
  gridTemplateColumns: z.string().optional(),
  gridTemplateRows: z.string().optional(),
  gridAutoFlow: z.string().optional(),
  flex: z.string().optional(),
  aspectRatio: z.string().optional(),
  objectFit: z.string().optional(),
  objectPosition: z.string().optional(),
  color: z.string().optional(),
  backgroundColor: z.string().optional(),
  borderColor: z.string().optional(),
  fontSize: z.string().optional(),
  fontWeight: z.union([z.string(), z.number()]).optional(),
  fontFamily: z.string().optional(),
  fontStyle: z.string().optional(),
  lineHeight: z.union([z.string(), z.number()]).optional(),
  textAlign: z.enum(['left', 'center', 'right', 'justify']).optional(),
  // Table/text fitting: fixed layout lets column widths hold on the page, nowrap
  // keeps numeric cells on one line, overflow-wrap lets long tokens break.
  tableLayout: z.enum(['auto', 'fixed']).optional(),
  whiteSpace: z.enum(['normal', 'nowrap', 'pre', 'pre-line', 'pre-wrap']).optional(),
  overflow: z.enum(['visible', 'hidden', 'clip']).optional(),
  overflowWrap: z.enum(['normal', 'break-word', 'anywhere']).optional(),
  breakInside: z.enum(['auto', 'avoid', 'avoid-page']).optional(),
  breakAfter: z.enum(['auto', 'avoid', 'avoid-page', 'page']).optional(),
  breakBefore: z.enum(['auto', 'avoid', 'avoid-page', 'page']).optional(),
}).strict().superRefine((style, ctx) => {
  for (const [property, value] of Object.entries(style)) {
    if (value !== undefined && !isTemplateStyleValue(property, value)) {
      ctx.addIssue({ code: 'custom', path: [property], message: 'Invalid CSS value.', params: optionalCssIssue });
    }
  }
});

// Stored rendering already drops unsafe class references. Type errors still
// block parsing because only the string identifier check is omittable.
const styleClassReferenceSchema = z.string().refine((name) => TEMPLATE_CSS_IDENTIFIER.test(name), {
  message: 'Invalid CSS identifier.',
  params: optionalCssIssue,
});

const nodeStyleRefSchema = z.object({
  tokenIds: z.array(styleClassReferenceSchema).optional(),
  inline: styleDeclarationSchema.optional(),
}).strict();

const valueBindingSchema = z.object({
  id: z.string().min(1),
  kind: z.literal('value'),
  path: z.string().min(1),
  fallback: z.unknown().optional(),
}).strict();

const collectionBindingSchema = z.object({
  id: z.string().min(1),
  kind: z.literal('collection'),
  path: z.string().min(1),
}).strict();

const bindingRefSchema = z.object({
  bindingId: z.string().min(1),
}).strict();

type I18nTextInput = string | { i18nKey: string; defaultValue: string };

type ValueExpressionInput =
  | { type: 'literal'; value: string | number | boolean | null }
  | { type: 'binding'; bindingId: string; fallback?: I18nTextInput }
  | { type: 'path'; path: string }
  | { type: 'template'; template: string; args?: Record<string, ValueExpressionInput> }
  | { type: 'i18n'; i18nKey: string; defaultValue: string };

type TableColumnLineInput = {
  id: string;
  value: ValueExpressionInput;
  format?: z.infer<typeof valueFormatSchema>;
  valueLabels?: Record<string, I18nTextInput>;
  style?: z.infer<typeof nodeStyleRefSchema>;
};

type TableColumnInput = {
  id: string;
  header?: I18nTextInput;
  value: ValueExpressionInput;
  format?: z.infer<typeof valueFormatSchema>;
  valueLabels?: Record<string, I18nTextInput>;
  style?: z.infer<typeof nodeStyleRefSchema>;
  lines?: TableColumnLineInput[];
};

const valueExpressionSchema: z.ZodTypeAny = z.lazy(() =>
  z.discriminatedUnion('type', [
    z.object({
      type: z.literal('literal'),
      value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
    }).strict(),
    z.object({
      type: z.literal('binding'),
      bindingId: z.string().min(1),
      fallback: i18nTextSchema.optional(),
    }).strict(),
    z.object({
      type: z.literal('path'),
      path: z.string().min(1),
    }).strict(),
    z.object({
      type: z.literal('template'),
      template: z.string().min(1),
      args: z.record(z.string(), valueExpressionSchema).optional(),
    }).strict(),
    z.object({
      type: z.literal('i18n'),
      i18nKey: z.string().min(1),
      defaultValue: z.string(),
    }).strict(),
  ])
);

/** One optional stacked line inside a table cell: its own value expression
 *  and optional per-line format/style. Lines are additive — columns authored
 *  before this key existed carry none and validate unchanged. */
const tableColumnLineSchema: z.ZodTypeAny = z.lazy(() =>
  z.object({
    id: z.string().min(1),
    value: valueExpressionSchema,
    format: valueFormatSchema.optional(),
    valueLabels: valueLabelsSchema.optional(),
    style: nodeStyleRefSchema.optional(),
    supplemental: z.boolean().optional(),
  }).strict()
);

/** Backward-compatible table column: legacy single `value` stays required and
 *  keeps its meaning; `lines` (optional stacked lines) is additive. */
const tableColumnSchema: z.ZodTypeAny = z.lazy(() =>
  z.object({
    id: z.string().min(1),
    header: i18nTextSchema.optional(),
    value: valueExpressionSchema,
    format: valueFormatSchema.optional(),
    valueLabels: valueLabelsSchema.optional(),
    style: nodeStyleRefSchema.optional(),
    lines: z.array(tableColumnLineSchema).optional(),
  }).strict()
);

const childRowCellSchema: z.ZodTypeAny = z.lazy(() =>
  z.object({
    value: valueExpressionSchema,
    format: valueFormatSchema.optional(),
    valueLabels: valueLabelsSchema.optional(),
    lines: z.array(tableColumnLineSchema).optional(),
    change: z.object({
      value: valueExpressionSchema,
      format: z.literal('signed-number'),
    }).strict().optional(),
    style: nodeStyleRefSchema.optional(),
  }).strict()
);

const childRowsSchema: z.ZodTypeAny = z.lazy(() =>
  z.object({
    sourcePath: z.string().min(1),
    itemBinding: z.string().min(1),
    cells: z.record(z.string().min(1), childRowCellSchema),
    parentBlankColumns: z.array(z.string().min(1)).optional(),
    style: nodeStyleRefSchema.optional(),
  }).strict()
);

type ComputationExpressionInput =
  | { type: 'literal'; value: number }
  | { type: 'path'; path: string }
  | { type: 'aggregate-ref'; aggregateId: string }
  | {
      type: 'binary';
      op: 'add' | 'subtract' | 'multiply' | 'divide';
      left: ComputationExpressionInput;
      right: ComputationExpressionInput;
    };

const computationExpressionSchema: z.ZodTypeAny = z.lazy(() =>
  z.discriminatedUnion('type', [
    z.object({
      type: z.literal('literal'),
      value: z.number(),
    }).strict(),
    z.object({
      type: z.literal('path'),
      path: z.string().min(1),
    }).strict(),
    z.object({
      type: z.literal('aggregate-ref'),
      aggregateId: z.string().min(1),
    }).strict(),
    z.object({
      type: z.literal('binary'),
      op: z.enum(['add', 'subtract', 'multiply', 'divide']),
      left: computationExpressionSchema,
      right: computationExpressionSchema,
    }).strict(),
  ])
);

type PredicateInput =
  | {
      type: 'comparison';
      path: string;
      op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'in';
      value: string | number | boolean | null | Array<string | number | boolean | null>;
    }
  | {
      type: 'logical';
      op: 'and' | 'or';
      conditions: PredicateInput[];
    }
  | {
      type: 'not';
      condition: PredicateInput;
    };

const predicateSchema: z.ZodTypeAny = z.lazy(() =>
  z.discriminatedUnion('type', [
    z.object({
      type: z.literal('comparison'),
      path: z.string().min(1),
      op: z.enum(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in']),
      value: z.union([
        z.string(),
        z.number(),
        z.boolean(),
        z.null(),
        z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])),
      ]),
    }).strict(),
    z.object({
      type: z.literal('logical'),
      op: z.enum(['and', 'or']),
      conditions: z.array(predicateSchema).min(1),
    }).strict(),
    z.object({
      type: z.literal('not'),
      condition: predicateSchema,
    }).strict(),
  ])
);

const transformBaseShape = {
  id: z.string().min(1),
  strategyId: z.string().min(1).optional(),
} as const;

const transformOperationSchema = z.discriminatedUnion('type', [
  z.object({
    ...transformBaseShape,
    type: z.literal('filter'),
    predicate: predicateSchema,
  }).strict(),
  z.object({
    ...transformBaseShape,
    type: z.literal('sort'),
    keys: z.array(z.object({
      path: z.string().min(1),
      direction: z.enum(['asc', 'desc']).optional(),
      nulls: z.enum(['first', 'last']).optional(),
    }).strict()).min(1),
  }).strict(),
  z.object({
    ...transformBaseShape,
    type: z.literal('group'),
    key: z.string().min(1),
    label: z.string().optional(),
  }).strict(),
  z.object({
    ...transformBaseShape,
    type: z.literal('aggregate'),
    aggregations: z.array(z.object({
      id: z.string().min(1),
      op: z.enum(['sum', 'count', 'avg', 'min', 'max']),
      path: z.string().min(1).optional(),
    }).strict()).min(1),
  }).strict(),
  z.object({
    ...transformBaseShape,
    type: z.literal('computed-field'),
    fields: z.array(z.object({
      id: z.string().min(1),
      expression: computationExpressionSchema,
    }).strict()).min(1),
  }).strict(),
  z.object({
    ...transformBaseShape,
    type: z.literal('totals-compose'),
    totals: z.array(z.object({
      id: z.string().min(1),
      label: z.string().min(1),
      value: computationExpressionSchema,
    }).strict()).min(1),
  }).strict(),
]);

type NodeInput =
  | {
      id: string;
      type: 'document';
      style?: z.infer<typeof nodeStyleRefSchema>;
      children: NodeInput[];
    }
  | {
      id: string;
      type: 'section';
      title?: I18nTextInput;
      style?: z.infer<typeof nodeStyleRefSchema>;
      children: NodeInput[];
    }
  | {
      id: string;
      type: 'stack';
      direction?: 'row' | 'column';
      style?: z.infer<typeof nodeStyleRefSchema>;
      repeat?: {
        sourceBinding: z.infer<typeof bindingRefSchema>;
        itemBinding: string;
        keyPath?: string;
      };
      children: NodeInput[];
    }
  | {
      id: string;
      type: 'text';
      style?: z.infer<typeof nodeStyleRefSchema>;
      content: ValueExpressionInput;
    }
  | {
      id: string;
      type: 'richText';
      style?: z.infer<typeof nodeStyleRefSchema>;
      content: ValueExpressionInput;
    }
  | {
      id: string;
      type: 'field';
      style?: z.infer<typeof nodeStyleRefSchema>;
      binding: z.infer<typeof bindingRefSchema>;
      label?: I18nTextInput;
      labelStyle?: z.infer<typeof nodeStyleRefSchema>;
      emptyValue?: string;
      placeholder?: string;
      format?: z.infer<typeof valueFormatSchema>;
      valueLabels?: Record<string, I18nTextInput>;
      displayFormat?: z.infer<typeof fieldDisplayFormatSchema>;
      borderStyle?: z.infer<typeof fieldBorderStyleSchema>;
    }
  | {
      id: string;
      type: 'image';
      style?: z.infer<typeof nodeStyleRefSchema>;
      src: ValueExpressionInput;
      alt?: ValueExpressionInput;
    }
  | {
      id: string;
      type: 'divider';
      style?: z.infer<typeof nodeStyleRefSchema>;
    }
  | {
      id: string;
      type: 'barcode';
      style?: z.infer<typeof nodeStyleRefSchema>;
      symbology: 'qr' | 'code128';
      value: ValueExpressionInput;
    }
  | {
      id: string;
      type: 'table';
      style?: z.infer<typeof nodeStyleRefSchema>;
      sourceBinding: z.infer<typeof bindingRefSchema>;
      rowBinding: string;
      columns: TableColumnInput[];
      emptyStateText?: I18nTextInput;
    }
  | {
      id: string;
      type: 'dynamic-table';
      style?: z.infer<typeof nodeStyleRefSchema>;
      repeat: {
        sourceBinding: z.infer<typeof bindingRefSchema>;
        itemBinding: string;
        keyPath?: string;
      };
      columns: TableColumnInput[];
      childRows?: unknown;
      emptyStateText?: I18nTextInput;
    }
  | {
      id: string;
      type: 'totals';
      style?: z.infer<typeof nodeStyleRefSchema>;
      sourceBinding: z.infer<typeof bindingRefSchema>;
      rows: Array<{
        id: string;
        label: I18nTextInput;
        value: ValueExpressionInput;
        format?: z.infer<typeof valueFormatSchema>;
        valueLabels?: Record<string, I18nTextInput>;
        emphasize?: boolean;
        labelStyle?: z.infer<typeof nodeStyleRefSchema>;
      }>;
    };

const nodeNameSchema = z.string().min(1).max(200).optional();

const nodeSchema: z.ZodTypeAny = z.lazy(() =>
  z.discriminatedUnion('type', [
    z.object({
      id: z.string().min(1),
      name: nodeNameSchema,
      type: z.literal('document'),
      style: nodeStyleRefSchema.optional(),
      children: z.array(nodeSchema),
    }).strict(),
    z.object({
      id: z.string().min(1),
      name: nodeNameSchema,
      type: z.literal('section'),
      title: i18nTextSchema.optional(),
      style: nodeStyleRefSchema.optional(),
      children: z.array(nodeSchema),
    }).strict(),
    z.object({
      id: z.string().min(1),
      name: nodeNameSchema,
      type: z.literal('stack'),
      direction: z.enum(['row', 'column']).optional(),
      style: nodeStyleRefSchema.optional(),
      repeat: z.object({
        sourceBinding: bindingRefSchema,
        itemBinding: z.string().min(1),
        keyPath: z.string().min(1).optional(),
      }).strict().optional(),
      children: z.array(nodeSchema),
    }).strict(),
    z.object({
      id: z.string().min(1),
      name: nodeNameSchema,
      type: z.literal('text'),
      style: nodeStyleRefSchema.optional(),
      content: valueExpressionSchema,
    }).strict(),
    z.object({
      id: z.string().min(1),
      name: nodeNameSchema,
      type: z.literal('richText'),
      style: nodeStyleRefSchema.optional(),
      content: valueExpressionSchema,
    }).strict(),
    z.object({
      id: z.string().min(1),
      name: nodeNameSchema,
      type: z.literal('field'),
      style: nodeStyleRefSchema.optional(),
      binding: bindingRefSchema,
      label: i18nTextSchema.optional(),
      labelStyle: nodeStyleRefSchema.optional(),
      emptyValue: z.string().optional(),
      placeholder: z.string().optional(),
      format: valueFormatSchema.optional(),
      valueLabels: valueLabelsSchema.optional(),
      displayFormat: fieldDisplayFormatSchema.optional(),
      borderStyle: fieldBorderStyleSchema.optional(),
    }).strict(),
    z.object({
      id: z.string().min(1),
      name: nodeNameSchema,
      type: z.literal('image'),
      style: nodeStyleRefSchema.optional(),
      src: (valueExpressionSchema as z.ZodType<ValueExpressionInput>).superRefine((value, ctx) => {
        if (value.type !== 'literal' || value.value === null || value.value === '') return;
        if (normalizeImageSrc(value.value) !== null) return;
        ctx.addIssue({
          code: 'custom',
          message: 'Invalid image source.',
          params: { omittableImageSource: typeof value.value === 'string' },
        });
      }),
      alt: valueExpressionSchema.optional(),
    }).strict(),
    z.object({
      id: z.string().min(1),
      name: nodeNameSchema,
      type: z.literal('divider'),
      style: nodeStyleRefSchema.optional(),
    }).strict(),
    z.object({
      id: z.string().min(1),
      name: nodeNameSchema,
      type: z.literal('barcode'),
      style: nodeStyleRefSchema.optional(),
      symbology: z.enum(['qr', 'code128']),
      value: valueExpressionSchema,
    }).strict(),
    z.object({
      id: z.string().min(1),
      name: nodeNameSchema,
      type: z.literal('table'),
      style: nodeStyleRefSchema.optional(),
      headerStyle: nodeStyleRefSchema.optional(),
      sourceBinding: bindingRefSchema,
      rowBinding: z.string().min(1),
      columns: z.array(tableColumnSchema).min(1),
      emptyStateText: i18nTextSchema.optional(),
    }).strict(),
    z.object({
      id: z.string().min(1),
      name: nodeNameSchema,
      type: z.literal('dynamic-table'),
      style: nodeStyleRefSchema.optional(),
      headerStyle: nodeStyleRefSchema.optional(),
      repeat: z.object({
        sourceBinding: bindingRefSchema,
        itemBinding: z.string().min(1),
        keyPath: z.string().min(1).optional(),
      }).strict(),
      columns: z.array(tableColumnSchema).min(1),
      childRows: childRowsSchema.optional(),
      emptyStateText: i18nTextSchema.optional(),
    }).strict(),
    z.object({
      id: z.string().min(1),
      name: nodeNameSchema,
      type: z.literal('totals'),
      style: nodeStyleRefSchema.optional(),
      sourceBinding: bindingRefSchema,
      rows: z.array(z.object({
        id: z.string().min(1),
        label: nonEmptyI18nTextSchema,
        value: valueExpressionSchema,
        format: valueFormatSchema.optional(),
        valueLabels: valueLabelsSchema.optional(),
        emphasize: z.boolean().optional(),
        hideWhenZero: z.boolean().optional(),
        style: nodeStyleRefSchema.optional(),
        labelStyle: nodeStyleRefSchema.optional(),
      }).strict()).min(1),
    }).strict(),
  ])
);

const styleClassesSchema = z.record(z.string(), styleDeclarationSchema).superRefine((classes, ctx) => {
  // Validate values even when the class name is invalid. Record key validation
  // would skip the declaration altogether.
  for (const name of Object.keys(classes)) {
    if (!TEMPLATE_CSS_IDENTIFIER.test(name)) {
      ctx.addIssue({
        code: 'custom', path: [name], message: 'Invalid CSS identifier.', params: optionalCssIssue,
      });
    }
  }
});

export const templateAstSchema = z.object({
  kind: z.literal('invoice-template-ast'),
  version: z.literal(TEMPLATE_AST_VERSION),
  metadata: z.object({
    templateName: z.string().optional(),
    description: z.string().optional(),
    locale: z.string().optional(),
    currencyCode: z.string().optional(),
    printSettings: printSettingsSchema.optional(),
    // Optional and ignored outside `work-tag` documents (invoice / quote ASTs never carry them).
    labelClass: z.enum(LABEL_CLASSES).optional(),
    labelSettings: z.object({
      hiddenFields: z.array(z.enum(LABEL_HIDEABLE_FIELDS)).optional(),
    }).strict().optional(),
  }).strict().optional(),
  styles: z.object({
    tokens: z.record(cssIdentifierSchema, z.object({
      id: cssIdentifierSchema,
      value: z.union([z.string(), z.number()]).refine(isTemplateStyleToken, { message: 'Invalid CSS token value.', params: optionalCssIssue }),
    }).strict()).optional(),
    classes: styleClassesSchema.optional(),
  }).strict().optional(),
  bindings: z.object({
    values: z.record(z.string(), valueBindingSchema).optional(),
    collections: z.record(z.string(), collectionBindingSchema).optional(),
  }).strict().optional(),
  transforms: z.object({
    sourceBindingId: z.string().min(1),
    outputBindingId: z.string().min(1),
    operations: z.array(transformOperationSchema).min(1),
  }).strict().optional(),
  layout: nodeSchema,
}).strict();

export interface TemplateAstValidationError {
  code: string;
  path: string;
  message: string;
}

export type TemplateAstValidationResult =
  | {
      success: true;
      ast: TemplateAst;
    }
  | {
      success: false;
      errors: TemplateAstValidationError[];
    };

const issuePathToString = (path: ReadonlyArray<PropertyKey>): string => path.map(String).join('.');

// Zod 4 wraps a failing record key in an invalid_key issue; the key schema's own message sits inside.
const issueMessage = (issue: z.ZodIssue): string =>
  issue.code === 'invalid_key' ? (issue.issues[0]?.message ?? issue.message) : issue.message;

const toValidationError = (issue: z.ZodIssue): TemplateAstValidationError => ({
  code: issue.code,
  path: issuePathToString(issue.path),
  message: issueMessage(issue),
});

export const validateTemplateAst = (input: unknown): TemplateAstValidationResult => {
  const parsed = templateAstSchema.safeParse(input);
  if (!parsed.success) {
    return {
      success: false,
      errors: parsed.error.issues.map(toValidationError),
    };
  }

  return {
    success: true,
    ast: parsed.data as TemplateAst,
  };
};

/**
 * A template loaded from storage may predate the CSS and image-source grammars.
 * The renderer omits unsupported rules, declarations and image sources.
 * Structural errors still prevent the template from rendering.
 */
export function validateStoredTemplateStructure(input: unknown): TemplateAstValidationError[] {
  const parsed = templateAstSchema.safeParse(input);
  return parsed.success ? [] : parsed.error.issues
    .filter((issue) => issue.code !== 'custom' ||
      (issue.params?.omittableCss !== true && issue.params?.omittableImageSource !== true))
    .map(toValidationError);
}

export const parseTemplateAst = (input: unknown): TemplateAst => {
  const result = validateTemplateAst(input);
  if (!result.success) {
    const validationErrors = 'errors' in result ? result.errors : [];
    const message = validationErrors.map((error) =>
      `${error.path || '<root>'}: ${error.message}`
    ).join('; ');
    throw new Error(`Invalid invoice template AST. ${message}`);
  }
  return result.ast;
};

export function templateValidationMessage(errors: TemplateAstValidationError[]): string {
  return errors.map(({ path, message }) => `${path || '<root>'}: ${message}`).join('\n');
}
