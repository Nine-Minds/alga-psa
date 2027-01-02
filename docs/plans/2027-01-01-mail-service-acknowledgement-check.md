# Run the AI acknowledgement check in the mail service

Ticket: alga-2027-0003949. Follow-up to S31 (PR #5291); must land before S33. Written against main `327898c4b8`, before implementation.

## Root cause

The policy is already shared. Customer replies (`shared/services/email/processInboundEmailInApp.ts:1761`) and
vendor replies (`ee/packages/email-conversations/src/reopen.ts:45-49`) both end in
`classifyInboundReplyAcknowledgement`, which loads the check with
`import('@ee/services/email/inboundReplyAcknowledgementDecider')`
(`shared/services/email/inboundReplyAcknowledgementDecider.ts:59`).

The mail service compiles `@ee/*` to `packages/ee/src/*` (`services/email-service/tsconfig.json:40-41`). That is the
CE stub, which always answers `NOT_ACK / ee_module_unavailable`. Its Docker image copies only
`ee/packages/email-conversations` from `ee/` (`services/email-service/Dockerfile:95-99`), so the real check is not in
the image. Every thanks-only reply therefore reopens the ticket.

Two more gaps would keep it from working once the code is present:

- **No provider settings.** The EE compose files and `ee/helm/email-service` give the mail service no AI settings.
  The main chart does (`helm/templates/deployment.yaml:304-325`).
- **No time limit.** The provider call sets no timeout (`ee/server/src/services/email/inboundReplyAcknowledgementDecider.ts:145`),
  so the OpenAI client default applies. The durable path makes this call inside the inbox transaction
  (`shared/services/email/inboundEmailCoreProcessor.ts:256`).

The existing integration tests mock the whole decider module
(`ee/server/src/__tests__/integration/emailConversationStorage.integration.test.ts:68`), so they cannot see this.

## Every path where an inbound reply can reopen a ticket

| Path | Check today | Plan |
| --- | --- | --- |
| Customer reply, mail service, legacy and durable queues | Stub | Fix |
| Vendor reply, mail service, legacy and durable queues | Stub | Fix |
| `server/src/bin/unifiedInboundEmailQueueConsumer.ts` | Stub, from `server/tsconfig.json:454` (read, not run) | Same registration |
| Customer reply on a bundled child reopens the closed master: `emailWorkflowActions.ts:1574` -> `ticketModel.ts:2034` -> `bundleReopen.ts:132` | None, in any process | Fix (decision 1) |
| Workflow actions `create_comment_from_email` and `create_comment_from_parsed_email` (bundle master only) | None | Out of scope (decision 2) |
| Vendor reply on a bundled child | Never reopens the master (S31) | No change |
| Client portal, REST and staff comments | Not inbound email | No change |

The webhooks only queue mail. The mail service and the `server/src/bin` consumer are the only product processes in this
repo that process it, and both resolve the stub. The check has probably not been running for any deployed board, so
boards that already have the switch on will see thanks-only replies stop reopening tickets after this ships.

## Changes

1. **Registration seam (CE).** `shared/services/email/inboundReplyAcknowledgementDecider.ts`: add
   `registerInboundReplyAcknowledgementDecider(decider)`. A registered decider wins over the `@ee` import. CE still
   returns the default before looking at either.
2. **Split the EE decider.** Move the logic to `ee/server/src/services/email/inboundReplyAcknowledgementCore.ts`, with
   the out-of-credits notice passed in. The current module keeps its export and passes `notifyAiCreditsUnavailable`.
   The split is needed because `lib/aiGateway/notifications.ts:5-6` imports the notifications package and
   `@/lib/db/db`, which the mail service cannot resolve. In the mail service an out-of-credits result is logged and
   recorded on the reply instead.
3. **Mail service registration.** Add `ee/server/src/services/email/inboundReplyAcknowledgementRegistration.ts`. Load it
   at boot with the optional-entry pattern in `services/email-service/src/conversationInboundBoot.ts`, independently of
   the conversation registration. If it fails to load, log an error and keep booting; replies then reopen. Call the
   same registration from the `server/src/bin` consumer.
4. **Build.** Add the entry to the `include` list in `services/email-service/tsconfig.json`. In the Dockerfile's
   `INCLUDE_EE` block, copy only the files it needs: the registration, the core, `chatProviderResolver.ts`, and
   `lib/aiGateway/{client,errors,rollout,types}.ts`. CE images still contain no EE source.
5. **Always return an answer.** In `classifyInboundReplyAcknowledgement`, wrap the whole check in a 10 second limit and
   a catch. Failures return `NOT_ACK` with `ai_failed` or the new `ai_timed_out`. Abort the provider request at the same
   limit and set `maxRetries: 0`. Report a failed add-on lookup as `addon_lookup_failed`, not `ai_addon_missing`.
6. **Record why.** Customer replies already store the result in comment metadata (`inboundReopenDecision.aiSuppression`).
   Vendor replies store nothing. Add `details.acknowledgement_check = { decision, reason, attempted }` to the reopen
   activity for both, and log a warning when the check could not decide. No message text, address, conversation name or
   provider error text goes into either.
7. **Settings.** Pass the AI provider variables to `email-service` in `docker-compose.ee.yaml` and
   `docker-compose.prebuilt.ee.yaml`, and add matching optional values to `ee/helm/email-service`.

What is sent does not change: subject plus cleaned reply, only for replies of at most 280 characters and 40 words that
contain a cue word and no question mark. Cutoff, rate limit, status target and S31/S32 transfer code are not touched.

## Edge cases

- Board switch off, internal sender, automated mail, or past the cutoff: no AI call.
- Empty reply, or no AI Assistant add-on: reopens, with the reason recorded.
- Policy changes between the vendor preview and the lock: the existing retry stays.
- Redelivery of an accepted reply: the existing receipts and dedupe stop it before a second call.
- The 10 second limit is below the 30 second durable lease (`inboundEmailDurableStore.ts:58-61`).

## Regression tests

The main suite uses the mail service's own registration, the real decider and a local HTTP server as the AI gateway
(`AI_GATEWAY_URL`, `AI_GATEWAY_ROLLOUT_ALL=true`), with `@ee` resolving to the stub as it does in the image. Each row
runs for customer and vendor replies, on the legacy and durable paths.

| Case | Expected | Fails without the fix |
| --- | --- | --- |
| Check on, "Thanks, all good" | Stays closed, reply saved, one AI call | Yes |
| Check on, short reply with a cue word, model answers `NOT_ACK` | Reopens, one AI call | Yes (no call today) |
| Check on, long substantive reply | Reopens, no AI call | No, guard |
| Check off, "Thanks" | Reopens, no AI call | No, guard |
| Provider 500, 402, invalid output, or hang past the limit | Reopens once, reply saved, reason recorded | Yes (wrong reason today) |
| Request body | Exactly the subject and cleaned reply; no token, address or quoted history | Yes (no request today) |

Also:

- Boot tests: EE registers the check; a failed load still boots; CE never loads it and uses the default.
- Unit tests: a decider that throws or hangs still gives `NOT_ACK`.
- Vendor privacy: extend the existing trace assertion to the new activity field.
- Bundle master: thanks-only leaves it closed; substantive, check off and failure reopen it.
- Existing S31/S32 cutoff and follow-up suites pass unchanged.

## Decisions (captain, 2027-01-01)

1. **Bundle masters:** yes. A thanks-only customer reply on a bundled child also leaves the closed master closed, using
   the board of the ticket that was replied to.
2. **Workflow email actions:** no. Customer-built workflow actions do not get the check in this change.

## Before release

The hosted mail service needs the same AI provider settings as the server. Those values live in `nm-kube-config`, which
was not inspected. Without them replies still reopen, with `ai_failed` recorded.

The inbound email rule classifier has the same stub problem (`shared/services/email/inboundEmailRules/aiClassifier.ts:70`).
It is outside this card and should get its own.
