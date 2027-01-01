# Custom ESLint Rules

This directory contains custom ESLint rules specific to the AlgaPSA project.

## Available Rules

### `migration-filename`

Enforces proper naming conventions for database migration files.

**Purpose**: Ensures all database migrations follow the `yyyymmddhhmm_description.cjs` naming pattern and prevents future-dated migrations.

**Documentation**: See [migration-filename.md](./migration-filename.md) for detailed information.

**Example violations**:
```bash
# Wrong format (14 digits instead of 12)
server/migrations/20241002132600_add_tax_rates_tables.cjs
# Error: Migration file must be named with yyyymmddhhmm prefix

# Future timestamp
server/migrations/202511011001_create_extension_storage_tables.cjs
# Error: Migration file has a timestamp in the future (2025-11-01 14:01)
```

### `map-return-type`

Validates return type annotations for map functions.

### `check-required-props`

Ensures required props are defined in React components.

### `no-legacy-ext-imports`

Prevents imports from legacy extension system paths, enforcing use of v2 APIs.

### `ui-back-nav`, `ui-control-size`, `ui-create-button`, `ui-dialog-footer`, `ui-dialog-heading`, `ui-editor-look`, `ui-error-text`, `ui-list-filter`, `ui-list-spacing`, `ui-list-view-control`, `ui-native-date`, `ui-overlay-spacing`, `ui-page-heading`, `ui-page-spacing`, `ui-raw-button`, `ui-raw-choice`, `ui-raw-label`, `ui-raw-number-field`, `ui-record-spacing`, `ui-required-mark`, `ui-route-page-edge`, `ui-settings-group`, `ui-settings-spacing`, `ui-typeface`, `ui-view-switcher-class`

