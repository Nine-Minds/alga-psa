import { createRatchetRule } from "./ui-chrome-ratchet.js";
import { attribute, elementName, hasElement, textIn, wordsIn } from "./ui-chrome-text.js";

const DIALOG = /Dialog$/;
const BUTTON_ROW = /(?:^|\s)justify-(?:end|between)(?:\s|$)/;
const CLOSING_WORDS = ["cancel", "close"];
const BUTTONS = new Set(["Button", "button"]);

const isFormActions = (name) => name === "FormActions";

function hasAncestor(node, test) {
  for (let current = node.parent; current; current = current.parent) if (test(current)) return true;
  return false;
}

const isFooter = (node) =>
  (node.type === "JSXAttribute" && node.name.name === "footer") ||
  (node.type === "JSXElement" && elementName(node) === "DialogFooter");

const isDialog = (node) => node.type === "JSXElement" && elementName(node) === "Dialog";

export default createRatchetRule({
  name: "ui-dialog-footer",
  description: "Disallow new dialog footers that FormActions does not draw",
  pattern: "Dialog footer without `FormActions`",
  sharedControl: "`FormActions` from @alga-psa/ui/components/FormActions in the `footer` of `Dialog`",
  section: "dialogs-and-forms",
  visitors(context, add) {
    const { visitorKeys } = context.sourceCode;

    /** What a variable of this file was declared with, or null. */
    const initialValue = (identifier) => {
      for (let scope = context.sourceCode.getScope(identifier); scope; scope = scope.upper) {
        const variable = scope.set.get(identifier.name);
        if (!variable) continue;
        const declaration = variable.defs[0]?.node;
        return declaration?.type === "VariableDeclarator" && declaration.id.type === "Identifier" ? declaration.init : null;
      }
      return null;
    };

    /** A row in the dialog's body that holds its Cancel or Close button. */
    const isButtonRow = (node) => {
      const className = attribute(node, "className");
      return (
        className?.value &&
        BUTTON_ROW.test(textIn(className.value, visitorKeys)) &&
        node.children.some(
          (child) =>
            child.type === "JSXElement" &&
            BUTTONS.has(elementName(child)) &&
            wordsIn(child, visitorKeys).some((word) => CLOSING_WORDS.includes(word)),
        )
      );
    };

    return {
      JSXElement(node) {
        const name = elementName(node);
        if (name === "DialogFooter") {
          if (!hasElement(node, visitorKeys, isFormActions)) add(node);
          return;
        }
        if (name === "div") {
          if (isButtonRow(node) && hasAncestor(node, isDialog) && !hasAncestor(node, isFooter)) add(node);
          return;
        }
        // ConfirmationDialog draws its own buttons.
        if (!DIALOG.test(name ?? "") || name === "ConfirmationDialog") return;
        const footer = attribute(node, "footer");
        const value = footer?.value?.type === "JSXExpressionContainer" ? footer.value.expression : footer?.value;
        const content = value?.type === "Identifier" ? initialValue(value) : value;
        // A footer that comes from a prop, an import or a call cannot be read here.
        if (!content || !hasElement(content, visitorKeys, () => true)) return;
        if (!hasElement(content, visitorKeys, isFormActions)) add(footer);
      },
    };
  },
});
