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

### `ui-back-nav`, `ui-create-button`, `ui-list-filter`, `ui-list-spacing`, `ui-overlay-spacing`, `ui-page-heading`, `ui-page-spacing`, `ui-raw-button`, `ui-raw-number-field`, `ui-record-spacing`, `ui-settings-group`, `ui-settings-spacing`, `ui-view-switcher-class`

Stop new hand-made back controls, `<h1>` page titles, raw `<button>` elements, and search fields or clear-filters buttons above a `DataTable`, in `.tsx` files outside `packages/ui` and `packages/ui-kit`. `ui-settings-group` looks at settings screens only; see [below](#ui-settings-group). `ui-list-spacing` looks at every file that renders `<ListPage>` and counts margin, padding and gap classes with a number, and control heights with a number (`h-7` to `h-12`), instead of the named steps. Four more rules count the same classes on all other screens; see [below](#the-spacing-rules). `ui-view-switcher-class` counts each `<ViewSwitcher>` whose `className` sets a colour, border, height or text size. `ui-create-button` counts a button with a hand-placed plus, an icon or a typed `+ `, instead of `CreateButton`; icons like `UserPlus` do not count. `ui-raw-number-field` reports `<Input>` and `<input>` with `type="number"` or `inputMode="decimal"`, also as one side of a condition (`type={isCount ? 'number' : 'text'}`), and calls that turn `event.target.value` into a number (`Number`, `parseInt`, `parseFloat`), instead of `NumericInput` or `CurrencyInput`.

`ui-raw-number-field` has no baseline: every occurrence is an error. The other rules are ratchets. Each counts its occurrences in a file and compares the count with that file's ceiling in `ui-chrome-baseline.json`; a file that is not listed has a ceiling of zero. A count above the ceiling fails, and so does one below it, until the ceiling is lowered:

```bash
npm run lint:ui-chrome:baseline                   # lower ceilings to match the tree
npm run lint:ui-chrome:baseline -- --allow-raise  # moved files and reviewed exceptions
npm run lint:ui-chrome:check                      # dead entries and comments that switch a rule off
```

`ui-chrome-ratchet.js` holds the shared logic of the ratchets. `ui-chrome-scope.js` holds the file scope and says which rules are ratchets.

**Documentation**: See [Page chrome](../docs/ui/design_guidelines.md#page-chrome) for the rules and the exception path, [List filters](../docs/ui/design_guidelines.md#list-filters) for `ui-list-filter`, [Number fields](../docs/ui/design_guidelines.md#number-fields), and [View switcher](../docs/ui/design_guidelines.md#view-switcher) for the look of the switcher.

#### The spacing rules

Five rules count the same classes: a margin, padding, gap or control height with a number in place of a named step. They differ in where they look:

| Rule | Counts classes |
|---|---|
| `ui-list-spacing` | In a file that renders `<ListPage>`, its dialogs included |
| `ui-overlay-spacing` | Inside a dialog, wizard or drawer of any other file: under an element whose name ends in `Dialog` or `Drawer`, or in one of their parts such as `DialogFooter` |
| `ui-record-spacing` | In a file that renders `<RecordPage>`, `<RecordHeading>` or `<BentoBoard>`, outside its overlays |
| `ui-settings-spacing` | Inside a `<SettingsSection>`, outside its overlays |
| `ui-page-spacing` | Everywhere else. Only the UI kit test page is left out, because it shows raw sizes on purpose |

`ui-overlay-spacing` and `ui-page-spacing` have no list of files and no way for a screen to opt out. They read one file at a time: a form that a dialog draws from another file is counted by `ui-page-spacing`.

`ui-padding-name` reports `card`, `card-header` and `tile` used with anything but `p-` (`pt-card`, `py-tile`, `gap-card`): each holds the padding of a whole box, so on one side the CSS is invalid and the distance is 0. It has no baseline and checks `packages/ui` too.

#### `ui-settings-group`

Stops hand-made groups on settings screens. It counts:

- `CardHeader`, `CardTitle`, `CardDescription`, `<h2>` and `<h3>`: use `SettingsSection`.
- `<h4>`, `<h5>` and `<h6>`: use `SettingsPart`. Inside a dialog, drawer or alert they are not judged by this rule and belong to the dialogs and forms rules.
- A `SettingsSection` without a `description`, or with an empty one. A spread (`{...props}`) counts as a description.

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
