import { createRatchetRule } from "./ui-chrome-ratchet.js";
import { staticString } from "./ui-chrome-text.js";

// One class token that sets a typeface, behind any variant. `font-[600]` is a weight.
const FAMILY_CLASS = /(?<![^\s"'`:!])font-(?:mono|serif|\[(?!\d)[^\s\]]+\])(?![^\s"'`])/g;

function alwaysInherits(value) {
  switch (value.type) {
    case "TSAsExpression":
    case "TSSatisfiesExpression":
      return alwaysInherits(value.expression);
    case "ConditionalExpression":
      return alwaysInherits(value.consequent) && alwaysInherits(value.alternate);
    default:
      return staticString(value) === "inherit";
  }
}

export default createRatchetRule({
  name: "ui-typeface",
  description: "Disallow typefaces set by a screen",
  pattern: "Typeface set by hand (`font-mono`, `font-serif`, `font-[…]`, `fontFamily`, or a raw `<code>`, `<pre>`, `<kbd>` or `<samp>`)",
  sharedControl:
    "`Code`, `CodeBlock` or `KeyCap` from @alga-psa/ui/components/Code, the class `font-code` or `font-identifier`, or `tabular-nums` for numbers",
  section: "typeface",
  visitors(context, add) {
    const source = context.sourceCode;
    const addClasses = (node) => {
      // TemplateElement ranges include the leading delimiter and the closing ` or ${.
      const template = node.type === "TemplateElement";
      const text = template ? node.value.raw : source.getText(node);
      for (const match of text.matchAll(FAMILY_CLASS)) {
        const start = node.range[0] + (template ? 1 : 0) + match.index;
        const range = [start, start + match[0].length];
        add({ range, loc: { start: source.getLocFromIndex(range[0]), end: source.getLocFromIndex(range[1]) } });
      }
    };
    return {
      Literal: addClasses,
      TemplateElement: addClasses,
      // The browser sets these four in monospace, without any class.
      "JSXOpeningElement[name.name=/^(code|pre|kbd|samp)$/]": add,
      ObjectExpression(node) {
        for (const property of node.properties) {
          if ((property.key?.name ?? property.key?.value) !== "fontFamily") continue;
          if (!alwaysInherits(property.value)) add(property);
        }
      },
    };
  },
});
