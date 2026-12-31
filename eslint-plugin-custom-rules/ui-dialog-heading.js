import { createRatchetRule } from "./ui-chrome-ratchet.js";
import { isInOverlay } from "./ui-chrome-text.js";

export default createRatchetRule({
  name: "ui-dialog-heading",
  description: "Disallow new hand-made headings inside dialogs, drawers and alerts",
  pattern: "Hand-made heading inside a dialog, drawer or alert (<h1> to <h6>, card header, card title)",
  sharedControl:
    "the `title` of `Dialog`, `AlertTitle` in an alert, or for a group of fields the section layout of the guideline",
  section: "dialogs-and-forms",
  visitors: (_context, add) => ({
    "JSXElement[openingElement.name.name=/^(h[1-6]|CardHeader|CardTitle|CardDescription|DialogTitle)$/]"(node) {
      if (isInOverlay(node)) add(node);
    },
  }),
});
