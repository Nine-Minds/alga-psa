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

const FUNCTION = /Function(?:Declaration|Expression)$/;

/** What a call of this function may give back. */
const returnsOf = (node, visitorKeys) =>
  node.body.type === "BlockStatement"
    ? nodesIn(node.body, visitorKeys, (child) => FUNCTION.test(child.type))
        .filter(({ type, argument }) => type === "ReturnStatement" && argument)
        .map(({ argument }) => argument)
    : [node.body];

/** What a name of this file may stand for: everything that is written to it, or the function itself. */
function definitionsOf(identifier, sourceCode) {
  let scope = sourceCode.getScope(identifier);
  while (scope && !scope.set.has(identifier.name)) scope = scope.upper;
  const variable = scope?.set.get(identifier.name);
  if (!variable) return [];
  return [
    ...variable.defs.filter(({ type }) => type === "FunctionName").map(({ node }) => node),
    ...variable.references.flatMap(({ writeExpr }) => writeExpr ?? []),
  ];
}

const keyOf = ({ key, computed }) => (computed ? staticString(key) : key?.name ?? key?.value);

/**
 * The nodes an expression may turn out to be. It takes both sides of a condition and goes through the
 * constants, objects, lookups and helpers of the same file, so that a name in between hides nothing.
 * A value from another file, or from a parameter, has no node here.
 */
export function valuesOf(expression, sourceCode, seen = new Set()) {
  if (!expression || seen.has(expression)) return [];
  const path = new Set(seen).add(expression);
  const follow = (...nodes) => nodes.flatMap((node) => valuesOf(node, sourceCode, path));

  switch (expression.type) {
    case "JSXExpressionContainer":
    case "ChainExpression":
    case "TSAsExpression":
    case "TSNonNullExpression":
    case "TSSatisfiesExpression":
      return follow(expression.expression);
    case "ConditionalExpression":
      return follow(expression.consequent, expression.alternate);
    case "LogicalExpression":
      return expression.operator === "&&" ? follow(expression.right) : follow(expression.left, expression.right);
    case "Identifier":
      return follow(...definitionsOf(expression, sourceCode));
    case "MemberExpression": {
      const name = keyOf({ key: expression.property, computed: expression.computed });
      // A lookup by a name that is only known later may give any of them.
      return follow(expression.object).flatMap((object) => {
        const entries = object.type === "ObjectExpression" ? propertiesOf(object, sourceCode, path) : [];
        const named = entries.filter((entry) => name === undefined || keyOf(entry) === name);
        return follow(...named.map(({ value }) => value), ...(object.type === "ArrayExpression" ? object.elements : []));
      });
    }
    case "CallExpression": {
      const { callee } = expression;
      if (/^(?:React\.)?useMemo$/.test(sourceCode.getText(callee))) {
        return follow(expression.arguments[0]).flatMap((node) => (FUNCTION.test(node.type) ? follow(...returnsOf(node, sourceCode.visitorKeys)) : []));
      }
      const functions = callee.type === "MemberExpression" ? [] : follow(callee).filter(({ type }) => FUNCTION.test(type));
      // A call that only reads its arguments (`cn()`) stays; a helper of this file gives what it returns.
      return [expression, ...functions.flatMap((node) => follow(...returnsOf(node, sourceCode.visitorKeys)))];
    }
    default:
      return [expression];
  }
}

/** The properties of an object, those it spreads from another object of the file included. */
export const propertiesOf = (object, sourceCode, seen) =>
  object.properties.flatMap((property) =>
    property.type === "SpreadElement"
      ? valuesOf(property.argument, sourceCode, seen)
          .filter(({ type }) => type === "ObjectExpression")
          .flatMap((spread) => propertiesOf(spread, sourceCode, new Set(seen).add(spread)))
      : [property],
  );

/** Every class an expression may give, with the string node that holds it. */
export function classesOf(expression, sourceCode, seen = new Set()) {
  return valuesOf(expression, sourceCode, seen).flatMap((node) => {
    if (seen.has(node)) return [];
    const path = new Set(seen).add(node);
    const inside = (nodes) => nodes.flatMap((child) => classesOf(child, sourceCode, path));
    switch (node.type) {
      case "Literal":
      case "TemplateElement":
        return stringValue(node).split(/\s+/).filter(Boolean).map((className) => ({ node, className }));
      case "TemplateLiteral":
        return inside([...node.quasis, ...node.expressions].sort((a, b) => a.range[0] - b.range[0]));
      case "ArrayExpression":
        return inside(node.elements);
      // `cn({ "h-8": open })`
      case "ObjectExpression":
        return inside(propertiesOf(node, sourceCode, path).flatMap(({ key, value }) => [...(key.type === "Literal" ? [key] : []), value]));
      case "BinaryExpression":
        return node.operator === "+" ? inside([node.left, node.right]) : [];
      // `cn(...)`, and `[...].filter(Boolean).join(" ")`
      case "CallExpression":
        return inside([...(node.callee.type === "MemberExpression" ? [node.callee.object] : []), ...node.arguments]);
      case "SpreadElement":
        return inside([node.argument]);
      default:
        return FUNCTION.test(node.type) ? inside(returnsOf(node, sourceCode.visitorKeys)) : [];
    }
  });
}

/**
 * The attributes of an element as `{ name, value }`, with those of an object of the same file that it
 * spreads: `<Button {...chipProps} />`.
 */
export const attributesOf = ({ openingElement }, sourceCode) =>
  openingElement.attributes.flatMap((item) => {
    if (item.type === "JSXAttribute") return item.value ? [{ name: item.name.name, value: item.value }] : [];
    return valuesOf(item.argument, sourceCode)
      .filter(({ type }) => type === "ObjectExpression")
      .flatMap((object) => propertiesOf(object, sourceCode))
      .map((property) => ({ name: keyOf(property), value: property.value }));
  });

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
