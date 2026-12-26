# Extension bundle publishing: authorization plan

- Date: 2026-12-26
- Finding: f1 (critical), `ee/server/src/app/api/ext-bundles/finalize/route.ts#POST`, from the security review of PR 4344 (merge `d28d51d02f26`)
- Audited revision: `origin/main` at `0e32eb5133cb479457871e83d86ef259779c921e`
- Status: design only; awaiting the decisions in section 6
- Redacted: this repository is public, so parts of this plan are withheld and kept on the private board

## Summary

The finding is real on current main, and wider than reported. Anyone who can reach the app can publish, finalize or delete extension bundles without credentials, in two independent ways:

1. **HTTP routes.** `x-alga-admin: true` plus any non-empty `x-api-key` passes the gate. The key is never validated.
2. **Server actions.** The same operations are exported from a `"use server"` module with no authentication. They need neither header, so fixing only the routes leaves the hole open.

The fix requires a validated principal with `extension:write` at both entry points, takes the tenant only from that principal, and accepts only that tenant's staging keys. Normal web UI and CLI publishing keeps working for users who hold the permission.

## 1. Defect confirmation and sibling audit

### Runtime evidence

Harmless requests to this card's development stack, running a build of the audited revision. Object keys did not exist and nothing was created.

| Request | Result | Meaning |
|---|---|---|
| finalize, no `x-api-key` | 401 | Middleware checks that a key is present |
| finalize, `x-api-key: bogus` | 403 | Route gate |
| finalize, bogus key and `x-alga-admin: true` | 500 `S3_HEAD_FAILED` | **Gate bypassed, storage called** |
| abort, bogus key and `x-alga-admin: true` | 500 `INTERNAL_ERROR` | **Gate bypassed, delete attempted** |
| upload-proxy, bogus key and `x-alga-admin: true` | 400 size required | **Gate bypassed** |
| `extGetUploadLimit` action, no session or key | 200 with the limit | **Anonymous execution** |
| `extAbortUpload` action, no session or key, non-staging key | 200 `noop` | **Anonymous execution** |
| `extFinalizeUpload` action, no session or key, another tenant's key format | `S3_HEAD_FAILED` | **Anonymous, storage called** |
| Control: `/api/v1/extensions/install`, bogus key | 401 invalid key | The correct pattern already exists |

Not demonstrated: a completed forged publish. Object storage is unreachable on this stack (`ENOTFOUND host.docker.internal`), so the registry write after the storage read is established by reading the code. The regression tests must prove it.

### Bundle surfaces

| Surface | State on main | Action |
|---|---|---|
| `ext-bundles/finalize` | Header or `EXT_BUNDLES_ALLOW_INSECURE` gate; calls the action | Fix |
| `ext-bundles/upload-proxy` | Same gate; staging key `sha256/_staging/<uuid>/...` has no tenant | Fix |
| `ext-bundles/abort` | Same gate; can delete any tenant's staged upload | Fix |
| presign / initiate-upload | No such route exists; some docs still mention it | Docs only |
| CE wrappers in `server/src/app/api/ext-bundles/*` | Return 501 in CE | Pin with a test |
| `extUploadProxy` | No auth | Fix |
| `extFinalizeUpload` | No auth; accepts any key containing `/_staging/`; writes the global registry **before** resolving a tenant | Fix |
| `extAbortUpload` | No auth; deletes any key containing `/_staging/` | Fix |
| `extGetUploadLimit` | No auth; returns a configuration value | Fix for consistency |

`upsertVersionFromManifest` in `registry-v2.ts` is the only live path that writes registry versions, and finalize is its only non-test caller. The install, update and uninstall routes under `/api/v1/extensions` validate the key and check `extension:write`.

## 2. Legitimate callers

| Caller | Path | Effect of the fix |
|---|---|---|
| Web UI, `InstallerPanel.tsx` | Server actions only | Works for users with `extension:write`; others are refused at upload instead of at install |
| CLI `alga extension publish`, SDK `publishExtension` | upload-proxy, finalize, then `/api/v1/extensions/install` | Works with a valid key for the stated tenant whose user has `extension:write`. Install already requires this |
| CLI `--no-install` | upload-proxy, finalize | **Breaks for invalid or under-privileged keys. Intended** |
| Service principals | Same HTTP routes | Work if the role has `extension:write`; an act-as call needs it on both identities |
| Scripts sending only `x-alga-admin`, or relying on `EXT_BUNDLES_ALLOW_INSECURE` | HTTP routes | **Break. Intended**; they need a real key |
| CI in this repository | None found | None |

The SDK sends back whatever key upload-proxy returned, so changing the staging key format needs no client release. It may keep sending `x-alga-admin`; the server will ignore it.

By default only the MSP `Admin` role in the PSA product has `extension:write`.

Not checked: the external deployment repository (`nm-kube-config`), hosted environment values, and private or customer publishing scripts. Confirm these before release.

## 3. Authorization design

**Entry points**

- **HTTP routes:** `withApiKeyAuth` and `withPermission('extension', 'write')`, as in `api/v1/extensions/install`. API key only: no browser code calls these routes, and refusing cookies avoids a CSRF surface.
- **Server actions:** `withAuth`, reject client users, then `hasPermission(user, 'extension', 'write')`.
- **Identity:** `x-alga-admin` is ignored. `x-tenant-id` may only narrow API key lookup; a mismatch is a 401. Remove `isAdmin` and `insecureBypassAllowed`.

