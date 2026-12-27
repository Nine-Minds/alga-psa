# PRD: Bound memory, cache growth and concurrency on shared and unauthenticated paths

- Slug: `2026-11-12-security-bound-resource-consumption`
- Date: `2026-11-12`
- Status: Draft
- Theme: denial of service (resource exhaustion)

## Summary

A security review of recently merged PRs produced nine follow-up cards (ten findings) that share one defect class: a boundary that accepts attacker-influenced data or requests without a hard bound on bytes, entries, time or concurrency. This project fixes them together by applying one mechanism consistently: every fetch, upload, cache and rate-limit boundary gets an explicit size, count, time or concurrency cap, implemented through a few shared helpers instead of ten local patches.

## Problem

- Storage ingest copies a large buffered upload once per 8 MiB part and hands the whole first chunk to the MIME sniffer, so one permitted upload can burn tens of GiB of cumulative copying and spike memory.
- The local storage provider scans the whole shared per-tenant directory after every upload, making N uploads cost O(N^2).
- Uploads can be stored under a spoofed declared MIME type (finding believed already fixed on main; needs re-confirmation and coverage of residual entry points).
- The API token-bucket limiter does a non-atomic read-modify-write, so a concurrent burst consumes roughly one token and the limit is not enforced.
- The license verification cache is an unbounded process-lifetime map keyed by attacker-supplied strings.
- The unauthenticated MCP OAuth authorize endpoint fetches an attacker-chosen metadata URL without a body cap or body timeout (decompression bomb or endless chunked body), and persists a durable row per unique URL with no cap, expiry or rate limit.
- Legacy RMM alert regexes run on JavaScript's backtracking engine against provider-supplied text (catastrophic backtracking).
- The extension gateway cancels its timeout when headers arrive, then buffers the runner reply and base64-decodes it with no size cap; the runner does not cap guest body_b64 either.

## Goals

1. Every cited boundary enforces an explicit bound that holds regardless of upstream chunking, compression or request concurrency.
2. Introduce or extend a small number of shared helpers and reuse them across call sites: a bounded response reader, a bounded (LRU/TTL) cache, an atomic token-bucket consume with an explicit failure policy, and a linear-time regex execution path.
3. Each finding is closed with a failing-without-the-fix regression test, or explicitly refuted with pinned code evidence.
4. No change in behavior for legitimate callers (normal uploads, normal API traffic, valid licenses, valid CIMD clients, ordinary alert rules, ordinary extension responses).

## Non-goals

- Streaming the multipart request body end to end for ticket document uploads (the controller buffers the whole file before storage). Noted in SCRATCHPAD as a follow-up; this project bounds what happens downstream of it.
- Global WAF, per-IP infrastructure throttling, or observability and metrics additions beyond what the existing limiter already emits.
- Replacing the predicate engine or redesigning alert rules; only the legacy regex execution and validation change.
- New product features.

## Shared mechanism

One principle, four reusable pieces. Reuse existing components first (docs/AI_coding_standards.md); do not create near-duplicates.

1. **Bounded byte handling at stream boundaries.** Consume incoming buffers by offset into a fixed-size accumulator (parts) or prefix splitter (sniff) so each byte is copied at most once and retained memory is independent of upstream chunk size.
2. **Bounded outbound reads.** A single reader that streams a Response body, counts decoded bytes, keeps one deadline running across headers and body, and cancels the response at the limit. Candidate home: extend or extract from `server/src/lib/net/safeFetch.ts` (already pinned-address, manual-redirect, streamed byte cap, total timeout). Used by the CIMD fetch, the extension gateway, scheduled extension invocation and runner-backend call sites.
3. **Bounded caches and stores.** In-memory: size-bounded LRU/TTL, caching only values an attacker cannot mint (valid signed license tokens). Durable: capacity bound plus expiry plus eviction that never removes rows that are still referenced.
4. **Atomic, policy-explicit rate limiting and linear-time regex.** Every enforced API consume is one atomic Redis operation; the failure policy (open for the API limiter, closed for security endpoints) is an explicit parameter. Stored user regexes run on a non-backtracking engine and unsupported constructs are rejected at save and load.

## Per-area fix approach

### Storage ingest (F001, F002)
- `openWriteSessionSink`: replace the pending-array plus concat plus tail-copy loop with an offset-based accumulator. Retain at most one part plus a bounded remainder; slice parts by offset from each incoming chunk; keep part numbering, the 5 MiB non-final minimum, the final-part rule (a part is only sent once more bytes are known to follow) and receipts unchanged.
- `sniffHead`: exact prefix splitter. Hold only the bytes needed to reach SNIFF_HEAD_BYTES, run detection on that prefix, emit the prefix then the untouched remainder as separate chunks. Preserve flush-time decision for short and empty streams.

