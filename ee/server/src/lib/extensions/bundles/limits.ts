export function positiveInteger(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

export const bundleLimits = {
  compressed: positiveInteger('EXT_BUNDLES_MAX_COMPRESSED_BYTES', 200 * 1024 * 1024),
  expanded: positiveInteger('EXT_BUNDLES_MAX_EXPANDED_BYTES', 512 * 1024 * 1024),
  entries: positiveInteger('EXT_BUNDLES_MAX_TAR_ENTRIES', 10_000),
  manifest: positiveInteger('EXT_BUNDLES_MAX_MANIFEST_BYTES', 256 * 1024),
  ratio: positiveInteger('EXT_BUNDLES_MAX_EXPANSION_RATIO', 100),
};
