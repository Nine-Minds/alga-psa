import { createRatchetRule } from "./ui-chrome-ratchet.js";

const CONVERSIONS = new Set(["Number", "parseInt", "parseFloat"]);

function isNumberConversion({ callee }) {
  if (callee.type === "Identifier") return CONVERSIONS.has(callee.name);
  return (
    callee.type === "MemberExpression" &&
    callee.object.name === "Number" &&
    ["parseInt", "parseFloat"].includes(callee.property.name)
  );
}

function isTypeNumber(attribute) {
  if (attribute.type !== "JSXAttribute" || attribute.name.name !== "type") return false;
  const value = attribute.value?.type === "JSXExpressionContainer" ? attribute.value.expression : attribute.value;
  return value?.type === "Literal" && value.value === "number";
}

export default createRatchetRule({
  name: "ui-raw-number-field",
  description: "Disallow new hand-made number fields",
  pattern: 'Hand-made number field (type="number", or typed text turned into a number)',
  sharedControl:
    "`NumericInput` from @alga-psa/ui/components/NumericInput, or `CurrencyInput` for money,",
  docsAnchor: "number-fields",
  visitors: (_context, add) => ({
    "JSXOpeningElement[name.name=/^[Ii]nput$/]"(node) {
      if (node.attributes.some(isTypeNumber)) add(node);
    },

    // event.target.value anywhere inside the first argument of a conversion.
    'MemberExpression[property.name="value"]'(node) {
      const object = node.object.type === "TSAsExpression" ? node.object.expression : node.object;
      if (!["target", "currentTarget"].includes(object.property?.name)) return;
      for (let child = node, { parent } = node; parent; child = parent, parent = parent.parent) {
        if (/Function|Statement|^JSX/.test(parent.type)) return;
        if (parent.type === "CallExpression" && parent.arguments[0] === child && isNumberConversion(parent)) {
          add(parent);
          return;
        }
      }
    },
  }),
});
