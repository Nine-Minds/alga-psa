/**
 * The i18n key for a designer field's label or description: `designer.fields.<binding path>.<part>`,
 * with the path's dots as underscores so the key stays one level deep under `designer.fields`.
 */
export const designerFieldTranslationKey = (path: string, part: 'label' | 'description'): string =>
  `designer.fields.${path.replace(/\./g, '_')}.${part}`;

// The catalogs also supply layer names and document text. Only recase English UI fallbacks.
export const designerLabelFallback = (label: string): string =>
  label.replace(/\b[A-Z][a-z]+\b/g, (word, offset) => offset === 0 ? word : word.toLowerCase());
