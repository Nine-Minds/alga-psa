/**
 * What the "Add" tab offers, grouped by purpose. Each entry is a field type plus the element
 * the author gets when they click or drop it.
 *
 * The "Data" group holds pickers backed by the client's own data (lookup); phase 3 adds
 * containers (steps, repeatable groups). Both are new rows in this table, nothing more.
 */
import { defaultLookupDescriptor, type FieldTypeKey } from '@alga-psa/ui/form-fields';
import {
  normalizeRatingConfig,
  type BasicFormField,
  type RatingDefaultLabelResolver,
} from '@alga-psa/forms';

/** Palette categories, in the order the pane shows them. */
export const FORM_PALETTE_CATEGORY_ORDER = [
  'text',
  'choices',
  'datesAndNumbers',
  'files',
  'data',
  'layout',
] as const;

export type FormPaletteCategory = (typeof FORM_PALETTE_CATEGORY_ORDER)[number];

export interface FormPaletteEntry {
  id: FieldTypeKey;
  category: FormPaletteCategory;
  /** Lucide icon name, resolved by the palette component. */
  icon: string;
  sortOrder: number;
}

export const FORM_PALETTE_ENTRIES: readonly FormPaletteEntry[] = [
  { id: 'short-text', category: 'text', icon: 'Type', sortOrder: 1 },
  { id: 'long-text', category: 'text', icon: 'AlignLeft', sortOrder: 2 },
  { id: 'email', category: 'text', icon: 'Mail', sortOrder: 3 },
  { id: 'phone', category: 'text', icon: 'Phone', sortOrder: 4 },
  { id: 'url', category: 'text', icon: 'Link', sortOrder: 5 },

  { id: 'select', category: 'choices', icon: 'ChevronDownSquare', sortOrder: 1 },
  { id: 'radio', category: 'choices', icon: 'CircleDot', sortOrder: 2 },
  { id: 'multi-select', category: 'choices', icon: 'ListChecks', sortOrder: 3 },
  { id: 'checkbox', category: 'choices', icon: 'CheckSquare', sortOrder: 4 },
  { id: 'rating', category: 'choices', icon: 'Star', sortOrder: 5 },

  { id: 'number', category: 'datesAndNumbers', icon: 'Hash', sortOrder: 1 },
  { id: 'date', category: 'datesAndNumbers', icon: 'Calendar', sortOrder: 2 },
  { id: 'date-time', category: 'datesAndNumbers', icon: 'CalendarClock', sortOrder: 3 },

  { id: 'file-upload', category: 'files', icon: 'Paperclip', sortOrder: 1 },

  // Data-sourced questions: the choices are the requester's own records, resolved on the server.
  { id: 'lookup', category: 'data', icon: 'Users', sortOrder: 1 },

  // S41: offered only while `asset-checkout` is on; see FormBuilder.
  { id: 'equipment', category: 'choices', icon: 'Laptop', sortOrder: 6 },

  { id: 'section', category: 'layout', icon: 'Rows3', sortOrder: 1 },
  { id: 'text', category: 'layout', icon: 'TextQuote', sortOrder: 2 },
  { id: 'callout', category: 'layout', icon: 'Info', sortOrder: 3 },
  { id: 'divider', category: 'layout', icon: 'Minus', sortOrder: 4 },
];

/** The element a palette entry drops onto the canvas. `label` is already localized. */
export function buildPaletteElement(
  type: FieldTypeKey,
  label: string,
  optionLabels?: {
    optionOne: string;
    optionTwo: string;
    /** Default rating wording in the author's language; English without it. */
    ratingDefaultLabel?: RatingDefaultLabelResolver;
  }
): Omit<BasicFormField, 'key'> & { key?: string } {
  const element: Omit<BasicFormField, 'key'> & { key?: string } = {
    type,
    label,
    helpText: null,
    required: false,
  };

  if (type === 'select' || type === 'radio' || type === 'multi-select') {
    element.options = [
      { label: optionLabels?.optionOne ?? 'Option 1', value: 'option_1' },
      { label: optionLabels?.optionTwo ?? 'Option 2', value: 'option_2' },
    ];
  }
  if (type === 'lookup') {
    element.lookup = defaultLookupDescriptor();
  }
  if (type === 'callout') {
    element.display = { tone: 'info' };
  }
  if (type === 'rating') {
    // A rating always arrives complete: the renderer, the survey email and the
    // submit validation all read its scale.
    element.rating = normalizeRatingConfig(undefined, optionLabels?.ratingDefaultLabel);
  }
  return element;
}
