# Enterprise Build Workflow: build → pack → publish

This guide covers building, packing, and publishing an extension bundle to S3-compatible storage (e.g., MinIO) with the `alga` CLI, locally and in CI.

References
- [Development Guide](development_guide.md)
- [Manifest schema](manifest_schema.md)
- [Runner S3 Integration](runner-s3-integration.md)
- [Upload Proxy API](../../server/src/app/api/ext-bundles/upload-proxy/route.ts) (streaming, 200 MiB cap)
- [Finalize API](../../server/src/app/api/ext-bundles/finalize/route.ts)

## Stages

1) Build: compile the extension into the project's `dist` directory.
2) Pack: create `bundle.tar.zst` from the project and compute its sha256.
- Sign (required when the server has a signature policy): write an Ed25519 signature for the packed bundle.
3) Publish: upload the bundle to a staging key, finalize it into the registry, and install it for the tenant.

`alga extension publish` runs stages 2 and 3. It does not build, so run `alga build` first. It does not sign either: to publish a signed bundle, pack, sign, then publish the `.tar.zst` file.

Finalize writes two objects to the bundle bucket:
- `tenants/<tenant>/extensions/<registryId>/sha256/<hash>/bundle.tar.zst`
- `tenants/<tenant>/extensions/<registryId>/sha256/<hash>/manifest.json`

`<tenant>` is the API key's tenant. `<registryId>` and `<hash>` are the `registryId` and `contentHash` that publish prints.

## Install the CLI

You need Node 18+, plus `tar` and `zstd` on your PATH.

- From npm: `npm install -g @alga-psa/cli`, then `alga --help`.
- From this repository, after `npm install`: `npm run build:sdk && npm -w sdk/alga-cli run build`, then `node sdk/alga-cli/dist/cli.js --help`.

## Commands

The examples use an extension project in `./my-extension`, with `manifest.json` at its root.

### Build

```bash
alga build --project ./my-extension
```

This installs the project's dependencies if `node_modules` is missing (`--skip-install` turns that off), then runs its build. An extension with API endpoints or a `wasm` runtime must end up with `dist/main.wasm` or `dist/component.wasm`. UI assets are packed from `dist/ui`, or from `ui` if that does not exist.

### Pack

```bash
alga pack --project ./my-extension --out ./out/bundle.tar.zst
```

- `--project` defaults to the current directory, and `--out` to `<project>/dist/bundle.tar.zst`. Positional paths are ignored.
- Pack fails if the output file already exists. Pass `--force` to overwrite it.
- The sha256 is written next to the bundle: `bundle.sha256` for `bundle.tar.zst`, otherwise `<file name>.sha256`.

### Sign

Required only when the server has a signature policy (`SIGNING_TRUST_BUNDLE`).

```bash
alga sign ./out/bundle.tar.zst --key ./publisher.key.pem
```

This writes an Ed25519 signature to `./out/bundle.tar.zst.SIGNATURE`. The signature covers the exact bytes of the packed file, and the server's trust bundle must list the key for the manifest's publisher. Key and trust-bundle formats: [security_signing.md](security_signing.md).

### Publish

```bash
alga extension publish ./my-extension --force \
  --api-key "$ALGA_API_KEY" \
  --tenant "$ALGA_TENANT_ID" \
  --base-url "$ALGA_API_BASE_URL"
```

