# Design — cryptographic extension bundle signatures (5d2b4401, alga-2026-0003774)

Finding f3 (high) from the security review of PR 4344. Code references are to `origin/main` at `0e32eb5133`.

This is the public version of the plan. Details of related work outside this change are withheld and tracked privately.

## 1. Defect: confirmed, and slightly wider than reported

| Claim | Evidence |
| --- | --- |
| Any nonempty signature is accepted | `ee/server/src/lib/extensions/bundles/verify.ts:277-300` returns `verified: true, reason: "stub acceptance"`. Reproduced by calling it with `signatureText: 'not a signature'`. |
| A missing signature does not stop publishing | `ee/server/src/lib/actions/extBundleActions.ts:425-463` passes `sigResult` straight to `upsertVersionFromManifest` and never reads `required` or `verified`. `registry-v2.ts:672-738` does not check them either. |
| The caller can replace the manifest | `extBundleActions.ts:359-374` extracts the bundled manifest only when `manifestJson` is absent or blank. Publisher, version, runtime, UI, endpoints and capabilities all come from the override, which is also stored as the canonical `manifest.json` (`:485-489`). |

Also found:

- **The trust anchor is never read.** `loadTrustBundle` (`verify.ts:251`) returns the env value itself. `.env.example:85`, `runner.kservice.yaml:19` and the docs set it to a file path. A missing file goes unnoticed.
- **The verdict is lost.** `registry-v2-repo-knex.ts` `versions.create` always writes `extension_bundle.signature = null`, so nothing can be rechecked at install or load.
- **No working signer exists.** `alga sign` (`sdk/alga-client-sdk/src/lib/sign.ts`) writes a `SIGNATURE PLACEHOLDER` text file for all three advertised algorithms (cosign, x509, pgp). `publish.ts:170-178` and `InstallerPanel.tsx` never send a signature. There is no format to be compatible with.

### Call-site audit

| Site | Today | Plan |
| --- | --- | --- |
| `extBundleActions.ts` `finalizeUploadInternal` | Only live publish path (server action and HTTP route) | Enforce |
| `extRegistryV2Actions.ts:186,405` update and install | Look up a version row; no integrity check | Revalidate |
| `installConfig.ts:166` `loadBundleContentHash` (ext proxy, scheduler, runner install-config) | Returns the hash; no check | Revalidate |
| `installDomainActions.ts:24,56` `lookupByHost`, `validate` (runner) | Return or match the hash; no check | Revalidate |
| `server/src/lib/extensions/gateway/registry.ts:32` `resolveVersion` (`/api/ext`, `/ext-ui`) | Same | Revalidate; confirm reachability in EE first |
| `registry-v2.ts:226,398` `attachBundle` and private `verifySignature` stub | No caller found | Delete the stub; use the shared verifier or remove `attachBundle` |
| `s3Provider.ts:31,36` (always `true`), `server/src/lib/extensions/signing.ts`, `verify.ts` `verifyBundle` | No callers found | Delete |

## 2. Sibling cards

Two sibling cards also change `extBundleActions.ts`. What they change is withheld here. Merge order: 72e3d030, then 6f035d09, then this card.

This card changes manifest resolution (`:359-374`), signature policy (`:425-432`), one argument to the upsert (`:452-463`) and the copy precondition (`:475`).

To keep the overlap small:

- New logic lives in `bundles/verify.ts` and a new `bundles/publishPolicy.ts`. `extBundleActions.ts` gets calls only. (It is a `"use server"` file, so helpers should not be exported from it.)
- This card does not edit the areas the siblings own. Our change in `publish.ts` is one body field.
- Build can start now. Rebase after each sibling merges, and do not merge this card ahead of them.

## 3. Mechanism

### Signature format

One format: **Ed25519**, using `node:crypto` only (same approach as `packages/licensing/src/lib/verify-license.ts`).

- The digest is the lowercase SHA-256 of the exact `.tar.zst` bytes, as `hashSha256Stream` already computes. No tar canonicalisation.
- Signed message, UTF-8: `alga-extension-bundle:v1\nsha256:<64 hex>\n`. The prefix stops a signature made for another purpose from being reused.
- `signature.text` is JSON: `{"v":1,"alg":"ed25519","keyId":"<sha256 of SPKI DER>","sig":"<base64>"}`. Cap it at 4 KiB, parse strictly, and require a 64-byte signature.
- Cosign, x509, pgp and unknown formats are refused when a signature is required. The caller's `algorithm` field never selects the verifier.
- The signature is a sidecar file. `pack-project.ts:42` can place a `SIGNATURE` inside the archive, but a file inside the archive cannot sign the archive's own digest.

### Trust anchors

- `SIGNING_TRUST_BUNDLE` is inline PEM if it contains `-----BEGIN`; otherwise it is a file path.
- Unset or blank means no policy. **Set but unreadable, empty, or containing an unsupported block means required and rejected** (`SIGNATURE_POLICY_MISCONFIGURED`, 500).
- Accept `PUBLIC KEY` blocks holding Ed25519 keys. Refuse `CERTIFICATE` blocks: `createPublicKey` would extract the key without checking chain or expiry.
- Each key names its publisher on a `Publisher: <name>` line before its block; `Publisher: *` marks an operator key. Without this, any trusted signer could publish as any publisher, which is the impact the finding describes. A key without the line is a configuration error.

