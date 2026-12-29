// Where the page-chrome rules apply. Shared by eslint.config.js and
// scripts/ui-chrome-baseline.mjs so the gate and the generator cannot disagree.
export const UI_CHROME_RULES = ["ui-back-nav", "ui-create-button", "ui-list-filter", "ui-list-spacing", "ui-page-heading", "ui-raw-button", "ui-settings-group", "ui-view-switcher-class"];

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
