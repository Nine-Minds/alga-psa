# Yeastar Integration (Admin Guide)

AlgaPSA journals calls from a [Yeastar P-Series](https://www.yeastar.com/) PBX as
`Call` interactions, shows the caller to the technician whose extension is
ringing, captures call recordings, and dials from contact and ticket views. The
PBX pushes signed events to AlgaPSA; AlgaPSA calls back into the PBX's Open API
for extensions, recordings and click-to-call.

Telephony is an Enterprise Edition feature, and the Yeastar card additionally
requires the **Pro** plan. Each tenant connects one PBX.

## Requirements

- **P-Series only.** Appliance, Cloud and Software Editions share the
  `openapi/v1.0` API and event ids. The minimum firmware for the API is
  37.7.0.16 (Appliance), 84.7.0.17 (Cloud) or 83.7.0.16 (Software), and the
  Appliance API is available on the P550, P560 and P570 only. S-Series and the
  older Yeastar Cloud PBX use a different API and are not supported.
- **Webhook Event Push** is documented for Cloud Edition 84.20.0.21+ and
  Software Edition 83.20.0.21+. Whether the Appliance Edition ships it is not
  confirmed in Yeastar's documentation — check your own PBX before planning an
  appliance rollout.
- **Reachability.** The webhook only needs the PBX to reach AlgaPSA. Recordings,
  the extension map and click-to-call additionally need AlgaPSA to reach the PBX
  address, so a PBX behind NAT with no published hostname will journal calls but
  cannot do those three.

## 1. Create the API application (on the PBX)

In the PBX web interface, go to **Integrations → API** and add an application.
The PBX shows a **Client ID** and a **Client Secret** — the secret is shown once.

If the PBX has an IP allow-list for the API, add the addresses AlgaPSA calls
from. Repeated authentication failures block the calling address.

## 2. Connect AlgaPSA to the PBX

In AlgaPSA, go to **Settings → Integrations → Communication → Telephony**,
choose **Yeastar**, and press **Enable**. Then, in **PBX API**:

1. Enter the **PBX address** — the full `https://` URL of the PBX (for Cloud
   Edition, your `https://<name>.<region>.yeastar.com` domain; on-premises, the
   PBX's published hostname and web port).
2. Enter the **Client ID** and **Client Secret** from step 1.
3. Press **Save credentials**, then **Test connection**.

A successful test fetches an access token and reads the extension list, then
fills the extension map. The card distinguishes the two ways a test can fail:

- *AlgaPSA could not reach the PBX address* — a network or DNS problem, or a PBX
  that is not published. Calls will still journal once the webhook is set up.
- *The PBX refused these credentials* — the Client ID or Client Secret is wrong,
  or the API application was removed.

AlgaPSA keeps the client secret in the tenant secret store
(`yeastar-pbx-client-secret`) and never returns it to the browser.

### Access tokens

The PBX allows **at most eight valid access tokens per API application** and
expires an access token after 30 minutes. AlgaPSA holds one token per tenant,
shared by every app replica and background worker, and refreshes it before it
expires — so no other tool should reuse this same API application.

## 3. Configure Webhook Event Push (on the PBX)

The **Webhook Event Push** section of the card shows the URL to push to. Copy
it, then in the PBX go to **Integrations → API → Webhook Event Push** and add an
entry:

- **URL**: the URL from the card.
- **Method**: `POST`.
- **Events**: *Call Status Changed* (30011) and *Call End Details* (30012).
  AlgaPSA ignores every other event.
- **Timeout**: the PBX allows 3–10 seconds. AlgaPSA answers immediately and
  processes in the background, so the lowest value is fine.

The PBX generates a 32-character signing secret for the entry. Paste it into
**Signing secret from the PBX** on the card and save it — AlgaPSA verifies every
delivery against it (`X-Signature` is Base64(HMAC-SHA256(body, secret))) and
rejects anything that does not match with `401`.

Finally, press **Test** in the PBX. Its test payload is signed with the same
secret, so a successful test flips the card's webhook state to **Verified**.

### Ring-time cards need Call Status Monitor

The 30011 event is only emitted for trunks with **Call Status Monitor** enabled
(PBX → **Extension and Trunk → Trunk → (trunk) → Advanced**). Without it, calls
still journal when they end, but no incoming-call card appears.

## 4. Map extensions to AlgaPSA users

The **Extensions** section lists what `extension/list` returned and matches each
extension to an internal AlgaPSA user by email address. Pick a user by hand
where the PBX email does not match, or where the extension is shared; a manual
choice survives later syncs. The map refreshes on connect, on **Sync from PBX**,
and automatically once a day while the PBX is pushing events.

An unmapped extension still journals its calls — it just gets no incoming-call
card, and the user cannot click to call.

## 5. Auto-ticket policy

**Create a ticket automatically for matched calls** is off by default. Turning it
on creates a ticket for every call AlgaPSA matched to a contact or client, using
the same board, status and priority defaults as the other telephony providers.

## What lands where

| In the PBX | In AlgaPSA |
|---|---|
| Call End Details (30012), inbound/outbound | A `Call` interaction on the contact and client timeline, matched on the counterparty number. Re-delivery of the same `call_id` never duplicates it. |
| Call End Details with status NO ANSWER, BUSY, VOICEMAIL or ABANDONED on an inbound call | The same, journaled as a missed call. Voicemail audio is not captured. |
| Call End Details for an internal call | Nothing: both parties are extensions, so there is no contact to file against. |
| Call Status Changed (30011) | The incoming-call card for the mapped user: ringing on ALERT/RING, connected on ANSWER, closed on BYE. |
| A recording on a call-end event | A `recording` artifact on the call, downloaded through `recording/download`. An unreachable PBX is retried on a widening backoff for six hours after the call; the call itself stays intact and the artifact then settles as unavailable. |
| — | **Call via Yeastar** on phone numbers, which dials `call/dial` from the user's own extension. Dialing from a ticket attributes the resulting call to that ticket. |

The dialled number is sent as bare digits (`15551234567`, not `+15551234567`),
because `call/dial` places the call as if the extension had dialled it and the
PBX outbound route matches digit patterns. If your outbound routes expect a
prefix (a leading `9`, say), add it to the route's dial pattern rather than to
the numbers stored in AlgaPSA.

The call-end event reports those same bare digits, with no country attached, so
AlgaPSA keeps the number it dialled for two hours and files the call against
that. A number dialled on the handset instead is read against your own country —
the one on your default company location — and only falls back to reading the
digits as an international number when your country's numbering plan cannot read
them at all. Setting that country matters for national numbers dialled on the
phone: without it, those calls go to manual attribution.

## Disconnecting

**Remove** in the PBX API section deletes both stored secrets (client secret and
webhook signing secret), clears the connection and drops the cached token.
Disabling the provider stops all processing: deliveries that arrive afterwards
are refused without being queued. Remove the Webhook Event Push entry on the PBX
as well, or it will keep retrying against a closed door.

## Not in this integration

Voicemail audio and transcripts, the custom CRM/helpdesk template (which shows
the caller inside Yeastar's own client), WebSocket event subscription, contact
and phonebook sync to the PBX, call control beyond dial, AI summaries, and
historical CDR backfill.
