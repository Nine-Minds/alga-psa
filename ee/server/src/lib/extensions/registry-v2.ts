// EE-only registry service v2
import type { ManifestV2, ManifestEndpoint } from './bundles/manifest';
import { isValidSemverLike, isWildcardVersion, resolveWildcardVersion } from './bundles/manifest';
import { BundlePolicyError, type SignatureVerificationResult } from './bundles/verify';

export const DUPLICATE_EXTENSION_VERSION_CODE = 'EXTENSION_VERSION_ALREADY_EXISTS';
export const EXTENSION_ENTRY_UNASSIGNED_CODE = 'EXTENSION_ENTRY_UNASSIGNED';
export const EXTENSION_PUBLISHER_REQUIRED_CODE = 'EXTENSION_PUBLISHER_REQUIRED';

/** Stored for a manifest that names no publisher. */
export const DEFAULT_PUBLISHER = 'local-dev';

export class DuplicateExtensionVersionError extends Error {
  readonly status: number;
  readonly code: string;
  readonly extensionId: string;
  readonly version: string;
  readonly details?: unknown;

  constructor(params: { extensionId: string; version: string; details?: unknown }) {
    const { extensionId, version, details } = params;
    super(`Version "${version}" already exists for this extension. Publish a new version and try again.`);
    this.name = 'DuplicateExtensionVersionError';
    this.status = 409;
    this.code = DUPLICATE_EXTENSION_VERSION_CODE;
    this.extensionId = extensionId;
    this.version = version;
    this.details = details;
  }
}

export function isDuplicateExtensionVersionError(error: unknown): error is DuplicateExtensionVersionError {
  return (
    error instanceof DuplicateExtensionVersionError ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { code?: unknown }).code === DUPLICATE_EXTENSION_VERSION_CODE)
  );
}

/** The manifest does not lead to one entry the caller may publish to; nothing was written. */
export class ExtensionEntryRefusedError extends Error {
  readonly status = 409;

  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'ExtensionEntryRefusedError';
  }
}

const entryUnassigned = () => new ExtensionEntryRefusedError(
  EXTENSION_ENTRY_UNASSIGNED_CODE,
  'This extension is not assigned to your workspace, so new versions of it cannot be uploaded. Contact support to have this extension assigned to your workspace.',
);

const publisherRequired = () => new ExtensionEntryRefusedError(
  EXTENSION_PUBLISHER_REQUIRED_CODE,
  'Your workspace has more than one extension with this name. Add a publisher to the manifest and try again.',
);

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === '23505';
}

function isVersionUniqueConstraintError(error: unknown): boolean {
  const maybe = error as { code?: unknown; constraint?: unknown; detail?: unknown; message?: unknown } | null;
  if (!maybe || typeof maybe !== 'object') return false;
  if (maybe.code !== '23505') return false;

  const constraint = String(maybe.constraint ?? '').toLowerCase();
  const detail = String(maybe.detail ?? '').toLowerCase();
  const message = String(maybe.message ?? '').toLowerCase();

  if (constraint.includes('extension_version') && constraint.includes('version')) {
    return true;
  }
  if (detail.includes('(registry_id, version)')) {
    return true;
  }
  return message.includes('extension_version') && message.includes('registry_id') && message.includes('version');
}

// ========= M1 Task Additions: Adapter-agnostic registry v2 with content-hash version methods =========

// 1) Types

export interface CreateExtensionIfMissingInput {
  tenantId: string; // verified tenant of the caller
  name: string; // manifest.name
  publisher?: string;
}

export interface CreateExtensionVersionInput {
  extensionId: string;              // FK to extension registry record
  version: string;                  // manifest.version
  contentHash: string;              // sha256 hex (no prefix)
  runtime: string;                  // manifest.runtime
  ui?: {                            // sanitized UI subset for storage
    type: 'iframe';
    entry: string;
    hooks?: {
      appMenu?: { label: string };
      [key: string]: unknown;
    };
  };
  uiEntry?: string;                 // sanitized UI entry if present
  endpoints: Array<{ method: string; path: string; handler: string }>;
  capabilities: string[];
  signature?: {
    required: boolean;
    verified: boolean;
    algorithm?: 'ed25519';
    subject?: string;
    issuer?: string;
    timestamp?: string;
    reason?: string;
    text?: string;
  };
}

