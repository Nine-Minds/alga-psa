# Source findings (verbatim)
Lossless copy of every security follow-up card this plan consolidates. Do not edit; PRD.md and features.json are the working artifacts.

---

## Source card `d24583f7-c7eb-5756-8b82-4b74cacf6ea2`: Security: 2 findings in pipeline.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4308** · merge `32383b2ba9ae` · review card `b529f737-3603-5b4f-ad49-d9c4224be673`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **dos** · medium — `packages/storage/src/ingest/pipeline.ts:189-189` (`openWriteSessionSink`)
   - Check: Multipart sink repeatedly copies large upload chunks, enabling memory and CPU exhaustion
   - Fingerprint: `packages/storage/src/ingest/pipeline.ts#openWriteSessionSink`

   **Evidence**
   The merged PR introduced this defect. An authenticated user with ticket-update access can submit a large multipart file through `POST /api/v1/tickets/{id}/documents`; `ApiTicketController.uploadDocument` buffers it at server/src/lib/api/controllers/ApiTicketController.ts:1450, `TicketService.uploadTicketDocument` creates a single Buffer at server/src/lib/api/services/TicketService.ts:1559, and `toSourceStream` emits that Buffer as one chunk at packages/storage/src/StorageService.ts:59-61. For every 8 MiB part, openWriteSessionSink concatenates the entire remaining chunk and copies its tail again at packages/storage/src/ingest/pipeline.ts:189-194. A probe against the merge commit showed a 64 MiB chunk caused 288 MiB of Buffer.concat allocation plus the separate Buffer.from tail copies. At the configured 500 MiB storage ceiling, the algorithm performs approximately 30.5 GiB of cumulative copying, allowing one permitted upload to exhaust a worker's memory or CPU. `alga-dev risk check` returned `accepted: []` and `sameFile: []`.

   **Suggested fix**
   Replace the pending-array/repeated-concatenation algorithm with a bounded byte queue or fixed-size part accumulator that consumes source buffers by offset and copies each byte at most once. It must handle arbitrarily large upstream chunks while retaining at most one part plus a bounded remainder. Add a behavioral test that feeds one large chunk and verifies bounded allocation or linear copy volume.
