import noDirectRedisImport from "./no-direct-redis-import.js";
import mapReturnType from "./map-return-type.js";
import checkRequiredProps from "./check-required-props.js";
import noLegacyExtImports from "./no-legacy-ext-imports.js";
import migrationFilename from "./migration-filename.js";
import noFeatureToFeatureImports from "./no-feature-to-feature-imports.js";
import uiBackNav from "./ui-back-nav.js";
import uiPageHeading from "./ui-page-heading.js";
import uiRawButton from "./ui-raw-button.js";

export default {
  rules: {
    "map-return-type": mapReturnType,
    "no-direct-redis-import": noDirectRedisImport,
    "check-required-props": checkRequiredProps,
    "no-legacy-ext-imports": noLegacyExtImports,
    "no-feature-to-feature-imports": noFeatureToFeatureImports,
    "migration-filename": migrationFilename,
    "ui-back-nav": uiBackNav,
    "ui-page-heading": uiPageHeading,
    "ui-raw-button": uiRawButton,
  },
};
