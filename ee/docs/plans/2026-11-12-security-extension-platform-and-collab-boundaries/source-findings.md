# Source findings (verbatim)
Lossless copy of every security follow-up card this plan consolidates. Do not edit; PRD.md and features.json are the working artifacts.

---

## Source card `a6a08c7c-e56e-508f-a16e-c308f9f036d3`: Security: authz in POST

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4227** · merge `2eecabe7ce47` · review card `030d1fa4-e04b-5340-9900-6b57829a7368`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · critical — `ee/server/src/app/api/ext-bundles/finalize/route.ts:107-107` (`POST`)
   - Check: Client-controlled admin header exposes the bundle pipeline to unauthenticated memory exhaustion
   - Fingerprint: `ee/server/src/app/api/ext-bundles/finalize/route.ts#POST`

   **Evidence**
   An unauthenticated caller can set x-alga-admin:true because isAdmin trusts that request header directly at ee/server/src/app/api/ext-bundles/finalize/route.ts:46-48, satisfying POST's only authorization check at lines 103-110. The upload endpoint has the same defect at ee/server/src/app/api/ext-bundles/upload-proxy/route.ts:38-40 and 101-112, allowing the caller to upload a chosen compressed object to S3 at lines 220-238. Finalization delegates to extFinalizeUpload at finalize/route.ts:190-198. Although the compressed stream is capped at 200 MiB, extractManifestFromBundle buffers it and eagerly materializes the complete zstd output without an uncompressed-size limit at ee/server/src/lib/actions/extBundleActions.ts:74-91. This occurs at lines 344-358 before signature verification at lines 410-417 and tenant resolution at lines 452-455, so a small zstd expansion bomb can exhaust the server process before any trusted identity or signature is established. The merged PR did not introduce this defect; the investigation found it elsewhere. The risk ledger returned no accepted risk for this fingerprint.

   **Suggested fix**
   Replace x-alga-admin with server-established authentication and an explicit extension-publishing permission on upload, finalize, and abort routes. Also stream decompression and enforce hard uncompressed-byte, entry-count, manifest-size, and expansion-ratio limits before allocating or parsing the tar payload.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `67f21906-4a45-5aad-8cf6-73b26173653c`: Security: tenant-scoping in assertAccess

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4227** · merge `2eecabe7ce47` · review card `030d1fa4-e04b-5340-9900-6b57829a7368`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **tenant-scoping** · critical — `server/src/app/api/ext-debug/stream/route.ts:52-52` (`assertAccess`)
   - Check: Tenant override exposes other tenants' extension debug logs
   - Fingerprint: `server/src/app/api/ext-debug/stream/route.ts#assertAccess`

   **Evidence**
   An authenticated user with extension:read in their own tenant can supply another tenant's identifier through tenantId. assertAccess selects that untrusted value instead of currentUser.tenant at server/src/app/api/ext-debug/stream/route.ts:52, while hasPermission at line 59 checks only the current user's permission and never authorizes access to the selected tenant. GET and POST then build the victim's Redis key at lines 82-85 and 380-383; buildStreamKeys constructs ext-debug:<tenant>:<extension> at lines 143-149, and mapRedisEvent returns the stored message at lines 152-169. The behavioral test at server/src/app/api/ext-debug/stream/route.test.ts:76-90 explicitly demonstrates a session-tenant user reading query-tenant's stream. Runner events contain tenant-specific stdout, stderr, and arbitrary extension log messages at ee/runner/src/engine/debug.rs:23-53 and 75-87. The merged PR did not introduce this defect; the investigation found it elsewhere. The risk ledger returned no accepted risk for this fingerprint.

   **Suggested fix**
   Bind ordinary stream access to currentUser.tenant. If cross-tenant debugging is required, place it behind explicit platform-level authorization that validates access to the target tenant and extension, and use the same authorization gate for GET and POST.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `208ccd64-1f5d-5664-a746-cc5fc26dedcc`: Security: authz in POST

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3737** · merge `248c23a7552c` · review card `ff6bc494-405b-500d-a98e-e1b4072f0319`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · critical — `ee/server/src/app/api/ext-bundles/upload-proxy/route.ts:81-81` (`POST`)
   - Check: Spoofable headers let unauthenticated callers publish extension bundles into any tenant
   - Fingerprint: `ee/server/src/app/api/ext-bundles/upload-proxy/route.ts#POST`

   **Evidence**
   The global middleware checks only that an x-api-key header is present, without validating it (server/src/middleware.ts:524-555). The upload and finalize routes then treat the caller-controlled x-alga-admin: true header as the complete admin check (ee/server/src/app/api/ext-bundles/upload-proxy/route.ts:38-40,101-112; ee/server/src/app/api/ext-bundles/finalize/route.ts:42-49,103-109). Upload writes the supplied body to shared bundle storage (upload-proxy/route.ts:220-239), while finalization upserts the global extension registry before resolving tenant context (ee/server/src/lib/actions/extBundleActions.ts:437-454); tenant resolution itself accepts x-tenant-id before consulting a session (server/src/lib/tenant.ts:4-9). An unauthenticated caller can therefore send x-api-key:any, x-alga-admin:true, and x-tenant-id:<victim>, upload a malicious bundle, and finalize it into the victim tenant/global registry. The merged PR did not introduce this defect; the bundle-fetch and extension trust-boundary investigation found it elsewhere.

   **Suggested fix**
   Authenticate these routes in-process with the normal principal and RBAC resolver, derive tenant exclusively from that verified principal, and discard external x-alga-admin/x-tenant-id selectors. Persist a server-generated staging record bound to principal and tenant, require ownership during finalize/abort, and perform registry creation plus canonical bundle publication only after authorization inside one transactional workflow.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `b916e68f-d723-553b-b869-a36b8b692340`: Security: 2 findings in server.rs

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3737** · merge `248c23a7552c` · review card `ff6bc494-405b-500d-a98e-e1b4072f0319`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · critical — `ee/runner/src/http/server.rs:162-162` (`execute`)
   - Check: The runner execution endpoint ignores its service token and trusts caller-supplied capabilities
   - Fingerprint: `ee/runner/src/http/server.rs#execute`

   **Evidence**
   POST /v1/execute is registered directly at ee/runner/src/http/server.rs:123-132. Its handler accepts a JSON execution request and only checks that x-alga-tenant and x-alga-extension are nonempty (server.rs:162-203); it never validates x-runner-service-token, although the server backend sends that header (packages/product-ext-proxy/ee/runner-backend.ts:104-116). It then treats req.providers as the granted capability set (server.rs:260-280) and body-supplied tenant/install/user context as authoritative (server.rs:290-341). Any unauthenticated actor able to reach the Docker host or plain HTTP runner Service can invoke a known installed bundle directly, grant recognized capabilities, bypass gateway permission/rate-limit/audit checks, and execute extension routes or privileged host calls under forged context. The PR did not introduce the missing authentication, but its new Helm support for the plain HTTP docker backend made this trust boundary directly relevant.

   **Suggested fix**
   Put all privileged runner routes behind a common constant-time service-token or mTLS authentication layer and fail startup if that identity is unavailable. After authentication, resolve the canonical install, version, content hash, capability grants, limits, and tenant server-side; reject any routing/body mismatch instead of accepting those authorities from the request.
