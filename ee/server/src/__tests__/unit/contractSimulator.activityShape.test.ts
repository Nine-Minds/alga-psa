import { describe, expect, it } from "vitest";
import { hasValidActivityShape } from "@ee/lib/billing/simulator/activityShape";
import { splitAssumedMinutes } from "@ee/lib/billing/simulator/syntheticActivity";

describe("synthetic activity shape", () => {
  it.each([
    [100, 3, [34, 33, 33]],
    [10.25, 3, [4, 3, 3.25]],
    [2.5, 10, [1, 1.5]],
    [0.5, 10, [0.5]],
    [0, 10, []],
    [100.25, undefined, [100.25]],
  ] as const)("splits %s minutes over %s entries, preserving total minutes", (minutes, count, expected) => {
    const entries = splitAssumedMinutes(minutes, count);
    expect(entries).toEqual(expected);
    expect(entries.reduce((total, value) => total + value, 0)).toBe(minutes);
  });

  it("normalizes only whole-minute floating-point noise on explicit splits", () => {
    const minutes = 8.05 * 60;
    expect(splitAssumedMinutes(minutes, 4)).toEqual([121, 121, 121, 120]);
    expect(splitAssumedMinutes(483 - Number.EPSILON * 256, 4)).toEqual([121, 121, 121, 120]);
    expect(splitAssumedMinutes(minutes)).toEqual([minutes]);
    expect(splitAssumedMinutes(483.000001, 4)).toEqual([121, 121, 121, 120.000001]);
  });

  it("accepts omitted values, both percentage endpoints and fractional percentages", () => {
    expect(hasValidActivityShape({ flat: 1 })).toBe(true);
    for (const value of [0, 33.33, 100]) {
      expect(hasValidActivityShape({ flat: 1, entries_per_period: 1, after_hours_percent: value })).toBe(true);
    }
  });

  it.each([
    { entries_per_period: 0 },
    { entries_per_period: 1.5 },
    { entries_per_period: Infinity },
    { after_hours_percent: -1 },
    { after_hours_percent: 101 },
    { after_hours_percent: NaN },
  ])("rejects invalid shape %j", (shape) => {
    expect(hasValidActivityShape({ flat: 1, ...shape })).toBe(false);
  });
});
