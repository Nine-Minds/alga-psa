# Plan: Make clickwrap agreement (29.8.73)

- Slug: `make-clickwrap-agreement`
- Date: `2026-09-04`
- Worktree: `feature/make-clickwrap-agreement`
- Status: Implemented (unpublished draft)

## 1. What this builds

A durable, version-stamped acceptance record for the Nine Minds Master Terms in
the **client portal**, plus a server-side gate that stops the portal from
advancing an appliance license order until the ordering client has accepted the
current version.

There was no clickwrap / EULA / terms-acceptance mechanism anywhere in the repo
before this card, and **no design plan existed** — this document records the
design that was actually built and the decisions taken under ambiguity.

## 2. Non-goals (explicit, from the card)

- **No end-to-end enforcement at the installer.** The appliance redeems install
  codes directly against the out-of-repo `alga-license` service and cannot
  evaluate PostHog flags. The eventual seam is
  `ee/appliance/host-service/install-code.mjs` (redeem) and
  `ee/appliance/host-service/setup-engine.mjs:1096-1120` (install-time
  redemption). Named as the follow-up.
- `nm-store` and `alga-license` are different repos; untouched.
- `ee/appliance/**` untouched.
- MSP-side `connectAppliance` (`/msp/licenses`) behaviour is unchanged (see §7).

## 3. Architecture

### 3.1 Agreement content module (single source of truth)

- **Body:** `packages/client-portal/src/agreements/masterTerms.tsx` exports
  `MasterTermsBody` — the *verbatim* extraction of the former inline JSX from
  `server/src/app/static/master_terms/page.tsx`. Both the public `/static/master_terms`
  route and the clickwrap render this one component, so the legal text cannot
  drift.
- **Identity:** `packages/licensing/src/lib/agreement-terms.ts` (pure, no deps)
  holds `agreementId`, `version` (`2026-04-22`), `effectiveDate`, title,
  `contentHash` (sha256 hex of the rendered body text), and the pure acceptance
  policy: typed-confirmation predicate, scroll-gate resolver, scroll-evidence
  validation. `masterTerms.tsx` imports/re-exports the identity constants so
  there is one copy.

### 3.2 Schema — `agreement_acceptances` (append-only)

Migration `server/migrations/20260904000000_create_agreement_acceptances.cjs`.
Tenant-scoped, Citus-distributed (colocated with `tenants`), registered in
`packages/db/src/lib/tenantTableMetadata.ts`.

