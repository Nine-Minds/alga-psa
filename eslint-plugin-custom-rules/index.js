import mapReturnType from "./map-return-type.js";
import checkRequiredProps from "./check-required-props.js";
import noLegacyExtImports from "./no-legacy-ext-imports.js";
import migrationFilename from "./migration-filename.js";
import noFeatureToFeatureImports from "./no-feature-to-feature-imports.js";
import uiBackNav from "./ui-back-nav.js";
import uiCreateButton from "./ui-create-button.js";
import uiListSpacing from "./ui-list-spacing.js";
import uiListFilter from "./ui-list-filter.js";
import uiOverlaySpacing from "./ui-overlay-spacing.js";
import uiPaddingName from "./ui-padding-name.js";
import uiPageHeading from "./ui-page-heading.js";
import uiPageSpacing from "./ui-page-spacing.js";
import uiRawButton from "./ui-raw-button.js";
import uiRawNumberField from "./ui-raw-number-field.js";
import uiRecordSpacing from "./ui-record-spacing.js";
import uiSettingsGroup from "./ui-settings-group.js";
import uiSettingsSpacing from "./ui-settings-spacing.js";
import uiTableColumnFixedWidth from "./ui-table-column-fixed-width.js";
import uiTableColumnKind from "./ui-table-column-kind.js";
import uiTableColumnPercent from "./ui-table-column-percent.js";
import uiViewSwitcherClass from "./ui-view-switcher-class.js";

export default {
  rules: {
    "map-return-type": mapReturnType,
    "check-required-props": checkRequiredProps,
    "no-legacy-ext-imports": noLegacyExtImports,
    "no-feature-to-feature-imports": noFeatureToFeatureImports,
    "migration-filename": migrationFilename,
    "ui-back-nav": uiBackNav,
    "ui-create-button": uiCreateButton,
    "ui-list-spacing": uiListSpacing,
    "ui-list-filter": uiListFilter,
    "ui-overlay-spacing": uiOverlaySpacing,
    "ui-padding-name": uiPaddingName,
    "ui-page-heading": uiPageHeading,
    "ui-page-spacing": uiPageSpacing,
    "ui-raw-button": uiRawButton,
    "ui-raw-number-field": uiRawNumberField,
    "ui-record-spacing": uiRecordSpacing,
    "ui-settings-group": uiSettingsGroup,
    "ui-settings-spacing": uiSettingsSpacing,
    "ui-table-column-fixed-width": uiTableColumnFixedWidth,
    "ui-table-column-kind": uiTableColumnKind,
    "ui-table-column-percent": uiTableColumnPercent,
    "ui-view-switcher-class": uiViewSwitcherClass,
  },
};
