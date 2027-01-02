import { attributesOf, classesOf, elementName, nodesIn, valuesOf } from "./ui-chrome-text.js";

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

/** The outermost boxes an expression draws, also by way of a constant: `const body = <div … />`. */
const outerBoxes = (expression, sourceCode, seen = new Set()) =>
  valuesOf(expression, sourceCode, seen).flatMap((node) => {
    if (!/^JSX(?:Fragment|Element)$/.test(node.type)) return [];
    if (node.type === "JSXElement") {
      const { name } = node.openingElement;
      if (!NO_BOX.test(elementName(node) ?? name.property?.name ?? "")) return [node];
    }
    const path = new Set(seen).add(node);
    return node.children.flatMap((child) => outerBoxes(child, sourceCode, path));
  });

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
    const { sourceCode } = context;
    const { visitorKeys, ast } = sourceCode;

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

        // A constant that two returns share is reported once.
        const reported = new Set();
        for (const box of new Set(returned.flatMap((expression) => outerBoxes(expression, sourceCode)))) {
          const values = attributesOf(box, sourceCode).filter(({ name }) => name === "className");
          for (const { node, className } of values.flatMap(({ value }) => classesOf(value, sourceCode))) {
            const key = `${node.range[0]} ${className}`;
            if (!OWN_EDGE.test(className) || ZERO.test(className) || reported.has(key)) continue;
            reported.add(key);
            context.report({ node, messageId: "found", data: { className } });
          }
        }
      },
    };
  },
};
