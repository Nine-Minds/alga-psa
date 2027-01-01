import { attribute, attributesOf, classesOf, elementName, propertiesOf, staticString, valuesOf } from "./ui-chrome-text.js";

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
// No size: it lets a card that scrolls inside itself shrink in a flex column.
const MAY_SHRINK = /^(?:[\w/@-]+:)*min-h-0$/;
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
    const { sourceCode } = context;
    // A constant that several controls share is reported once for each kind of control.
    const reported = new Set();

    return {
      JSXElement(element) {
        const name = elementName(element);
        if (!name || !CONTROLS.some((pattern) => pattern.test(name))) return;
        const report = (node, what, kind, classes) => {
          const key = `${name} ${what} ${node.range[0]}`;
          if (reported.has(key)) return;
          reported.add(key);
          context.report({ node, messageId: "found", data: { what, element: name, fix: fixFor(element, name, kind, classes) } });
        };

        for (const { name: prop, value } of attributesOf(element, sourceCode)) {
          if (/[cC]lassName$/.test(prop)) {
            const found = classesOf(value, sourceCode);
            const classes = found.map(({ className }) => className);
            for (const { node, className } of found) {
              const kind = className.match(SIZE)?.[1];
              if (!kind || (name === "Card" && CARD_PADDING.test(className))) continue;
              if ((name === "Card" || CARD_PART.test(name)) && MAY_SHRINK.test(className)) continue;
              report(node, className, kind, classes);
            }
          }
          if (prop === "style") {
            const styles = valuesOf(value, sourceCode).filter(({ type }) => type === "ObjectExpression");
            for (const property of styles.flatMap((style) => propertiesOf(style, sourceCode))) {
              const key = property.key?.name ?? property.key?.value;
              if (STYLE.test(key ?? "")) report(property, `style.${key}`, key.startsWith("padding") ? "p" : "h", []);
            }
          }
        }
      },
    };
  },
};
