import { createRatchetRule } from "./ui-chrome-ratchet.js";
import { attributesOf, classesOf } from "./ui-chrome-text.js";

// The page selects itself: whoever renders the list page frame follows the list page rules.
const LIST_PAGE = /<ListPage[\s>]/;
export const isListPage = (context) => LIST_PAGE.test(context.sourceCode.text);

const AMOUNT = String.raw`(?:\d*\.?\d+|\[[^\]\s]+\])`;
const RAW_CLASS = new RegExp(
  "^" +
    // Variants, the important mark and a minus sign: `sm:hover:`, `[&>div]:`, `!`, `-`.
    String.raw`(?:(?:[\w/@-]+(?:\[[^\]\s]*\])?|\[[^\]\s]*\]):)*!?-?` +
    "(?:" +
    [
      String.raw`(?:m|p)[xytrbles]?-${AMOUNT}`,
      String.raw`gap(?:-[xy])?-${AMOUNT}`,
      String.raw`space-[xy]-${AMOUNT}`,
      // Control heights only: h-3 to h-6 are icon sizes, h-14 and more are not controls.
      // In rem, up to 3rem (h-12): a taller box is a pane, whose height has no named step.
      String.raw`(?:min-)?h-(?:[7-9]|1[0-2]|\[[\d.]+px\]|\[(?:[0-2]?\.\d+|[0-2]|3(?:\.0+)?)r?em\])`,
    ].join("|") +
    ")$",
);
const ZERO = /-(?:0+(?:\.0+)?|\[0(?:px|rem)?\])$/;

/** The raw spacing and control height classes in a class string, with their offsets. */
export function rawSpacingClasses(text) {
  return [...text.matchAll(/\S+/g)]
    .filter(([name]) => RAW_CLASS.test(name) && !ZERO.test(name))
    .map((match) => ({ name: match[0], index: match.index }));
}

// `<Mail className="h-8 w-8" />`, `<img className="h-10 w-auto" />`: the size of a picture, not of a control.
// A placeholder stands in for a control.
const isPictureHeight = (source, node, name, element) => {
  const [, prefix, size] = name.match(/^(.*?)h-([\d.]+)$/) ?? [];
  if (!size || prefix.endsWith("min-")) return false;
  if (element?.name.name === "img") return true;
  if (!element?.selfClosing || /^[a-z]|Skeleton/.test(element.name.name ?? "")) return false;
  return source.getText(node).split(/[\s"'`]+/).includes(`${prefix}w-${size}`);
};

/**
 * Visitors that call `add` for each raw class in a `className` or a `cn()` call that `applies(node)`
 * accepts, and for each in a constant, an object or a helper of the same file that a `className` takes.
 */
export function classVisitors(context, add, applies = () => true) {
  const source = context.sourceCode;
  const seen = new Set();

  const elementOf = (node) => source.getAncestors(node).findLast(({ type }) => type === "JSXOpeningElement");

  const addClasses = (node, element = elementOf(node)) => {
    if (!applies(node)) return;
    // Blank the quotes, backticks and `${` `}` around the string, so offsets stay the same.
    const text = source.getText(node).replace(/^["'`}]|(?:["'`]|\$\{)$/g, (edge) => " ".repeat(edge.length));
    for (const { name, index } of rawSpacingClasses(text)) {
      if (isPictureHeight(source, node, name, element)) continue;
      const start = node.range[0] + index;
      if (seen.has(start)) continue;
      seen.add(start);
      const range = [start, start + name.length];
      add({ range, loc: { start: source.getLocFromIndex(range[0]), end: source.getLocFromIndex(range[1]) } });
    }
  };

  const addOwn = (node) => addClasses(node);
  return {
    JSXElement(element) {
      for (const { name, value } of attributesOf(element, source)) {
        if (!/[cC]lassName$/.test(name)) continue;
        for (const node of new Set(classesOf(value, source).map((found) => found.node))) addClasses(node, element.openingElement);
      }
    },
    "JSXAttribute[name.name=/[cC]lassName$/] Literal": addOwn,
    "JSXAttribute[name.name=/[cC]lassName$/] TemplateElement": addOwn,
    "CallExpression[callee.name=/^(cn|clsx)$/] Literal": addOwn,
    "CallExpression[callee.name=/^(cn|clsx)$/] TemplateElement": addOwn,
  };
}

/** What the spacing rules tell the author to write. */
export const NAMED_STEP =
  "the step of its relation: `head` (heading to content), `toolbar` (controls in a row), `field` (between fields), `block` (between blocks), " +
  "`fact` (lines of facts), `label` and `help` (round a field), `indent` (nested level), `p-card`, `p-tile` or `p-inset` (a box), " +
  "`h-control` (placeholder of a control)";

export default createRatchetRule({
  name: "ui-list-spacing",
  plain: true,
  section: "sizes-and-spacing",
  description: "Disallow new raw spacing and control heights on list pages",
  pattern: "Raw spacing or control height class on a list page",
  sharedControl: NAMED_STEP,
  visitors: (context, add) => (isListPage(context) ? classVisitors(context, add) : {}),
});