export interface ExtensionRecord {
  id: string;
  name: string;
  publisher: string;
  ownerTenantId: string | null;
  createdAt: Date;
}

export interface ExtensionVersionRecord {
  id: string;
  extensionId: string;
  version: string;
  contentHash: string;
  runtime: string;
  // Optional full UI payload as stored in DB (if present)
  ui?: {
    type: 'iframe';
    entry: string;
    hooks?: {
      appMenu?: { label: string };
      [key: string]: unknown;
    };
  };
  uiEntry?: string;
  endpoints: Array<{ method: string; path: string; handler: string }>;
  capabilities: string[];
  signature?: CreateExtensionVersionInput['signature'];
  createdAt: Date;
}

// 2) Repository interfaces (adapter seam). TODO: wire real DAL implementation.

interface ExtensionsRepo {
  findOwned(ownerTenantId: string, name: string, publisher: string): Promise<ExtensionRecord | null>;
  listOwnedByName(ownerTenantId: string, name: string): Promise<ExtensionRecord[]>;
  /** Entries without an owner that the tenant has installed; a null publisher matches any. */
  listUnownedInstalledBy(tenantId: string, name: string, publisher: string | null): Promise<ExtensionRecord[]>;
  /** Every tenant with the entry installed, disabled installs included. */
  listInstallingTenants(registryId: string): Promise<string[]>;
  /** Null when the entry got an owner in the meantime. */
  claimUnowned(registryId: string, tenantId: string): Promise<ExtensionRecord | null>;
  create(input: { ownerTenantId: string; name: string; publisher: string }): Promise<ExtensionRecord>;
}

interface VersionsRepo {
  create(input: Omit<ExtensionVersionRecord, 'id' | 'createdAt'>): Promise<ExtensionVersionRecord>;
  findByExtensionAndVersion(extensionId: string, version: string): Promise<ExtensionVersionRecord | null>;
  listVersionStringsForExtension(extensionId: string): Promise<string[]>;
}

interface RegistryV2Repository {
  extensions: ExtensionsRepo;
  versions: VersionsRepo;
}

// Module-level repository injection point
let registryV2Repo: RegistryV2Repository | null = null;

export function setRegistryV2Repository(repo: RegistryV2Repository) {
  registryV2Repo = repo;
}

function requireRepo(): RegistryV2Repository {
  if (!registryV2Repo) {
    throw new Error('[registry-v2] Repository not configured. Call setRegistryV2Repository() with a concrete adapter.');
  }
  return registryV2Repo;
}

// 3) Validation / normalization helpers

const HASH_HEX_RE = /^[0-9a-f]{64}$/; // lowercase hex only, no prefix

function validateContentHash(hex: string): string {
  const v = (hex || '').trim();
  if (!HASH_HEX_RE.test(v)) {
    throw new Error('Invalid contentHash: expected 64-char lowercase hex without prefix');
  }
  return v;
}

function validateSemverLike(version: string): string {
  const v = (version || '').trim();
  if (!isValidSemverLike(v)) {
    throw new Error('Invalid version: expected semver-like string');
  }
  return v;
}

function ensureLeadingSlash(p: string): string {
  if (!p) return '/';
  return p.startsWith('/') ? p : `/${p}`;
}