| Option | Environment variable | Meaning |
|---|---|---|
| `--api-key <key>` | `ALGA_API_KEY` | Required. See [Authentication](#authentication). |
| `--tenant <tenantId>` | `ALGA_TENANT_ID` | Required. The tenant that owns the key. |
| `--base-url <url>` | `ALGA_API_BASE_URL` | Server URL. Defaults to `http://localhost:3000`. |
| `--signature <file>` | | Send the signature written by `alga sign`. Requires publishing the signed `.tar.zst` file, not a project directory. |
| `--no-install` | | Publish without installing for the tenant. |
| `--force` | | Overwrite an existing `dist/bundle.tar.zst` when packing. Without it, publish fails if one is there. |
| `--timeout <ms>` | | Abort the requests after this many milliseconds. |

Publish also accepts a packed bundle instead of a project directory. The server reads `manifest.json` from inside the bundle. If a `manifest.json` also sits in the bundle's directory, it must match that one.

```bash
alga extension publish ./out/bundle.tar.zst \
  --signature ./out/bundle.tar.zst.SIGNATURE
```

Leave out `--signature` if you did not sign.

Publish computes the bundle's sha256 and sends it with the upload. The server rejects the bundle if the hash does not match the stored bytes.

## Authentication

- Publishing needs an API key whose user has the `extension:write` permission. By default only the MSP Admin role has it. This applies to local servers too.
- The bundle is published under the key's tenant. An invalid key, or a key from another tenant, gets a 401. A user without the permission gets a 403.

## Server storage and local MinIO

Set these on the server process. The CLI does not need them.
- `STORAGE_S3_ENDPOINT`: e.g., `http://localhost:9000` (MinIO)
- `STORAGE_S3_BUCKET`: e.g., `alga-bundles`
- `STORAGE_S3_REGION`: e.g., `us-east-1`
- `STORAGE_S3_ACCESS_KEY`, `STORAGE_S3_SECRET_KEY`: MinIO credentials
- `STORAGE_S3_FORCE_PATH_STYLE`: `true` for MinIO (the default when an endpoint is set)
- `STORAGE_S3_BUNDLE_BUCKET`: optional separate bucket for bundles; defaults to `STORAGE_S3_BUCKET`

`RUNNER_*` variables are not needed for publishing. See [Runner S3 Integration](runner-s3-integration.md) for serving and execution.

For MinIO, create the configured bucket before you publish. The [MinIO walkthrough](e2e-minio-walkthrough.md) covers uploading through the UI.

## CI outline

Adapt this to your CI system (GitHub Actions, GitLab CI, Jenkins, etc.).

Environment:
- `ALGA_API_KEY`: API key whose user has `extension:write` (store it as a secret)
- `ALGA_TENANT_ID`: tenant that owns the API key
- `ALGA_API_BASE_URL`: server URL, e.g. `https://ee.example.com`

The CI image needs Node 18+, `tar`, and `zstd`.

```bash
# 1. Install the CLI
npm install -g @alga-psa/cli

# 2. Build
alga build --project ./my-extension

# 3. Pack, and keep the bundle and its sha256 as build artifacts
alga pack --project ./my-extension --out ./out/bundle.tar.zst --force

# 4. Sign it (required when the server has a signature policy)
alga sign ./out/bundle.tar.zst --key "$SIGNING_KEY_FILE"

# 5. Publish that bundle and install it for the tenant
alga extension publish ./out/bundle.tar.zst \
  --signature ./out/bundle.tar.zst.SIGNATURE
```

- Change `version` in `manifest.json` for every release. Publishing a version that already exists fails with a 409 (`EXTENSION_VERSION_ALREADY_EXISTS`).
- `alga extension publish` exits with a non-zero code if packing, upload, or finalize fails.
- A failed install only logs `Install failed (<status>)`, and the command still exits with 0. To fail the job on it, publish with `--no-install`, then run `alga extension install <registryId> --version <version>`.
- On success it prints `registryId`, `versionId`, `contentHash`, and `installId` as readable text, not JSON. If later steps need these values, call `publishExtension` from `@alga-psa/client-sdk`, which returns them.

To validate, check that `contentHash` matches `./out/bundle.sha256` and that both objects exist in the bundle bucket under `tenants/<tenant>/extensions/<registryId>/sha256/<contentHash>/`. For a UI check, load the extension in a test environment.

## Notes

- Bundles are content-addressed by sha256. Treat the canonical paths as immutable.
- The Runner and browser clients should rely on immutable URLs and ETag/If-None-Match when caching. See [Runner S3 Integration](runner-s3-integration.md).
- `manifest.json` must be valid JSON with at least `name`, `version`, and `runtime`. See [Manifest schema](manifest_schema.md).
