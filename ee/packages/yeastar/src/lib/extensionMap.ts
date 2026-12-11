/**
 * The extension ↔ user map, kept free of db and PBX imports so the event
 * mappers (and their tests) never pull the ingestion graph in behind them.
 * The PBX-facing sync lives in extensions.ts.
 */

/** The telephony provider id, here so pure mappers can state it. */
export const YEASTAR_PROVIDER = 'yeastar';

export interface YeastarExtensionMapping {
  extension: string;
  pbxDisplayName: string;
  pbxEmail: string;
  userId: string | null;
  mappedBy: 'auto' | 'manual' | null;
}

export interface YeastarExtensionMapHolder {
  extensions: YeastarExtensionMapping[];
}

export function extensionForUser(
  config: YeastarExtensionMapHolder,
  userId: string | null | undefined,
): string | null {
  if (!userId) return null;
  return config.extensions.find((row) => row.userId === userId)?.extension ?? null;
}

export function userForExtension(
  config: YeastarExtensionMapHolder,
  extension: string | null | undefined,
): string | null {
  if (!extension) return null;
  return config.extensions.find((row) => row.extension === extension)?.userId ?? null;
}

/** The subset of `extension/list` the extension map needs. */
export interface YeastarPbxExtension {
  /** The PBX returns the extension as `number`; older firmware uses `ext_num`. */
  number?: string | null;
  ext_num?: string | null;
  email_addr?: string | null;
  caller_id_name?: string | null;
  status?: string | null;
}

function extensionNumber(pbxExtension: YeastarPbxExtension): string {
  return String(pbxExtension.number ?? pbxExtension.ext_num ?? '').trim();
}

/**
 * Pure merge: PBX extensions become rows, manual mappings survive, auto
 * mappings follow the PBX email, extensions the PBX no longer lists are
 * dropped.
 */
export function mergeYeastarExtensions(
  existing: YeastarExtensionMapping[],
  pbxExtensions: YeastarPbxExtension[],
  userIdByEmail: Map<string, string>,
): YeastarExtensionMapping[] {
  const previous = new Map(existing.map((row) => [row.extension, row]));
  const merged: YeastarExtensionMapping[] = [];
  for (const pbxExtension of pbxExtensions) {
    const extension = extensionNumber(pbxExtension);
    if (!extension) continue;
    const pbxEmail = (pbxExtension.email_addr ?? '').trim();
    const pbxDisplayName = (pbxExtension.caller_id_name ?? '').trim();
    const prior = previous.get(extension);
    if (prior?.mappedBy === 'manual' && prior.userId) {
      merged.push({ ...prior, pbxDisplayName, pbxEmail });
      continue;
    }
    const autoUserId = pbxEmail ? (userIdByEmail.get(pbxEmail.toLowerCase()) ?? null) : null;
    merged.push({
      extension,
      pbxDisplayName,
      pbxEmail,
      userId: autoUserId,
      mappedBy: autoUserId ? 'auto' : null,
    });
  }
  merged.sort((a, b) => a.extension.localeCompare(b.extension, undefined, { numeric: true }));
  return merged;
}
