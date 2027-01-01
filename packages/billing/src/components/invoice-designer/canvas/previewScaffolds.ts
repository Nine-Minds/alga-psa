import type { DesignerNode } from '../state/designerStore';
import { resolveLabelText } from '../labelText';
import { formatBoundValue } from '../preview/previewBindings';
import { getNodeMetadata } from '../utils/nodeProps';
import {
  SYSTEM_DATE_FORMAT,
  type CountryDateFormat,
  type DateFieldPart,
} from '@alga-psa/core/i18n/countryDateFormat';

type NodeMetadata = Record<string, unknown>;

export type DesignerTranslator = (key: string, options?: Record<string, unknown>) => string;

export type EditorPreviewScaffold = {
  text: string;
  isPlaceholder: boolean;
};

const asTrimmedString = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const normalizeHintText = (value: string): string =>
  value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[._\-/#:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

const coercePreviewValue = (value: unknown, t?: DesignerTranslator): string => {
  if (typeof value === 'string') {
    return value.trim();
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  if (typeof value === 'boolean') {
    return value
      ? t?.('designer.canvas.sampleYes', { defaultValue: 'Yes' }) ?? 'Yes'
      : t?.('designer.canvas.sampleNo', { defaultValue: 'No' }) ?? 'No';
  }
  if (value && typeof value === 'object') {
    const asRecord = value as Record<string, unknown>;
    const nested =
      coercePreviewValue(asRecord.value, t) ||
      coercePreviewValue(asRecord.text, t) ||
      coercePreviewValue(asRecord.label, t);
    if (nested.length > 0) {
      return nested;
    }
  }
  return '';
};

const resolveSampleValue = (metadata: NodeMetadata, t?: DesignerTranslator): string => {
  const candidates = [
    metadata.previewValue,
    metadata.sampleValue,
    metadata.mockValue,
    metadata.value,
    metadata.preview,
    metadata.sample,
    metadata.exampleValue,
    metadata.example,
  ];
  for (const candidate of candidates) {
    const resolved = coercePreviewValue(candidate, t);
    if (resolved.length > 0) {
      return resolved;
    }
  }
  return '';
};

const hasAnyKeyword = (value: string, patterns: RegExp[]): boolean => patterns.some((pattern) => pattern.test(value));

const PART_HINT: Record<DateFieldPart, string> = { day: 'DD', month: 'MM', year: 'YYYY' };

/**
 * The shape hint shown in an unbound date field, e.g. 'DD/MM/YYYY'.
 *
 * A placeholder that advertises the wrong digit order is a small lie about what
 * the rendered document will say, so it follows the same country format the
 * bound value would.
 */
const dateScaffoldHint = (dateFormat: CountryDateFormat = SYSTEM_DATE_FORMAT): string =>
  dateFormat.order.map((part) => PART_HINT[part]).join(dateFormat.separator);

const inferContextualValueScaffold = (input: {
  bindingKey: string;
  placeholderHint: string;
  labelHint: string;
  format: string;
  currencyCode: string;
  dateFormat?: CountryDateFormat;
  t?: DesignerTranslator;
}): string => {
  const contextHaystack = normalizeHintText(`${input.bindingKey} ${input.labelHint}`);
  if (
    hasAnyKeyword(contextHaystack, [
      /\binvoice (number|no|id)\b/,
      /\binvoice #\b/,
      /\binv #\b/,
      /\binv(?:oice)? number\b/,
    ])
  ) {
    return 'INV-000123';
  }
  if (
    hasAnyKeyword(contextHaystack, [
      /\b(issue|invoice) date\b/,
      /\bissued\b/,
      /\bdue date\b/,
      /\bduedate\b/,
    ])
  ) {
    return dateScaffoldHint(input.dateFormat);
  }
  if (hasAnyKeyword(contextHaystack, [/\bpo\b/, /\bpo number\b/, /\bpurchase order\b/, /\bpurchaseorder\b/])) {
    return input.t?.('designer.canvas.optionalValue', { defaultValue: 'Optional' }) ?? 'Optional';
  }
  if (input.format === 'date') {
    return dateScaffoldHint(input.dateFormat);
  }
  if (input.format === 'currency') {
    return formatBoundValue(0, 'currency', input.currencyCode) ?? '';
  }
  if (input.placeholderHint.length > 0) {
    return input.placeholderHint;
  }
  return input.t?.('designer.canvas.sampleValue', { defaultValue: 'Sample value' }) ?? 'Sample value';
};

const resolveFieldLabelHint = (metadata: NodeMetadata): string =>
  asTrimmedString(metadata.label) ||
  asTrimmedString(metadata.text);

export const resolveFieldPreviewScaffold = (
  node: DesignerNode,
  currencyCode: string = 'USD',
  dateFormat?: CountryDateFormat,
  t?: DesignerTranslator
): EditorPreviewScaffold => {
  const metadata = getNodeMetadata(node) as NodeMetadata;
  const sampleValue = resolveSampleValue(metadata, t);
  if (sampleValue.length > 0) {
    return {
      text: sampleValue,
      isPlaceholder: false,
    };
  }

  const bindingKey =
    asTrimmedString(metadata.bindingKey) ||
    asTrimmedString(metadata.binding) ||
    asTrimmedString(metadata.key) ||
    asTrimmedString(metadata.path);
  const placeholderHint = asTrimmedString(metadata.placeholder);
  const format = asTrimmedString(metadata.format).toLowerCase();
  return {
    text: inferContextualValueScaffold({
      bindingKey,
      placeholderHint,
      labelHint: resolveFieldLabelHint(metadata),
      format,
      currencyCode,
      dateFormat,
      t,
    }),
    isPlaceholder: true,
  };
};

export const resolveLabelPreviewScaffold = (node: DesignerNode, t?: DesignerTranslator): EditorPreviewScaffold => {
  const explicitLabel = resolveLabelText(node, { includeNameFallback: false }).text;
  if (explicitLabel.length > 0) {
    return {
      text: explicitLabel,
      isPlaceholder: false,
    };
  }
  return {
    text: t?.('designer.schema.panels.label-style.fields.text.placeholder', { defaultValue: 'Label' }) ?? 'Label',
    isPlaceholder: true,
  };
};
