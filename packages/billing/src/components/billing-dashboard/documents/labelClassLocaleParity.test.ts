import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { LABEL_CLASSES, LABEL_HIDEABLE_FIELDS } from '@alga-psa/types';

// The template list and the editor's label popover render
// t('documentTemplates.labelClasses.<class>') and t('documentTemplates.labelFields.<field>')
// from msp/invoicing, falling back to an English default. A class or field added to the
// contracts without its locale keys therefore shows English inside a translated screen.

const LOCALES_DIR = path.resolve(__dirname, '../../../../../../server/public/locales');
const LOCALES = ['de', 'en', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv', 'xx', 'yy'];

const PRODUCT_FIELDS = LABEL_HIDEABLE_FIELDS.filter((field) => field.startsWith('product'));

const loadDocumentTemplates = (locale: string): Record<string, Record<string, string>> =>
  JSON.parse(readFileSync(path.join(LOCALES_DIR, locale, 'msp/invoicing.json'), 'utf8')).documentTemplates;

describe('documentTemplates label copy covers every label class', () => {
  it.each(LOCALES)('%s names every label class', (locale) => {
    const { labelClasses } = loadDocumentTemplates(locale);
    for (const labelClass of LABEL_CLASSES) {
      expect(labelClasses?.[labelClass], `${locale}:labelClasses.${labelClass}`).toBeTruthy();
    }
  });

  it.each(LOCALES)('%s names every product label field', (locale) => {
    const { labelFields } = loadDocumentTemplates(locale);
    expect(PRODUCT_FIELDS.length).toBe(7);
    for (const field of PRODUCT_FIELDS) {
      expect(labelFields?.[field], `${locale}:labelFields.${field}`).toBeTruthy();
    }
  });
});
