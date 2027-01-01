import { attributeCanBe } from "./ui-chrome-text.js";

const TYPES = ["date", "datetime-local", "time", "month", "week"];

// No baseline: every date or time field of the browser is an error.
export default {
  meta: {
    type: "problem",
    docs: { description: "Disallow date and time fields drawn by the browser", recommended: true },
    schema: [],
    messages: {
      found:
        'Date or time field of the browser (type="date", "datetime-local", "time", "month" or "week"). ' +
        "Use `DatePicker`, `DateTimePicker`, `TimePicker` or `MonthSelect` from @alga-psa/ui/components. " +
        "See docs/ui/design_guidelines.md#date-and-time-fields.",
    },
  },

  create(context) {
    return {
      "JSXOpeningElement[name.name=/^[Ii]nput$/]"(node) {
        if (TYPES.some((type) => attributeCanBe(node, "type", type))) {
          context.report({ node, messageId: "found" });
        }
      },
    };
  },
};
