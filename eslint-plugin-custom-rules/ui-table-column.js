/** The property of an object literal with this name. A spread is not looked into. */
export function property(node, name) {
  return node.properties.find(
    ({ type, computed, key }) => type === "Property" && !computed && (key.name ?? key.value) === name,
  );
}

/** Calls `check(node)` for each column definition of a DataTable: an object with a title and a dataIndex. */
export function columnVisitors(check) {
  return {
    ObjectExpression(node) {
      if (property(node, "title") && property(node, "dataIndex")) check(node);
    },
  };
}

/** Whether a width is, or may be, a percent: `wide ? "20%" : "10%"`. */
export function isPercent(context, width) {
  return /%["'`]/.test(context.sourceCode.getText(width.value));
}
