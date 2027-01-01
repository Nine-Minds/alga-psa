import { createRatchetRule } from "./ui-chrome-ratchet.js";
import { columnVisitors, isPercent, property } from "./ui-table-column.js";

export default createRatchetRule({
  name: "ui-table-column-fixed-width",
  description: "Limit hand-written px and rem widths on DataTable columns",
  pattern: "Table column with a hand-written width",
  sharedControl: "the column's `kind`",
  section: "tables-column-widths",
  visitors: (context, add) =>
    columnVisitors((node) => {
      // A column with both a width and a minWidth counts once.
      const width = ["width", "minWidth"]
        .map((name) => property(node, name))
        .find((candidate) => candidate && !isPercent(context, candidate));
      if (width) add(width);
    }),
});
