import { createRatchetRule } from "./ui-chrome-ratchet.js";

// One class token, such as `[&_.bn-editor]:!px-0`.
const INNER_CLASS = /[^\s"'`]*\.(?:bn-editor|editor-paper)[^\s"'`]*/g;

export default createRatchetRule({
  name: "ui-editor-look",
  description: "Disallow new classes that reach inside the rich text editor",
  pattern: "Class that reaches inside the rich text editor (`.bn-editor`, `.editor-paper`)",
  sharedControl: "the shared look of `TextEditor` from @alga-psa/ui/editor",
  section: "dialogs-and-forms",
  visitors(context, add) {
    const source = context.sourceCode;
    const addClasses = (node) => {
      for (const match of source.getText(node).matchAll(INNER_CLASS)) {
        const range = [node.range[0] + match.index, node.range[0] + match.index + match[0].length];
        add({ range, loc: { start: source.getLocFromIndex(range[0]), end: source.getLocFromIndex(range[1]) } });
      }
    };
    return { Literal: addClasses, TemplateElement: addClasses };
  },
});