Columns: `tenant`, `acceptance_id`, `user_id`, `client_id` (nullable snapshot of
the accepting portal user's client), `agreement_id`, `version`,
`content_hash char(64)`, `typed_confirmation` (raw value as typed),
`read_to_end`, `scroll_evidence jsonb`, `ip_address`, `user_agent`,
`accepted_at`, `created_at`.

Integrity guarantees (all named, tested):
- PK `(tenant, acceptance_id)`.
- `UNIQUE (tenant, user_id, agreement_id, version)` → re-accepting the *same*
  version is impossible structurally (idempotency), accepting a *new* version
  inserts a new row; rows are never updated or deleted.
- CHECKs: `typed_confirmation` must read `yes` once trimmed/lowercased
  (`lower(btrim(...)) = 'yes'`), `content_hash` must be 64 lowercase hex,
  `read_to_end IS TRUE`, agreement/version non-empty.

### 3.3 Domain store

`packages/licensing/src/lib/agreement-acceptance.ts` (server-only):
- `recordAgreementAcceptance(db, …)` — validates typed value + scroll evidence
  server-side, stamps the CURRENT agreement version + hash, writes one row,
  idempotent on repeat (returns existing row; unique-violation race handled).
- `getLatestAcceptanceForUser(db, …)` — latest acceptance for a portal user.
- `getCurrentAgreementAcceptanceForClient(db, …)` — the per-company predicate
  used by the install gate: any user of the client may accept on the company's
  behalf; returns `null` until the CURRENT version+hash is on record.

### 3.4 Client-portal actions

`packages/client-portal/src/actions/client-portal-actions/client-agreement.ts`
(`use server`, wrapped in `withAuth`):
- `getAgreementAcceptanceState()` — flag-gated; returns published agreement +
  the user's latest acceptance (+ `isCurrent`).
- `acceptMasterTerms(input)` — re-validates server-side (typed `yes`, scroll
  evidence completion semantics, current version/hash), records the row with IP/user-agent,
  returns the stored row.

Both fail closed: when `release-v1.5-feature` is off they return a disabled
state / `not-enabled` **without touching the DB** (no new queries when off).

### 3.5 Clickwrap UI

- Route: `server/src/app/client-portal/licenses/agreement/page.tsx`
  (server component; redirects to the dashboard when the flag is off — behaves
  as a non-existent route, consistent with neighbouring client-portal routes).
- Component: `packages/client-portal/src/components/agreements/AgreementAcceptancePage.tsx`.
  Renders the full agreement in a scrollable region; accept controls stay
  disabled until the reader reaches the end; a text input must read `yes`; on
  submit the server records the acceptance; afterwards a confirmation view shows
  version, effective date, and the acceptance timestamp.

### 3.6 Install gate (server-side enforcement)

The one portal action in this repo that advances an appliance install is the
**appliance-license order**: completing it is what mints the customer's
claim/install code downstream (submit → `license-order-stripe` provider →
`createApplianceLicenseCheckout` → Stripe session → webhook →
`applianceLicenseIssuanceWorkflow` → `mintClaimCode`). The gate is therefore
enforced at that execution chokepoint in
`ee/server/src/lib/appliance-license/checkout.ts`:
`createApplianceLicenseCheckout` now throws `AgreementAcceptanceRequiredError`
(pointed back at the clickwrap route) when `release-v1.5-feature` is on and
`getCurrentAgreementAcceptanceForClient` returns nothing for the ordering
client. This is a true server-side gate — it holds however the checkout is
reached, not by hiding a button. When the flag is off the whole check is
skipped: no query, no new error path.

The distribution-tenant **Licenses page**
(`packages/client-portal/src/components/licenses/ClientLicensesPage.tsx`) shows
the visible blocked state behind the flag (banner + replaced purchase CTA that
link to the clickwrap). That is UX only; enforcement is the server gate above.
The blocked-state UI is **client-scoped**: it keys on the same per-company
predicate the server gate enforces (`clientHasCurrentAcceptance`, i.e. any user
of the client has accepted the current version), never on the acting user's
personal acceptance — so once one user of a company accepts, every other user
of that company sees the normal surface and is never pushed into a redundant
re-acceptance. The clickwrap page's own "you already accepted this version"
state remains per-user.

## 4. Decisions taken under ambiguity

1. **Which portal action carries the gate.** Verified in code:
   `ClientLicensesPage` exposes no install code and the client-portal package
   has *no* action that redeems claim/install codes; the only redeemers are the
   appliance install path (`ee/appliance`, out of scope) and the MSP-side
   `connectAppliance` on a running appliance. The portal action that genuinely
   *advances* an appliance install is starting the license order whose completion
   mints the code → gate lives in `createApplianceLicenseCheckout`.
2. **MSP-side claim-code entry.** `LicenseManagementPage` / `connectAppliance`
   left unchanged (per card default). Noted as a follow-up alongside the
   installer seam.
3. **Scroll gate is not an accessibility trap.** Content that fits without
   scrolling counts as read (`fits-without-scroll`); keyboard scrolling fires the
   same scroll events as a mouse; a window/content resize re-evaluates. Pure
   resolver in `agreement-terms.resolveScrollCompletion`; disabled accept button
   unlocks only when the reader is demonstrably at the end.
4. **Typed confirmation.** The stored value is the raw string the user typed,
   untouched. Acceptance criterion is `trim().toLowerCase() === 'yes'`, enforced
   server-side and structurally by the DB CHECK.
5. **Completion evidence is checked against the published terms.** Evidence
   carries the displayed agreement ID, version, and content hash. The server
   rejects stale identities, unmeasurable or impossible geometry, invalid
   timestamps, and metrics inconsistent with the claimed completion method.
   Browser dimensions remain a client attestation; they cannot prove a human
   read the text. The UI rechecks measurable completion at submit time.
6. **Content hash.** Literal constant derived from the rendered body and pinned
   by a test (an edit without a version/hash bump fails CI). A hash mismatch
   forces re-acceptance even if the version label is unchanged.
7. **Content extraction scope.** Extraction was a mechanical move of the existing
   JSX body (not a rewrite of the legal text), so `/static/master_terms`
   rendering is unchanged.

## 5. Feature-flag gating

Every new/changed surface is behind `release-v1.5-feature`:
- client: `useFeatureFlag('release-v1.5-feature', …)` from `@alga-psa/ui/hooks`;
- server: `isFeatureFlagEnabled(..., { tenantId, userId })` from `@alga-psa/core`
  (fails closed when no checker is registered).
- Migration is unconditional (schema always applies).

Flag OFF ⇒ route redirects, actions no-op without DB access, Licenses page
unchanged, checkout skips agreement queries. Direct purchase authorization
is required regardless of the agreement flag.

## 6. Files

New:
- `server/migrations/20260904000000_create_agreement_acceptances.cjs`
- `packages/licensing/src/lib/agreement-terms.ts` (+ `.test.ts`)
- `packages/licensing/src/lib/agreement-acceptance.ts`
- `packages/client-portal/src/agreements/masterTerms.tsx`
- `packages/client-portal/src/actions/client-portal-actions/client-agreement.ts`
- `packages/client-portal/src/components/agreements/AgreementAcceptancePage.tsx` (+ test)
- `server/src/app/client-portal/licenses/agreement/page.tsx`
- `server/src/test/integration/agreementAcceptance.integration.test.ts`

Changed:
- `server/src/app/static/master_terms/page.tsx` (renders shared `MasterTermsBody`)
- `packages/client-portal/src/components/licenses/ClientLicensesPage.tsx` (flag-gated blocked banner)
- `ee/server/src/lib/actions/applianceLicenseActions.ts` (authenticated purchase scope)
- `ee/server/src/lib/appliance-license/checkout.ts` (trusted checkout helper and install gate)
- `packages/db/src/lib/tenantTableMetadata.ts` (register table)
- package.json exports/deps, vitest alias, metadata test allowlist

## 7. Follow-ups (not in this card)

- Installer enforcement at `ee/appliance/host-service/install-code.mjs` +
  `setup-engine.mjs:1096-1120` (appliance cannot read PostHog flags).
- Decide whether MSP-side `connectAppliance` (claim-code redemption on a running
  appliance) should share the gate.
- Surfacing/billing copy for the blocked purchase error beyond the default alert.

## 8. Draft review corrections

### Round 1 defects (repair pass)

Verification defect round 1 flagged two residual gaps on top of the original
implementation. Both were largely already closed at `b938f75a3e`; this pass
closed the remaining corners. No push/PR (publication policy unchanged).

- **Defect 1 (server must not trust caller-shaped scroll proof).** Already
  closed at `b938f75a3e` for the persistence path: `recordAgreementAcceptance`
  validates `isCurrentTermsScrollEvidence` (identity equals
  `CURRENT_MASTER_TERMS`, `reachedEnd` true, completion method re-derived from
  the geometry) before writing, and stamps row `version`/`content_hash` from
  `CURRENT_MASTER_TERMS` (`agreement-acceptance.ts:139,146`). Remaining corners
  closed here:
  - `acceptMasterTerms` now rejects non-client-portal callers
    (`user.user_type !== 'client'` or no `contact_id`) and refuses to record
    when the acting user's client cannot be resolved from their contact
    (`client-agreement.ts:192,215`). An acceptance is only meaningful when it is
    attributable to a client company (that is what the install gate checks); a
    `client_id: null` row could never satisfy the gate yet would silently consume
    the `(user, agreement, version)` unique slot. Regression:
    `client-agreement.accept.test.ts`.
  - `resolveScrollCompletion` clamps any caller-supplied `tolerancePx` to
    `SCROLL_END_TOLERANCE_PX` (`agreement-terms.ts:114`). The tolerance exists
    only to absorb sub-pixel rounding, so a caller can make the gate stricter but
    never wider; without the clamp a huge `tolerancePx` made a reader at the top
    of an overflowing document count as done. Server validation never reads a
    caller tolerance anyway, so this is defense-in-depth. Regression:
    `agreement-terms.test.ts` ("never lets a caller-supplied tolerance widen…").
  - Integration zero-rows matrix extended to the remaining required classes —
    `reachedEnd:false`, non-finite metrics (`NaN`, `Infinity`), negative metrics,
    and a `scrolled` claim 1px shy of the end (`agreementAcceptance.integration.test.ts`).
- **Defect 2 (purchase action must not accept caller-selected client scope).**
  Already closed at `b938f75a3e`: `purchaseApplianceLicense` derives the client
  server-side from the session user's contact and requires the submission to be
  one the acting user authored for that same client, rejecting mismatches before
  Stripe or mutation. Remaining corner closed here: the redundant
  `input.clientId` was removed from `PurchaseApplianceLicenseInput`
  (`applianceLicenseActions.ts`) — scope is purely derived, a caller-supplied
  client id no longer exists as an input and carries no authority. Regressions:
  "does not honor a caller-supplied client id" (unit) and the purchase-scope case
  in the integration suite now asserts a stale `clientId` field does not select
  another client's accepted state.
  - **Decision on the flag-branch boundary in `checkout.ts`:** the
    submission↔client cross-check (`checkout.ts:100-108`) stays **inside** the
    `release-v1.5-feature` branch. It is a new defense-in-depth check (it did not
    exist before this feature), so the flag is not turning any *pre-existing*
    authorization on/off. On the trusted `license-order-stripe` path
    (`providers.ts`) `context.clientId` is server-derived from the just-inserted,
    requester-authenticated submission (`submissionService.ts`), so flag-off does
    not open a caller-selected-scope hole; on the direct-action path
    `purchaseApplianceLicense` authorizes scope outside the flag. Keeping the
    check inside the flag preserves the plan's byte-for-byte flag-off claim (no
    new query on the provider path), asserted by "preserves the trusted provider’s
    flag-off path without agreement queries".
  - The flag-off unit case now demonstrates scope authorization via a foreign
    submission (the old `clientId` knob no longer exists): still rejected before
    Stripe with the flag off.

