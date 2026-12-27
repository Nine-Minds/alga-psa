# Zoom Phone Integration — Scratchpad

## Decisions

- First-party telephony adapter, not generic inbound webhooks. The adapter's
  own route handles signature and validation; its own client handles OAuth and
  downloads.
- Server-to-Server OAuth per customer for v1. No Marketplace app.
- Voicemail is a call artifact type (`voicemail`), not a new table.
- One call record per Zoom `call_id`.
- 5-minute replay window is ours; Zoom documents none.
- Voicemail lands in this plan's core change. The Yeastar plan does not touch
  voicemail in v1, so the two branches stay independent.

## Zoom facts (checked against developers.zoom.us on 2026-12-05)

- Signature: `v0=` + hex HMAC-SHA256(secret token, `v0:{x-zm-request-timestamp}:{raw body}`), header `x-zm-signature`.
- Respond 200/204 within 3 s. Retries at 5, 20, 60 min, on 5xx only.
- `endpoint.url_validation`: body `payload.plainToken`; reply `{ plainToken, encryptedToken }`; re-validated every 72 h; disabled after 6 failures.
- Token: `POST https://zoom.us/oauth/token`, Basic client id:secret, `grant_type=account_credentials&account_id=…`, 1 h, no refresh token.
- Call record events: `phone.{callee,caller}_call_element_completed`. `call_log_completed` and `call_history_completed` are deprecated.
- Live events: `phone.callee_ringing|answered|ended|missed|rejected`, `phone.caller_ringing|connected|ended`.
- `phone.voicemail_received`: `object.download_url`, `id`, `call_id`, `call_element_id`, `duration`.
- `phone.voicemail_transcript_completed`: inline `object.transcription.{status,content}`.
- `phone.recording_completed`: `recordings[].download_url`. `phone.recording_transcript_completed`: `recordings[].transcript_download_url`.
- Download auth: REST docs say `Authorization: Bearer`; event docs mention `?access_token=`. Use Bearer; confirm on a real account.
- Media downloads (rechecked 2026-12-17): recordings and voicemails are documented as 200. `/phone/recording_transcript/download/{id}` is documented as a 302 to a JSON file: `timeline[].{text,raw_text,ts,end_ts,users,userId,userIds,channelMark}`, where `userId` is a phone extension. The destination host is not documented, so the token stays on `zoom.us` hosts.
- REST: `/phone/users`, `/phone/call_element/{id}`, `/phone/call_element/{id}/voice_mail`, `/phone/voice_mails/{id}`, `/phone/call_history`. `/phone/call_logs*` deprecated.
- No dial API. `zoomphonecall://{number}` scheme; Smart Embed is the iframe alternative (out of scope).
- Rate limits (Pro): Light 20/s, Medium 10/s, Heavy 5/s; Heavy shares a 15,000/day cap.

## Repo pointers

- Core: `packages/telephony/src` (`types/index.ts`, `services/ingestCanonicalCall.ts`, `captureCallArtifacts.ts`, `attachProvidedTranscript.ts`, `autoTicketFromCall.ts`).
- Closest template: `ee/packages/threecx` (`pbx/token.ts`, `pbx/client.ts`, `providerState.ts`, `recordings.ts`, `extensions.ts`, `routes/authenticate.ts`).
- Ring-time card: `packages/jobs/src/lib/handlers/threecxCallEventHandler.ts` → `broadcastTelephonyIncomingCall`.
- Artifact sweep: `packages/jobs/src/lib/handlers/telephonyCallArtifactHandler.ts`.
- Webhook-with-handshake precedent: `server/src/app/api/telephony/webhooks/teams-calls/route.ts`.
- CE stub: `server/src/app/api/telephony/_ceStub.ts`.
- Emulator precedent: `packages/emulators/threecx`.
- EE vitest has no `@/` fallback to `server/src`; tests of server-tree code go under `server/src/test`.
