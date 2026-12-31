import { createRatchetRule } from "./ui-chrome-ratchet.js";

export default createRatchetRule({
  name: "ui-raw-button",
  description: "Disallow new raw <button> elements",
  pattern: "Raw <button>",
  sharedControl: "`Button` from @alga-psa/ui/components/Button",
  visitors: (_context, add) => ({
    'JSXElement[openingElement.name.name="button"]': add,
  }),
});
