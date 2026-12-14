import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

// Installed only in an isolated coverage worker. Preserve the original call,
// result, errors, overloads and callback timing. The coordinator keeps
// only paths in the Git inventory, including failed reads of tracked files.
// File contents never enter the journal.
export function traceInputs(root) {
  const files = new Set();
  const directories = new Set();
  const recursive = new Set();
  const restore = [];
  function wrap(target, method, output) {
    const original = target[method];
    const wrapped = new Proxy(original, {
      apply(fn, receiver, args) {
        try {
          const input = args[0];
          const name = typeof input === 'string' ? input : Buffer.isBuffer(input) ? input.toString() : fileURLToPath(input);
          if (!name.includes('node_modules')) {
            const file = path.relative(root, path.resolve(name)).split(path.sep).join('/');
            if (!file.startsWith('../') && file !== '..' && !path.isAbsolute(file)) {
              output.add(file || '.');
              if (output === directories && args[1]?.recursive === true) recursive.add(file || '.');
            }
          }
        } catch { /* Only the real operation decides whether a path is valid. */ }
        return Reflect.apply(fn, receiver, args);
      },
    });
    target[method] = wrapped;
    restore.push(() => { if (target[method] === wrapped) target[method] = original; });
  }
  function stop() {
    for (const undo of restore.splice(0)) undo();
    syncBuiltinESMExports();
    return { files: [...files], directories: [...directories], recursive: [...recursive] };
  }
  try {
    for (const method of ['readFile', 'readFileSync', 'createReadStream']) wrap(fs, method, files);
    wrap(fs.promises, 'readFile', files);
    for (const method of ['readdir', 'readdirSync', 'opendir', 'opendirSync']) wrap(fs, method, directories);
    for (const method of ['readdir', 'opendir']) wrap(fs.promises, method, directories);
    syncBuiltinESMExports();
    return stop;
  } catch (error) {
    stop();
    throw error;
  }
}

function inventory(root, args) {
  return new Set(execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0').filter(Boolean));
}

function treeEntries(files) {
  const entries = new Set(files);
  for (const file of files) {
    for (let dir = path.posix.dirname(file); !entries.has(dir); dir = path.posix.dirname(dir)) entries.add(dir);
  }
  return entries;
}

export function trackedInputs(root) {
  const files = inventory(root, ['ls-files', '-z']);
  const entries = treeEntries(files);
  return (inputs, test) => {
    const directories = new Set(inputs.directories.filter(dir => entries.has(dir) && !files.has(dir)));
    for (const root of inputs.recursive ?? []) {
      for (const dir of entries) {
        if (!files.has(dir) && (root === '.' || dir.startsWith(root + '/'))) directories.add(dir);
      }
    }
    return {
      files: inputs.files.filter(file => files.has(file) && file !== test).sort(),
      directories: [...directories].sort(),
    };
  };
}

// A directory listing changes when an immediate child appears/disappears.
// A new subtree also changes the first existing ancestor's listing. Editing
// an existing leaf must not invalidate every test that walked its parents.
export function changedDirectories(root, base, changed) {
  const directories = new Set();
  if (!base || !changed.length) return directories;
  const before = treeEntries(inventory(root, ['ls-tree', '-rz', '--name-only', '--end-of-options', base]));
  const after = treeEntries(inventory(root, ['ls-files', '-z']));
  for (const file of changed) {
    for (let item = file; item !== '.' && before.has(item) !== after.has(item); item = path.posix.dirname(item)) {
      directories.add(path.posix.dirname(item));
    }
  }
  return directories;
}
