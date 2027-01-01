import { createRatchetRule } from "./ui-chrome-ratchet.js";
import { wordsIn } from "./ui-chrome-text.js";

const INPUTS = new Set(["Input", "input"]);
const BUTTONS = new Set(["Button", "button"]);
// Exact names: lucide-react has a `ListFilter` icon.
const TOOLBAR = new Set([
  "ListToolbarSurface",
  "ListToolbarRow",
  "ListToolbarEnd",
  "ListFilterPanel",
  "ListFilterRow",
]);
const SEARCH_WORDS = ["search", "filter", "filters", "find"];
const CLEAR_WORDS = ["reset", "clear"];
const FILTER_WORDS = ["filter", "filters", "search"];

// The two buttons an empty list needs: they give back what a list controller of the same file holds.
const RESET = "reset";
const EMPTY_SEARCH = "search.setDraft";

const elementName = (node) => node.openingElement.name.name;

function insideToolbar(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === "JSXElement" && TOOLBAR.has(elementName(current))) return true;
  }
  return false;
}

/** `list.search?.setDraft` as { object: "list", path: "search.setDraft" }. */
function memberPath(node) {
  const names = [];
  let current = node;
  while (current.type === "MemberExpression" || current.type === "ChainExpression") {
    if (current.type === "MemberExpression") {
      if (current.computed) return null;
      names.unshift(current.property.name);
      current = current.object;
    } else current = current.expression;
  }
  return current.type === "Identifier" ? { object: current, path: names.join(".") } : null;
}

/** What a click runs, if it is one call: `list.reset`, `() => list.reset()`, `() => list.search?.setDraft('')`. */
function clickTarget(handler) {
  if (handler?.type !== "ArrowFunctionExpression") return handler && memberPath(handler);
  const call = handler.body.type === "ChainExpression" ? handler.body.expression : handler.body;
  const target = call.type === "CallExpression" ? memberPath(call.callee) : null;
  if (target?.path === RESET && call.arguments.length === 0) return target;
  const emptiesSearch = call.arguments?.length === 1 && call.arguments[0].value === "";
  return target?.path === EMPTY_SEARCH && emptiesSearch ? target : null;
}

export default createRatchetRule({
  name: "ui-list-filter",
  description: "Disallow new hand-made search fields and clear-filters buttons on list screens",
  pattern: "Hand-made list filter control",
  sharedControl:
    "`ListFilterToolbar` from @alga-psa/ui/components with `useListController`",
  section: "list-filters",
  visitors(context, add) {
    const { visitorKeys } = context.sourceCode;
    // Filters usually come before the table, so they wait here until one is seen.
    let pending = [];
    let hasTable = false;

    const attributeWords = (node, names) =>
      node.openingElement.attributes
        .filter((attribute) => attribute.type === "JSXAttribute" && names.includes(attribute.name.name))
        .flatMap((attribute) => (attribute.value ? wordsIn(attribute.value, visitorKeys) : []));

    const isListController = (identifier) => {
      for (let scope = context.sourceCode.getScope(identifier); scope; scope = scope.upper) {
        const variable = scope.set.get(identifier.name);
        if (!variable) continue;
        const { type, id, init } = variable.defs[0]?.node ?? {};
        return (
          type === "VariableDeclarator" &&
          id.type === "Identifier" &&
          init?.type === "CallExpression" &&
          init.callee.name === "useListController"
        );
      }
      return false;
    };

    const clearsListController = (node) => {
      const click = node.openingElement.attributes.find((attribute) => attribute.name?.name === "onClick");
      const handler = click?.value?.expression;
      const target = clickTarget(handler);
      if (!target || (target.path !== RESET && handler.type !== "ArrowFunctionExpression")) return false;
      return isListController(target.object);
    };

    const isSearchField = (node) =>
      attributeWords(node, ["type"]).includes("search") ||
      attributeWords(node, ["placeholder"]).some((word) => SEARCH_WORDS.includes(word));

    const isClearButton = (node) => {
      const words = [
        ...attributeWords(node, ["id", "aria-label", "title"]),
        ...node.children.flatMap((child) => wordsIn(child, visitorKeys)),
      ];
      return (
        words.some((word) => CLEAR_WORDS.includes(word)) &&
        words.some((word) => FILTER_WORDS.includes(word))
      );
    };

    return {
      JSXElement(node) {
        const name = elementName(node);
        if (name === "DataTable") {
          hasTable = true;
          pending.forEach(add);
          pending = [];
          return;
        }
        const counted =
          name === "SearchInput" ||
          (INPUTS.has(name) && isSearchField(node)) ||
          (BUTTONS.has(name) && isClearButton(node) && !clearsListController(node));
        if (!counted || insideToolbar(node)) return;
        if (hasTable) add(node);
        else pending.push(node);
      },
    };
  },
});
