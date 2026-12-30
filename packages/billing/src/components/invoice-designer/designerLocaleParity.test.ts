import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { TFunction } from 'i18next';
import { describe, expect, it } from 'vitest';

import {
  buildCollectionBindingLabels,
  INVOICE_COLLECTION_DESCRIPTORS,
  resolveCollectionDescriptor,
} from '../../lib/invoice-template-ast/collectionDescriptors';
import { GRID_COLUMN_PRESETS } from './DesignerShell';
import { COMPONENT_CATALOG } from './constants/componentCatalog';
import { LAYOUT_PRESETS } from './constants/presets';
import { buildDocumentExpressionPathOptions, describeBindingOption } from './fields/documentBindingCatalog';
import { designerFieldTranslationKey, designerLabelFallback } from './fields/fieldTranslationKey';
import { CONTAINER_LAYOUT_SUMMARY_FIELDS, SIZE_SUMMARY_FIELDS } from './inspector/NodeOverridesSummary';
import { TOTALS_ROW_PRESET_DEFINITIONS } from './inspector/widgets/TotalsRowsEditorWidget';
import { QUOTE_PREVIEW_SAMPLE_SCENARIOS } from './preview/quoteSampleScenarios';
import { INVOICE_PREVIEW_SAMPLE_SCENARIOS } from './preview/sampleScenarios';
import { DESIGNER_COMPONENT_SCHEMAS } from './schema/componentSchema';
import { INSPECTOR_TAB_LABELS } from './schema/inspectorSchema';
import type { DesignerDocumentKind } from './utils/documentKind';

// The designer builds these keys at run time from its schema tables, so the missing-key
// check cannot see them. An entry added to a table without its keys shows English inside
// a translated designer; this walks the tables the way the components do.

const LOCALES_DIR = path.resolve(__dirname, '../../../../../server/public/locales');
const LOCALES = ['af', 'de', 'en', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv', 'xx', 'yy'];
const DOCUMENT_KINDS: DesignerDocumentKind[] = [
  'invoice',
  'quote',
  'sales-order',
  'staging-manifest',
  'rma-return-slip',
  'work-tag',
];
const PANELS = 'designer.schema.panels';

const readKey = (locale: string) => {
  const messages = JSON.parse(readFileSync(path.join(LOCALES_DIR, locale, 'msp/invoicing.json'), 'utf8'));
  return (key: string): unknown =>
    key.split('.').reduce<any>((value, segment) => value?.[segment], messages);
};

// Controls whose English must read exactly as the table does.
const controlKeys = new Map<string, string>();
// Copy whose English wording is maintained in the locale file.
const copyKeys = new Set<string>();

for (const [type, schema] of Object.entries(DESIGNER_COMPONENT_SCHEMAS)) {
  copyKeys.add(`designer.blocks.${type}.label`);
  for (const panel of schema.inspector?.panels ?? []) {
    copyKeys.add(`${PANELS}.${panel.id}.title`);
    for (const field of panel.fields) {
      const base = `${PANELS}.${panel.id}.fields.${field.id}`;
      if ('label' in field && field.label) controlKeys.set(`${base}.label`, field.label);
      if ('placeholderIsText' in field && field.placeholderIsText && field.placeholder) {
        controlKeys.set(`${base}.placeholder`, field.placeholder);
      }
      if ('options' in field) {
        for (const option of field.options) {
          controlKeys.set(`${base}.options.${option.value || 'default'}`, option.label);
          if ('tooltip' in option && option.tooltip) {
            controlKeys.set(`${base}.tooltips.${option.value}`, option.tooltip);
          }
        }
      }
    }
  }
}
for (const { key, label } of CONTAINER_LAYOUT_SUMMARY_FIELDS) controlKeys.set(`${PANELS}.layout.fields.${key}.label`, label);
for (const { key, label } of SIZE_SUMMARY_FIELDS) controlKeys.set(`designer.inspector.${key}`, label);
for (const [tab, label] of Object.entries(INSPECTOR_TAB_LABELS)) controlKeys.set(`designer.inspector.tabs.${tab}`, label);
for (const preset of GRID_COLUMN_PRESETS) controlKeys.set(`designer.shell.gridPreset.${preset.id}`, preset.label);
for (const preset of TOTALS_ROW_PRESET_DEFINITIONS) {
  controlKeys.set(
    `invoiceDesigner.totalsRowsEditor.presets.${preset.id}`,
    designerLabelFallback(preset.label.defaultValue),
  );
}
for (const component of COMPONENT_CATALOG) {
  copyKeys.add(`designer.blocks.${component.type}.label`);
  copyKeys.add(`designer.blocks.${component.type}.description`);
  copyKeys.add(`designer.palette.categories.${component.category.toLowerCase()}`);
}
for (const preset of LAYOUT_PRESETS) {
  copyKeys.add(`designer.presets.${preset.id}.label`);
  copyKeys.add(`designer.presets.${preset.id}.description`);
}
for (const scenario of [...INVOICE_PREVIEW_SAMPLE_SCENARIOS, ...QUOTE_PREVIEW_SAMPLE_SCENARIOS]) {
  controlKeys.set(`designer.workspace.preview.scenarios.${scenario.id}.label`, scenario.label);
  controlKeys.set(`designer.workspace.preview.scenarios.${scenario.id}.description`, scenario.description);
}
for (const documentKind of DOCUMENT_KINDS) {
  for (const option of buildDocumentExpressionPathOptions({ mode: 'template', includeRootPaths: false, documentKind })) {
    const described = describeBindingOption(option);
    if (!described) continue;
    copyKeys.add(`designer.palette.fields.categories.${described.category.toLowerCase().replace(/\s+/g, '-')}`);
    copyKeys.add(designerFieldTranslationKey(option.path, 'label'));
    copyKeys.add(designerFieldTranslationKey(option.path, 'description'));
  }
}

// The table editor's quick-add columns ask for their texts through t(), so record what they ask for.
const recordControlKey = ((key: string, options: { defaultValue: string }) => {
  controlKeys.set(key, options.defaultValue);
  return options.defaultValue;
}) as unknown as TFunction;
for (const descriptor of [...INVOICE_COLLECTION_DESCRIPTORS, resolveCollectionDescriptor('line_items')!]) {
  descriptor.presets(recordControlKey);
}
buildCollectionBindingLabels(recordControlKey);

describe('designer tables have a translation for every entry', () => {
  it.each(LOCALES)('%s covers every table entry', (locale) => {
    const read = readKey(locale);
    const missing = [...controlKeys.keys(), ...copyKeys].filter((key) => {
      const value = read(key);
      return typeof value !== 'string' || !value;
    });
    expect(missing).toEqual([]);
  });

  it('keeps the English of a control equal to its table default', () => {
    const read = readKey('en');
    const differing = [...controlKeys].filter(([key, label]) => read(key) !== label);
    expect(differing).toEqual([]);
  });
});
