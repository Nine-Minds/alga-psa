import { attributeCanBe } from "./ui-chrome-text.js";

// No baseline: every raw tick box and radio is an error.
export default {
  meta: {
    type: "problem",
    docs: { description: "Disallow raw checkboxes and radios", recommended: true },
    schema: [],
    messages: {
      found:
        'Raw tick box or radio (type="checkbox" or type="radio"). ' +
        "Use `Checkbox`, `Switch`, `RadioGroup` or, in a table row or a card, `Radio` from @alga-psa/ui/components. " +
        "See docs/ui/design_guidelines.md#tick-boxes-radios-and-switches.",
    },
  },

  create(context) {
    return {
      "JSXOpeningElement[name.name=/^[Ii]nput$/]"(node) {
        if (attributeCanBe(node, "type", "checkbox") || attributeCanBe(node, "type", "radio")) {
          context.report({ node, messageId: "found" });
        }
      },
    };
  },
};
