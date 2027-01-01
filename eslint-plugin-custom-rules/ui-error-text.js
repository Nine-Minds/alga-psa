import { createRatchetRule } from "./ui-chrome-ratchet.js";
import { attribute, elementName, nodesIn, stringValue, textIn } from "./ui-chrome-text.js";

const HOSTS = new Set(["p", "span", "div", "small", "ul", "li"]);
// Behind any variant: text-red-600, dark:text-red-400, text-destructive, text-[rgb(var(--color-destructive))].
const RED =
  /(?:^|[\s:])!?text-(?:(?:red|rose)-\d{2,3}|destructive|error|danger|\[rgb\(var\(--color-(?:destructive|error|danger|status-error)\b[^\]\s]*\])(?=\s|\/|$)/;
const ERROR_WORD = /error|invalid|validat/i;

const isClassName = (node) => node.type === "JSXAttribute" && /[cC]lassName$/.test(node.name.name);

/** The condition an element is shown under: left of `&&`, the test of a ternary or an `if`. */
function guardOf(node) {
  for (let child = node, { parent } = node; parent; child = parent, { parent } = parent) {
    if (parent.type === "LogicalExpression" && parent.right === child) return parent.left;
    if (parent.type === "ConditionalExpression" && parent.test !== child) return parent.test;
    if (parent.type === "IfStatement") return parent.test;
    // A callback, such as the one of `.map`, belongs to the expression around it. A component does not.
    if (/Function/.test(parent.type) && parent.parent.type !== "CallExpression") return null;
    if (parent.type === "JSXElement") return null;
  }
  return null;
}

export default createRatchetRule({
  name: "ui-error-text",
  description: "Disallow new hand-styled error text",
  pattern: "Hand-styled error text",
  sharedControl: "the field's `error` prop, or `Alert` for a message about the whole form,",
  section: "dialogs-and-forms",
  visitors(context, add) {
    const { visitorKeys } = context.sourceCode;

    // Names and strings, never comments or classes: errors.name, t('validation.required'), "Invalid date".
    const speaksOfError = (node) =>
      nodesIn(node, visitorKeys, isClassName).some((child) =>
        ERROR_WORD.test(/Identifier$/.test(child.type) ? child.name : stringValue(child)),
      );

    return {
      JSXElement(node) {
        if (!HOSTS.has(elementName(node))) return;
        const className = attribute(node, "className")?.value;
        if (!className || !RED.test(textIn(className, visitorKeys))) return;
        const id = attribute(node, "id")?.value;
        const guard = guardOf(node);
        if (
          attribute(node, "role")?.value?.value === "alert" ||
          (id && speaksOfError(id)) ||
          (guard && speaksOfError(guard)) ||
          node.children.some(speaksOfError)
        ) add(node);
      },
    };
  },
});
