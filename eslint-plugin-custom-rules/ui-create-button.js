import { createRatchetRule } from "./ui-chrome-ratchet.js";

const HOSTS = new Set(["Button", "button"]);
// The bare plus only. `UserPlus` or `CalendarPlus` is the icon of another act.
const PLUSES = new Set(["Plus", "PlusCircle", "CirclePlus", "PlusSquare", "SquarePlus"]
  .flatMap((name) => [name, `${name}Icon`, `Lucide${name}`]));
const TYPED_PLUS = /^\s*\+\s/;

/** The closest button around a node, or null. */
function closestHost(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === "JSXElement" && HOSTS.has(current.openingElement.name.name)) return current;
  }
  return null;
}

export default createRatchetRule({
  name: "ui-create-button",
  description: "Disallow new hand-made create buttons",
  pattern: "Button with a hand-placed plus",
  sharedControl: "`CreateButton` from @alga-psa/ui/components/CreateButton",
  visitors(context, add) {
    const pluses = new Set();

    const addHost = (node) => {
      const host = closestHost(node);
      if (host) add(host);
    };
    const addTypedPlus = (node, text) => {
      if (typeof text === "string" && TYPED_PLUS.test(text)) addHost(node);
    };

    return {
      'ImportDeclaration[source.value="lucide-react"] > ImportSpecifier'(node) {
        if (PLUSES.has(node.imported.name)) pluses.add(node.local.name);
      },
      JSXElement(node) {
        if (pluses.has(node.openingElement.name.name)) addHost(node);
      },
      Literal: (node) => addTypedPlus(node, node.value),
      JSXText: (node) => addTypedPlus(node, node.value),
      TemplateElement: (node) => addTypedPlus(node, node.value.cooked),
    };
  },
});
