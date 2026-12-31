import { createRatchetRule } from "./ui-chrome-ratchet.js";
import { classVisitors } from "./ui-list-spacing.js";
import { isInOverlay } from "./ui-settings-group.js";

const isInGroup = (ancestors) =>
  ancestors.some(({ type, openingElement }) => type === "JSXElement" && openingElement.name.name === "SettingsSection");

export const isJudgedBySettingsRule = (context, node) =>
  isInGroup(context.sourceCode.getAncestors(node)) && !isInOverlay(context, node);

export default createRatchetRule({
  name: "ui-settings-spacing",
  description: "Disallow new raw spacing and control heights inside a settings group",
  pattern: "Raw spacing or control height class inside a settings group",
  sharedControl: "a named step (docs/ui/design_guidelines.md#sizes-and-spacing), or no class where the group gives the distance",
  // The classes of the group itself and what stands in its `actions` count too.
  visitors: (context, add) => classVisitors(context, add, (node) => isJudgedBySettingsRule(context, node)),
});
