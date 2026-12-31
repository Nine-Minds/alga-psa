import { createRatchetRule } from "./ui-chrome-ratchet.js";
import { attribute, canBe } from "./ui-chrome-text.js";

const TYPES = ["date", "datetime-local", "time", "month", "week"];

export default createRatchetRule({
  name: "ui-native-date",
  description: "Disallow new date and time fields drawn by the browser",
  pattern: 'Date or time field of the browser (`type="date"`)',
  sharedControl: "`DatePicker`, `DateTimePicker` or `TimePicker` from @alga-psa/ui/components",
  section: "dialogs-and-forms",
  visitors: (_context, add) => ({
    "JSXElement[openingElement.name.name=/^[Ii]nput$/]"(node) {
      const type = attribute(node, "type");
      if (type && TYPES.some((text) => canBe(type.value, text))) add(node);
    },
  }),
});
