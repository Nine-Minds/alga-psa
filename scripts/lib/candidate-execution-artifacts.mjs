import { readFileSync } from 'node:fs';
import path from 'node:path';

// The gate's committed requirement selects the artifact directory, filenames,
// format and producer checkout root. Job outcomes come from CI, not the report.
export function readCandidateExecutionBundle({ id, format, directory, sourceRoot, outcome, selection, files = {} }) {
  if (typeof sourceRoot !== 'string' || !path.isAbsolute(sourceRoot)) throw new Error(`Missing producer checkout root: ${id}`);
  const read = (key, fallback, json = true) => {
    const value = readFileSync(path.resolve(directory, files[key] ?? fallback), 'utf8');
    return json ? JSON.parse(value) : value;
  };
  const evidence = read('evidence', 'evidence.json');
  if (evidence.schemaVersion !== 1) throw new Error(`Unsupported execution evidence: ${id}`);
  if (selection) {
    if (evidence.selection?.mode !== selection.mode || evidence.selection.digest !== selection.digest) {
      throw new Error('Execution does not match the required plan: ' + id);
    }
  } else if (evidence.selection?.mode !== 'full') throw new Error(`Required execution must declare full selection: ${id}`);
  const bundle = { id, sourceRoot, outcome, source: evidence.source, producerStatus: evidence.status,
    filters: evidence.selection?.filters };
  if (format === 'node-events') {
    // Node suite entry points reject CLI filters and label full selection.
    bundle.filters = evidence.selection?.mode === 'full' ? evidence.selection.filters ?? [] : undefined;
    bundle.events = read('events', 'events.jsonl', false).split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
  } else if (format === 'vitest' || format === 'playwright') {
    bundle.collected = read('collected', 'collected.json');
    bundle.report = read('report', 'results.json');
    if (format === 'vitest') bundle.collectedTests = read('collectedTests', 'collected-tests.json');
  } else {
    throw new Error(`Unsupported execution format: ${format}`);
  }
  return bundle;
}
