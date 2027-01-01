import { attribute, elementName, nodesIn, staticString } from "./ui-chrome-text.js";

const BUTTON = /^(?:Create)?Button$/;
const SELECT_OR_PICKER = /(?:Select|Picker)$/;
// Three icons of lucide-react end like a field.
const TEXT_FIELD = /^(?!(?:File|Folder|TextCursor)Input$)\w*Input$/;
const CARD_PART = /^Card(?:Header|Content|Footer)$/;
const OVERLAY = /^(?:Dialog|DialogContent|Drawer|DrawerContent)$/;
const CONTROLS = [BUTTON, SELECT_OR_PICKER, TEXT_FIELD, CARD_PART, OVERLAY, /^(?:Card|TextArea|DateTimeField)$/];

// `sm:`, `hover:`, `data-[state=open]:`. A bracket at the start (`[&_svg]:h-3`) reaches a child, not the control.
const SIZE = /^(?:[\w/@-]+(?:\[[^\]]*\])?:)*!?-?((?:min-)?h|size|p[xytrblse]?)-\S+$/;
const CARD_PADDING = /^p-(?:card|tile|empty)$/;
const STYLE = /^(?:height|minHeight|padding\w*)$/;

function buttonFix(node, kind, classes) {
  const variant = attribute(node, "variant");
  if (variant && staticString(variant.value) === "link") return 'use size="inline"';
  if (classes.some((name) => /^(?:w-full|text-left)$/.test(name))) return 'use size="row"';
  if (kind === "size" || classes.some((name) => /^w-/.test(name) || name === "p-0")) return 'use size="icon", "icon-xs" or "icon-bare"';
  if (kind.startsWith("p")) return "delete it: the size step gives the padding";
  return 'use size="xs", "sm" or "lg"';
}

/** What to write instead of a height or a padding (`kind` is the class without its amount) on this control. */
function fixFor(node, name, kind, classes) {
  const isPadding = kind.startsWith("p");
  if (BUTTON.test(name)) return buttonFix(node, kind, classes);
  if (name === "Card") return "use p-card, p-tile or p-empty; the content gives a card its height";
  if (name === "CardContent" && classes.includes("p-0")) return "use the shared control's variant `flush`";
  if (OVERLAY.test(name) && !isPadding) return "use the shared control's variant `tall`";
  if (name === "TextArea" && !isPadding) return 'use minLines="few" or "many"';
  if (TEXT_FIELD.test(name) && /^p[re]$/.test(kind)) return "use trailingAdornment";
  if (TEXT_FIELD.test(name) && /^p[ls]$/.test(kind)) return "use leadingAdornment";
  if (isPadding) return "delete it: the size step gives the padding";
  return "delete it: `size` gives the height";
}

/** The strings under a node, those of a constant of the same file included. */
const stringNodes = (root, sourceCode) =>
  nodesIn(root, sourceCode.visitorKeys).flatMap((node) => {
    if (node.type !== "Identifier") return [node];
    let scope = sourceCode.getScope(node);
    while (scope && !scope.set.has(node.name)) scope = scope.upper;
    const definition = scope?.set.get(node.name).defs[0]?.node;
    const isText = /^(?:Literal|TemplateLiteral)$/.test(definition?.init?.type);
    return isText ? nodesIn(definition.init, sourceCode.visitorKeys) : [];
  });

const classNames = (attributeNode, sourceCode) =>
  stringNodes(attributeNode.value, sourceCode).flatMap((node) => {
    const text = node.type === "Literal" ? node.value : node.type === "TemplateElement" ? node.value.raw : "";
    return typeof text === "string" ? text.split(/\s+/).filter(Boolean).map((className) => ({ node, className })) : [];
  });

// No baseline. packages/ui is not exempt: a shared part that uses another takes its named size too.
export default {
  meta: {
    type: "problem",
    docs: { description: "Disallow a height or a padding set by hand on a shared control", recommended: true },
    schema: [],
    messages: {
      found: "`{{what}}` on <{{element}}>: {{fix}}. See docs/ui/design_guidelines.md#sizes-and-spacing.",
    },
  },

  create(context) {
    return {
      JSXElement(element) {
        const name = elementName(element);
        if (!name || !CONTROLS.some((pattern) => pattern.test(name))) return;
        const report = (node, what, kind, classes) =>
          context.report({ node, messageId: "found", data: { what, element: name, fix: fixFor(element, name, kind, classes) } });

        for (const item of element.openingElement.attributes) {
          if (item.type !== "JSXAttribute" || !item.value) continue;
          if (/[cC]lassName$/.test(item.name.name)) {
            const found = classNames(item, context.sourceCode);
            const classes = found.map(({ className }) => className);
            for (const { node, className } of found) {
              const kind = className.match(SIZE)?.[1];
              if (kind && !(name === "Card" && CARD_PADDING.test(className))) report(node, className, kind, classes);
            }
          }
          if (item.name.name === "style" && item.value.expression?.type === "ObjectExpression") {
            for (const property of item.value.expression.properties) {
              const key = property.key?.name ?? property.key?.value;
              if (STYLE.test(key ?? "")) report(property, `style.${key}`, key.startsWith("padding") ? "p" : "h", []);
            }
          }
        }
      },
    };
  },
};
