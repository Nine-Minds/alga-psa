import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { productionSourceFiles } from '../../../../../scripts/lib/production-source-files.mjs';

/** The unused registration code was removed; these keep it from coming back. */
const root = path.resolve(__dirname, '../../../../..');
const read = (rel: string) => readFileSync(path.join(root, rel), 'utf8');

const REMOVED_FILES = [
  'packages/auth/src/lib/registrationHelpers.ts',
  'packages/users/src/actions/user-actions/registrationActions.ts',
  'packages/auth/src/components/RegisterForm.tsx',
  'server/src/app/auth/register/page.tsx',
  'server/src/app/auth/register/layout.tsx',
  'server/src/app/auth/verify-email/page.tsx',
  'server/src/app/auth/verify-email/layout.tsx',
  'server/src/app/auth/verify-email/VerifyEmailRedirect.tsx',
  'packages/auth/src/lib/tokenizer.tsx',
];
const REMOVED_ACTIONS = [
  'initiateRegistration',
  'verifyContactEmail',
  'getUserClientIdForRegistration',
  'registerUser',
  'verifyRegisterUser',
];

function exportedNames(rel: string): string[] {
  const names: string[] = [];
  const source = ts.createSourceFile(rel, read(rel), ts.ScriptTarget.Latest, false);
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause;
      if (clause && ts.isNamedExports(clause)) names.push(...clause.elements.map((element) => element.name.text));
      else if (clause) names.push(clause.name.text);
    } else if (ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      if (ts.isVariableStatement(statement)) {
        names.push(...statement.declarationList.declarations.map((declaration) => declaration.name.getText(source)));
      } else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) {
        names.push(statement.name.text);
      }
    }
  }
  return names;
}

/** Every package's `src/index.ts` plus each non-wildcard target in its export map. */
function packageEntryPoints(): string[] {
  return readdirSync(path.join(root, 'packages')).flatMap((name) => {
    const manifestPath = `packages/${name}/package.json`;
    if (!existsSync(path.join(root, manifestPath))) return [];
    const targets = Object.values(JSON.parse(read(manifestPath)).exports ?? {}).flatMap((target) =>
      typeof target === 'string' ? [target] : Object.values(target as Record<string, unknown>),
    );
    return [...new Set(['./src/index.ts', ...targets])]
      .filter((target): target is string => typeof target === 'string' && /\.tsx?$/.test(target) && !target.includes('*'))
      .map((target) => path.posix.join('packages', name, target))
      .filter((rel) => existsSync(path.join(root, rel)));
  });
}

describe('retired server actions', () => {
  it('keeps the removed modules deleted', () => {
    expect(REMOVED_FILES.filter((rel) => existsSync(path.join(root, rel)))).toEqual([]);
  });

  it('exports none of the removed actions from production source', () => {
    const offenders = productionSourceFiles(root, ['packages', 'server/src', 'ee/server/src', 'shared'])
      // Parse only the files that mention a name at all.
      .filter((rel) => {
        const source = read(rel);
        return REMOVED_ACTIONS.some((name) => source.includes(name));
      })
      .flatMap((rel) => exportedNames(rel).filter((name) => REMOVED_ACTIONS.includes(name)).map((name) => `${rel}: ${name}`));
    expect(offenders).toEqual([]);
  }, 60_000);

  it('exports no RegisterForm from a package entry point', () => {
    const entryPoints = packageEntryPoints();
    expect(entryPoints).toContain('packages/auth/src/client.ts');
    expect(entryPoints.filter((rel) => exportedNames(rel).includes('RegisterForm'))).toEqual([]);
  }, 60_000);

  it('keeps password recovery actions exported from useRegister.tsx', () => {
    const exports = exportedNames('packages/auth/src/actions/useRegister.tsx');
    expect(exports).toEqual(
      expect.arrayContaining(['recoverPassword', 'setNewPassword', 'getAccountInfoFromToken']),
    );
  });
});
