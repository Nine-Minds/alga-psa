import { createRatchetRule } from "./ui-chrome-ratchet.js";

// Colours, borders and heights. `h-` also matches the start of a template such as `h-${size}`.
const LOOK = /^(?:(?:bg|fill|stroke|h|min-h|max-h|size)-|(?:border|rounded|divide|outline|ring|shadow)(?:-|$))/;
// Every other `text-*` class sets a colour or a size.
const TEXT_LAYOUT = /^text-(?:left|center|right|justify|start|end|wrap|nowrap|balance|pretty|ellipsis|clip)$/;
// `dark:`, `hover:`, `[&>svg]:`, `data-[state=open]:`; a colon inside brackets does not end a prefix.
const VARIANTS = /^(?:(?:\[[^\]]*\]|[^:[\]])+:)*!?/;

function setsLook(className) {
  const utility = className.replace(VARIANTS, "");
  return LOOK.test(utility) || (utility.startsWith("text-") && !TEXT_LAYOUT.test(utility));
}

function enclosingElement(node) {
  let current = node;
  while (current.type !== "JSXElement") current = current.parent;
  return current;
}

const IN_CLASS_NAME = 'JSXOpeningElement[name.name="ViewSwitcher"] > JSXAttribute[name.name="className"]';

export default createRatchetRule({
  name: "ui-view-switcher-class",
  description: "Disallow colour, border, height and text size classes on <ViewSwitcher>",
  pattern: "Look set by the caller of <ViewSwitcher>",
  sharedControl: "the shared look, `size` for the height and layout classes only",
  section: "view-switcher",
  visitors(_context, add) {
    const check = (node, text) => {
      if (typeof text === "string" && text.split(/\s+/).some(setsLook)) add(enclosingElement(node));
    };

    return {
      [`${IN_CLASS_NAME} Literal`]: (node) => check(node, node.value),
      [`${IN_CLASS_NAME} TemplateElement`]: (node) => check(node, node.value.cooked),
    };
  },
});