### Local storage provider (F003)
- Give each write session a dedicated UUID-validated session directory beneath a reserved staging root under basePath. Parts live inside it; complete assembles, validates the assembled file (size against the configured maximum and, where an allowlist applies, the type check) and only then atomically renames it into the final path, so a failed validation leaves no final object and removes only that session directory; complete and abort remove only that directory. Never enumerate the final object's parent. Keep everything derivable from the handle plus basePath so a fresh instance can still resume, and keep `listFiles` and `delete` from exposing the staging root. Rename must stay on one filesystem. Handles carrying a non-UUID or path-traversal session id, or a partial outside the staging root, are rejected. T003 asserts rejection, staging-root hiding, fresh-instance resume and validate-before-rename (a failed validation leaves no final object).

### Upload content-type classification (F004, F018)
- The main upload path is already fixed on origin/main (ingest sniff + `resolveUploadMime`): re-confirm with file:line evidence and record it in SCRATCHPAD; for that path T004 is a guard test only, not a regression test. F004 stays open for the residual that is still broken on origin/main: the entity-image branch of `uploadFile` has an `isSvg` shortcut (extension `.svg` or declared `image/svg+xml`) that stores the buffer as-is as `image/svg+xml` without checking content, so non-SVG bytes named `x.svg` are persisted. Fix by verifying SVG content (text whose root element is `svg`) in that branch, including the cropRect+SVG path; this is the T004 case that fails without the fix. Also verify the remaining residual entry points: `uploadStream`, `uploadStream` (trusts declared MIME; both current callers pass a code-chosen type with origin system-artifact). Prefer making a header-derived MIME a compile-time error for system-artifact origin over a runtime check; T014 pins this with a type-level assertion so the test fails without the fix. Add the spoofed-type regression test for the entity-image SVG shortcut. The classification rule must also reject unclassifiable binary claims and classify supported text formats (csv, txt, json, svg) through the trusted text fallback; T004 covers both.

### Rate limiter (F005, F015)
- Extend `tryConsumeAtomic` to accept the already-validated config override and an explicit failure policy; have `enforceApiRateLimit` use it with one resolved config shared with response-header generation. API policy stays fail-open on Redis unavailability (remaining -1 sentinel preserved so the existing metric still fires); a corrupt stored bucket denies under any policy. Do not add a second near-duplicate consume method. Then audit the other non-atomic `tryConsume` callers and move those acting as abuse limits (public and unauthenticated endpoints in particular) to the atomic path. The audit is an executable deliverable: T015 runs a concurrency case per caller that stays enforced and lists every caller left best-effort with its recorded reason; SCRATCHPAD records the per-caller decision.

### License verification cache (F006)
- Reject tokens over a maximum length before parsing. Replace the `Map` with a bounded LRU/TTL cache; only cache valid signed tokens (the hot path). Never cache malformed, unknown-kid, bad-signature or expired results. Apply in `verifyLicense` so every caller is covered. Keep `clearLicenseVerifyCache` semantics.

### MCP OAuth client metadata (F007, F008, F016, F017)
- Fetch through the shared pinned safe-fetch with the bounded reader: total timeout spans the body, 64 KiB limit applies to decoded bytes while streaming (disable compression or count after decoding), cancel at the limit. This also closes the resolve-then-fetch DNS rebinding gap.
- Do not fetch or persist metadata before an authenticated session exists: reorder `prepareAuthorize` so the login redirect happens first (callbackUrl returns to authorize after sign-in).
- `mcp_oauth_clients` becomes a capacity-bounded expiring cache: add expiry/last-seen index, a maximum row count with durable eviction (oldest or expired first), never evicting a client referenced by an active grant. Rate-limit client resolution per source address with the atomic limiter (fail closed on this unauthenticated endpoint).
- Migration: follow the repository's migration conventions and the citus-migration-gotchas skill; the table is instance-wide.

### RMM alert rules (F009)
- Execute stored legacy patterns on a non-backtracking engine (RE2 or equivalent); reject unsupported constructs (backreferences, lookaround) at the save boundary (`contracts.ts`) and at load in the evaluator (skip the rule with a warning, as invalid patterns are skipped today). Use the same engine for every stored user regex. Audit result (2026-11-12): the only sites that compile a stored or provider-supplied regex are the `messagePattern` validation and `isValidRegex` in `contracts.ts` and the two `new RegExp` calls in `ruleEvaluator.ts`; `packages/predicates` has no regex operator. F019 migrates all of them to one helper and T016 guards against a new site appearing. Engine choice must fit the packaging constraint that `shared/rmm` is bundled into the temporal worker dist; record the decision in SCRATCHPAD.

