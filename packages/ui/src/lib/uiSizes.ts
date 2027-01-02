/**
 * The named sizes and distances. The values are CSS variables in
 * server/src/app/globals.css, the rules are in docs/ui/design_guidelines.md
 * ("Sizes and spacing"). The Tailwind config and the class merger both read this
 * list, so a name added here works in both.
 */

/** `h-control`, `min-h-control-sm`, `w-control`, `min-w-control`: `--ui-<name with height>`. */
export const UI_HEIGHTS = {
  control: 'var(--ui-control-height)',
  'control-xs': 'var(--ui-control-height-xs)',
  'control-sm': 'var(--ui-control-height-sm)',
  'control-lg': 'var(--ui-control-height-lg)',
  topbar: 'var(--ui-topbar-height)',
  'nav-item': 'var(--ui-nav-item-height)',
} as const;

/** `w-short-control`: a dropdown, date or number in a setting group (styles/settings-section.css). */
export const UI_WIDTHS = {
  'short-control': 'var(--ui-short-control-width)',
} as const;

/** `gap-block`, `space-y-field`, `mb-page-head`: `--ui-space-<name>`. */
export const UI_SPACES = [
  'control-x',
  'control-x-sm',
  'tab-y',
  'page-edge',
  'page-top',
  'page-head',
  'head',
  'block',
  'group-label',
  'toolbar',
  'card-x',
  'card-y',
  'card-head',
  'title',
  'tile-x',
  'tile-y',
  'tile-head',
  'line',
  'fact',
  'field',
  'label',
  'help',
  'dialog-x',
  'dialog-y',
  'list-x',
  'list-y',
  'list-row',
  'comment-name',
  'comment',
  'board-card',
  'text',
  'text-head',
  'empty',
  'indent',
  'inset-x',
  'inset-y',
  'cell-x',
] as const;

/**
 * `p-card`, `p-card-header`, `p-tile`, `p-inset`: a whole box in one shorthand, so a side a screen
 * sets itself (`pt-0`, `pb-2`) still wins over it.
 */
export const UI_PADDINGS = {
  card: 'var(--ui-space-card-y) var(--ui-space-card-x)',
  'card-header': 'var(--ui-space-card-y) var(--ui-space-card-x) var(--ui-space-card-head)',
  tile: 'var(--ui-space-tile-y) var(--ui-space-tile-x)',
  inset: 'var(--ui-space-inset-y) var(--ui-space-inset-x)',
} as const;

export const UI_SPACING = Object.fromEntries(
  UI_SPACES.map((name) => [name, `var(--ui-space-${name})`]),
) as Record<(typeof UI_SPACES)[number], string>;
