/**
 * Where this process gets its Vault token.
 *
 * VAULT_TOKEN_FILE names a file that something else keeps current, such as the
 * Vault agent sidecar. The file is read for every use, so a renewed token takes
 * effect without a restart. VAULT_TOKEN is a fixed token for the life of the
 * process, and is ignored when a file is configured.
 *
 * Whether a token is configured depends on settings alone. An unreadable file is
 * an error at the moment of use and never looks like "Vault is not configured",
 * because callers respond to that by storing secrets some other way.
 */
import { loadBuiltin } from './secrets/lazyBuiltin';

export type VaultTokenReader = () => Promise<string>;

async function readTokenFile(path: string): Promise<string> {
  const { readFile } = await loadBuiltin<typeof import('node:fs/promises')>('node:fs/promises');
  let content: string;
  try {
    content = await readFile(path, 'utf8');
  } catch (error) {
    throw new Error(
      `Cannot read the Vault token from VAULT_TOKEN_FILE (${path}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const token = content.trim();
  if (!token) {
    throw new Error(`VAULT_TOKEN_FILE (${path}) is empty. Check that the Vault agent is writing its token there.`);
  }
  return token;
}

/** Null when no Vault token is configured. `overrideToken` is a caller's own fixed token, and wins. */
export function resolveVaultToken(overrideToken?: string): VaultTokenReader | null {
  if (overrideToken) {
    return async () => overrideToken;
  }
  const file = process.env.VAULT_TOKEN_FILE;
  if (file) {
    return () => readTokenFile(file);
  }
  const token = process.env.VAULT_TOKEN;
  return token ? async () => token : null;
}
