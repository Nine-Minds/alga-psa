// Where the page-chrome rules and the table column rules apply. Shared by eslint.config.js and
// scripts/ui-chrome-baseline.mjs so the gate and the generator cannot disagree.
export const UI_CHROME_RATCHETS = [
  "ui-back-nav",
  "ui-create-button",
  "ui-dialog-footer",
  "ui-dialog-heading",
  "ui-editor-look",
  "ui-error-text",
  "ui-list-filter",
  "ui-list-view-control",
  "ui-overlay-spacing",
  "ui-page-heading",
  "ui-page-spacing",
  "ui-raw-button",
  "ui-raw-label",
  "ui-required-mark",
  "ui-settings-group",
  "ui-typeface",
  "ui-view-switcher-class",
];

// No baseline: every occurrence is an error.
export const UI_CHROME_PLAIN_RULES = [
  "ui-list-spacing",
  "ui-native-date",
  "ui-raw-choice",
  "ui-raw-number-field",
  "ui-record-spacing",
  "ui-settings-spacing",
];

// Ceilings that only fall, `--allow-raise` or not: the calendars and the drawing surfaces of the two
// designers keep their numbers, every other file stays at zero.
export const UI_CLOSED_RATCHETS = ["ui-overlay-spacing", "ui-page-spacing"];

export const UI_CHROME_RULES = [...UI_CHROME_RATCHETS, ...UI_CHROME_PLAIN_RULES];

export const UI_CHROME_FILES = ["**/*.tsx"];

const NOT_A_SCREEN = [
  "**/*.test.tsx",
  "**/*.spec.tsx",
  "**/__tests__/**",
  "**/*.stories.tsx",
  "**/stories/**",
  "server/src/test/**",
];

export const UI_CHROME_EXEMPT = [
  // The shared controls themselves live here, and SettingsTabSkeleton, which draws the settings layout
  // as a placeholder and is not a settings screen.
  "packages/ui/**",
  "packages/ui-kit/**",
  ...NOT_A_SCREEN,
];

export const UI_TABLE_RATCHETS = ["ui-table-column-fixed-width"];
export const UI_TABLE_RULES = [...UI_TABLE_RATCHETS, "ui-table-column-kind", "ui-table-column-percent"];

// The lists inside packages/ui are not exempt, only the table itself.
export const UI_TABLE_EXEMPT = ["packages/ui/src/components/DataTable.tsx", "packages/ui-kit/**", ...NOT_A_SCREEN];

// No baseline. packages/ui is not exempt: its own parts take the same names and the same named sizes.
export const UI_NAMED_SIZE_RULES = ["ui-control-size", "ui-padding-name"];

// The mobile app is React Native and the SDK samples are extensions: neither draws with the shared controls.
export const UI_NAMED_SIZE_EXEMPT = ["ee/mobile/**", "sdk/**", ...NOT_A_SCREEN];

export const UI_ROUTE_FILES = ["server/src/app/**/{page,layout}.tsx", "ee/server/src/app/**/{page,layout}.tsx"];

/** What eslint.config.js switches on and the baseline script counts. */
export const UI_RULE_GROUPS = [
  { files: UI_CHROME_FILES, ignores: UI_CHROME_EXEMPT, rules: UI_CHROME_RULES, ratchets: UI_CHROME_RATCHETS },
  { files: UI_CHROME_FILES, ignores: UI_TABLE_EXEMPT, rules: UI_TABLE_RULES, ratchets: UI_TABLE_RATCHETS },
  { files: UI_CHROME_FILES, ignores: UI_NAMED_SIZE_EXEMPT, rules: UI_NAMED_SIZE_RULES, ratchets: [] },
  // No baseline and no exemption for /msp/test.
  { files: UI_ROUTE_FILES, ignores: [], rules: ["ui-route-page-edge"], ratchets: [] },
];
