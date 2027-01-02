import { createRatchetRule } from "./ui-chrome-ratchet.js";
import { classVisitors, isListPage } from "./ui-list-spacing.js";
import { isInDialogOrDrawer } from "./ui-overlay-spacing.js";
import { isJudgedByRecordRule } from "./ui-record-spacing.js";
import { isJudgedBySettingsRule } from "./ui-settings-spacing.js";

// The UI kit test page shows raw sizes beside the named ones on purpose.
const NOT_A_SCREEN = /\/app\/msp\/test\//;

export default createRatchetRule({
  name: "ui-page-spacing",
  closed: true,
  description: "Disallow new raw spacing and control heights on every other screen",
  pattern: "Raw spacing or control height class",
  sharedControl: "a named step (docs/ui/design_guidelines.md#sizes-and-spacing), or no class where the shell or a shared piece gives the distance",
  // Every class that the list, record, settings and overlay rules leave: no file list, no opt-out.
  visitors: (context, add) =>
    isListPage(context) || NOT_A_SCREEN.test(context.filename.replaceAll("\\", "/"))
      ? {}
      : classVisitors(
          context,
          add,
          (node) =>
            !isInDialogOrDrawer(context, node) && !isJudgedByRecordRule(context, node) && !isJudgedBySettingsRule(context, node),
        ),
});