export function normalizeEndpoints(endpoints: Array<{ method: string; path: string; handler: string }>): Array<{ method: string; path: string; handler: string }> {
  const eps = Array.isArray(endpoints) ? endpoints : [];
  return eps.map((e) => ({
    method: String(e.method || '').toUpperCase(),
    path: ensureLeadingSlash(String(e.path || '').replace(/\/{2,}/g, '/').replace(/^\.\//, '')),
    handler: String(e.handler || '').replace(/\/{2,}/g, '/').replace(/^\.\//, ''),
  }));
}

export function normalizeCapabilities(capabilities?: string[]): string[] {
  if (!Array.isArray(capabilities)) return [];
  return capabilities.filter((c) => typeof c === 'string' && c.trim().length > 0);
}

// 4) Service methods (exported)

/**
 * The caller's own entry for a manifest, created when there is none. Never another tenant's entry.
 *
 * A manifest without a publisher means the one entry of that name the caller already has, so that leaving
 * the publisher out does not start a second copy.
 */
export async function createExtensionIfMissing(input: CreateExtensionIfMissingInput): Promise<ExtensionRecord> {
  const { extensions } = requireRepo();
  const tenantId = (input.tenantId || '').trim();
  const name = (input.name || '').trim();
  const publisher = (typeof input.publisher === 'string' && input.publisher.trim()) || null;
  if (!tenantId) throw new Error("Missing required 'tenantId'");
  if (!name) throw new Error("Missing required 'name'");

  const own = publisher
    ? await extensions.findOwned(tenantId, name, publisher)
    : soleOrDefaultEntry(await extensions.listOwnedByName(tenantId, name));
  if (own) return own;

  const unowned = await extensions.listUnownedInstalledBy(tenantId, name, publisher);
  if (unowned.length > 0) return claimEntry(tenantId, unowned);

  const created = { ownerTenantId: tenantId, name, publisher: publisher ?? DEFAULT_PUBLISHER };
  try {
    return await extensions.create(created);
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    // Another first publish of this name won the race; its entry is the caller's too.
    const raced = await extensions.findOwned(tenantId, name, created.publisher);
    if (!raced) throw error;
    return raced;
  }
}

function soleOrDefaultEntry(entries: ExtensionRecord[]): ExtensionRecord | undefined {
  if (entries.length <= 1) return entries[0];
  const fallback = entries.find((entry) => entry.publisher === DEFAULT_PUBLISHER);
  if (!fallback) throw publisherRequired();
  return fallback;
}

/** Assign an entry without an owner to the only tenant that has it installed. */
async function claimEntry(tenantId: string, candidates: ExtensionRecord[]): Promise<ExtensionRecord> {
  const { extensions } = requireRepo();
  if (candidates.length > 1) throw entryUnassigned();
  const [entry] = candidates;
  const installers = await extensions.listInstallingTenants(entry.id);
  if (installers.some((installer) => installer.trim().toLowerCase() !== tenantId.toLowerCase())) throw entryUnassigned();

  let claimed: ExtensionRecord | null = null;
  try {
    claimed = await extensions.claimUnowned(entry.id, tenantId);
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
  }
  // Not claimed: a concurrent publish claimed or created the caller's entry first.
  const owned = claimed ?? await extensions.findOwned(tenantId, entry.name, entry.publisher);
  if (!owned) throw entryUnassigned();
  return owned;
}

export async function createExtensionVersion(input: CreateExtensionVersionInput): Promise<ExtensionVersionRecord> {
  const repo = requireRepo();
  const extensionId = (input.extensionId || '').trim();
  if (!extensionId) throw new Error("Missing required 'extensionId'");

  const version = validateSemverLike(input.version);
  const contentHash = validateContentHash(input.contentHash);
  const runtime = (input.runtime || '').trim();
  if (!runtime) throw new Error("Missing required 'runtime'");

  const endpoints = normalizeEndpoints(input.endpoints || []);
  const capabilities = normalizeCapabilities(input.capabilities);
  const uiEntry = input.uiEntry ? String(input.uiEntry).trim() || undefined : undefined;
  const ui = input.ui
    ? {
        type: 'iframe' as const,
        entry: String(input.ui.entry).trim(),
        hooks: input.ui.hooks && typeof input.ui.hooks === 'object' ? input.ui.hooks : undefined,
      }
    : undefined;
  const signature = input.signature
    ? {
        required: !!input.signature.required,
        verified: !!input.signature.verified,
        algorithm: input.signature.algorithm,
        subject: input.signature.subject,
        issuer: input.signature.issuer,
        timestamp: input.signature.timestamp,
        reason: input.signature.reason,
        text: input.signature.text,
      }
    : undefined;

  // Idempotency on (extensionId, version)
  const exists = await repo.versions.findByExtensionAndVersion(extensionId, version);
  if (exists) {
    throw new DuplicateExtensionVersionError({ extensionId, version });
  }

  // Allow same contentHash under different versions (no uniqueness by hash)
  const createInput: Omit<ExtensionVersionRecord, 'id' | 'createdAt'> = {
    extensionId,
    version,
    contentHash,
    runtime,
    ui,
    uiEntry,
    endpoints,
    capabilities,
    signature,
  };
  try {
    return await repo.versions.create(createInput);
  } catch (error) {
    if (isVersionUniqueConstraintError(error)) {
      throw new DuplicateExtensionVersionError({ extensionId, version });
    }
    throw error;
  }
}

export async function listVersionStringsForExtension(extensionId: string): Promise<string[]> {
  const repo = requireRepo();
  const id = (extensionId || '').trim();
  if (!id) throw new Error("Missing required 'extensionId'");
  return repo.versions.listVersionStringsForExtension(id);
}

// 5) Higher-level helper for finalize flow

export interface UpsertVersionFromManifestInput {
  tenantId: string; // verified tenant of the caller; owns the entry
  manifest: ManifestV2;
  contentHash: string;
  parsed: {
    ui?: {
      type: 'iframe';
      entry: string;
      hooks?: { appMenu?: { label: string }; clientPortalMenu?: { label: string }; [key: string]: unknown };
    };
    uiEntry?: string;
    endpoints: ManifestEndpoint[];
    runtime: string;
    capabilities: string[];
  };
  signature: SignatureVerificationResult;
}

export async function upsertVersionFromManifest(
  input: UpsertVersionFromManifestInput
): Promise<{ extension: ExtensionRecord; version: ExtensionVersionRecord; resolvedVersion?: string }> {
  const { tenantId, manifest, contentHash, parsed, signature } = input;

  // A caller that skips the policy check must not be able to publish.
  if (signature.required && !signature.verified) {
    throw new BundlePolicyError(400, 'SIGNATURE_INVALID', 'Refusing to register a bundle whose required signature is unverified');
  }

  // Ensure the tenant's own extension registry record exists
  const extension = await createExtensionIfMissing({
    tenantId,
    name: manifest.name,
    publisher: manifest.publisher,
  });

  // Resolve wildcard version if present (e.g., "1.2.*" -> "1.2.5")
  let resolvedVersion = manifest.version;
  if (isWildcardVersion(manifest.version)) {
    const existingVersions = await listVersionStringsForExtension(extension.id);
    resolvedVersion = resolveWildcardVersion(manifest.version, existingVersions);
    console.info('[registry-v2] Resolved wildcard version', {
      original: manifest.version,
      resolved: resolvedVersion,
      extensionId: extension.id,
      existingVersions: existingVersions.slice(0, 10), // Log first 10 for debugging
    });
  }

  // Prepare signature payload mapping
  const sig = {
    required: !!signature.required,
    verified: !!signature.verified,
    algorithm: signature.algorithm,
    subject: signature.subject,
    issuer: signature.issuer,
    timestamp: signature.timestamp,
    reason: signature.reason,
    text: signature.text,
  } as CreateExtensionVersionInput['signature'];

  // Create version; enforce strict immutability on (extensionId, version).
  const repo = requireRepo();
  const existing = await repo.versions.findByExtensionAndVersion(extension.id, resolvedVersion);
  if (existing) {
    try {
      // eslint-disable-next-line no-console
      console.info('[registry-v2] duplicate version publish rejected', { extensionId: extension.id, version: resolvedVersion });
    } catch {
      // ignore logging errors
    }
    throw new DuplicateExtensionVersionError({ extensionId: extension.id, version: resolvedVersion });
  }

  const versionRecord = await createExtensionVersion({
    extensionId: extension.id,
    version: resolvedVersion,
    contentHash,
    runtime: parsed.runtime,
    ui: parsed.ui,
    uiEntry: parsed.uiEntry,
    endpoints: normalizeEndpoints(parsed.endpoints as Array<{ method: string; path: string; handler: string }>),
    capabilities: normalizeCapabilities(parsed.capabilities),
    signature: sig,
  });

  return { extension, version: versionRecord, resolvedVersion: isWildcardVersion(manifest.version) ? resolvedVersion : undefined };
}

// ===== End M1 additions =====
