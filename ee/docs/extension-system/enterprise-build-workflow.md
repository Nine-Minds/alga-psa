# Publish an extension bundle

Use an active internal Alga PSA user with `extension:write`. The installer uses the signed-in user. The CLI uses that user's API key from `ALGA_API_KEY`. Publishing derives the tenant from the user associated with the session or key.

## Pack and publish

From a built extension project, run `alga pack --project .`. The bundle contains its `manifest.json`. Publish the resulting file with the CLI:

```sh
alga extension publish ./bundle.tar.zst --base-url "$ALGA_API_BASE_URL" --no-install
```

To install immediately, omit `--no-install` and pass the tenant associated with the API key using `--tenant "$ALGA_TENANT_ID"`. The publisher receives a conflict when the same extension version already exists. Publish a new version or use a wildcard version such as `1.2.*`.

The HTTP upload returns `upload.stagingId`. Finalize and abort accept a JSON object containing that ID. The same principal must complete or abort the upload within one hour. Upload again if the ID expires. Changing API keys is fine when the keys resolve to the same user.

## Configure detached signing

Set `SIGNING_TRUST_BUNDLE` on the app server to one or more concatenated PEM Ed25519 public keys in the SubjectPublicKeyInfo format. Keep the corresponding private key with the publisher. The CLI signs the raw 32-byte SHA-256 digest of the finished compressed bundle.

```sh
alga sign ./bundle.tar.zst --key ./ed25519-private-key.pem
alga extension publish ./bundle.tar.zst --base-url "$ALGA_API_BASE_URL" \
  --signature ./bundle.tar.zst.SIGNATURE --no-install
```

Signing is required when trust anchors are configured. Repacking changes the digest and requires a new signature. The API reports `version.signatureStatus` as `unverified` when trust anchors are absent. The detached signature file is separate from the bundle.

## Configure storage and limits

Configure the server's S3-compatible endpoint, region, credentials, and bundle bucket. For MinIO, enable path-style addressing where required. The server stores staged uploads at `tenants/<tenant>/_staging/<id>/bundle.tar.zst`. Published content lives at `tenants/<tenant>/extensions/<extension>/sha256/<hash>/bundle.tar.zst`, with a manifest copy alongside it.

| Setting | Default |
| --- | --- |
| `EXT_BUNDLES_MAX_COMPRESSED_BYTES` | 209715200 |
| `EXT_BUNDLES_MAX_EXPANDED_BYTES` | 536870912 |
| `EXT_BUNDLES_MAX_TAR_ENTRIES` | 10000 |
| `EXT_BUNDLES_MAX_MANIFEST_BYTES` | 262144 |
| `EXT_BUNDLES_MAX_EXPANSION_RATIO` | 100 |
| `EXT_BUNDLES_RATELIMIT_WINDOW_MS` | 60000 |
| `EXT_BUNDLES_RATELIMIT_MAX` | 30 per publisher |

Set each limit to a positive integer. The Settings file upload also observes the server action body limit. Put the manifest near the beginning of the archive for faster validation. The publishing decoder uses Node's native Zstandard support and requires Node 22.15 or later.
