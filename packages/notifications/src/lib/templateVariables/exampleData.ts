import { templateVariableRegistry } from "./registry";

export function getFlatTemplateExampleData(
  templateName: string,
): Record<string, string> {
  const entry = templateVariableRegistry[templateName];
  if (!entry) return {};

  return Object.fromEntries(
    entry.variables.map((variable) => [variable.path, variable.example]),
  );
}

/**
 * The documented booleans a sample row says are `false`.
 *
 * A preview substitutes strings, so it cannot tell `"false"` from any other
 * word; the registry can, because it types the variable. Only booleans are read
 * this way — a text variable with an empty example keeps the preview's habit of
 * showing its block so the author can see the markup.
 */
export function getFalseSampleConditions(templateName: string): Set<string> {
  const entry = templateVariableRegistry[templateName];
  return new Set(
    (entry?.variables ?? [])
      .filter(
        (variable) => variable.type === "boolean" && variable.example !== "true",
      )
      .map((variable) => variable.path),
  );
}

function arrayExample(example: string): unknown[] {
  try {
    const rows: unknown = JSON.parse(example);
    if (Array.isArray(rows) && rows.length) return rows;
  } catch {
    // Older examples use illustrative JavaScript syntax. The documented child
    // fields still populate a sample row without evaluating those strings.
  }
  return [{}];
}

export function getNestedTemplateExampleData(
  templateName: string,
): Record<string, unknown> {
  const entry = templateVariableRegistry[templateName];
  if (!entry) return {};

  const result: Record<string, unknown> = {};
  for (const variable of entry.variables) {
    const parts = variable.path.replace(/\[\]/g, "").split(".");
    let cursor = result;
    parts.forEach((part, index) => {
      if (part === "this") return;
      if (index === parts.length - 1) {
        cursor[part] ??=
          variable.type === "array"
            ? arrayExample(variable.example)
            : variable.type === "number"
              ? Number(variable.example.replace(/[^0-9.-]/g, "")) || 1
              : variable.type === "boolean"
                ? variable.example === "true"
                : variable.example;
        return;
      }
      if (!cursor[part] || typeof cursor[part] !== "object") cursor[part] = {};
      const next = cursor[part];
      cursor = (Array.isArray(next) ? next[0] : next) as Record<
        string,
        unknown
      >;
    });
  }
  return result;
}
