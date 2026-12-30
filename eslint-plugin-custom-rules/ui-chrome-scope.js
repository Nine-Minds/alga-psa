// Where the page-chrome rules apply. Shared by eslint.config.js and
// scripts/ui-chrome-baseline.mjs so the gate and the generator cannot disagree.
export const UI_CHROME_RATCHETS = [
  "ui-back-nav",
  "ui-create-button",
  "ui-dialog-footer",
  "ui-dialog-heading",
  "ui-editor-look",
  "ui-error-text",
  "ui-list-filter",
  "ui-list-spacing",
  "ui-list-view-control",
  "ui-native-date",
  "ui-page-heading",
  "ui-raw-button",
  "ui-raw-label",
  "ui-required-mark",
  "ui-settings-group",
  "ui-view-switcher-class",
];

// No baseline: every occurrence is an error.
export const UI_CHROME_PLAIN_RULES = ["ui-raw-number-field"];

export const UI_CHROME_RULES = [...UI_CHROME_RATCHETS, ...UI_CHROME_PLAIN_RULES];

export const UI_CHROME_FILES = ["**/*.tsx"];

export const UI_CHROME_EXEMPT = [
  // The shared controls themselves live here, and SettingsTabSkeleton, which draws the settings layout
  // as a placeholder and is not a settings screen.
  "packages/ui/**",
  "packages/ui-kit/**",
  "**/*.test.tsx",
  "**/*.spec.tsx",
  "**/__tests__/**",
  "**/*.stories.tsx",
  "**/stories/**",
  "server/src/test/**",
];
