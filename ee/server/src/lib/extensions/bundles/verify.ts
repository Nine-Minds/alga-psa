import { createHash, createPublicKey, verify as cryptoVerify, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";

/**
 * Options for hashing helpers.
 */
export interface HashOptions {
  /**
   * Maximum number of bytes allowed to be processed.
   * If exceeded, hashing will abort with an error.
   */
  maxBytes?: number;
}

/**
 * Result for SHA-256 hashing operations.
 */
export interface HashResult {
  algorithm: "sha256";
  /**
   * Lowercase hexadecimal digest.
   */
  hashHex: string;
  /**
   * Total number of bytes processed to compute the hash.
   */
  bytesProcessed: number;
}

/**
 * Compute SHA-256 for a stream with optional max byte enforcement.
 *
 * - Uses Node's crypto module to stream data into a SHA-256 hash.
 * - If opts.maxBytes is provided and the stream exceeds this limit,
 *   the operation fails with: "Bundle size exceeds maximum allowed".
 *
 * @param readable NodeJS.ReadableStream to hash
 * @param opts HashOptions including optional maxBytes
 * @returns Promise resolving to HashResult
 */
export async function hashSha256Stream(
  readable: NodeJS.ReadableStream,
  opts?: HashOptions
): Promise<HashResult> {
  const maxBytes = opts?.maxBytes;
  const hash = createHash("sha256");
  let processed = 0;

  return new Promise<HashResult>((resolve, reject) => {
    const onData = (chunk: any) => {
      // Ensure chunk is a Buffer for byte length accounting
      const buf: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      processed += buf.length;

      if (typeof maxBytes === "number" && maxBytes >= 0 && processed > maxBytes) {
        cleanup();
        // Best-effort to stop the upstream producer
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (readable as any).destroy?.(new Error("Bundle size exceeds maximum allowed"));
        } catch {
          // ignore destroy errors
        }
        return reject(new Error("Bundle size exceeds maximum allowed"));
      }

      hash.update(buf);
    };

    const onEnd = () => {
      try {
        const digest = hash.digest("hex").toLowerCase();
        cleanup();
        resolve({
          algorithm: "sha256",
          hashHex: digest,
          bytesProcessed: processed,
        });
      } catch (err) {
        cleanup();
        reject(err);
      }
    };

    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    const cleanup = () => {
      readable.removeListener("data", onData);
      readable.removeListener("end", onEnd);
      readable.removeListener("error", onError);
      // Some streams require 'pause' to stop flowing after handlers removed
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (readable as any).pause?.();
    };

    readable.on("data", onData);
    readable.once("end", onEnd);
    readable.once("error", onError);
  });
}

/**
 * Extension bundle signatures: one format, Ed25519 over the SHA-256 of the
 * exact .tar.zst bytes. See ee/docs/extension-system/security_signing.md.
 *
 * sdk/alga-client-sdk/src/lib/sign.ts produces these signatures.
 */
const SIGNATURE_MESSAGE_PREFIX = "alga-extension-bundle:v1";
export const MAX_SIGNATURE_BYTES = 4096;
const HASH_HEX_RE = /^[0-9a-f]{64}$/;
const PUBLIC_KEY_BEGIN = "-----BEGIN PUBLIC KEY-----";
const PUBLIC_KEY_END = "-----END PUBLIC KEY-----";

export type BundlePolicyErrorCode =
  | "SIGNATURE_REQUIRED"
  | "SIGNATURE_INVALID"
  | "SIGNER_NOT_TRUSTED"
  | "PUBLISHER_NOT_AUTHORIZED"
  | "SIGNATURE_POLICY_MISCONFIGURED"
  | "MANIFEST_MISMATCH"
  | "WILDCARD_VERSION_NOT_ALLOWED"
  | "STAGING_OBJECT_CHANGED"
  | "BUNDLE_NOT_VERIFIABLE"
  | "CANONICAL_MISSING"
  | "HASH_MISMATCH";

/** A refusal by the bundle signature policy, with its HTTP status and machine code. */
export class BundlePolicyError extends Error {
  constructor(
    readonly status: number,
    readonly code: BundlePolicyErrorCode,
    message: string
  ) {
    super(message);
    this.name = "BundlePolicyError";
  }
}

/**
 * Result of signature verification, carried into the registry write.
 */
export interface SignatureVerificationResult {
  /** Whether a signature is required by current policy. */
  required: boolean;
  /** Whether the provided signature was verified. */
  verified: boolean;
  algorithm?: "ed25519";
  reason?: string;
  /** Key id of the verifying key. */
  subject?: string;
  issuer?: string;
  timestamp?: string;
  /** Signature text to persist. The verdict is never trusted later; this is re-verified. */
  text?: string;
}

interface TrustedKey {
  keyId: string;
  /** Publisher the key may sign for; "*" marks an operator key. */
  publisher: string;
  publicKey: KeyObject;
}

export interface TrustPolicy {
  keys: TrustedKey[];
}

export interface VerifiedSigner {
  keyId: string;
  publishers: string[];
}

function misconfigured(reason: string): BundlePolicyError {
  return new BundlePolicyError(
    500,
    "SIGNATURE_POLICY_MISCONFIGURED",
    `SIGNING_TRUST_BUNDLE is set but cannot be used: ${reason}`
  );
}

function publicKeyFromBase64(body: string): TrustedKey["publicKey"] {
  const der = Buffer.from(body, "base64");
  let publicKey: KeyObject;
  try {
    publicKey = createPublicKey({ key: der, format: "der", type: "spki" });
  } catch {
    throw misconfigured("a PUBLIC KEY block does not parse");
  }
  if (publicKey.asymmetricKeyType !== "ed25519") throw misconfigured("only Ed25519 public keys are supported");
  if (!(publicKey.export({ format: "der", type: "spki" }) as Buffer).equals(der)) {
    throw misconfigured("a PUBLIC KEY block has unexpected content");
  }
  return publicKey;
}

