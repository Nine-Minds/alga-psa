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

/** The name in `<Name>`, undefined for `<Name.Part>`. */
export const elementName = ({ openingElement: { name } }) => (name.type === "JSXIdentifier" ? name.name : undefined);

/** The JSX attribute with this name, undefined when the element has none. */
export const attribute = (node, name) =>
  node.openingElement.attributes.find((item) => item.type === "JSXAttribute" && item.name.name === name);

/** A literal string, including a template with no substitutions. */
export function staticString(node) {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && !node.expressions.length) return node.quasis[0].value.cooked;
}

/** HTML input types and modes are case-insensitive. Either possible branch counts. */
export function canBe(value, text) {
  switch (value?.type) {
    case "JSXExpressionContainer":
    case "TSAsExpression":
    case "TSSatisfiesExpression":
      return canBe(value.expression, text);
    case "ConditionalExpression":
      return canBe(value.consequent, text) || canBe(value.alternate, text);
    case "LogicalExpression":
      return canBe(value.left, text) || canBe(value.right, text);
    default:
      return staticString(value)?.toLowerCase() === text;
  }
}

/** Whether an attribute of an opening element is `text`, or may be. */
export const attributeCanBe = (element, name, text) =>
  element.attributes.some(
    (item) => item.type === "JSXAttribute" && item.name.name === name && canBe(item.value, text),
  );

/** A node and everything under it, in source order. `skip(node)` leaves out a node with its children. */
export function nodesIn(node, visitorKeys, skip = () => false) {
  if (skip(node)) return [];
  const children = (visitorKeys[node.type] ?? []).flatMap((key) => node[key] ?? []).filter(Boolean);
  return [node, ...children.flatMap((child) => nodesIn(child, visitorKeys, skip))];
}

/** Every string under a node, joined with spaces: the classes of a `className`. */
export const textIn = (node, visitorKeys) => nodesIn(node, visitorKeys).map(stringValue).filter(Boolean).join(" ");

/** Whether an element whose name passes `test` stands at or under a node. */
export const hasElement = (node, visitorKeys, test) =>
  nodesIn(node, visitorKeys).some((child) => child.type === "JSXElement" && test(elementName(child)));

// A dialog, a drawer or an alert, by the end of the name, so that a <DrawerProvider> around a screen is not one.
const OVERLAY = /(Dialog|Drawer|Alert)(Content|Description)?$/;

/** Whether an element stands inside a dialog, a drawer or an alert of the same file. */
export function isInOverlay(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === "JSXElement" && OVERLAY.test(elementName(current) ?? "")) return true;
  }
  return false;
}