**Shared core**

Move upload, finalize and abort into a new module without `"use server"`, `ee/server/src/lib/extensions/bundles/publication.ts`. Each function takes an explicit authorized `{ tenant, userId }`. Routes and actions become thin wrappers, and no unguarded function remains network-callable. The core takes the tenant only from that argument.

**Staging keys**

One helper builds and parses `tenants/<tenant>/_staging/<uuid>/bundle.tar.zst`. Parsing is an exact, anchored match with tenant equality. Anything else (another tenant, traversal, legacy `sha256/`, canonical keys) gets the same 403 without touching storage, so the response does not reveal whether an object exists.

**Order for finalize**

1. Authenticate.
2. Check permission, product and tier.
3. Parse the body and check key ownership.
4. Read and hash the staged object; validate the manifest.
5. Write the registry.
6. Copy to the principal's canonical path.

Upload authenticates before reading the request stream. Abort checks ownership before deleting.

**Behavior kept:** the 409 duplicate-version payload, `responseMode: 'result'` for the UI, size limits and hash checks. The in-memory rate limit is keyed by authenticated tenant and user instead of the spoofable `x-forwarded-for`. Storage errors returned to callers stop including internal host names and keys.

## 4. Files and compatibility

**Change**

- `ee/server/src/app/api/ext-bundles/{upload-proxy,finalize,abort}/route.ts`
- `ee/server/src/lib/actions/extBundleActions.ts`
- `ee/server/src/lib/extensions/bundles/publication.ts` (new), with the staging-key helper beside it
- `ee/server/src/components/settings/extensions/InstallerPanel.tsx`, only if permission refusals need clearer display
- Docs that recommend the header or bypass: `ee/docs/extension-system/e2e-minio-walkthrough.md`, `enterprise-build-workflow.md`, `samples/hello-world-e2e.md`, `sdk/samples/component/secrets-demo/README.md`
- Tests in section 5, plus `ext-bundles-finalize-duplicate.route.integration.test.ts` and `extBundleUploadLimit.test.ts`, which currently pass without authenticating

No migration is needed. All product code stays under `ee/`.

**Compatibility risks**

- Uploads staged over HTTP before deployment have legacy keys and must be uploaded again. Orphaned objects need storage cleanup.
- `withApiKeyAuth` adds the standard API rate limit and product gate. Unlisted paths such as `/api/ext-bundles` are allowed for PSA and denied for AlgaDesk and co-managed tenants, the same result as `/api/v1/extensions`.
- Streaming uploads must still work through the wrapper; tests cover this.

## 5. Regression tests

Write these first and record them failing on the audited revision. Use real Postgres, route handlers, key validation, `withAuth` and RBAC. Fake only object storage, recording every call. Base the setup on `T014.ticketsRestPrincipalKey.integration.test.ts` and its `spHarness` helper.

Fixtures: tenants A and B; in A, an Admin, an internal user without `extension:write`, a client user and a service principal; API keys for each eligible user; staged bundles in A and B.

Every refusal must also assert no new `extension_registry`, `extension_version` or `extension_bundle` rows and **no storage calls**.

| Exploit attempt | Expected |
|---|---|
| No credentials: each route and each action | 401 / refused |
| Bogus key with `x-alga-admin: true` | 401 |
| Bogus key with `x-alga-admin` and B's `x-tenant-id` | 401 |
| A's valid key with B's `x-tenant-id` | 401 |
| Session cookie with a bogus key on the HTTP routes | 401 |
| Key or session without `extension:write`, with and without `x-alga-admin` | 403 / refused |
| Client user | Refused |
| Anonymous action with B's `x-tenant-id` | Refused |
| A finalizes or aborts B's staging key | 403; B's object is intact |
| Traversal, prefixed, suffixed, legacy or canonical key | 403 |
| `EXT_BUNDLES_ALLOW_INSECURE=true` without a valid key | 401 |

| Positive control | Expected |
|---|---|
| A's key with `extension:write`: upload, finalize | Success; staging and canonical keys under A; registry rows written |
| Same key: upload, abort | Only that object is deleted |
| Admin session through the actions, both manifest paths | Success |
| Admin session of A with B's `x-tenant-id` | Success, stored under A only |
| Service principal with the permission | Success |
| Duplicate version | Existing 409 payload |
| CE build | Routes still return 501 |

Also add a guard test that fails if `extBundleActions.ts` exports an action that runs without a session, then repeat the section 1 requests against the fixed build. A full publish over HTTP needs working object storage on the review stack.

## 6. Decisions for Human Review

| # | Decision | Recommendation |
|---|---|---|
| D1 | Withheld | Withheld |
| D2 | Withheld | Withheld |
| D3 | Remove `EXT_BUNDLES_ALLOW_INSECURE`, or keep it for development | Remove |
| D4 | HTTP routes accept API keys only | Yes |
| D5 | Require the Extensions tier to publish, as install does | Yes |
| D6 | Refuse legacy staging keys with no transition period | Yes; uploading again is cheap |

## 7. Follow-up

- Stop sending `x-alga-admin` from the SDK, and remove `initiate-upload` from docs.
- Other items are withheld.
