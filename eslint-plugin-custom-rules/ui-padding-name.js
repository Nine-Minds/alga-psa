/** The names of UI_PADDINGS in packages/ui/src/lib/uiSizes.ts. A test compares the two. */
export const PADDING_NAMES = ["card", "card-header", "tile", "inset"];

// `sm:`, `[&>div]:`, `!` and `-` may stand before the class. `pt-card-y` does not match: its name is a step.
const NOT_A_BOX = new RegExp(
  String.raw`(?:^|:)!?-?(?:p[xytrbles]|m[xytrbles]?|gap(?:-[xy])?|space-[xy])-(?:${PADDING_NAMES.join("|")})$`,
);

// No baseline: such a class sets nothing.
export default {
  meta: {
    type: "problem",
    docs: { description: "Disallow the padding of a whole box on one side, one axis or as a gap", recommended: true },
    schema: [],
    messages: {
      found:
        "`{{className}}` sets nothing: `card`, `card-header`, `tile` and `inset` hold the padding of a whole box and work with `p-` only. " +
        "Use the step of that side (`pt-card-y`, `px-tile-x`). See docs/ui/design_guidelines.md#spacing-rules.",
    },
  },

  create(context) {
    const check = (node, text) => {
      for (const [className] of text.matchAll(/\S+/g)) {
        if (NOT_A_BOX.test(className)) context.report({ node, messageId: "found", data: { className } });
      }
    };
    return {
      // Every string, not only a className: a class may stand in a constant or a lookup.
      Literal: (node) => {
        if (typeof node.value === "string") check(node, node.value);
      },
      TemplateElement: (node) => check(node, node.value.raw),
    };
  },
};
