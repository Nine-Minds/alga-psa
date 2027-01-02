import { createRatchetRule } from "./ui-chrome-ratchet.js";
import { classVisitors, NAMED_STEP } from "./ui-list-spacing.js";
import { isInOverlay } from "./ui-chrome-text.js";

const isInGroup = (ancestors) =>
  ancestors.some(({ type, openingElement }) => type === "JSXElement" && openingElement.name.name === "SettingsSection");

export const isJudgedBySettingsRule = (context, node) =>
  isInGroup(context.sourceCode.getAncestors(node)) && !isInOverlay(node);

export default createRatchetRule({
  name: "ui-settings-spacing",
  plain: true,
  section: "sizes-and-spacing",
  description: "Disallow new raw spacing and control heights inside a settings group",
  pattern: "Raw spacing or control height class inside a settings group",
  sharedControl: `${NAMED_STEP}, or no class where the group gives the distance`,
  // The classes of the group itself and what stands in its `actions` count too.
  visitors: (context, add) => classVisitors(context, add, (node) => isJudgedBySettingsRule(context, node)),
});