### Original corrections (round 0)

- Direct purchase derives the client from the authenticated tenant's active
  portal user and contact. The submission must belong to that requester and
  client; mismatched caller IDs fail before Stripe or submission updates.
- The trusted checkout helper lives outside the server-action module. With the
  release flag enabled it resolves the persisted submission client, rejects a
  mismatch, and uses that client for acceptance lookup and Stripe metadata.
- Scroll evidence includes the displayed terms identity. Persistence checks
  identity and completion before any acceptance lookup or insert. The rendered
  content hash regression continues to pin the identity to the legal text. The
  UI submits the identity bundled with the rendered body, including when the
  state action advertises newer terms to an old browser bundle.
- Behavioral coverage includes malformed/stale evidence, submit-time layout
  changes, another client's acceptance, requester and tenant isolation, valid
  checkout metadata and updates, and flag-off behavior.
- Validation: 55 policy/UI/purchase unit tests and 13 migrated-Postgres
  integration tests passed. Integration tests use `clickwrap_agreement_test`
  on an isolated temporary Postgres instance. The first attempt against the
  default local configuration failed authentication before tests ran.

Exact passing commands (from the worktree root):

```sh
npx vitest run --root server src/test/unit/applianceLicensePurchase.test.ts ../packages/licensing/src/lib/agreement-terms.test.ts ../packages/client-portal/src/components/agreements/AgreementAcceptancePage.test.tsx ../packages/client-portal/src/components/licenses/ClientLicensesPage.gate.test.tsx ../packages/client-portal/src/agreements/masterTerms.hash.test.ts
DB_HOST=127.0.0.1 DB_PORT=32768 DB_USER_ADMIN=postgres DB_PASSWORD_ADMIN=clickwrap-local-test DB_USER_SERVER=app_user DB_PASSWORD_SERVER=clickwrap-local-test npx vitest run --root server src/test/integration/agreementAcceptance.integration.test.ts
git diff --check
```