Stop new hand-made back controls, `<h1>` page titles, raw `<button>` elements, and search fields or clear-filters buttons above a `DataTable`, in `.tsx` files outside `packages/ui` and `packages/ui-kit`. `ui-settings-group` looks at settings screens only; see [below](#ui-settings-group). `ui-list-spacing` looks at every file that renders `<ListPage>` and counts margin, padding and gap classes with a number, and control heights with a number (`h-7` to `h-12`, any height in px, and one in rem or em up to `3rem`), instead of the named steps. `ui-list-view-control` counts what `ListViewMenu` replaces: a button in a `DropdownMenuTrigger` or `PopoverTrigger` that speaks of columns or says only "View", and every `ViewDensityControl`; it leaves out `packages/list-views` and does not see a label that comes from a prop or another file. `ui-view-switcher-class` counts each `<ViewSwitcher>` whose `className` sets a colour, border, height or text size. `ui-create-button` counts a button with a hand-placed plus, an icon or a typed `+ `, instead of `CreateButton`; icons like `UserPlus` do not count. `ui-raw-number-field` reports `<Input>` and `<input>` with `type="number"` or `inputMode="decimal"`, also as one side of a condition (`type={isCount ? 'number' : 'text'}`), and calls that turn `event.target.value` into a number (`Number`, `parseInt`, `parseFloat`), instead of `NumericInput` or `CurrencyInput`. `ui-native-date` reports `<Input>` and `<input>` with a `type` that is, or can be, `date`, `datetime-local`, `time`, `month` or `week`, instead of `DatePicker`, `DateTimePicker`, `TimePicker` or `MonthSelect`. `ui-raw-choice` reports `<Input>` and `<input>` with `type="checkbox"` or `type="radio"`. It checks both branches of a condition and matches strings and static templates regardless of case. `ui-typeface` counts every typeface a screen sets itself; see [below](#ui-typeface). The rules for dialogs and forms are [below](#dialogs-and-forms). `ui-list-spacing` and four more rules count raw spacing classes on every screen; see [below](#the-spacing-rules).

`ui-control-size`, `ui-list-spacing`, `ui-native-date`, `ui-raw-choice`, `ui-raw-number-field`, `ui-record-spacing`, `ui-route-page-edge` and `ui-settings-spacing` have no baseline: every occurrence is an error. The other rules are ratchets. Each counts its occurrences in a file and compares the count with that file's ceiling in `ui-chrome-baseline.json`; a file that is not listed has a ceiling of zero. A count above the ceiling fails, and so does one below it, until the ceiling is lowered:

```bash
npm run lint:ui-chrome:baseline                   # lower ceilings to match the tree
npm run lint:ui-chrome:baseline -- --allow-raise  # moved files and reviewed exceptions
npm run lint:ui-chrome:check                      # dead entries and comments that switch a rule off
```

`--allow-raise` does not raise `ui-page-spacing` or `ui-overlay-spacing`: their ceilings only fall, for a moved file too.

`ui-chrome-ratchet.js` holds the shared logic of the ratchets. `ui-chrome-scope.js` holds the file scope and says which rules are ratchets and which of those are closed (`UI_CLOSED_RATCHETS`).

**Documentation**: See [Page chrome](../docs/ui/design_guidelines.md#page-chrome) for the rules and the exception path, [List filters](../docs/ui/design_guidelines.md#list-filters) for `ui-list-filter`, [List view control](../docs/ui/design_guidelines.md#list-view-control), [Dialogs and forms](../docs/ui/design_guidelines.md#dialogs-and-forms), [Number fields](../docs/ui/design_guidelines.md#number-fields), [Date and time fields](../docs/ui/design_guidelines.md#date-and-time-fields), [Tick boxes, radios and switches](../docs/ui/design_guidelines.md#tick-boxes-radios-and-switches), [Typeface](../docs/ui/design_guidelines.md#typeface), and [View switcher](../docs/ui/design_guidelines.md#view-switcher) for the look of the switcher.

#### Dialogs and forms

Six ratchets stop new hand-made parts of a form. They look at every linted file.

| Rule | Counts |
|---|---|
| `ui-error-text` | `<p>`, `<span>`, `<div>`, `<small>`, `<ul>` or `<li>` with a red text class (`text-red-*`, `text-rose-*`, `text-destructive`, `text-error`, `text-danger` or one of their colour variables, behind any variant) that speaks of an error. It does when it has `role="alert"`, or when "error", "invalid" or "validat" stands in its `id`, in the nearest condition around it, or in a name or text inside it. |
| `ui-required-mark` | A `*` alone as JSX text, or `{'*'}`. |
| `ui-dialog-footer` | `<DialogFooter>` without `<FormActions>` in it; the `footer` of an element whose name ends in `Dialog`, inline or in a variable of the same file, without `<FormActions>`; a `<div>` with `justify-end` or `justify-between` in a dialog's body that holds a Cancel or Close button. `ConfirmationDialog` is left out. |
| `ui-dialog-heading` | `<h1>` to `<h6>`, `CardHeader`, `CardTitle`, `CardDescription` and `DialogTitle` inside a dialog, drawer or alert. |
| `ui-raw-label` | `<label>`. |
| `ui-editor-look` | Each class in a string that names `.bn-editor` or `.editor-paper`. |

**What they cannot see.** `ui-error-text` misses an error that is called something else ("problem", "message"), and it does not look at buttons, table cells, headings or components. `ui-dialog-footer` skips a footer that comes from a prop, an import or a function call. `ui-dialog-heading` misses a heading that a component from another file draws in the dialog.

The helpers that read text, names and attributes from the syntax tree are in `ui-chrome-text.js`.

#### The spacing rules

Five rules look for the same classes: a margin, padding, gap or control height with a number in place of a named step. The height of an `<img>`, and of an icon that sets the same width, passes. So does a height above `3rem` that is written in rem: it is a pane, not a control, and has no named step. They differ in where they look:

| Rule | Counts classes |
|---|---|
| `ui-list-spacing` | In a file that renders `<ListPage>`, its dialogs included |
| `ui-overlay-spacing` | Inside a dialog, wizard or drawer of any other file: under an element whose name ends in `Dialog` or `Drawer`, or in one of their parts such as `DialogFooter` |
| `ui-record-spacing` | In a file that renders `<RecordPage>`, `<RecordHeading>` or `<BentoBoard>`, outside its overlays |
| `ui-settings-spacing` | Inside a `<SettingsSection>`, outside its overlays |
| `ui-page-spacing` | Everywhere else. Only the UI kit test page is left out, because it shows raw sizes on purpose |

`ui-overlay-spacing` and `ui-page-spacing` have no list of files and no way for a screen to opt out. They read one file at a time: a form that a dialog draws from another file is counted by `ui-page-spacing`.

`ui-control-size` reports a size that a screen sets on a shared control: a height or padding class in any `*className` prop, and `height`, `minHeight` or `padding*` in `style`. It covers `Button`, `CreateButton`, every component whose name ends in `Input`, `Select` or `Picker`, `TextArea`, `DateTimeField`, `Card` and its parts, `Dialog` and `Drawer`. The message names the prop to use. `Card` takes `p-card`, `p-tile` and `p-empty` and no other padding. A class behind `[&_svg]:` reaches a child and passes. `min-h-0` on a card or its parts passes: it is no size, it lets a card that scrolls inside itself shrink. The rule checks `packages/ui` too, but not the mobile app (React Native) and the SDK samples (extensions).

`ui-route-page-edge` looks at every `page.tsx` and `layout.tsx` under `server/src/app` and `ee/server/src/app`, test pages included. It reports padding with a number, and `container`, on the outermost box of the default export: the shell already gives the page its edge. It does not follow a component from another file.

These two rules and the five spacing rules look at what a class or style may turn out to be, not only at what is written in the element. They take both sides of a condition and follow constants, objects, lookups, helpers, `useMemo` and spread props of the same file (`valuesOf` and `classesOf` in `ui-chrome-text.js`). A class that several elements share is reported once, where it is written. They do not see a value from another file or from a parameter.

`ui-padding-name` reports `card`, `card-header`, `tile` and `inset` used with anything but `p-` (`pt-card`, `py-tile`, `gap-card`): each holds the padding of a whole box, so on one side the CSS is invalid and the distance is 0. It has no baseline and checks `packages/ui` too.

#### `ui-typeface`

Counts, with a ceiling of zero in every file:

- The class tokens `font-mono`, `font-serif` and `font-[…]` in strings and template parts, including tokens next to substitutions and behind variants. `font-[600]` is a weight and passes.
- A `fontFamily` in an object, unless every branch resolves to `inherit`.
- `<code>`, `<pre>`, `<kbd>` and `<samp>`, because the browser sets them in monospace without a class.

`font-code` and `font-identifier` pass, and so do `Code`, `CodeBlock` and `KeyCap`.

**What it cannot see.** It does not know what the text is: a sentence inside `Code` or an amount with `font-identifier` passes. It does not read `.css` or `.ts` files, nor HTML inside a string.

#### `ui-settings-group`

Stops hand-made groups on settings screens. It counts:

- `CardHeader`, `CardTitle`, `CardDescription`, `<h2>` and `<h3>`: use `SettingsSection`.
- `<h4>`, `<h5>` and `<h6>`: use `SettingsPart`.
- A `SettingsSection` without a `description`, or with an empty one. A spread (`{...props}`) counts as a description.

Inside a dialog, drawer or alert it counts only the last of these. Headings and card headers there belong to `ui-dialog-heading`, on every screen.

A file is a settings screen when its path is in `SETTINGS_FILE` (settings, profile and account folders, and two folders of settings forms), or when it uses a component of the settings layout: `SettingsSections`, `SettingsSection`, `SettingsPageFrame`, `SettingsField`, `SettingsSwitchField`, `SettingsPart`, `SettingsRow`, `SettingsFacts` or `SettingsFact`. The UI kit test page (`server/src/app/msp/test`) is left out, because it shows hand-made cards on purpose.

**What it cannot see.** The rule reads one file at a time. When a settings screen draws a child component from another file, and that file is outside the settings folders and uses no layout component, a heading in it is not counted. `ClientLocations`, `CoManagedPoolEditor`, `TaxRateDetailPanel` and `BoardHeader` are such files.

A check for them belongs in `scripts/ui-chrome-baseline.mjs --check`, which already lists every linted file. It would:

1. Take the files that `ui-settings-group` treats as settings screens and resolve their imports, static and dynamic, through path aliases and barrel files.
2. Keep the imported components that the screen draws.
3. Fail when such a file holds a counted element and is neither a settings screen itself nor on a short list of exceptions with reasons (dialogs, drawers, notification cards).

## Testing

Each rule has an accompanying test file (`.test.js`) that validates its behavior:

```bash
node eslint-plugin-custom-rules/migration-filename.test.js
```

## Adding New Rules

1. Create a new `.js` file in this directory with your rule implementation
2. Export an object with `meta` and `create` properties
3. Add the rule to `index.js`:
   ```javascript
   import myNewRule from "./my-new-rule.js";

   export default {
     rules: {
       // ... existing rules
       "my-new-rule": myNewRule,
     },
   };
   ```
4. Configure the rule in the main `eslint.config.js`
5. Create a test file to validate the rule's behavior
6. Document the rule in a markdown file

## Rule Structure

Each rule should follow this structure:

```javascript
export default {
  meta: {
    type: "problem", // or "suggestion" or "layout"
    docs: {
      description: "Brief description of what the rule does",
      recommended: true,
    },
    schema: [], // JSON schema for rule options
    messages: {
      messageId: "Error message template with {{placeholders}}",
    },
  },

  create(context) {
    return {
      // AST node visitors
      NodeType(node) {
        // Rule logic
        if (violation) {
          context.report({
            node,
            messageId: "messageId",
            data: {
              placeholder: "value",
            },
          });
        }
      },
    };
  },
};
```

## Resources

- [ESLint Rule API Documentation](https://eslint.org/docs/latest/extend/custom-rules)
- [AST Explorer](https://astexplorer.net/) - Visualize JavaScript AST
- [ESTree Spec](https://github.com/estree/estree) - AST node type specifications
