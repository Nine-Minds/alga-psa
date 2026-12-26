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

const elementName = (node) => node.openingElement.name.name;

function insideToolbar(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === "JSXElement" && TOOLBAR.has(elementName(current))) return true;
  }
  return false;
}

export default createRatchetRule({
  name: "ui-list-filter",
  description: "Disallow new hand-made search fields and clear-filters buttons on list screens",
  pattern: "Hand-made list filter control",
  sharedControl:
    "`ListToolbarSearchInput` and `ListToolbarResetButton` from @alga-psa/ui/components/ListToolbar",
  guideline: "list-filters",
  visitors(context, add) {
    const { visitorKeys } = context.sourceCode;
    // Filters usually come before the table, so they wait here until one is seen.
    let pending = [];
    let hasTable = false;

    const attributeWords = (node, names) =>
      node.openingElement.attributes
        .filter((attribute) => attribute.type === "JSXAttribute" && names.includes(attribute.name.name))
        .flatMap((attribute) => (attribute.value ? wordsIn(attribute.value, visitorKeys) : []));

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
          (BUTTONS.has(name) && isClearButton(node));
        if (!counted || insideToolbar(node)) return;
        if (hasTable) add(node);
        else pending.push(node);
      },
    };
  },
});
