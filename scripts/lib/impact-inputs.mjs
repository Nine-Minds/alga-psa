import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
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

// A fresh directory and environment per isolated fork also cover shell
// commands, nested Node processes and children that change working directory.
export function traceSuite(root) {
  const stop = traceInputs(root);
  const previous = { NODE_OPTIONS: process.env.NODE_OPTIONS, TEST_IMPACT_CHILD_DIR: process.env.TEST_IMPACT_CHILD_DIR };
  let directory;
  try {
    const file = path.join(import.meta.dirname, 'impact-child.mjs');
    fs.accessSync(file, fs.constants.R_OK);
    const preload = pathToFileURL(file).href;
    directory = fs.mkdtempSync(path.join(tmpdir(), 'vitest-inputs-'));
    process.env.TEST_IMPACT_CHILD_DIR = directory;
    process.env.NODE_OPTIONS = [previous.NODE_OPTIONS, '--import=' + preload].filter(Boolean).join(' ');
  } catch (error) {
    console.warn('Impact child tracing unavailable', error.message);
  }
  return () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    const inputs = stop();
    if (!directory) return inputs;
    const child = { files: new Set(), directories: new Set(), recursive: new Set() };
    try {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        try {
          const reads = JSON.parse(fs.readFileSync(path.join(directory, entry.name), 'utf8'));
          for (const key of Object.keys(child)) {
            if (!Array.isArray(reads[key])) continue;
            for (const name of reads[key]) if (typeof name === 'string') child[key].add(name);
          }
        } catch { /* Ignore incomplete reports from children still exiting. */ }
      }
    } catch (error) {
      console.warn('Impact child traces unavailable', error.message);
    } finally {
      try { fs.rmSync(directory, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    if (child.files.size || child.directories.size) {
      inputs.child = Object.fromEntries(Object.entries(child).map(([key, paths]) => [key, [...paths]]));
    }
    return inputs;
  };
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
  function filter(inputs, test) {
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
  }
  return (inputs, test) => {
    const observed = filter(inputs, test);
    if (inputs.child) observed.child = filter(inputs.child, test);
    return observed;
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