/**
 * Parse a trust bundle: PUBLIC KEY blocks, each preceded by one `Publisher:`
 * line. Blank lines and `#` comments are allowed. Anything else, including a
 * CERTIFICATE block, rejects the whole bundle.
 */
export function parseTrustBundle(contents: string): TrustPolicy {
  const keys: TrustedKey[] = [];
  let publisher: string | null = null;
  let body: string[] | null = null;

  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (body) {
      if (line === PUBLIC_KEY_END) {
        const publicKey = publicKeyFromBase64(body.join(""));
        const keyId = createHash("sha256")
          .update(publicKey.export({ format: "der", type: "spki" }) as Buffer)
          .digest("hex");
        keys.push({ keyId, publisher: publisher as string, publicKey });
        publisher = null;
        body = null;
      } else if (line.startsWith("-----")) {
        throw misconfigured("a PUBLIC KEY block is not terminated");
      } else {
        body.push(line);
      }
      continue;
    }
    if (line === "" || line.startsWith("#")) continue;

    const named = /^Publisher:\s*(\S.*)$/.exec(line);
    if (named) {
      if (publisher !== null) throw misconfigured("two Publisher lines precede one key");
      publisher = named[1].trim();
    } else if (line === PUBLIC_KEY_BEGIN) {
      if (publisher === null) throw misconfigured("a key has no Publisher line");
      body = [];
    } else {
      throw misconfigured("unsupported block or line");
    }
  }

  if (body) throw misconfigured("a PUBLIC KEY block is not terminated");
  if (publisher !== null) throw misconfigured("a Publisher line has no key");
  if (keys.length === 0) throw misconfigured("it contains no public keys");
  return { keys };
}

export function isSignaturePolicyConfigured(env: Record<string, string | undefined>): boolean {
  return Boolean(env.SIGNING_TRUST_BUNDLE?.trim());
}

/**
 * Load the signature policy. Unset or blank means no policy (null). The value is
 * inline PEM when it contains `-----BEGIN`, otherwise a file path. Read on every
 * call so that the next check after a key is removed refuses its bundles.
 *
 * @throws BundlePolicyError SIGNATURE_POLICY_MISCONFIGURED when set but unusable.
 */
export function loadTrustPolicy(env: Record<string, string | undefined>): TrustPolicy | null {
  if (!isSignaturePolicyConfigured(env)) return null;
  const value = (env.SIGNING_TRUST_BUNDLE as string).trim();
  if (value.includes("-----BEGIN")) return parseTrustBundle(value);
  let contents: string;
  try {
    contents = readFileSync(value, "utf8");
  } catch {
    throw misconfigured("the file cannot be read");
  }
  return parseTrustBundle(contents);
}

function invalidSignature(reason: string): BundlePolicyError {
  return new BundlePolicyError(400, "SIGNATURE_INVALID", `Invalid bundle signature: ${reason}`);
}

function parseSignature(text: string): { keyId: string; sig: Buffer } {
  if (Buffer.byteLength(text, "utf8") > MAX_SIGNATURE_BYTES) throw invalidSignature("too large");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalidSignature("expected an Ed25519 signature file");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalidSignature("expected an Ed25519 signature file");
  }
  const { v, alg, keyId, sig, ...rest } = parsed as Record<string, unknown>;
  if (Object.keys(rest).length > 0) throw invalidSignature("unexpected fields");
  if (v !== 1 || alg !== "ed25519") throw invalidSignature("unsupported version or algorithm");
  if (typeof keyId !== "string" || !HASH_HEX_RE.test(keyId)) throw invalidSignature("bad keyId");
  if (typeof sig !== "string") throw invalidSignature("bad signature bytes");
  const bytes = Buffer.from(sig, "base64");
  if (bytes.length !== 64 || bytes.toString("base64") !== sig) throw invalidSignature("bad signature bytes");
  return { keyId, sig: bytes };
}

/**
 * Verify a signature over a bundle's SHA-256. Publisher authorization is a
 * separate step (assertPublisherAuthorized) because the publisher is only known
 * once the manifest has been read.
 */
export function verifyBundleSignature(
  policy: TrustPolicy,
  contentHash: string,
  signatureText: unknown
): VerifiedSigner {
  if (!HASH_HEX_RE.test(contentHash)) throw invalidSignature("no content hash to verify against");
  if (typeof signatureText !== "string" || signatureText.trim() === "") {
    throw new BundlePolicyError(400, "SIGNATURE_REQUIRED", "A bundle signature is required");
  }
  const { keyId, sig } = parseSignature(signatureText);
  const matches = policy.keys.filter((key) => key.keyId === keyId);
  if (matches.length === 0) {
    throw new BundlePolicyError(403, "SIGNER_NOT_TRUSTED", "The signing key is not trusted");
  }
  const message = Buffer.from(`${SIGNATURE_MESSAGE_PREFIX}\nsha256:${contentHash}\n`, "utf8");
  if (!cryptoVerify(null, message, matches[0].publicKey, sig)) {
    throw invalidSignature("it does not match these bundle bytes");
  }
  return { keyId, publishers: matches.map((key) => key.publisher) };
}

export function assertPublisherAuthorized(signer: VerifiedSigner, publisher: unknown): void {
  const name = typeof publisher === "string" ? publisher.trim() : "";
  if (!name || !signer.publishers.some((allowed) => allowed === "*" || allowed === name)) {
    throw new BundlePolicyError(
      403,
      "PUBLISHER_NOT_AUTHORIZED",
      name ? `The signing key may not publish as "${name}"` : "A signed bundle must name its publisher"
    );
  }
}
