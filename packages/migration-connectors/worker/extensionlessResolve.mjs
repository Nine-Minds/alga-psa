/**
 * ESM resolve hook that finds this repository's extensionless relative imports.
 *
 * `migration-connectors`, `-sdk` and `-spec` are consumed as TypeScript sources
 * (their package exports point at `src/*.ts`) and every relative import inside
 * them omits the extension — which a bundler resolves and plain Node ESM does
 * not, for any extension, `.ts` included. Node's own type stripping handles the
 * syntax; only the specifiers need help.
 *
 * So: try the specifier as written, and only if Node reports it missing, try it
 * with `.ts` and as a directory index. Nothing else is rewritten, no code is
 * transformed here, and a specifier that resolves normally never reaches the
 * fallbacks.
 */

const EXTENSIONS = ['.ts', '/index.ts', '.js', '/index.js'];

export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.')) throw error;
    for (const extension of EXTENSIONS) {
      try {
        return await nextResolve(`${specifier}${extension}`, context);
      } catch {
        // Keep trying; the original error is thrown if none of them resolves.
      }
    }
    throw error;
  }
}
