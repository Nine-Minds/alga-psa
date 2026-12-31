import { attribute, elementName, nodesIn } from "./ui-chrome-text.js";

// `p-6`, `sm:px-4`, `!pt-[10px]`, `container`. A named step (`pb-page-edge`) passes.
const OWN_EDGE = /^(?:[^\s:]+:)*!?(?:container|p[xytrblse]?-(?:\d*\.?\d+|\[[^\]]+\]))$/;
const ZERO = /-(?:0|\[0(?:px|rem)?\])$/;
// They draw no box, so the page's outermost box is inside them.
const NO_BOX = /^(?:Fragment|Suspense|\w*Provider|\w*Boundary)$/;
const FUNCTION = /Function(?:Declaration|Expression)$/;

/** The function behind `export default`: itself, by name, or inside a wrapper such as `memo(Page)`. */
function pageFunction(node, program) {
  if (!node) return undefined;
  if (FUNCTION.test(node.type)) return node;
  if (node.type === "CallExpression") return pageFunction(node.arguments[0], program);
  if (node.type !== "Identifier") return undefined;
  for (const statement of program.body) {
    const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type === "FunctionDeclaration" && declaration.id?.name === node.name) return declaration;
    const variable = declaration?.type === "VariableDeclaration" && declaration.declarations.find(({ id }) => id.name === node.name);
    if (variable) return pageFunction(variable.init, program);
  }
  return undefined;
}

/** The outermost boxes an expression draws. */
function outerBoxes(node) {
  switch (node?.type) {
    case "JSXFragment":
      return node.children.flatMap(outerBoxes);
    case "JSXElement": {
      const { name } = node.openingElement;
      const last = elementName(node) ?? name.property?.name ?? "";
      return NO_BOX.test(last) ? node.children.flatMap(outerBoxes) : [node];
    }
    case "JSXExpressionContainer":
    case "TSAsExpression":
      return outerBoxes(node.expression);
    case "ConditionalExpression":
      return [...outerBoxes(node.consequent), ...outerBoxes(node.alternate)];
    case "LogicalExpression":
      return [...outerBoxes(node.left), ...outerBoxes(node.right)];
    default:
      return [];
  }
}

export default {
  meta: {
    type: "problem",
    docs: { description: "Disallow a page or layout file that sets its own edge", recommended: true },
    schema: [],
    messages: {
      found:
        "`{{className}}` gives this page an edge of its own. The edge is --ui-space-page-edge and --ui-space-page-top, and the shell sets it. " +
        "Delete the class; where the shell gives none, use `pb-page-edge`, SectionPageEdge, SettingsPageFrame or PublicPage. " +
        "See docs/ui/design_guidelines.md#building-a-new-page.",
    },
  },

  create(context) {
    const { visitorKeys, ast } = context.sourceCode;

    return {
      ExportDefaultDeclaration({ declaration }) {
        const page = pageFunction(declaration, ast);
        if (!page) return;
        const returned =
          page.body.type === "BlockStatement"
            ? nodesIn(page.body, visitorKeys, (node) => FUNCTION.test(node.type))
                .filter(({ type }) => type === "ReturnStatement")
                .map(({ argument }) => argument)
            : [page.body];

        for (const box of returned.flatMap(outerBoxes)) {
          const value = attribute(box, "className")?.value;
          for (const node of value ? nodesIn(value, visitorKeys) : []) {
            const text = node.type === "Literal" ? node.value : node.type === "TemplateElement" ? node.value.raw : "";
            for (const className of String(text).split(/\s+/)) {
              if (OWN_EDGE.test(className) && !ZERO.test(className)) context.report({ node, messageId: "found", data: { className } });
            }
          }
        }
      },
    };
  },
};
