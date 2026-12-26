import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.dirname(PLUGIN_DIR);

export const BASELINE_FILE = path.join(PLUGIN_DIR, "ui-chrome-baseline.json");

const baselines = new Map();

function loadBaseline(file) {
  if (!baselines.has(file)) {
    baselines.set(file, fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {});
  }
  return baselines.get(file);
}

/**
 * A rule that counts occurrences in a file and compares them with a committed
 * ceiling. Over the ceiling fails, and so does under it: a cleaned-up file must
 * lower its ceiling, or the slack would let the pattern back in.
 *
 * `visitors(context, add)` returns AST visitors that call `add(node)` for each
 * occurrence; adding the same node twice counts once. `guideline` is the section of
 * docs/ui/design_guidelines.md that the message points to.
 */
export function createRatchetRule({
  name,
  description,
  pattern,
  sharedControl,
  guideline = "page-chrome",
  visitors,
}) {
  return {
    meta: {
      type: "problem",
      docs: { description, recommended: true },
      schema: [
        {
          type: "object",
          properties: {
            // Report every occurrence, ignoring the baseline (baseline generator only).
            collect: { type: "boolean" },
            // Alternative baseline (rule self-tests only).
            baselineFile: { type: "string" },
          },
          additionalProperties: false,
        },
      ],
      messages: {
        found: `${pattern} found.`,
        overCeiling:
          `${pattern}: {{count}} found, baseline allows {{ceiling}}. Use ${sharedControl} instead. ` +
          `See docs/ui/design_guidelines.md#${guideline}. If you moved or renamed this file, ` +
          "run `npm run lint:ui-chrome:baseline -- --allow-raise`.",
        staleBaseline:
          `${pattern}: baseline says {{ceiling}}, file now has {{count}}. ` +
          "Lower the baseline: `npm run lint:ui-chrome:baseline`.",
      },
    },

    create(context) {
      const { collect = false, baselineFile = BASELINE_FILE } = context.options[0] ?? {};
      const found = new Set();

      return {
        ...visitors(context, (node) => found.add(node)),

        "Program:exit"(program) {
          const nodes = [...found].sort((a, b) => a.range[0] - b.range[0]);
          if (collect) {
            for (const node of nodes) context.report({ node, messageId: "found" });
            return;
          }

          const file = path.relative(REPO_ROOT, context.filename).split(path.sep).join("/");
          const ceiling = loadBaseline(baselineFile)[file]?.[name] ?? 0;
          const data = { count: nodes.length, ceiling };
          if (nodes.length > ceiling) {
            context.report({ node: nodes[ceiling], messageId: "overCeiling", data });
          } else if (nodes.length < ceiling) {
            context.report({
              node: program,
              loc: { line: 1, column: 0 },
              messageId: "staleBaseline",
              data,
            });
          }
        },
      };
    },
  };
}
