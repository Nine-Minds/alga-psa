import { canBe } from "./ui-chrome-text.js";

const CONVERSIONS = new Set(["Number", "parseInt", "parseFloat"]);

function isNumberConversion({ callee }) {
  if (callee.type === "Identifier") return CONVERSIONS.has(callee.name);
  return (
    callee.type === "MemberExpression" &&
    callee.object.name === "Number" &&
    ["parseInt", "parseFloat"].includes(callee.property.name)
  );
}

function hasAttribute(element, name, text) {
  return element.attributes.some(
    (attribute) => attribute.type === "JSXAttribute" && attribute.name.name === name && canBe(attribute.value, text),
  );
}

// No baseline: every hand-made number field is an error.
export default {
  meta: {
    type: "problem",
    docs: { description: "Disallow hand-made number fields", recommended: true },
    schema: [],
    messages: {
      found:
        'Hand-made number field (type="number", inputMode="decimal", or typed text turned into a number). ' +
        "Use `NumericInput` from @alga-psa/ui/components/NumericInput, or `CurrencyInput` for money. " +
        "See docs/ui/design_guidelines.md#number-fields.",
    },
  },

  create(context) {
    return {
      "JSXOpeningElement[name.name=/^[Ii]nput$/]"(node) {
        if (hasAttribute(node, "type", "number") || hasAttribute(node, "inputMode", "decimal")) {
          context.report({ node, messageId: "found" });
        }
      },

      // event.target.value anywhere inside the first argument of a conversion.
      'MemberExpression[property.name="value"]'(node) {
        const object = node.object.type === "TSAsExpression" ? node.object.expression : node.object;
        if (!["target", "currentTarget"].includes(object.property?.name)) return;
        for (let child = node, { parent } = node; parent; child = parent, parent = parent.parent) {
          if (/Function|Statement|^JSX/.test(parent.type)) return;
          if (parent.type === "CallExpression" && parent.arguments[0] === child && isNumberConversion(parent)) {
            context.report({ node: parent, messageId: "found" });
            return;
          }
        }
      },
    };
  },
};
