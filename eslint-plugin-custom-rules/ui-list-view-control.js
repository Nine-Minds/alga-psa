import { createRatchetRule } from "./ui-chrome-ratchet.js";
import { attribute, elementName, nodesIn, stringValue, wordsIn } from "./ui-chrome-text.js";

const TRIGGER = /^(DropdownMenu|Popover)Trigger$/;

/** `t('key', 'English')`: the key names the screen, not the button. */
const isKeyOfTranslation = (node) =>
  node.parent.type === "CallExpression" && node.parent.callee.name === "t" &&
  node.parent.arguments.length > 1 && node.parent.arguments[0] === node;

export default createRatchetRule({
  name: "ui-list-view-control",
  description: "Disallow new hand-made column menus, view menus and density controls",
  pattern: "Hand-made column menu, view menu or density control",
  sharedControl: "`ListViewMenu` from @alga-psa/list-views/components",
  section: "list-view-control",
  visitors(context, add) {
    // The shared control itself.
    if (context.filename.replaceAll("\\", "/").includes("/packages/list-views/")) return {};
    const { sourceCode } = context;
    const { visitorKeys } = sourceCode;

    /** What a variable of this file was declared with. */
    const initialValue = (identifier) =>
      sourceCode.getScope(identifier).references.find((reference) => reference.identifier === identifier)
        ?.resolved?.defs[0]?.node.init;

    /** A button about columns, or one that says nothing but "View". */
    const opensViewMenu = (button) => {
      const label = button.children
        .map((child) => child.expression)
        .filter((expression) => expression?.type === "Identifier")
        .map(initialValue);
      const parts = [
        ...["id", "aria-label", "title"].map((name) => attribute(button, name)?.value),
        ...button.children,
        ...label,
      ].filter(Boolean);
      return parts
        .flatMap((part) => nodesIn(part, visitorKeys, isKeyOfTranslation))
        .filter(stringValue)
        .map((text) => wordsIn(text, visitorKeys))
        .some((words) => words.includes("column") || words.includes("columns") || words.join(" ") === "view");
    };

    return {
      "JSXElement[openingElement.name.name=/^[Bb]utton$/]"(node) {
        const isTrigger = node.parent.type === "JSXElement" && TRIGGER.test(elementName(node.parent) ?? "");
        if (isTrigger && opensViewMenu(node)) add(node);
      },
      "JSXElement[openingElement.name.name='ViewDensityControl']": add,
    };
  },
});