2. **dos** · medium — `packages/storage/src/ingest/pipeline.ts:54-54` (`sniffHead`)
   - Check: The 4 KiB MIME sniffer copies and examines an entire oversized first chunk
   - Fingerprint: `packages/storage/src/ingest/pipeline.ts#sniffHead`

   **Evidence**
   The merged PR introduced this defect. sniffHead is documented and configured to inspect 4,100 bytes, but packages/storage/src/ingest/pipeline.ts:54-70 appends the complete boundary-crossing chunk, concatenates all of it, and passes the full allocation to file-type. Buffer uploads are deliberately emitted as one chunk by packages/storage/src/StorageService.ts:59-61, and multiple upload entry points construct such Buffers from attacker-controlled files. A probe against the merge commit passed one 16 MiB chunk and observed the sniffer forwarding a single 16 MiB chunk despite `SNIFF_HEAD_BYTES` being 4,100. A large permitted upload therefore creates another file-sized allocation and hands the entire body to the detector, allowing authenticated uploaders to produce avoidable memory spikes and worker exhaustion. `alga-dev risk check` returned `accepted: []` and `sameFile: []`.

   **Suggested fix**
   Implement sniffHead as an exact prefix splitter: retain only the bytes needed to reach SNIFF_HEAD_BYTES, run detection on that bounded prefix, then emit the prefix and the untouched remainder separately. The implementation must bound memory independently of upstream chunk size, with a behavioral test using a single large input chunk.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `69ecdaf8-1fa1-505b-9a20-1265320b1df3`: Security: dos in removeSidecars

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4266** · merge `f8ff4ba571b8` · review card `8e784dcf-56dd-584f-9adf-767b57751ab6`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **dos** · medium — `packages/storage/src/providers/LocalStorageProvider.ts:128-128` (`removeSidecars`)
   - Check: Local uploads perform quadratic tenant-directory cleanup
   - Fingerprint: `packages/storage/src/providers/LocalStorageProvider.ts#removeSidecars`

   **Evidence**
   The merged PR introduced a call to removeSidecars after every successful local upload at packages/storage/src/providers/LocalStorageProvider.ts:108-109. removeSidecars then materializes and filters every entry in the destination directory at lines 124-135, although only files belonging to one session can match. Normal uploads are placed directly in a shared per-tenant directory by packages/storage/src/StorageProviderFactory.ts:79-96. An authenticated user with document-upload permission can repeatedly submit empty or tiny files through packages/documents/src/actions/documentActions.ts:2697-2751; the size validator has no minimum at packages/storage/src/config/storage.ts:77-86. Growing the directory to N files makes creation require cumulative O(N^2) directory-entry processing, and concurrent subsequent uploads each allocate and scan the entire directory, allowing one tenant to consume filesystem-worker, CPU, and memory resources shared by the server. The merged PR introduced this behavior; the previous local upload path did not scan the directory after each upload. The required risk check returned accepted=[] and sameFile=[].

   **Suggested fix**
   Give each write session a dedicated, UUID-validated session directory beneath a reserved staging root. Store its parts inside that directory and remove only that bounded directory on completion or abort; never enumerate the final object's parent directory. Keep the final destination path separate from the session path and atomically rename the assembled file after validation.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `d268eceb-7ef2-5a0b-8460-105f4e71912c`: Security: other in uploadFile

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4265** · merge `f997e0b7ef28` · review card `24643a18-be7f-5523-8790-c388360e634a`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **other** · medium — `packages/storage/src/StorageService.ts:187-187` (`uploadFile`)
   - Check: User uploads bypass restrictive MIME allowlists by spoofing the multipart content type
   - Fingerprint: `packages/storage/src/StorageService.ts#uploadFile`

   **Evidence**
   uploadDocument passes the attacker-controlled File.type to validation and storage (packages/documents/src/actions/documentActions.ts:2717-2725). StorageService.uploadFile treats that declared value as authoritative and validates it against the allowlist (packages/storage/src/StorageService.ts:187-188), while validateFileUpload compares only that string (packages/storage/src/config/storage.ts:89-107). The same declared MIME is persisted with the unmodified bytes (packages/storage/src/StorageService.ts:301-319). Consequently, where an operator configures an allowlist such as image/*, an authenticated uploader can send executable or HTML bytes with multipart type image/png and store the otherwise prohibited file. The API attachment pipeline already demonstrates the intended rule by sniffing bytes and letting detected content override claims (server/src/lib/api/services/documents/resolveSource.ts:172-199). The merged PR did not introduce this defect; the investigation found it in the authoritative storage path.

   **Suggested fix**
   Move user-upload content classification into the storage boundary and reuse it across every upload entry point. For buffered files, sniff the bytes, require claimed binary types such as image/* to match detected content, classify supported text formats through a trusted fallback, validate the resolved type against the allowlist, and persist that resolved type; reject conflicting or unclassifiable claims rather than trusting File.type.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `639c9750-2a96-5fd5-be5a-2f5707df03e8`: Security: dos in TokenBucketRateLimiter.tryConsume

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3891** · merge `a8b75499692f` · review card `bf982be4-3a16-509e-ac25-93e61d018a47`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **dos** · medium — `packages/core/src/lib/rateLimit/TokenBucketRateLimiter.ts:303-303` (`TokenBucketRateLimiter.tryConsume`)
   - Check: Concurrent requests bypass API token-bucket limits
   - Fingerprint: `packages/core/src/lib/rateLimit/TokenBucketRateLimiter.ts#TokenBucketRateLimiter.tryConsume`

   **Evidence**
   `enforceApiRateLimit` relies on `tryConsume` for REST API enforcement (`server/src/lib/api/rateLimit/enforce.ts:99-105`). That method performs separate Redis GET and SET operations: it reads the bucket at `packages/core/src/lib/rateLimit/TokenBucketRateLimiter.ts:303-315`, decrements local state at lines 318-330, and writes it at lines 331-354. An API-key holder can issue many concurrent requests that all read the same token count, are all allowed, and overwrite the bucket with substantially the same decremented value, so an arbitrarily large burst can consume approximately one token even when `RATE_LIMIT_ENFORCE=true`. An atomic Lua implementation already exists as `tryConsumeAtomic` starting at line 397 but is not used by this path. The race pre-existed; the merged PR extended the non-atomic method with configuration overrides and retained it in the enforcement path.

   **Suggested fix**
   Use a single atomic Redis operation for every enforced API consume. Extend the atomic implementation to accept the already-validated context configuration override, share one resolved configuration with response-header generation, and preserve the API limiter's intended Redis-failure policy without reverting to a read-modify-write sequence.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `a14e12f1-6901-50b0-8a32-b3840506645f`: Security: dos in verifyLicense

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3755** · merge `65e648a74a34` · review card `b373a49d-9063-5a6b-a2f1-a99870e8c5b4`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **dos** · medium — `packages/licensing/src/lib/verify-license.ts:54-54` (`verifyLicense`)
   - Check: Attacker-controlled invalid license strings grow a process-lifetime cache without bound
   - Fingerprint: `packages/licensing/src/lib/verify-license.ts#verifyLicense`

   **Evidence**
   verifyLicense keeps a module-global Map keyed by the complete token string (packages/licensing/src/lib/verify-license.ts:17) and caches every result except expired tokens, including malformed, unknown-kid, and bad-signature results (lines 53-62). submitLicense passes an authenticated user's arbitrary string into this function without a length limit at server/src/lib/actions/licenseManagementActions.ts:155-163. Repeated requests containing unique invalid strings therefore retain every string and result for the lifetime of each server process, allowing an authenticated user to exhaust memory and repeatedly crash application workers. Failed submissions never reach upsertLicenseState, so its cache clear does not mitigate the attack. The merged PR did not introduce this cache behavior; the investigation found it elsewhere along the touched license-verification path.

   **Suggested fix**
   Reject oversized tokens before verification and replace the unbounded Map with a size-bounded LRU/TTL cache. Do not cache attacker-controlled malformed or unknown-key inputs; caching valid signed tokens is sufficient for the normal hot path.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `4e91df69-a336-54a7-ba6f-20af4aeceee8`: Security: dos in fetchClientMetadata

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4070** · merge `97a8094007f8` · review card `55841dea-9916-5a42-b61a-ce10b8489fee`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **dos** · critical — `ee/server/src/lib/mcp/oauth/clients.ts:114-114` (`fetchClientMetadata`)
   - Check: Unauthenticated OAuth client metadata fetch buffers an unbounded response
   - Fingerprint: `ee/server/src/lib/mcp/oauth/clients.ts#fetchClientMetadata`

   **Evidence**
   An unauthenticated GET to `/api/mcp/oauth/authorize` reaches `prepareAuthorize`, which resolves the attacker-controlled `client_id` before checking for a user session (`ee/server/src/lib/mcp/oauth/authServer.ts:144-180`). On a cache miss, `resolveClient` fetches that URL (`ee/server/src/lib/mcp/oauth/clients.ts:145-155`). `fetchClientMetadata` clears its four-second timer as soon as response headers arrive, then calls `res.text()` before enforcing `MAX_DOC_BYTES` (`ee/server/src/lib/mcp/oauth/clients.ts:97-115`). An attacker-controlled HTTPS server can therefore return a chunked response or a small gzip body that expands without bound, consuming process memory; varying the client-id query string ensures repeated cache misses. The merged PR did not introduce this defect; the investigation found it in the MCP path implicated by the PR's authentication documentation.

   **Suggested fix**
   Fetch the document with the shared pinned/streaming safe-fetch mechanism, keep a total timeout active through body consumption, enforce the 64 KiB limit on decoded bytes while streaming, and cancel the response immediately at the limit.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `a85482f2-1644-5baf-b570-696354eede92`: Security: dos in resolveClient

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4101** · merge `06fc553411e6` · review card `b67c059b-ec20-5bbf-b024-fe38183d09b6`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **dos** · critical — `ee/server/src/lib/mcp/oauth/clients.ts:157-157` (`resolveClient`)
   - Check: Unauthenticated CIMD resolution permits unbounded durable OAuth-client cache growth
   - Fingerprint: `ee/server/src/lib/mcp/oauth/clients.ts#resolveClient`

   **Evidence**
   The authorization endpoint resolves `client_id` before authenticating the requester (`ee/server/src/lib/mcp/oauth/authServer.ts:144-185`). For every successfully served metadata URL, `resolveClient` inserts or updates a durable row keyed by the entire attacker-controlled URL (`ee/server/src/lib/mcp/oauth/clients.ts:145-174`). An attacker can host valid metadata at unique paths such as `https://attacker.example/client/<nonce>` and request authorization for each path, creating unlimited rows and cached JSON documents without an account. The schema makes `client_id` an unrestricted text primary key and has no expiration field or capacity bound (`ee/server/migrations/20260627170000_create_mcp_oauth.cjs:34-44`); no cleanup path exists at this revision. The merged PR did not introduce this; the investigation found it in the related MCP OAuth trust boundary.

   **Suggested fix**
   Do not fetch or persist CIMD metadata before establishing an authenticated session. Implement the metadata store as a capacity-bounded, expiring cache with durable eviction, while separately rate-limiting client resolution.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `d7304da6-0046-5200-b624-6b85f0d29696`: Security: dos in evaluateAlertRules

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4170** · merge `61d3dc554348` · review card `600e7ab2-d2bb-54e9-b0ef-bdf5011f1734`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **dos** · medium — `shared/rmm/alerts/ruleEvaluator.ts:42-42` (`evaluateAlertRules`)
   - Check: Legacy alert regexes permit catastrophic backtracking on provider-controlled details
   - Fingerprint: `shared/rmm/alerts/ruleEvaluator.ts#evaluateAlertRules`

   **Evidence**
   Legacy `messagePattern` validation only checks that `new RegExp(pattern)` compiles (`shared/rmm/alerts/contracts.ts:103-129,155-186`), so expressions such as `(a+)+$` are accepted. `evaluateAlertRules` synchronously applies the stored expression to combined message and details text (`shared/rmm/alerts/ruleEvaluator.ts:14-22,27-42`). PR 4170 broadens this attacker-influenced input by copying provider payload bodies into `details`, including Level payloads at `ee/server/src/app/api/webhooks/levelio/route.ts:319,370` and forwarding them at `route.ts:246-264`. A local proof using the same Node regex engine, `/(a+)+$/.test("a".repeat(26)+"!")`, consumed approximately 2898 ms for only 27 characters; repeated provider deliveries can monopolize Node workers. Exploitation requires a tenant with a vulnerable legacy rule and an actor able to influence delivered RMM alert data, so impact is conditional. The unsafe legacy mechanism pre-existed the PR, but the PR preserves it and expands its target to the new details field. The required risk check returned `accepted: []` and `sameFile: []`.

   **Suggested fix**
   Execute stored legacy patterns with a non-backtracking engine such as RE2 and reject unsupported constructs at save and load boundaries. Use the bounded engine consistently for every stored user regex rather than invoking JavaScript's backtracking engine.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `15e6ee6c-737d-5264-b206-30b9d23cb63a`: Security: dos in handle

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4179** · merge `bc5a4a33c1f6` · review card `0f7a714f-a480-59cc-8173-2f5f247cf254`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **dos** · medium — `server/src/app/api/ext/[extensionId]/[[...path]]/route.ts:408-408` (`handle`)
   - Check: Extension gateway removes timeout protection before buffering an uncapped runner response
   - Fingerprint: `server/src/app/api/ext/[extensionId]/[[...path]]/route.ts#handle`

   **Evidence**
   handle creates an abort timeout for the runner request at server/src/app/api/ext/[extensionId]/[[...path]]/route.ts:366-367, but clears it immediately after response headers arrive at line 408 and then buffers the entire response with resp.text() at line 409. It subsequently retains the full string while parsing JSON and base64-decodes the guest-controlled body at lines 424-472. The runner forwards an extension's body_b64 without enforcing a response-size limit (ee/runner/src/http/server.rs:391-406). Consequently, an installed malicious or compromised extension can return a very large body, causing hundreds of megabytes of string, parsed JSON, and decoded Buffer allocations in the main application process; a stalled body is also no longer covered by EXT_GATEWAY_TIMEOUT_MS. This requires an installed hostile extension, so impact is conditional. The merged PR did not introduce this; it is the same post-fetch buffering pattern found elsewhere. The required risk check returned no accepted or same-file entries.

   **Suggested fix**
   Keep the abort timer active through complete body consumption and enforce a streaming response-byte limit before JSON parsing. Also cap body_b64 at the runner boundary and validate decoded length before allocating the gateway response; share the bounded-reader mechanism with scheduled extension invocation.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.
