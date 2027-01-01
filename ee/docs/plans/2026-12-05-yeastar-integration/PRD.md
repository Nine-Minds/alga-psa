# Yeastar Integration — PRD

Status: draft for review · Owner: Natallia · Branch: `integration/yeastar`
Related: [Telephony integration class](../2026-08-22-telephony-integration/PRD.md) ·
[3CX enterprise surfaces](../2026-09-15-3cx-enterprise-surfaces/PRD.md) ·
[Zoom Phone integration](../2026-12-05-zoom-phone-integration/PRD.md)

## Problem & Value

MSPs running Yeastar P-Series PBXs have no way to get calls into the PSA.
Yeastar becomes a telephony adapter on `packages/telephony`, alongside Teams
Phone and 3CX. It is closest to 3CX: a per-customer PBX with its own base URL,
API credentials, CDRs, recordings and extensions. The difference is direction:
the PBX pushes signed events to us instead of calling a CRM template.

## Goals

1. Ended calls land as `Call` interactions through `ingestCanonicalCall`,
   matched to contact/client, with the existing auto-ticket policy.
2. Ring-time incoming-call card for the Alga user whose extension is ringing.
3. Call recordings captured through the existing artifact pipeline.
4. Click-to-call that actually dials, through the PBX `call/dial` API.
5. Settings card under Integrations → Communication → Telephony with
   connect/test/disconnect and the webhook details to paste into the PBX.
6. Emulator so the loop runs locally and in CI.

## Non-Goals

- **Voicemail audio and transcripts.** Yeastar has no voicemail event; a call
  that went to voicemail is journaled as missed. Voicemail capture (`vm/*` API)
  is a follow-up once the telephony core's voicemail support, introduced by the
  Zoom Phone plan, has merged. This keeps the two branches independent.
