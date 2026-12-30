import path from "node:path";
import { createRatchetRule } from "./ui-chrome-ratchet.js";

// The screens under a Settings page, and the user's own profile and account screens.
const SETTINGS_FILE = new RegExp(
  [
    "/components/settings/",
    "/integrations/src/components/email/",
    "/app/msp/(settings|profile|account|security-settings)/",
    "/app/client-portal/(client-settings|profile|account)/",
    "/client-portal/src/components/(profile|account)/",
    // Forms that a settings screen draws from another file. The SLA dashboard, one folder down, is not one.
    "/sla/src/components/[^/]+$",
    "/calendar/src/components/calendar/",
  ].join("|"),
);

// The UI kit test page shows hand-made cards beside the shared ones on purpose.
const NOT_A_SETTINGS_FILE = /\/app\/msp\/test\//;

// A file that uses one of these is a settings screen, wherever it lives.
const LAYOUT = "/^Settings(Sections?|PageFrame|Field|SwitchField|Part|Row|Facts?)$/";

// Sub-headings in these belong to the dialogs and forms rules, where SettingsPart is the wrong
// advice. The end of the name is matched, so that a <DrawerProvider> around a screen is not one.
const OVERLAY = /(Dialog|Drawer|Alert)(Content|Description)?$/;

export const isInOverlay = (context, node) =>
  context.sourceCode
    .getAncestors(node)
    .some((ancestor) => ancestor.type === "JSXElement" && OVERLAY.test(ancestor.openingElement.name.name));

function hasDescription({ openingElement }) {
  return openingElement.attributes.some((attribute) => {
    // A spread may carry the description.
    if (attribute.type === "JSXSpreadAttribute") return true;
    if (attribute.name.name !== "description") return false;
    const value = attribute.value?.type === "JSXExpressionContainer" ? attribute.value.expression : attribute.value;
    if (!value || value.type === "JSXEmptyExpression") return false;
    if (value.type === "Literal") return value.value !== null && String(value.value).trim() !== "";
    return !(value.type === "Identifier" && value.name === "undefined");
  });
}

export default createRatchetRule({
  name: "ui-settings-group",
  description: "Disallow new hand-made groups and groups without a description on settings screens",
  pattern:
    "Hand-made settings group or sub-heading (card header, card title, <h2> to <h6>), " +
    "or `SettingsSection` without a `description`",
  sharedControl:
    "`SettingsSection` with a `description`, and `SettingsPart` for a sub-heading, " +
    "from @alga-psa/ui/components/SettingsSection",
  visitors: (context, add) => {
    const file = context.filename.split(path.sep).join("/");
    if (NOT_A_SETTINGS_FILE.test(file)) return {};

    // What stands before the first layout component waits until the file is known to be a settings screen.
    let inScope = SETTINGS_FILE.test(file);
    const waiting = [];
    const count = (node) => (inScope ? add(node) : waiting.push(node));
    const enterScope = () => {
      inScope = true;
      waiting.splice(0).forEach(add);
    };

    return {
      [`ImportSpecifier[imported.name=${LAYOUT}]`]: enterScope,
      [`JSXOpeningElement[name.name=${LAYOUT}]`]: enterScope,
      "JSXElement[openingElement.name.name=/^(CardHeader|CardTitle|CardDescription|h2|h3)$/]": count,
      "JSXElement[openingElement.name.name=/^h[4-6]$/]"(node) {
        if (!isInOverlay(context, node)) count(node);
      },
      "JSXElement[openingElement.name.name='SettingsSection']"(node) {
        if (!hasDescription(node)) count(node);
      },
    };
  },
});
