# Extension Security & Signing

This document specifies the v2-only signing, provenance, and isolation model for Enterprise extension bundles. Extensions are content-addressed artifacts. When a signature policy is configured (`SIGNING_TRUST_BUNDLE`), the app server enforces it at publish, install, update and load. Execution occurs out-of-process in the Runner with strict capability and resource policies.

Key integration points:
- Registry v2 for versions, manifests, content hashes, and signatures: [ExtensionRegistryServiceV2](ee/server/src/lib/extensions/registry-v2.ts:48)
- Gateway route that proxies extension HTTP calls to Runner: [server/src/app/api/ext/[extensionId]/[[...path]]/route.ts](../../../server/src/app/api/ext/%5BextensionId%5D/%5B%5B...path%5D%5D/route.ts)
- UI delivery served by Runner at `${RUNNER_PUBLIC_BASE}/ext-ui/{extensionId}/{content_hash}/[...]`, with iframe initialization via [buildExtUiSrc()](../../../server/src/lib/extensions/ui/iframeBridge.ts:38) and [bootstrapIframe()](../../../server/src/lib/extensions/ui/iframeBridge.ts:45)

## Principles
- No tenant code runs inside the host app process
- All code executes out-of-process in the Runner under strict limits
- Bundles are immutable and content-addressed (sha256:…); with a signature policy they must be signed, and are verified on publish, install, update and load
- Capabilities, egress, and quotas are enforced by the Gateway and Runner

## Signed, Content-Addressed Bundles

- A bundle's identity is the SHA-256 of the exact `.tar.zst` bytes (`sha256:012345...abcd`). There is no tar canonicalisation.
- The signature is a detached sidecar file. A `SIGNATURE` file inside the archive cannot sign the archive's own digest and is ignored.
- The signature text is stored in `extension_bundle.signature`. No verdict is stored or trusted: it is verified again every time.
- Registry metadata (publisher, name, version, runtime, UI, endpoints, capabilities) always comes from the `manifest.json` inside the bundle. A `manifestJson` sent to finalize must match it byte for byte, with or without a policy.

### Signature format

One format: Ed25519. Cosign, X.509 and PGP signatures are not supported.

The signed message is UTF-8, including both newlines:

```
alga-extension-bundle:v1
sha256:<64 lowercase hex>
```

The signature file is JSON, at most 4 KiB:

```json
{"v":1,"alg":"ed25519","keyId":"<sha256 of the public key's SPKI DER, hex>","sig":"<base64, 64 bytes>"}
```

### Creating keys and signing

```bash
openssl genpkey -algorithm ed25519 -out publisher.key.pem      # keep private
openssl pkey -in publisher.key.pem -pubout -out publisher.pub.pem
alga sign dist/bundle.tar.zst --key publisher.key.pem          # writes dist/bundle.tar.zst.SIGNATURE
alga extension publish dist/bundle.tar.zst --signature dist/bundle.tar.zst.SIGNATURE \
  --api-key "$ALGA_API_KEY" --tenant "$ALGA_TENANT_ID"
```

Sign the packed file and publish that same file: packing again produces different bytes.

## Trust & Verification

`SIGNING_TRUST_BUNDLE` is read by the app server. It is inline PEM if it contains `-----BEGIN`, otherwise a file path. Each `PUBLIC KEY` block (Ed25519) is preceded by a line naming the publisher it may sign for. `Publisher: *` marks an operator key that may sign for any publisher. Blank lines and `#` comments are allowed.

```
# Acme's release key
Publisher: acme
-----BEGIN PUBLIC KEY-----
...
-----END PUBLIC KEY-----
```

- Unset or blank: no policy. Unsigned bundles publish, install and load. A supplied signature is stored but not verified.
- Set but unreadable, empty, or containing anything else (a `CERTIFICATE` block, a key without a `Publisher:` line, a non-Ed25519 key): everything is refused.
- The app server reads the trust bundle on each check. After a key is removed, its next check refuses every bundle that key signed, without a restart when the value is a file.

With a policy:

| Point | Checks |
| --- | --- |
| Publish (finalize) | Signature over the computed hash, before decompression; key authorized for the manifest's publisher; exact (non-wildcard) version |
| Install and update | Signature and publisher; the tenant's stored bundle hashes to the signed value; its manifest matches the version row |
| Load (proxy, `/api/ext`, scheduler, runner install-config, internal APIs including extension storage, host lookup and validation, UI iframe) | Signature and publisher. A refused bundle yields no content hash, no runner secrets or capabilities, and no host API access |

### Turning a policy on

- **Every extension published without a signature stops loading.** Published versions are immutable, so each needs a new, signed version.
- A version can only be installed by a tenant whose storage holds its bundle. Uninstalling deletes that copy, so reinstalling needs a new published version.