- The custom CRM/helpdesk XML template route (PBX calls our REST API, shows the
  caller inside Yeastar's own client). Candidate phase 2; it would reuse the
  3CX lookup and report-call handlers.
- WebSocket event subscription. v1 is webhook-only.
- S-Series and Yeastar Cloud PBX (older, different API).
- Contact/phonebook sync to the PBX, call control beyond dial, AI summary and
  timeline events, historical CDR backfill.
- CE support: the telephony class is EE-only.

## Users & Flows

- **Admin** creates an API application in the PBX (Integrations → API), enters
  PBX base URL, client id and client secret in the Yeastar card and presses
  Test. Then adds a Webhook Event Push in the PBX with the URL shown on the
  card, selects the call events, and pastes the PBX-generated signing secret
  back into the card. Sets auto-ticket policy.
- **Technician** sees the incoming-call card, call history on timelines,
  recordings on calls, and dials from contact and ticket views.
- **Dispatcher** works the existing unmatched-calls queue.

## Design

### Package and provider
- New EE package `ee/packages/yeastar` (`@alga-psa/ee-yeastar`), aliased to the
  CE stub like `@alga-psa/ee-threecx`. Provider id `yeastar`.
- Config in the existing `telephony_providers` row: base URL and client id in
  `config`; client secret and webhook signing secret in the tenant secret store.

### PBX API client
- Base `{base_url}/openapi/v1.0/`. Cloud Edition is `https://{pbx_domain}`;
  on-prem uses the PBX web port or a Yeastar FQDN.
- Token: `POST get_token` with `{ username: <client id>, password: <client secret> }`.
  Access token 30 minutes, refresh token 24 hours, `POST refresh_token`.
- **At most 8 valid access tokens per application.** The token must be shared
  across server instances and workers (stored centrally, single-flight
  refresh), never fetched per request or per process.
- The token travels as `?access_token=` on every call, so request URLs must
  never be logged. A `User-Agent` header is mandatory.
- The base URL is customer-supplied: validate and fetch it under the same
  outbound policy the 3CX PBX connection uses.
- Used endpoints: `extension/list`, `recording/download`, `call/dial`.

### Webhook route
`POST /api/telephony/yeastar/[tenantSlug]/events`

1. Read the raw body. Verify `X-Signature` = Base64(HMAC-SHA256(raw body,
   signing secret)), timing-safe. 401 on mismatch.
2. The PBX's Test button sends `{"event":"test",…}`; answer 200 and record
   that the webhook was verified. There is no challenge step.
3. Envelope is `{ type, sn, msg }`, where `msg` is a JSON string. Gate
   (edition, tier, active provider row), enqueue, answer 200. The PBX timeout
   is 3–10 seconds.

### Event mapping

| Event | Result |
|---|---|
| 30012 Call End Details | Canonical call record keyed on `call_id`. `type` gives direction; `status` of NO ANSWER, BUSY, VOICEMAIL or ABANDONED on an inbound call maps to missed. Internal calls are skipped. |
| 30011 Call State Changed | Incoming-call card: an extension member in ALERT/RING → `ringing`, ANSWER/ANSWERED → `connected`, BYE → `ended`, for the mapped Alga user. |
| Others | Ignored. |

Ring-time events need "Call Status Monitor" enabled on the PBX trunks; the
card says so.

### Recordings
When 30012 carries a `recording`, the artifact sweep calls
`recording/download`, then fetches the returned `download_resource_url`
(valid 30 minutes) and stores it as a `recording` artifact. If the PBX is not
reachable from our servers, calls still journal and the artifact is marked
unavailable.

### User mapping
`extension/list` `email_addr` → Alga internal user email. Cached map refreshed
on activate and daily. Unmapped extensions still journal calls, without a card.

### Click-to-call
`CallLink` gains a "Call with Yeastar" action when the provider is active and
the current user has a mapped extension: server action → `call/dial`
`{ caller: <user's extension>, callee: <number> }`. Records a call intent so the
resulting outbound call is attributed to the ticket dialed from. `tel:` stays
the fallback.

### Gating
Edition → `TIER_FEATURES.PBX_TELEPHONY` → active `telephony_providers` row,
through `getTelephonyProviderAvailability`, on the route, actions and job handlers.

### Emulator
`packages/emulators/yeastar`: `get_token`/`refresh_token` enforcing the 8-token
limit, `extension/list`, `recording/download` plus the file, `call/dial`, and a
control endpoint that sends signed 30011/30012 and test events to the app.

## Shared files also touched by the Zoom Phone plan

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

This plan makes no change to `packages/telephony` beyond the provider tuple.

## Risks & Open Questions

- **Webhook availability.** Webhook Event Push is documented for Cloud Edition
  84.20.0.21+ and Software Edition 83.20.0.21+. Whether the Appliance Edition
  has it is unconfirmed; if not, appliances need the WebSocket route (a
  long-lived connection, like the 3CX call-control workflow) or the CRM
  template. Confirm before committing to appliance support in v1.
- **Plan tier for the API** is not stated in Yeastar's docs. The Appliance API
  is limited to P550/P560/P570.
- **On-prem reachability.** Webhooks only need the PBX to reach us. Recordings,
  extension mapping and dial need us to reach the PBX.
- Whether refreshing a token invalidates the old refresh token, and the
  webhook retry interval, are undocumented; the emulator should not assume.
- `msg` arriving as a string or an object: accept both.
- **`time_start` zone.** The call-end event's `time_start` has no offset
  ("2026-12-05 14:03:21") and is read as UTC. If a real P-Series pushes
  PBX-local time instead, every call interaction is off by the PBX offset and,
  past about two hours of it, a dialled call misses the ±5-minute window that
  attaches it to its ticket. The emulator emits UTC, so no test can settle
  this — check it during the real-PBX verification below.
- Release flag: none planned. Say so if the card should be hidden behind one.

## Acceptance

- With the emulator: a signed 30012 produces a matched `Call` interaction with
  no duplicate on redelivery; a call with a recording gets a playable artifact;
  a 30011 ring shows the card to the mapped user; dial from a ticket reaches
  `call/dial` and the resulting call is linked to that ticket; a bad signature
  gets 401 and writes nothing.
- Token count against the emulator never exceeds 8 under concurrent workers.
- CE build compiles and the route answers 501.
- Verified once against a real P-Series Cloud Edition PBX.