The database credentials above are disposable local test credentials; port
32768 was assigned to the temporary container for this validation run.

#### Round 1 (repair pass) commands

```sh
npx vitest run --root server src/test/unit/applianceLicensePurchase.test.ts ../packages/licensing/src/lib/agreement-terms.test.ts ../packages/client-portal/src/components/agreements/AgreementAcceptancePage.test.tsx ../packages/client-portal/src/components/licenses/ClientLicensesPage.gate.test.tsx ../packages/client-portal/src/agreements/masterTerms.hash.test.ts
npx vitest run --root server ../packages/client-portal/src/actions/client-portal-actions/client-agreement.accept.test.ts
DB_HOST=127.0.0.1 DB_PORT=5472 DB_USER_ADMIN=postgres DB_PASSWORD_ADMIN=$(cat secrets/postgres_password) DB_USER_SERVER=app_user DB_PASSWORD_SERVER=$(cat secrets/db_password_server) npx vitest run --root server src/test/integration/agreementAcceptance.integration.test.ts
git diff --check
```

The unit command passes 58 tests (5 files); the new action-guard file passes 6
tests; the integration suite passes 18 tests. Integration ran against the
running dev Postgres at `127.0.0.1:5472` (worktree `secrets/postgres_password`
+ `secrets/db_password_server`); the scratch DB is `clickwrap_agreement_test`
(dropped/recreated each run). `.env.localtest` points `DB_PASSWORD_*` at
container secret paths that do not resolve on the host, so override them as
above. Typecheck (`tsc --noEmit`) passes for `packages/licensing`,
`packages/client-portal`, `ee/server` and `server` (EE/server need
`NODE_OPTIONS=--max-old-space-size=12288`).
