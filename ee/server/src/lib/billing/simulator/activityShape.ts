import type { ScenarioAssumption } from "@alga-psa/types";

export type ActivityShapeField = "entries_per_period" | "after_hours_percent";

export function isValidActivityShapeValue(field: ActivityShapeField, value: unknown): value is number {
  if (typeof value !== "number" || !Number.isFinite(value)) return false;
  return field === "entries_per_period"
    ? Number.isSafeInteger(value) && value > 0
    : value >= 0 && value <= 100;
}

export function hasValidActivityShape(assumption: ScenarioAssumption): boolean {
  return (["entries_per_period", "after_hours_percent"] as const).every((field) =>
    assumption[field] === undefined || isValidActivityShapeValue(field, assumption[field]),
  );
}
