import { createRatchetRule } from "./ui-chrome-ratchet.js";

const HOSTS = new Set(["Button", "button", "Link", "a"]);
const ARROWS = new Set(["ArrowLeft", "ArrowLeftIcon", "LucideArrowLeft"]);
const CHEVRONS = new Set(["ChevronLeft", "ChevronLeftIcon", "LucideChevronLeft"]);
const GLYPH = "←";
// BackNav's own label strings, `common:backTo.*`: its tooltip and accessible name.
const LABEL_KEY = /^(?:common:)?backTo\./;

const elementName = (node) => node.openingElement.name.name;

/** The closest clickable wrapper, or null when there is none or BackNav comes first. */
function closestHost(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type !== "JSXElement") continue;
    if (elementName(current) === "BackNav") return null;
    if (HOSTS.has(elementName(current))) return current;
  }
  return null;
}

function stringValue(node) {
  if (node.type === "Literal" || node.type === "JSXText") {
    return typeof node.value === "string" ? node.value : "";
  }
  return node.type === "TemplateElement" ? node.value.cooked ?? "" : "";
}

// "settings-back-to-main" and "goBack" say back; "Background" does not.
function saysBack(text) {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .some((token) => token.toLowerCase() === "back");
}

// Only strings count, never identifiers: `dateNavigator.canGoBack` sits on a
// previous-period control, not a back control.
function containsBackText(node, visitorKeys) {
  if (saysBack(stringValue(node))) return true;
  return (visitorKeys[node.type] ?? [])
    .flatMap((key) => node[key] ?? [])
    .some((child) => child && containsBackText(child, visitorKeys));
}

export default createRatchetRule({
  name: "ui-back-nav",
  description: "Disallow new hand-made back controls",
  pattern: "Hand-made back control",
  sharedControl: "`BackNav` from @alga-psa/ui/components/BackNav, first in the title row,",
  visitors(context, add) {
    const arrows = new Set();
    const chevrons = new Set();

    const addTextHost = (node) => {
      const text = stringValue(node);
      if (!text.includes(GLYPH) && !LABEL_KEY.test(text)) return;
      const host = closestHost(node);
      if (host) add(host);
    };

    return {
      'ImportDeclaration[source.value="lucide-react"] > ImportSpecifier'(node) {
        if (ARROWS.has(node.imported.name)) arrows.add(node.local.name);
        if (CHEVRONS.has(node.imported.name)) chevrons.add(node.local.name);
      },
      JSXElement(node) {
        const name = elementName(node);
        if (name === "BackButton") {
          add(node);
          return;
        }
        if (!arrows.has(name) && !chevrons.has(name)) return;
        const host = closestHost(node);
        if (!host) return;
        if (arrows.has(name) || containsBackText(host, context.sourceCode.visitorKeys)) add(host);
      },
      // A typed arrow or a BackNav label is the same control without the icon.
      Literal: addTextHost,
      JSXText: addTextHost,
      TemplateElement: addTextHost,
    };
  },
});