2. **tenant-scoping** · critical — `ee/runner/src/http/server.rs:205-205` (`CoreState`)
   - Check: Global idempotency keys replay responses across tenants and extensions
   - Fingerprint: `ee/runner/src/http/server.rs#CoreState`

   **Evidence**
   CoreState contains one process-wide HashMap keyed only by the raw idempotency string (ee/runner/src/http/server.rs:23-30,61-65). execute returns a cached response using only that key before loading or validating the tenant, extension, route, request body, or install (server.rs:205-210), then stores successful responses under the same unscoped key (server.rs:401-404). The public extension gateway forwards a caller-supplied x-idempotency-key unchanged for non-GET requests (server/src/app/api/ext/[extensionId]/[[...path]]/route.ts:361-388). Consequently, a tenant that reuses or predicts another tenant's key receives that tenant's cached status, headers, and body without executing its own authorized request; pre-seeding a predictable key also poisons the later victim request. The merged PR did not introduce this defect; investigation found it in the runner request state touched by the new process-wide execution work.

   **Suggested fix**
   Replace the string-key map with a bounded, expiring idempotency store keyed by authenticated tenant, install/version, extension route and idempotency key. Store a canonical request fingerprint and reject reuse when method, path, content hash, body, or relevant execution context differs.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `f1880db2-8437-52e7-888e-b15ed16b6deb`: Security: xss in DockerExtensionIframe

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3737** · merge `248c23a7552c` · review card `ff6bc494-405b-500d-a98e-e1b4072f0319`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **xss** · high — `packages/product-extensions/ee/DockerExtensionIframe.tsx:120-120` (`DockerExtensionIframe`)
   - Check: Same-origin extension iframes can take over the parent application
   - Fingerprint: `packages/product-extensions/ee/DockerExtensionIframe.tsx#DockerExtensionIframe`

   **Evidence**
   Docker mode intentionally uses same-origin path URLs (packages/product-extensions/ee/DockerExtensionIframe.tsx:13-16), and buildExtUiSrc defaults to /runner (packages/product-extensions/ee/lib/extensions/assets/url.shared.ts:19-23,43-49). The /runner route proxies the extension-controlled HTML and JavaScript through the application origin (server/src/app/runner/[[...path]]/route.ts:14-35). DockerExtensionIframe grants both allow-scripts and allow-same-origin (DockerExtensionIframe.tsx:112-120), so malicious extension JavaScript retains the application's origin and can access window.parent.document, make credentialed same-origin API requests, read non-HttpOnly browser state, or remove the sandbox and reload. The PR did not add the iframe flags, but its Helm runner.backend/publicBase settings make this vulnerable same-origin deployment mode directly configurable in production.

   **Suggested fix**
   Serve all extension UI content from a dedicated untrusted origin that cannot share application cookies or DOM origin, and require that origin in the iframe bridge. If path hosting must remain, omit allow-same-origin and update postMessage validation to bind messages to iframe.contentWindow while correctly handling the resulting opaque origin.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `b50481d4-a8c9-5441-b8b5-4769a63ec50b`: Security: crypto in finalizeUploadInternal

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3737** · merge `248c23a7552c` · review card `ff6bc494-405b-500d-a98e-e1b4072f0319`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **crypto** · high — `ee/server/src/lib/actions/extBundleActions.ts:410-410` (`finalizeUploadInternal`)
   - Check: Bundle finalization accepts missing or fabricated signatures as trusted releases
   - Fingerprint: `ee/server/src/lib/actions/extBundleActions.ts#finalizeUploadInternal`

   **Evidence**
   verifySignature explicitly performs no cryptographic verification: with a trust bundle, any nonempty signature text returns verified:true with reason 'stub acceptance' (ee/server/src/lib/extensions/bundles/verify.ts:258-300), while a missing signature returns required:true and verified:false (verify.ts:283-291). finalizeUploadInternal calls this stub without the bundle bytes (ee/server/src/lib/actions/extBundleActions.ts:410-417) and unconditionally creates the registry version regardless of required/verified state (extBundleActions.ts:419-448). An extension publisher can therefore provide arbitrary signature text—or no signature at all—and publish code that downstream metadata represents as satisfying the configured trust policy. The merged PR did not introduce this defect; tracing the runner's bundle credentials and integrity path led to the existing publication verifier.

   **Suggested fix**
   Verify a supported detached signature cryptographically over the exact computed bundle digest or immutable bundle bytes using the configured trust anchors. When policy requires a signature, reject before any registry or canonical-storage write unless verification succeeds; keep registry publication and storage promotion transactional so failures leave no trusted metadata.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `edc21b7a-3001-5724-ad81-4c48417e7dd1`: Security: secrets in POST

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3689** · merge `23bb28329503` · review card `33290656-25fd-53d4-83f7-ed7752036702`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **secrets** · critical — `server/src/app/api/internal/collab/persist/route.ts:22-22` (`POST`)
   - Check: Known Compose default key permits unauthenticated document overwrites
   - Fingerprint: `server/src/app/api/internal/collab/persist/route.ts#POST`

   **Evidence**
   The merged PR did not introduce this; the investigation found it elsewhere. The documented source-built production stack inherits COLLAB_PERSIST_API_KEY=alga-collab-persist-dev for both the server and Hocuspocus in CE (docker-compose.ce.yaml:36,332) and EE (docker-compose.ee.yaml:53,406); docker-compose.prod.yaml:1-34 switches services to production mode but does not replace or require that credential. The application is host-published (server/docker-compose.yaml:5-6). POST /api/internal/collab/persist authenticates solely by comparing x-api-key with that environment value (server/src/app/api/internal/collab/persist/route.ts:20-25), then accepts caller-supplied tenantId, documentId, and Yjs state and passes them to persistence (lines 27-51). An unauthenticated attacker can send the publicly known key and a non-empty crafted Yjs update to overwrite any identified document through packages/documents/src/lib/collabPersistence.ts:26-40. The risk check returned accepted:[] and sameFile:[].

   **Suggested fix**
   Remove the Compose fallback and provision a cryptographically random, per-install collaboration-persistence credential through Docker secrets for both services. Make production startup fail closed when it is missing or matches a known development value, and rotate the credential on existing Compose deployments.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `b76b45a4-9799-597e-b7c2-39777561ad33`: Security: authz in validateDocumentRoomAccess

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3689** · merge `23bb28329503` · review card `33290656-25fd-53d4-83f7-ed7752036702`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · critical — `hocuspocus/tenantValidation.js:112-112` (`validateDocumentRoomAccess`)
   - Check: Unauthenticated clients can read and persist changes to arbitrary collaborative documents
   - Fingerprint: `hocuspocus/tenantValidation.js#validateDocumentRoomAccess`

   **Evidence**
   The merged PR did not introduce this; the related Hocuspocus investigation found it elsewhere. Hocuspocus is publicly routed at /hocuspocus (helm/templates/istio/virtualservice.yaml:19-30), while Compose also publishes port 1234 on every host interface (hocuspocus/docker-compose.yaml:9-10). The server's sole connection gate calls validateDocumentRoomAccess (hocuspocus/server.js:66-67), but its document-room branch merely compares the attacker-controlled tenantId query parameter with the tenant embedded in the attacker-controlled room name (hocuspocus/tenantValidation.js:107-125); it checks no session, signed token, document permission, or document existence. An unauthenticated attacker who knows a tenant and document UUID can therefore join document:<tenant>:<document>?tenantId=<tenant>, synchronize any live room contents, and submit Yjs updates. CollabPersistenceExtension forwards those updates using its trusted service credential (hocuspocus/CollabPersistenceExtension.js:24-58), after which persistCollabSnapshot overwrites the tenant-scoped document_block_content row (packages/documents/src/lib/collabPersistence.ts:26-40). The risk check returned accepted:[] and sameFile:[].

   **Suggested fix**
   Issue short-lived, audience-bound document-room tokens only after authenticating the user and applying the existing document instance authorization. Require exact tenant, document, user, scope, audience, and expiry claims in the Hocuspocus gate, and reject every unrecognized room type instead of returning bypass.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.
