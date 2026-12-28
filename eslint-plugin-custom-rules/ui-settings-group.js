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
  ].join("|"),
);

export default createRatchetRule({
  name: "ui-settings-group",
  description: "Disallow new hand-made groups on settings screens",
  pattern: "Hand-made settings group (card header, card title or <h2>/<h3>)",
  sharedControl: "`SettingsSection` from @alga-psa/ui/components/SettingsSection",
  visitors: (context, add) =>
    SETTINGS_FILE.test(context.filename.split(path.sep).join("/"))
      ? { "JSXElement[openingElement.name.name=/^(CardHeader|CardTitle|CardDescription|h2|h3)$/]": add }
      : {},
});
