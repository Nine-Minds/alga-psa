// Loaded by inherited NODE_OPTIONS in Node descendants of one isolated test.
// Each process owns its output. Write synchronously on exit, including a
// failed audit or explicit process.exit(), without touching stdout or stderr.
import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { traceInputs } from './impact-inputs.mjs';

const directory = process.env.TEST_IMPACT_CHILD_DIR;
if (directory) {
  try {
    const root = path.resolve(import.meta.dirname, '../..');
    const stop = traceInputs(root);
    // The Node loader may read its main module before userland fs is hooked.
    const entry = process.argv[1] && path.relative(root, process.argv[1]).split(path.sep).join('/');
    const file = path.join(directory, randomUUID() + '.json');
    process.once('exit', () => {
      try {
        const inputs = stop();
        if (entry && !entry.startsWith('../') && !path.isAbsolute(entry) && /\.[cm]?[jt]s$/.test(entry)) {
          inputs.files.push(entry);
        }
        writeFileSync(file, JSON.stringify(inputs), { flag: 'wx', mode: 0o600 });
      }
      catch { /* A detached child can outlive the suite. */ }
    });
  } catch { /* Optional evidence must never change the program's exit code. */ }
}
