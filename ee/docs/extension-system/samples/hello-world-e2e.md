# Hello World Sample Extension — E2E Install

This sample provides a minimal UI-only extension that displays “Hello World” in an iframe. Use it to validate the upload→finalize→list flow against MinIO/S3.

## Files
- Manifest: [ee/extensions/samples/hello-world/manifest.json](ee/extensions/samples/hello-world/manifest.json)
- UI entry: [ee/extensions/samples/hello-world/ui/index.html](ee/extensions/samples/hello-world/ui/index.html)
- UI script: [ee/extensions/samples/hello-world/ui/main.js](ee/extensions/samples/hello-world/ui/main.js)
- App menu: declares `ui.hooks.appMenu.label = "Hello World"` so the sample appears in the host navigation menu once installed.

## A) Install via the Install UI

Prereqs:
- MinIO/S3 env configured (STORAGE_*), and app running.
- Signed in as a staff user with the `extension:write` permission (by default, an MSP Admin).
- Ensure the enterprise flow is configured per the E2E walkthrough: [e2e-minio-walkthrough.md](ee/docs/extension-system/e2e-minio-walkthrough.md:1)

Steps:
1) Pack the sample into a tar.zst, from the repository root:
   - mkdir -p out && tar -C ee/extensions/samples/hello-world -cf - manifest.json ui | zstd -19 -f -o out/hello-world-bundle.tar.zst
   - Use tar and zstd directly: `alga pack` needs a compiled WASM file, and this sample has none.
2) Sign (required only if the server has a signature policy):
   - alga sign ./out/hello-world-bundle.tar.zst --key ./publisher.key.pem
3) Open the Install page:
   - Path: /msp/settings/extensions/install
   - Component for reference: [page.tsx](ee/server/src/app/msp/settings/extensions/install/page.tsx:1)
4) Fill the form:
   - File: select ./out/hello-world-bundle.tar.zst
   - Declared Hash: (optional) paste the SHA-256 that `shasum -a 256 out/hello-world-bundle.tar.zst` prints (lowercase, 64 hex chars)
   - Content-Type: application/octet-stream
   - Signature file: select ./out/hello-world-bundle.tar.zst.SIGNATURE (if you signed)
   - The manifest is read from the bundle
5) Initiate Upload → Upload File → Finalize
   - You should see a success payload { extension, version, contentHash, canonicalKey }.
6) Confirm in S3/MinIO:
   - Objects bundle.tar.zst and manifest.json appear under tenants/<tenant>/extensions/<registryId>/sha256/<hash>/
7) Verify the extension appears in the Extensions list:
   - /msp/settings/extensions
   - List component: [Extensions.tsx](ee/server/src/components/settings/extensions/Extensions.tsx:1)
8) Open/view the extension (host will load the iframe at the Runner-served URL once installed per environment).

## B) Install via CLI

1) Pack as in A, step 1. The server reads the manifest from inside the bundle.
2) Sign (required only if the server has a signature policy):
   - alga sign ./out/hello-world-bundle.tar.zst --key ./publisher.key.pem
3) Publish the bundle with an API key whose user has `extension:write`:
   - alga extension publish ./out/hello-world-bundle.tar.zst --signature ./out/hello-world-bundle.tar.zst.SIGNATURE --api-key $ALGA_API_KEY --tenant $ALGA_TENANT_ID --base-url <server URL>
   - Leave out --signature if you did not sign
4) Verify output and check the Extensions list.

## Notes
- The Hello World sample is UI-only. The host menu integration references the UI entry declared in the manifest ("ui/index.html").
- For Runner UI serving, the iframe URL must point to `${RUNNER_PUBLIC_BASE}/ext-ui/{extensionId}/{contentHash}/index.html`. The host constructs this automatically for installed extensions per the system design.
- If you enable a signature policy (SIGNING_TRUST_BUNDLE), the signing key must be listed in it for the manifest's publisher. See [security_signing.md](../security_signing.md).