### Extension gateway (F010-F014)
- Keep the abort timer active through complete body consumption; read the runner reply with the shared bounded reader (cap configurable, default sized relative to the existing 10 MB request cap); enforce the cap before JSON.parse; validate decoded `body_b64` length from the base64 string length before allocating the Buffer.
- Cap `body_b64` at the runner boundary (ee/runner execute response) so the guest cannot produce an oversized reply.
- Apply the same reader to scheduled extension invocation (`readResponseTextWithLimit` currently measures after buffering) and to the sibling runner-backend call sites that call `response.json()` (verifyFirst: confirm each is reachable with an untrusted extension body).

## Ordering and risk

- Land the shared bounded reader (F011) before its consumers (F007, F010, F012, F014); land the atomic-limiter extension (F005) before the authorize rate limit (F017) and the audit (F015).
- Legitimate callers that could break: (a) large but valid uploads near the 500 MiB ceiling, so keep part semantics and throughput tests; (b) extension responses larger than the new cap: choose the default with headroom and make it configurable; (c) API clients if the atomic limiter changes bucket arithmetic: bucket JSON format is shared, so existing buckets remain valid; (d) existing legacy alert rules that use constructs RE2 rejects: audit stored rules (read-only query, no tenant identifiers recorded) and surface them as invalid rather than failing the pipeline; (e) CIMD clients: authorization now requires sign-in before metadata is fetched, which is already how the flow proceeds.
- Migration: one additive migration for the client cache (expiry/index; eviction logic is code). Reversible, no data backfill required; existing rows are treated as already-seen.
- Local staging layout (F003) changes where in-flight parts live; stale partial files from before the change are not referenced by new sessions and can be cleaned by the existing delete paths or ignored.

## Acceptance criteria

1. For each source finding there is either a merged fix with a regression test that fails without the fix, or a recorded refutation with file:line evidence. Features marked `verifyFirst` are explicitly re-confirmed before closing.
2. A single 64 MiB chunk into the write-session sink copies each byte at most once and retains at most one part plus remainder; sniffHead retains only the sniff window regardless of chunk size.
3. Local provider complete/abort never enumerates the shared parent directory; upload cost does not grow with the number of sibling files.
4. 200 concurrent requests against an enforced API bucket of N tokens allow exactly N.
5. Unique malformed license strings do not grow the cache; oversized tokens are rejected pre-parse.
6. Unauthenticated authorize requests cause no outbound fetch and no database row; CIMD documents over 64 KiB decoded, or that stall after headers, are refused within the deadline; the client table cannot grow past its bound.
7. A catastrophic-backtracking legacy pattern evaluates in linear time or is rejected at save/load; ordinary patterns behave identically.
8. Extension gateway, scheduled invocation and the runner enforce a response-byte cap and a deadline that covers the body.
9. `tests.json` entries are implemented and passing; `features.json` flags flipped as each ships.

## Every finding is a judgment, not proof

The source cards were produced by an automated review and are judgments with evidence, not proofs. The implementer confirms each by reading the code on current origin/main (the findings were written against earlier merge commits and main has moved), then either fixes it with a regression test that fails without the fix or records why it is not real. Do not silently drop a finding; `source-findings.md` is the lossless record and each finding maps 1:1 to a feature.

## Source cards

| Card id | Original title | Original PR |
|---|---|---|
| d24583f7-c7eb-5756-8b82-4b74cacf6ea2 | Security: 2 findings in pipeline.ts (F001, F002) | #4308 |
| 69ecdaf8-1fa1-505b-9a20-1265320b1df3 | Security: dos in removeSidecars (F003) | #4266 |
| d268eceb-7ef2-5a0b-8460-105f4e71912c | Security: other in uploadFile (F004, F018) | #4265 |
| 639c9750-2a96-5fd5-be5a-2f5707df03e8 | Security: dos in TokenBucketRateLimiter.tryConsume (F005, F015) | #3891 |
| a14e12f1-6901-50b0-8a32-b3840506645f | Security: dos in verifyLicense (F006) | #3755 |
| 4e91df69-a336-54a7-ba6f-20af4aeceee8 | Security: dos in fetchClientMetadata (F007) | #4070 |
| a85482f2-1644-5baf-b570-696354eede92 | Security: dos in resolveClient (F008, F016, F017) | #4101 |
| d7304da6-0046-5200-b624-6b85f0d29696 | Security: dos in evaluateAlertRules (F009) | #4170 |
| 15e6ee6c-737d-5264-b206-30b9d23cb63a | Security: dos in handle (F010-F014) | #4179 |

Features F011-F019 are plan-added (shared helpers and same-pattern call sites derived from the cards' suggested fixes and from reading current code); see `features.json`.
