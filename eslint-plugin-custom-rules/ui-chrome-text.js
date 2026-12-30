/** The string a node holds itself, "" when it holds none. */
export function stringValue(node) {
  if (node.type === "Literal" || node.type === "JSXText") {
    return typeof node.value === "string" ? node.value : "";
  }
  return node.type === "TemplateElement" ? node.value.cooked ?? "" : "";
}

/**
 * The lower-case words of every string under a node. Ids and translation keys are
 * split like text: "reset-filters" and "resetFilters" both give reset, filters.
 * Only strings count, never identifiers.
 */
export function wordsIn(node, visitorKeys) {
  const own = stringValue(node)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
  const children = (visitorKeys[node.type] ?? []).flatMap((key) => node[key] ?? []).filter(Boolean);
  return [...own, ...children.flatMap((child) => wordsIn(child, visitorKeys))];
}
