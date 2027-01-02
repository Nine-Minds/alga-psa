import noDirectRedisImport from "./no-direct-redis-import.js";
import mapReturnType from "./map-return-type.js";
import checkRequiredProps from "./check-required-props.js";
import noLegacyExtImports from "./no-legacy-ext-imports.js";
import migrationFilename from "./migration-filename.js";
import noFeatureToFeatureImports from "./no-feature-to-feature-imports.js";
import uiBackNav from "./ui-back-nav.js";
import uiControlSize from "./ui-control-size.js";
import uiCreateButton from "./ui-create-button.js";
import uiDialogFooter from "./ui-dialog-footer.js";
import uiDialogHeading from "./ui-dialog-heading.js";
import uiEditorLook from "./ui-editor-look.js";
import uiErrorText from "./ui-error-text.js";
import uiListFilter from "./ui-list-filter.js";
import uiListSpacing from "./ui-list-spacing.js";
import uiListViewControl from "./ui-list-view-control.js";
import uiNativeDate from "./ui-native-date.js";
import uiOverlaySpacing from "./ui-overlay-spacing.js";
import uiPaddingName from "./ui-padding-name.js";
import uiPageHeading from "./ui-page-heading.js";
import uiPageSpacing from "./ui-page-spacing.js";
import uiRawButton from "./ui-raw-button.js";
import uiRawChoice from "./ui-raw-choice.js";
import uiRawLabel from "./ui-raw-label.js";
import uiRawNumberField from "./ui-raw-number-field.js";
import uiRecordSpacing from "./ui-record-spacing.js";
import uiRequiredMark from "./ui-required-mark.js";
import uiRoutePageEdge from "./ui-route-page-edge.js";
import uiSettingsGroup from "./ui-settings-group.js";
import uiSettingsSpacing from "./ui-settings-spacing.js";
import uiTableColumnFixedWidth from "./ui-table-column-fixed-width.js";
import uiTableColumnKind from "./ui-table-column-kind.js";
import uiTableColumnPercent from "./ui-table-column-percent.js";
import uiTypeface from "./ui-typeface.js";
import uiViewSwitcherClass from "./ui-view-switcher-class.js";

export default {
  rules: {
    "map-return-type": mapReturnType,
    "no-direct-redis-import": noDirectRedisImport,
    "check-required-props": checkRequiredProps,
    "no-legacy-ext-imports": noLegacyExtImports,
    "no-feature-to-feature-imports": noFeatureToFeatureImports,
    "migration-filename": migrationFilename,
    "ui-back-nav": uiBackNav,
    "ui-control-size": uiControlSize,
    "ui-create-button": uiCreateButton,
    "ui-dialog-footer": uiDialogFooter,
    "ui-dialog-heading": uiDialogHeading,
    "ui-editor-look": uiEditorLook,
    "ui-error-text": uiErrorText,
    "ui-list-filter": uiListFilter,
    "ui-list-spacing": uiListSpacing,
    "ui-list-view-control": uiListViewControl,
    "ui-native-date": uiNativeDate,
    "ui-overlay-spacing": uiOverlaySpacing,
    "ui-padding-name": uiPaddingName,
    "ui-page-heading": uiPageHeading,
    "ui-page-spacing": uiPageSpacing,
    "ui-raw-button": uiRawButton,
    "ui-raw-choice": uiRawChoice,
    "ui-raw-label": uiRawLabel,
    "ui-raw-number-field": uiRawNumberField,
    "ui-record-spacing": uiRecordSpacing,
    "ui-required-mark": uiRequiredMark,
    "ui-route-page-edge": uiRoutePageEdge,
    "ui-settings-group": uiSettingsGroup,
    "ui-settings-spacing": uiSettingsSpacing,
    "ui-table-column-fixed-width": uiTableColumnFixedWidth,
    "ui-table-column-kind": uiTableColumnKind,
    "ui-table-column-percent": uiTableColumnPercent,
    "ui-typeface": uiTypeface,
    "ui-view-switcher-class": uiViewSwitcherClass,
  },
};
