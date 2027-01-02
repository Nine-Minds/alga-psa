# Extension Registry Implementation (v2)

The registry catalogs extensions, versions, and bundles and tracks per‑tenant installs with granted capabilities and configuration. This is the authoritative source for manifest resolution, content hashes, signatures, and install state in the v2 architecture.

## Data Model (Initial)

- `extension_registry(id, owner_tenant_id, name, publisher, latest_version, deprecation, created_at)`
- `extension_version(id, registry_id, semver, content_hash, signature, sbom_ref, created_at)`
- `extension_bundle(id, content_hash, storage_url, size, runtime, sdk_version)`
- `tenant_extension_install(id, tenant_id, registry_id, version_id, status, granted_caps, config, created_at)`
- `extension_event_subscription(id, tenant_install_id, event, filter, created_at)`
- `extension_execution_log(id, tenant_id, extension_id, event_id, started_at, finished_at, status, metrics, error)`
- `extension_quota_usage(tenant_id, extension_id, window_start, cpu_ms, mem_mb_ms, invocations, egress_bytes)`

Tenant isolation enforced via RLS and query predicates.

### Entry Ownership

An entry is identified by `(owner_tenant_id, publisher, name)`. Two tenants can publish the same publisher and name; each has its own entry, versions and version numbers.

Two partial unique indexes keep this true:

- `extension_registry_owner_publisher_name_uidx` on `(owner_tenant_id, publisher, name)` for entries with an owner
- `extension_registry_unowned_publisher_name_uidx` on `(publisher, name)` for entries without one

Entries created before ownership existed were assigned to their tenant when exactly one tenant had them installed. The others have no owner (`owner_tenant_id IS NULL`). Existing installs of such an entry keep working.

Publishing resolves the entry in this order:

1. The tenant's own entry. With a publisher in the manifest, publisher and name must match exactly. Without one, the name decides: a single entry is used, and among several the `local-dev` one. If there are several and none is `local-dev`, the upload is refused with `EXTENSION_PUBLISHER_REQUIRED`.
2. An entry without an owner that the tenant has installed. If no other tenant has it installed, the tenant becomes its owner. Otherwise the upload is refused with `EXTENSION_ENTRY_UNASSIGNED`.
3. A new entry owned by the tenant. A missing publisher is stored as `local-dev`.

Installing, updating and listing versions work for entries the tenant owns, and for entries without an owner that it already has installed. Any other id is answered like an unknown one.

## Services

### Registry Service
- `upsertVersionFromManifest({ tenantId, manifest, ... })` resolves the tenant's entry as described above and adds the version. An existing version is refused with `EXTENSION_VERSION_ALREADY_EXISTS`.
- `createExtensionIfMissing({ tenantId, name, publisher })` resolves or creates the entry only.

### Install Service
- `install(tenantId, registryId, semver, { granted_caps, config })` → creates `tenant_extension_install`
- `uninstall(tenantId, registryId)`
- `enable(tenantId, registryId)` / `disable(tenantId, registryId)`
- `update(tenantId, registryId, semver)`

A version can be installed or updated to only when the tenant holds its own copy of the package at `tenants/<tenant>/extensions/<registryId>/sha256/<hash>/bundle.tar.zst`. Nothing is written when the check refuses:

| Code | Meaning | API status |
|---|---|---|
| `EXTENSION_BUNDLE_NOT_AVAILABLE` | The tenant has no copy of the package | 409 |
| `EXTENSION_BUNDLE_CHECK_FAILED` | Storage did not answer, or is not configured | 503 |

Uninstalling deletes the package of the installed version. To install the extension again, publish a new version.

### Signature Verification
- Load the Ed25519 trust bundle from `SIGNING_TRUST_BUNDLE` (file path or inline PEM)
- Verify the signature over `content_hash` and the key's publisher binding (`bundles/verify.ts`); see [security_signing.md](security_signing.md)

## Bundle Access

- Object storage (S3 compatible) is the source of truth
- Helpers:
  - `getBundleStream(contentHash)`
  - `getBundleIndex(contentHash)`
  - `extractSubtree(contentHash, subtree, dest)` for `dist/` and `ui/`

## Gateway Integration

- Route: `/api/ext/[extensionId]/[[...path]]`
- Steps:
  1. Resolve tenant install for `extensionId`
  2. Resolve active `version_id → content_hash`
  3. Load manifest for that version and match endpoint `{method, path}`
  4. Call Runner `/v1/execute` with normalized request

Gateway scaffold: [server/src/app/api/ext/[extensionId]/[[...path]]/route.ts](../../../server/src/app/api/ext/%5BextensionId%5D/%5B%5B...path%5D%5D/route.ts)

## Observability

- Execution logs persisted to `extension_execution_log` with correlation IDs
- Prometheus metrics exposed by Runner; include duration, memory, fuel, egress bytes, errors

## Security & Policy

- Capability grants recorded at install; host imports blocked for missing capabilities
- Egress allowlists per tenant/extension for `http.fetch`
- Secrets retrieved via secret manager handles (no plaintext storage)
- Quotas enforced at gateway and Runner

## References

- [Manifest v2](manifest_schema.md)
- [API Routing Guide](api-routing-guide.md)
- [Security & Signing](security_signing.md)
- Registry service: [registry-v2.ts](../../server/src/lib/extensions/registry-v2.ts)
- Access rule and package check: [registryAccess.ts](../../server/src/lib/extensions/registryAccess.ts)
