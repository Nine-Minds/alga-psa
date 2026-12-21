# Zoom Phone Integration — PRD

Status: draft for review · Owner: Natallia · Branch: `integration/zoom_phone`
Related: [Telephony integration class](../2026-08-22-telephony-integration/PRD.md) ·
[3CX CRM template](../2026-09-02-3cx-crm-template/PRD.md) ·
[Yeastar integration](../2026-12-05-yeastar-integration/PRD.md) · ticket alga-2026-0003526

## Problem & Value

MSPs on Zoom Phone cannot get calls or voicemails into the PSA. The generic
inbound-webhook + workflow route cannot carry it: Zoom's signature format and
endpoint-validation handshake are unsupported there, workflows have no
authenticated outbound HTTP, and the attachment fetch sends no credentials.

Zoom Phone becomes the third adapter on the telephony class (`packages/telephony`),
next to Teams Phone and 3CX. The adapter owns its own webhook route and API client,
so none of the generic gaps need closing. It also brings the first **voicemail**
support to the telephony core.

## Goals

1. Completed Zoom Phone calls land as `Call` interactions through
   `ingestCanonicalCall`, matched to contact/client, with auto-ticket policy.
2. Voicemails are captured: audio stored as a document, Zoom's transcript
   attached, and (policy, off by default) a ticket created from the voicemail
   with audio and transcript on it.
3. Call recordings and recording transcripts flow through the existing call
   artifact pipeline.
4. Ring-time incoming-call card for the Alga user whose Zoom extension is ringing.
5. Click-to-call via the `zoomphonecall://` scheme.
6. Settings card under Integrations → Communication → Telephony with a
   connect/test/disconnect flow.
7. Emulator so the whole loop runs locally and in CI.

## Non-Goals

- Changes to generic inbound webhooks or workflow actions (signature modes,
  custom responses, HTTP action). Tracked separately if wanted.
- A published Zoom Marketplace (General OAuth) app. v1 uses per-customer
  Server-to-Server OAuth credentials.
- Smart Embed softphone, SMS, call control (answer/transfer/hang up).
- Historical call backfill.
- CE support: the telephony class is EE-only.

## Users & Flows

- **Admin** creates a Server-to-Server OAuth app in their Zoom account, enters
  account id, client id, client secret and webhook secret token in the Zoom
  Phone card, copies the event URL shown there into the Zoom app, and presses
  Test. Sets auto-ticket and voicemail-ticket policy.
- **Technician** sees an incoming-call card when their extension rings, call
  history on client/contact timelines, and voicemail tickets with playable audio.
- **Dispatcher** works the existing unmatched-calls queue.

## Design

### Package and provider
- New EE package `ee/packages/zoom-phone` (`@alga-psa/ee-zoom-phone`), aliased
  to the CE stub the same way `@alga-psa/ee-threecx` is. Provider id `zoom-phone`.
- Config in the existing `telephony_providers` row: account id and client id in
  `config`; client secret and webhook secret token in the tenant secret store.

### Zoom API client
- Token: `POST https://zoom.us/oauth/token`, Basic `client_id:client_secret`,
  `grant_type=account_credentials&account_id=…`. One-hour token, no refresh
  token; cache and re-request.
- Scopes the admin must grant: call history/call element read, voicemail read,
  call recording + recording transcript read, phone users list, and the three
  phone event scopes. The card lists them.
- Used endpoints: `GET /phone/users` (extension ↔ email),
  `GET /phone/call_element/{id}`, `GET /phone/voice_mails/{id}`, and the
  `download_url` values from events.
- Downloads send `Authorization: Bearer`. Zoom documents a `?access_token=`
  form too, but inconsistently; do not rely on it.
- Respect Zoom Phone rate labels (Light/Medium/Heavy); the adapter only uses
  Light and Medium endpoints on the hot path.

### Webhook route
`POST /api/telephony/zoom-phone/[tenantSlug]/events`

1. Read the raw body. Verify `x-zm-signature` = `v0=` + hex
   HMAC-SHA256(secret token, `v0:{x-zm-request-timestamp}:{raw body}`),
   timing-safe. Reject timestamps older than 5 minutes (our choice; Zoom
   documents no window).
