import { createRatchetRule } from "./ui-chrome-ratchet.js";
import { classVisitors, isListPage } from "./ui-list-spacing.js";

// The end of the name is matched, so that a <DrawerProvider> around a screen is not an overlay.
const DIALOG_OR_DRAWER = /(Dialog|Drawer)(Header|Title|Description|Content|Footer)?$/;

export const isInDialogOrDrawer = (context, node) =>
  context.sourceCode
    .getAncestors(node)
    .some((ancestor) => ancestor.type === "JSXElement" && DIALOG_OR_DRAWER.test(ancestor.openingElement.name.name));

export default createRatchetRule({
  name: "ui-overlay-spacing",
  closed: true,
  description: "Disallow new raw spacing and control heights in dialogs and drawers",
  pattern: "Raw spacing or control height class in a dialog or drawer",
  sharedControl: "a named step (docs/ui/design_guidelines.md#dialogs-and-drawers), or no class where the shared Dialog or Drawer gives the distance",
  // The list page rule already counts the dialogs of a list page.
  visitors: (context, add) =>
    isListPage(context) ? {} : classVisitors(context, add, (node) => isInDialogOrDrawer(context, node)),
});