## Gateway Policies

- All extension HTTP calls go through `/api/ext/[extensionId]/[[...path]]`
- Gateway resolves tenant install/version and matches the manifest endpoint
- Enforcement at the edge:
  - Request/response size caps (e.g., 5–10 MB)
  - Timeouts via `EXT_GATEWAY_TIMEOUT_MS`
  - Header allowlist (strip end-user `authorization`; inject service-level headers)
  - Per-tenant rate limits and request normalization
- The Gateway proxies to Runner `POST /v1/execute` and maps responses using a safe header allowlist

Reference route scaffold: [server/src/app/api/ext/[extensionId]/[[...path]]/route.ts](../../../server/src/app/api/ext/%5BextensionId%5D/%5B%5B...path%5D%5D/route.ts)

## Runner Isolation

- Runtime: Wasmtime with pooling allocator and epoch-based timeouts
- Limits: memory/time/fuel per invocation; concurrency caps per tenant/extension
- Capability-scoped Host APIs (`alga.*`):
  - `http.fetch` with egress allowlist (`EXT_EGRESS_ALLOWLIST`)
  - `storage.kv` with tenant/extension scoping
  - `secrets.get` via brokered access; plaintext minimized
  - `log` and `metrics` with structured output and cardinality control
- Response policy: safe header allowlist (`content-type`, safe `cache-control`, custom `x-ext-*`); disallow `set-cookie`

UI security:
- Static UI served by Runner at `${RUNNER_PUBLIC_BASE}/ext-ui/{extensionId}/{content_hash}/[...]`
- Iframe sandbox defaults and origin validation in host bootstrap:
  - [buildExtUiSrc()](../../../server/src/lib/extensions/ui/iframeBridge.ts:38)
  - [bootstrapIframe()](../../../server/src/lib/extensions/ui/iframeBridge.ts:45)

## Quotas & Observability

- Quotas per tenant/extension:
  - Concurrency, rate limits, memory/time/fuel bounds
- Observability:
  - Structured execution logs with correlation IDs (request/tenant/extension/version/content_hash)
  - Metrics (Runner and Gateway):
    - Invocation duration, memory usage, fuel, egress bytes, error counts, timeouts
- Data model alignment (examples):
  - `extension_execution_log`, `extension_quota_usage`

## Environment & Configuration

- Gateway:
  - `RUNNER_BASE_URL` — internal URL used to call Runner `POST /v1/execute`
  - `EXT_GATEWAY_TIMEOUT_MS` — default timeout for gateway→runner calls
  - `SIGNING_TRUST_BUNDLE` — Ed25519 trust bundle (file path or inline PEM); see Trust & Verification
- Runner:
  - `RUNNER_PUBLIC_BASE` — public origin used to serve ext-ui assets
  - `EXT_EGRESS_ALLOWLIST` — permitted hostnames for `alga.http.fetch`
- Storage:
  - Content-addressed root/prefix for bundle artifacts (e.g., MinIO/S3)

## Failure Modes & Error Mapping

- Signature/Integrity errors:
  - `SIGNATURE_REQUIRED`, `SIGNATURE_INVALID`, `MANIFEST_MISMATCH`, `WILDCARD_VERSION_NOT_ALLOWED`, `HASH_MISMATCH`, `CANONICAL_MISSING` (400)
  - `SIGNER_NOT_TRUSTED`, `PUBLISHER_NOT_AUTHORIZED` (403)
  - `STAGING_OBJECT_CHANGED` (409): the upload changed while being finalized
  - `SIGNATURE_POLICY_MISCONFIGURED`, `BUNDLE_NOT_VERIFIABLE` (500)
  - Load paths do not return these codes; they behave as if the bundle had no content hash
- Timeout/Quota exceeded:
  - Map to 504/429 as appropriate; include `x-request-id`
- Unsupported capability or endpoint mismatch:
  - 403 for capability denial; 404 for endpoint not in manifest
- Oversized payloads or headers:
  - 413 for size limit exceeded; 400 for malformed

## References
- [Manifest v2](manifest_schema.md)
- [API Routing Guide](api-routing-guide.md)
- [Registry Implementation](registry_implementation.md)
- Gateway route: [server/src/app/api/ext/[extensionId]/[[...path]]/route.ts](../../../server/src/app/api/ext/%5BextensionId%5D/%5B%5B...path%5D%5D/route.ts)
- Iframe bootstrap: [buildExtUiSrc()](../../../server/src/lib/extensions/ui/iframeBridge.ts:38), [bootstrapIframe()](../../../server/src/lib/extensions/ui/iframeBridge.ts:45)
- Registry service scaffold: [ExtensionRegistryServiceV2](ee/server/src/lib/extensions/registry-v2.ts:48)
