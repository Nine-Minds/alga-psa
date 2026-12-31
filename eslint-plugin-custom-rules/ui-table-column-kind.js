import { columnVisitors, property } from "./ui-table-column.js";

// No baseline: every column without a kind is an error.
export default {
  meta: {
    type: "problem",
    docs: { description: "Require a kind on every DataTable column", recommended: true },
    schema: [],
    messages: {
      found:
        "Table column without a `kind`. Say what the column holds (name, text, status, date, actions, …), " +
        "in the column itself and not in a spread. See docs/ui/design_guidelines.md#tables-column-widths.",
    },
  },

  create(context) {
    return columnVisitors((node) => {
      if (!property(node, "kind")) context.report({ node, messageId: "found" });
    });
  },
};
