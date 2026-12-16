import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const code = /\.[cm]?[jt]sx?$/;
const git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

// A module-relative URL is a dependency even if a later import or file read
// receives it via a variable. Resolve literals without evaluating test code.
function moduleRelativeFiles(file, source) {
  if (!source.includes('URL') || !source.includes('meta')) return [];
  const targets = [];
  function visit(node) {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL') {
      const [name, base] = node.arguments ?? [];
      if (name && ts.isStringLiteralLike(name) && /^\.\.?\//.test(name.text)
        && base && ts.isPropertyAccessExpression(base) && base.name.text === 'url'
        && ts.isMetaProperty(base.expression) && base.expression.keywordToken === ts.SyntaxKind.ImportKeyword) {
        try {
          targets.push(fileURLToPath(new URL(name.text, pathToFileURL(file))));
        } catch {
          // An invalid URL literal cannot identify a local file.
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest));
  return targets;
}

// Use the compiler's resolver over tracked files only. In particular, a
// symlinked workspace or generated dist tree must not alter the prediction.
export function buildImportGraph(root, tests) {
  const tracked = new Set(git(root, 'ls-files', '-z').split('\0').filter(Boolean).map(f => path.resolve(root, f)));
  const options = { moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true, resolveJsonModule: true, baseUrl: root };
  const paths = {};
  for (const config of ['tsconfig.base.json', 'server/tsconfig.json']) {
    const absolute = path.join(root, config);
    if (!tracked.has(absolute)) continue;
    const parsed = ts.readConfigFile(absolute, ts.sys.readFile);
    if (parsed.error) throw new Error('Cannot read ' + config);
    const opts = parsed.config.compilerOptions ?? {};
    for (const [key, values] of Object.entries(opts.paths ?? {})) {
      paths[key] = values.map(value => path.resolve(path.dirname(absolute), opts.baseUrl ?? '.', value));
    }
  }
  options.paths = paths;
  const host = {
    fileExists: file => tracked.has(file),
    readFile: file => tracked.has(file) ? readFileSync(file, 'utf8') : undefined,
  };
  const cache = ts.createModuleResolutionCache(root, value => value, options);
  const parents = new Map();
  const pending = new Set(tests.map(file => path.resolve(root, file)));
  for (const file of pending) {
    if (!tracked.has(file) || !code.test(file)) continue;
    const source = host.readFile(file);
    const { importedFiles } = ts.preProcessFile(source, true, true);
    const targets = importedFiles.map(({ fileName }) =>
      ts.resolveModuleName(fileName, file, options, host, cache).resolvedModule?.resolvedFileName);
    for (const target of [...targets, ...moduleRelativeFiles(file, source)]) {
      if (!target || !tracked.has(target)) continue;
      if (!parents.has(target)) parents.set(target, new Set());
      parents.get(target).add(file);
      pending.add(target);
    }
  }
  return changed => {
    const distance = new Map(changed.map(file => [path.resolve(root, file), 0]));
    for (const [file, depth] of distance) {
      for (const parent of parents.get(file) ?? []) {
        if (!distance.has(parent)) distance.set(parent, depth + 1);
      }
    }
    return new Map(tests.map(test => [test, distance.get(path.resolve(root, test))]));
  };
}

// V8 reports generated offsets. Match names within a source file instead of
// pretending those offsets identify TypeScript lines. Unnamed/deleted code
// still gets file-level signals.
export function changedFunctions(root, base, changed) {
  const sources = changed.filter(file => code.test(file));
  if (!sources.length) return new Map();
  const patch = git(root, 'diff', '--no-ext-diff', '--no-renames', '--no-color', '--unified=0', base, 'HEAD', '--', ...sources);
  const ranges = new Map();
  let file;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) file = null;
    if (line.startsWith('+++ b/')) file = line.slice(6).trimEnd();
    const hunk = file && /^@@ -[\d,]+ \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk || !sources.includes(file)) continue;
    if (!ranges.has(file)) ranges.set(file, []);
    const start = Number(hunk[1]);
    ranges.get(file).push([start, start + Number(hunk[2] ?? 1) - 1]);
  }
  return functionsAtLines(root, ranges);
}

export function functionsAtLines(root, ranges) {
  const names = new Map();
  for (const [file, lines] of ranges) {
    const source = ts.createSourceFile(file, readFileSync(path.join(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
    const symbols = new Set();
    const line = pos => source.getLineAndCharacterOfPosition(pos).line + 1;
    function visit(node) {
      if (ts.isFunctionLike(node) && node.body) {
        const name = node.name ?? node.parent.name;
        if (name && ts.isIdentifier(name) && lines.some(([a, b]) => a <= line(node.end) && b >= line(node.getStart(source)))) {
          symbols.add(name.text);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    names.set(file, symbols);
  }
  return names;
}