### Finalize order

1. Hash the staged object (existing).
2. Load the policy and verify the signature over the **computed** hash. Reject here, before decompressing.
3. Always extract the bundled manifest. If `manifestJson` was sent, require identical UTF-8 bytes, else `MANIFEST_MISMATCH`.
4. Parse the bundled manifest and check that the key may sign for `manifest.publisher`.
5. Registry write, now including the signature text.
6. Copy to the canonical key with `CopySourceIfMatch` set to the ETag that was hashed. Also require the extraction read to return that ETag. This ties the hash, manifest and copy to one object.

Codes: `SIGNATURE_REQUIRED`, `SIGNATURE_INVALID`, `MANIFEST_MISMATCH` (400); `SIGNER_NOT_TRUSTED`, `PUBLISHER_NOT_AUTHORIZED` (403). `upsertVersionFromManifest` also throws if it receives `required && !verified`, so a future caller cannot repeat the omission.

### Persistence and revalidation

- Store the signature text in the existing `extension_bundle.signature` column. No migration.
- Never trust a stored verdict. Recompute from hash, signature and current keys, so removing a key revokes its bundles.
- **Install and update:** verify the signature and publisher, re-extract the manifest from the tenant's canonical bundle, and compare its derived fields with the version row. Refuse on mismatch or a missing object.
- **Load:** verify signature and publisher in one shared helper used by the load rows in section 1. On failure return no hash (or `valid: false`); the ext proxy and scheduler already refuse a missing hash. No bundle read on this path.

### Making signed publishing usable

Without this, turning the policy on blocks all publishing.

- `alga sign <bundle> --key <pkcs8.pem>` writes the real sidecar. The three placeholder algorithms return an error.
- `alga publish --signature <file>` sends it. The installer gets an optional signature file input.
- Correct `security_signing.md`, the CLI docs and `.env.example`.

## 4. Compatibility

| Case | Result |
| --- | --- |
| Policy unset, unsigned bundle | Publishes, installs and loads as today (`required: false, verified: false`) |
| Policy unset, signature supplied | Publishes; text is stored but reported unverified |
| Policy unset, differing `manifestJson` | **Now refused.** The installer's custom-manifest box and manual fallback stop being useful |
| Policy set, unsigned or placeholder signature | **Now refused** |
| Policy set, extension already published | **Stops loading.** Every existing row has a null signature. Published versions are immutable, so recovery is a new signed version |
| `.env.example` copied unchanged | **Publishing refused**, because the example path does not exist. Comment the line out in this change |

This repository's Helm chart and Compose files do not set `SIGNING_TRUST_BUNDLE`. The hosted configuration (`nm-kube-config`) and customer environments were **not checked**. Check them before merge.

## 5. Tests, written first

Unit tests drive the real `extFinalizeUpload` with an in-memory bundle store, a recording registry repository, generated Ed25519 keys and real `.tar.zst` fixtures. Each rejection asserts **zero** registry writes and **zero** canonical copies.

| # | Case | On main |
| --- | --- | --- |
| 1 | Policy set, garbage signature | Fails: published |
| 2 | Policy set, valid signature from an untrusted key | Fails: published |
| 3 | Policy set, valid signature for a different bundle | Fails: published |
| 4 | Policy set, no signature | Fails: published |
| 5 | Policy set, trusted key for another publisher | Fails: published |
| 6 | Trust file missing, or contains a certificate | Fails: published |
| 7 | `manifestJson` differs from the bundle, policy set and unset | Fails: override stored |
| 8 | Valid signed bundle, with and without identical `manifestJson` | Publish passes; stored-signature assertion fails |
| 9 | Policy unset, unsigned bundle | Passes; guards compatibility |
| 10 | Staged object changes between hash and copy | Fails: copied |

Integration tests against Postgres: install, update and each load helper refuse a null signature, a tampered signature, a removed key, and (install and update only) an edited version row; all accept a valid one. SDK test: `alga sign` output verifies with the server verifier, so the two message builders cannot drift.

For human review: run 1, 4, 7, 8 and 9 on the live stack, showing registry row counts before and after.

## 6. Decisions for human review

1. **Format.** Recommend Ed25519 only. Cosign, X.509 or PGP would need chain, identity or keyring policy that nobody has defined.
2. **Publisher binding in the trust file.** Recommend yes. A plain key list leaves cross-publisher forgery open to any trusted signer.
3. **Refuse a differing manifest even when no policy is set.** Recommend yes, and remove the installer's override inputs. The alternative is to refuse only when the policy is on.
4. **Existing unsigned extensions once the policy is on.** Recommend refusing at load as well. The alternative is to enforce at publish, install and update first, and at load later.
5. **Wildcard versions (`1.2.*`) under a policy.** Recommend refusing. One signed bundle could otherwise be republished repeatedly as a newer version.
6. **Signer, CLI and installer changes in this card.** Recommend yes. If split out, the policy cannot be used until that work ships.

### Follow-ups, not in this card

- **Key expiry and rotation** beyond adding and removing keys in the trust file.
- Other follow-ups are withheld here and tracked privately.
