import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import { resolve } from 'path';

/**
 * Every value a `'use server'` module exports has to be an async function.
 *
 * Next builds one action manifest for the whole app, so a single synchronous
 * export does not break only its own screen: the manifest fails to compile and
 * every route that pulls the module in goes down with it. A sync helper shared
 * by several actions belongs in a sibling that carries no directive.
 */
const ACTIONS_DIR = __dirname;

function actionModules(directory = ACTIONS_DIR, prefix = ''): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const name = `${prefix}${entry.name}`;
    if (entry.isDirectory()) {
      return actionModules(resolve(directory, entry.name), `${name}/`);
    }
    if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) {
      return [];
    }
    const source = readFileSync(resolve(directory, entry.name), 'utf8');
    return /^['"]use server['"];/.test(source.trimStart()) ? [name] : [];
  });
}

describe("survey 'use server' module exports", () => {
  const modules = actionModules();

  it('covers the survey action modules', () => {
    expect(modules).toContain('surveyFormActions.ts');
    expect(modules.length).toBeGreaterThan(1);
  });

  for (const name of modules) {
    it(`exports only async values from ${name}`, () => {
      const source = readFileSync(resolve(ACTIONS_DIR, name), 'utf8');
      const offenders = source
        .split('\n')
        .map((line, index) => ({ line: line.trim(), number: index + 1 }))
        // Type-only exports are erased before the compiler looks, so skip them.
        .filter(({ line }) => /^export (function|class|let|var|const) /.test(line))
        .filter(({ line }) => !/^export (async function|const [A-Za-z0-9_]+ = (async |with|createEvent))/.test(line))
        .map(({ line, number }) => `${name}:${number} ${line}`);

      expect(offenders).toEqual([]);
    });
  }
});
