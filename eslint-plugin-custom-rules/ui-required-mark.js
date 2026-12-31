import { createRatchetRule } from "./ui-chrome-ratchet.js";
import { stringValue } from "./ui-chrome-text.js";

export default createRatchetRule({
  name: "ui-required-mark",
  description: "Disallow new hand-typed required marks",
  pattern: "Hand-typed required mark (`*`)",
  sharedControl: "the field's `required` prop, or `required` on `Label`,",
  section: "dialogs-and-forms",
  visitors(_context, add) {
    const addStar = (node) => {
      if (stringValue(node).trim() === "*") add(node);
    };
    return {
      JSXText: addStar,
      "JSXElement > JSXExpressionContainer > Literal": addStar,
    };
  },
});
