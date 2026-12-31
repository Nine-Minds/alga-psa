# Yeastar Integration — Scratchpad

## Decisions

- Open API + Webhook Event Push for v1, P-Series only. The custom CRM/helpdesk
  template is a possible phase 2.
- No voicemail in v1, so this branch makes no telephony-core change and stays
  independent of the Zoom Phone branch (which adds the `voicemail` artifact type).
- Token is shared centrally because of the 8-token limit.
- Click-to-call dials through `call/dial`; this is the one thing Yeastar offers
  that Zoom Phone does not.

## Yeastar facts (checked against help.yeastar.com on 2026-12-05; Cloud Edition pages read in full, Appliance and Software spot-checked)

- P-Series Appliance, Cloud and Software Editions share the `openapi/v1.0` API and event ids. Minimum firmware 37.7.0.16 / 84.7.0.17 / 83.7.0.16. Appliance API only on P550, P560, P570.
- S-Series and Yeastar Cloud PBX use a different, older API (v2.0.0, username + MD5 password).
- Token: `POST {base_url}/openapi/v1.0/get_token` `{username: <Client ID>, password: <Client Secret>}`; access 1800 s, refresh 86400 s; `POST refresh_token {refresh_token}`. Max 8 valid access tokens per application. Token passed as `?access_token=`. `User-Agent` mandatory. Optional IP allow-list; repeated auth failures block the IP.
- Webhook Event Push: configured in Integrations → API (up to 5), URL, GET/POST, event selection, timeout 3–10 s, retry count. Needs Cloud 84.20.0.21+ / Software 83.20.0.21+. Appliance support unconfirmed. An API to set it also exists (`update-webhook-event-push-settings`).
- Signing: `X-Signature` = Base64(HMAC-SHA256(raw body, 32-char PBX-generated secret)). No challenge step; Test button sends `{"event":"test",…}`; any 2xx is success.
- WebSocket alternative: `wss://{pbx_domain}/openapi/v1.0/subscribe?access_token=`, send `{"topic_list":[…]}`, send `heartbeat` or it drops after 60 s.
- Envelope `{type, sn, msg}`; `msg` shown as a JSON string.
- 30011 Call State Changed: `call_id`, `members[]` (extension|inbound|outbound|internal) with `member_status` ALERT, RING, EARLYMEDIA, ANSWER, ANSWERED, HOLD, BYE. Trunks need "Call Status Monitor".
- 30012 Call End Details: `call_id, uid, time_start, call_from, call_to, call_duration, talk_duration, status` (ANSWERED / NO ANSWER / BUSY / VOICEMAIL / ABANDONED), `type` (internal/inbound/outbound), `recording, recording_path, did_number, src_trunk_name, dst_trunk_name`.
- No new-voicemail event. Voicemail API: `vm/query`, `vm/get`, `vm/download`, `vm/update`.
- Other events: 30008 extension call state, 30033 recording download completed, 30039 call end timeline, 30040 call end AI summary. 30016 incoming call request (hold-and-decide) seen only in a search snippet.
- REST: `cdr/list|search|download`, `recording/download?id=|file=` → `download_resource_url` (fetch with `?access_token=`, valid 30 min), `extension/list` (`number, email_addr, caller_id_name`), `company_contact/*`, `phonebook/*`, `call/dial {caller, callee}`.
- Custom CRM/helpdesk template: XML with Go text/template variables; scenarios UserAssociation, SyncContactAuto, CreateNewContact, CallJournal, CreateNewTicket (helpdesk), ChatJournal; auth none/basic/bearer/oauth2; Enterprise or Ultimate plan; firmware 37.23.0.123+ / 84.23.0.123+.
- No documented request rate limit. Error 70651 = concurrent recording download limit.
- Unconfirmed: API plan tier; whether refresh invalidates the old refresh token; webhook retry interval.

## Repo pointers

- Core: `packages/telephony/src` (`types/index.ts`, `services/ingestCanonicalCall.ts`, `captureCallArtifacts.ts`, `autoTicketFromCall.ts`).
- Closest template: `ee/packages/threecx` (`pbx/token.ts`, `pbx/client.ts`, `pbx/connection.ts`, `providerState.ts`, `recordings.ts`, `extensions.ts`, `callControl.ts`, `routes/authenticate.ts`).
- Ring-time card: `packages/jobs/src/lib/handlers/threecxCallEventHandler.ts` → `broadcastTelephonyIncomingCall`.
- Artifact sweep: `packages/jobs/src/lib/handlers/telephonyCallArtifactHandler.ts`.
- Call intents (outbound attribution): `telephony_call_intents`, consumed in `ingestCanonicalCall`.
- Dial UI: `packages/ui/src/components/CallLink.tsx`, `server/src/components/layout/MspCallLinkProvider.tsx`.
- CE stub: `server/src/app/api/telephony/_ceStub.ts`.
- Emulator precedent: `packages/emulators/threecx`.
- EE vitest has no `@/` fallback to `server/src`; tests of server-tree code go under `server/src/test`.
