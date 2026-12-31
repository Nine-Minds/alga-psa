import { createRatchetRule } from "./ui-chrome-ratchet.js";

export default createRatchetRule({
  name: "ui-raw-label",
  description: "Disallow new raw <label> elements",
  pattern: "Raw <label>",
  sharedControl: "the field's `label` prop, or `Label` from @alga-psa/ui/components/Label,",
  section: "dialogs-and-forms",
  visitors: (_context, add) => ({
    'JSXElement[openingElement.name.name="label"]': add,
  }),
});
