import { createRatchetRule } from "./ui-chrome-ratchet.js";

export default createRatchetRule({
  name: "ui-page-heading",
  description: "Disallow new hand-written <h1> page titles",
  pattern: "Hand-written <h1> page title",
  sharedControl: "`PageHeader` from @alga-psa/ui/components/PageHeader",
  visitors: (_context, add) => ({
    'JSXElement[openingElement.name.name="h1"]': add,
  }),
});
