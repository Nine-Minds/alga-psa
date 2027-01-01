import { columnVisitors, isPercent, property } from "./ui-table-column.js";

// No baseline: every percent width is an error.
export default {
  meta: {
    type: "problem",
    docs: { description: "Disallow percent widths on DataTable columns", recommended: true },
    schema: [],
    messages: {
      found:
        "Percent width on a table column. Remove it: the table measures the content and keeps the width " +
        "inside the limits of the column's `kind`. See docs/ui/design_guidelines.md#tables-column-widths.",
    },
  },

  create(context) {
    return columnVisitors((node) => {
      for (const name of ["width", "minWidth"]) {
        const width = property(node, name);
        if (width && isPercent(context, width)) context.report({ node: width, messageId: "found" });
      }
    });
  },
};