2. `endpoint.url_validation` → answer 200 with
   `{ plainToken, encryptedToken: hex HMAC-SHA256(secret token, plainToken) }`.
   Zoom re-validates every 72 hours and disables the subscription after six
   failures, so this path must work while the provider is active.
3. Any other event → gate (edition, tier, active provider row), enqueue a job,
   answer 200. Zoom needs a response within 3 seconds and retries only on 5xx.

### Event mapping

| Zoom event | Result |
|---|---|
| `phone.callee_call_element_completed`, `phone.caller_call_element_completed` | Canonical call record. One record per `call_id`; later elements of the same call update it. |
| `phone.callee_ringing`, `phone.callee_answered`, `phone.callee_ended`, `phone.callee_missed` | Incoming-call card events (`ringing`/`connected`/`ended`) for the mapped Alga user. |
| `phone.voicemail_received` | Voicemail artifact on the call record (created if not yet seen); audio downloaded to a document. |
| `phone.voicemail_transcript_completed` | Transcript attached from the inline `transcription.content`. |
| `phone.recording_completed` | `recording` artifact. |
| `phone.recording_transcript_completed` | `transcript` artifact from `transcript_download_url`. |

Deprecated `call_log_completed` / `call_history_completed` events are ignored.

### Core change: voicemail
- `CALL_ARTIFACT_TYPES` gains `voicemail`. A voicemail is an artifact of a
  (usually missed) inbound call, so it reuses call matching, timelines and the
  recordings download route.
- `autoTicketFromCall` gains a voicemail trigger: when the tenant's
  voicemail-ticket policy is on, create a ticket (existing defaults resolver),
  attach the audio, and put the transcript in the description when it arrives
  (or as an internal comment if the ticket already exists).
- This is provider-neutral and is the one core change in this plan.

### User mapping
Zoom user email → Alga internal user email. Cached extension map refreshed on
activate and daily. Unmapped extensions still journal calls, without a card.

### Click-to-call
`CallLink` offers `zoomphonecall://{number}` when the Zoom Phone provider is
active. `tel:` stays the fallback.

### Gating
Edition → `TIER_FEATURES.PBX_TELEPHONY` → active `telephony_providers` row,
through `getTelephonyProviderAvailability`, on the route, actions and job handlers.

### Emulator
`packages/emulators/zoom-phone`: token endpoint, `/phone/users`, call element
and voicemail reads, downloadable audio, and a control endpoint that sends
correctly signed events (including `endpoint.url_validation`) to the app.

## Shared files also touched by the Yeastar plan

Both plans append one entry to each of these; expect trivial merge conflicts
and resolve by keeping both entries:

`packages/telephony/src/types/index.ts` (`TELEPHONY_PROVIDERS`),
`packages/integrations/src/lib/telephony/providerRegistry.ts`,
`providerEeLoader.ts`, `telephonyAvailability.ts`,
`TelephonyIntegrationSettings.tsx`, `telephonyActions.ts`,
`packages/jobs/src/lib/handlers/telephonyCallArtifactHandler.ts`,
`server/src/lib/jobs/registerAllHandlers.ts`, `packages/ui/src/components/CallLink.tsx`,
`server/src/components/layout/MspCallLinkProvider.tsx`, `server/next.config.mjs`,
`server/tsconfig.json`, `tsconfig.base.json`, `server/vitest.config.ts`,
`packages/emulators/suite`, and the telephony locale keys.

## Risks & Open Questions

- Server-to-Server OAuth means each customer builds an app in their own Zoom
  account. Acceptable for v1; a Marketplace app is the follow-up if adoption
  warrants the review process.
- Download authentication is documented inconsistently by Zoom; confirm the
  Bearer form against a real account before release.
- A call with transfers produces several call elements; confirm the
  one-record-per-`call_id` rule gives sensible direction and duration.
- Whether `telephony_call_artifacts.artifact_type` has a database constraint
  that needs a migration for `voicemail`.
- Release flag: none planned. Say so if the card should be hidden behind one.

## Acceptance

- With the emulator: a signed call event produces a matched `Call` interaction;
  a voicemail event produces a ticket with playable audio and transcript when
  the policy is on; a ringing event shows the card to the mapped user; a bad
  signature or stale timestamp gets 401 and writes nothing; URL validation
  returns the correct token pair.
- CE build compiles and the route answers 501.
- Verified once against a real Zoom account (connect, validation, one call,
  one voicemail).
