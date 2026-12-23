import { expect, it } from "vitest";
import { interactionErrorMessage } from "./opportunityErrors";

it("translates the invalid type reason while preserving other validation messages", () => {
  const error = { kind: "validation" as const, status: 400, message: "Server validation message" };
  const translate = (key: string) => key;
  expect(interactionErrorMessage({ ...error, details: { reason: "INVALID_INTERACTION_TYPE" } }, translate))
    .toBe("logInteraction.invalidType");
  expect(interactionErrorMessage(error, translate)).toBe(error.message);
});
