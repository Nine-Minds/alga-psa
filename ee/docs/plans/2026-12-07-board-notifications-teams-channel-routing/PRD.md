# PRD — Board Notification Channel Routing, Unassigned Escalations & Interactive Teams Cards

- Slug: `2026-12-07-board-notifications-teams-channel-routing`
- Date: `2026-12-07`
- Status: Draft
- PSA tickets: `alga-2026-0003555`, `alga-2026-0002376`

## Summary

Lean MSP teams frequently work in the field rather than watching a service desk board all day. When a new customer ticket arrives unassigned—or a customer replies to an open ticket—technicians need immediate, actionable alerts in Microsoft Teams channels and/or native Alga Mobile push notifications without turning on blanket email notifications or getting flooded by RMM/automated monitoring alerts.

This plan:
1. Extends **Board Notification Rules** (CE) with rule filters (unassigned-only, automated/RMM alert exclusion, priority, category, ticket origin), a **customer reply** trigger, **unassigned ticket escalation reminders**, per-rule **Email vs. In-App/Mobile Push** toggles, and provider-agnostic **Chat Channel** destinations.
2. Introduces a lightweight, provider-agnostic **Chat Channel Provider** abstraction (`ChatChannelProvider`) across the CE/EE seam so **Microsoft Teams** ships first and **Slack** (or other chat platforms) can be added later with zero changes to board rules, ticket subscribers, escalation sweeps, or Board Settings UI.
3. Builds out native **Microsoft Teams channel notifications & interactive Adaptive Cards** (EE): Microsoft Graph team/channel discovery, automatic bot channel-reference capture on installation, proactive interactive ticket cards supporting **Claim & Acknowledge**, inline **Assign to technician** picker, inline **Change Status** picker, inline **Add Note / Reply to Customer**, and **Open in AlgaPSA** across desktop and mobile.
4. Closes immediate notification and mobile push gaps across CE and EE: fixing the Teams MSP customer-reply classification bug, mapping new-ticket/board-created/team-assigned notifications in Teams personal delivery, fixing the unassigned-ticket customer-reply blind spot, and enabling mobile push for SLA alerts and workflow `notifications.send_in_app`.

## Problem

1. **Unassigned customer tickets and customer replies go unseen in Teams and mobile:**
   - Automatic Teams delivery (`ee/packages/microsoft-teams/src/lib/notifications/teamsNotificationDelivery.ts`) is 1:1 personal only and skips `ticket-created` and `ticket-board-created`.
   - `CUSTOMER_REPLY_TEMPLATE_NAMES` in `teamsNotificationDelivery.ts` only matches `ticket-comment-added-client` (sent to the client portal user), not MSP-facing `ticket-comment-added`, so MSP technicians receive zero automatic Teams customer-reply alerts.
   - Customer replies on an **unassigned** open ticket produce zero MSP notifications natively (in-app, push, email, or Teams).
   - `sla-warning`, `sla-breach`, `sla-escalation`, and workflow `notifications.send_in_app` do not trigger Expo mobile push notifications.
2. **Board Notification Rules lack channel routing, filtering, escalation, and delivery controls:**
   - Rules in `board_notification_rules` only fire on `created` and `status_entered`, have no filters (cannot restrict to unassigned tickets, priorities, categories, or exclude automated/RMM alerts), always send both email and in-app/push, cannot target Teams/chat channels, and cannot remind/escalate when a ticket stays unassigned.
3. **Teams channel operations are plain-text only and lack interactive triage:**
   - Proactive channel messaging today only exists via workflow `teams.post_to_channel`, which sends plain text to a manually pasted `19:…@thread.tacv2` channel ID and fails unless someone previously `@mentioned` the bot to populate `teams_conversation_references.service_url`.
   - Bot ticket cards (`teamsAdaptiveCards.ts`) only offer `Assign to me`, a text-prompt `Add note`, and `Open`—missing inline technician assignment picker, `Change Status` action, inline `Add Note / Reply to Customer`, and explicit acknowledgment feedback.
   - `docs/integrations/teams-setup.md` still contains stale copy describing Teams as a paid add-on and lacks channel-discovery permission guidance.

## Goals

1. **Turnkey Board Notification Rules:** MSP admins can configure per-board rules that route new tickets, status entries, customer replies, and unassigned ticket escalations to Teams channels, users, teams, and/or email addresses—filtered by unassigned status, automated/RMM alert exclusion, priority, category, and ticket origin, with independent Email and In-App/Mobile Push toggles.
2. **Provider-agnostic Chat Channel abstraction (Slack-ready):** Board Notification Rules, event subscribers, escalation sweeps, and Board Settings UI talk exclusively to a CE `ChatChannelProvider` contract and `ChatTicketCardPayload` domain model. Microsoft Teams registers as the first EE provider; adding Slack later requires implementing one EE provider and interactivity adapter with no schema or UI overhaul.
3. **Actionable Teams channel & DM cards (desktop + mobile):** Proactive ticket cards let technicians **Claim & Acknowledge**, **Assign** to another technician via picker, **Change Status** via picker, **Add Note** or **Reply to Customer** inline, and **Open in AlgaPSA**—updating the card in place with full RBAC, record-level authorization, idempotency, and audit logging.
4. **Clear acknowledgment semantics:** Assigning a ticket (via `Claim & Acknowledge` or the `Assign` picker, or in AlgaPSA) acknowledges it and stops unassigned escalation reminders; both the Teams card copy and Board Settings UI make this explicit.
5. **Fix foundational notification & push gaps:** Close the Teams customer-reply template bug, unassigned customer-reply blind spot, missing mobile push for SLA/workflow notifications, and missing `source`/`ticket_origin` fields in workflow lookups and outbound webhooks.
6. **Strict CE/EE boundary & additive rollout:** All generic rule/push/abstraction code and CE migrations live outside `ee/` with CE-inert tests; all Microsoft Teams implementation lives inside `ee/`. Every implementation stage merges safely to `main` on its own, with UX landing last.

## Non-goals

- Adding a generic outbound HTTP/webhook workflow action or Teams Incoming Webhook / Power Automate connector (focus is strictly on the native Teams bot/app).
- Implementing Slack in this plan (this plan creates the provider-agnostic abstraction and ships Microsoft Teams on top of it so Slack plugs in cleanly later).
- Introducing a separate database-backed "acknowledged without assignment" workflow state (V1 acknowledges via assignment and communicates that clearly in UI and card copy).
- Rewriting Enterprise Workflow `teams.post_to_channel` (can later adopt `MicrosoftTeamsChatChannelProvider` as a small follow-up).
- Changing Teams licensing/entitlement gates (Teams remains EE + Pro tier, no separate paid add-on).

## Users and Primary Flows

### 1. MSP Admin — Configuring Board Channel Routing & Escalations
1. Admin connects Microsoft Teams under **Settings → Integrations → Communication → Microsoft Teams**, enables `channel_bot` and desired allowed actions (`assign_ticket`, `change_status`, `add_note`, `reply_to_contact`), grants Graph channel-read permissions (`Team.ReadBasic.All`, `Channel.ReadBasic.All`), installs the Teams app into target Teams, and verifies delivery with **"Send test ticket card"**.
2. Admin opens **Settings → Tickets → Boards → [Customer Support Board] → Notification Rules** and creates rules such as:
   - **Rule A (Triage Channel):** Triggers on *Ticket created* and *Customer replies*, filters *Only when unassigned* + *Exclude automated/RMM alerts*, delivery *Email off*, *In-App & Mobile Push on* (for dispatch team), and *Chat Channel = Microsoft Teams → "Service Desk / Customer Triage"*.
   - **Rule B (Unassigned Escalation):** Triggers on *Unassigned after 15 minutes* (repeat every 15 min, max 3 reminders), filters *Exclude automated/RMM alerts*, notifies escalation team via *In-App & Mobile Push* (no email) and posts escalation card to *"Service Desk / Escalations"*.
   - **Rule C (High-Priority Alerts):** Triggers on *Ticket created*, filters *Priority = Critical, High*, posts to *"Service Desk / Urgent"*.

### 2. Field Technician — Triaging a Ticket from Teams Desktop or Mobile
1. A customer emails or submits a portal ticket. It lands unassigned on the Customer Support board.
2. Within seconds, an interactive Adaptive Card appears in the configured Teams channel (and Alga Mobile push fires for configured push recipients, without sending email if Email is unchecked).
3. The card clearly shows ticket number, client, contact, priority, board, status, summary, and an unassigned callout: *"Unassigned — Claim or assign this ticket to acknowledge it and stop unassigned reminders."*
4. From Teams desktop or mobile, the technician can:
   - Tap **Claim & Acknowledge** → assigns ticket to themselves (guarded against silent overwrite if someone else just claimed it), stops unassigned escalation timers, and updates the card in place showing *"Assigned & acknowledged by [Tech]"*.
   - Expand **Assign** → choose any authorized technician from the dropdown and tap **Assign & Acknowledge** → assigns and refreshes the card in place.
   - Expand **Change Status** → select a valid status for that board and tap **Update Status** → validates permissions/close rules, updates the ticket, and refreshes the card in place.
   - Expand **Add Note / Reply** → type a message, pick *Internal Note* or *Reply to Customer*, and submit → appends the comment/reply directly, posts a thread confirmation, and updates the card's latest activity.
   - Tap **Open in AlgaPSA** → deep-links directly to the ticket.

### 3. Customer Replies to an Open Ticket
- If assigned: assigned technicians receive in-app/mobile push, email (per preferences), and Teams personal notifications (`customer_reply`—now fixed for MSP staff), plus any matching Board Notification Rule (e.g., posting a reply card to the board's channel).
- If unassigned: active members of the ticket/board default team receive the unassigned fallback notification, and any matching Board Notification Rule (including channel cards) fires.

## UX / UI Notes

- **Board Notification Rules (`packages/tickets/src/components/settings/BoardsSettings.tsx`):**
  - Reuse existing standard form controls, badges, selects, and switches (`docs/AI_coding_standards.md`).
  - **Triggers section:** Existing *Ticket created* checkbox and *Enters status* multi-select, plus new *Customer replies to a ticket* checkbox and an *Unassigned ticket escalation* block (enable toggle + threshold minutes + optional repeat interval minutes + max reminders). Display clear helper copy: *"Assigning a ticket acknowledges it and stops unassigned reminders."*
  - **Filters section (collapsible / summary pills when set):** *Only when unassigned* checkbox, *Exclude automated / RMM alerts* toggle, and optional multi-selects for *Priorities*, *Categories*, and *Ticket origins*.
  - **Delivery Channels section:** *Send Email* and *Send In-App & Mobile Push* checkboxes (with helper hint explaining that unchecking Email while keeping In-App & Mobile Push enabled delivers native Alga Mobile push without inbox clutter).
  - **Chat Channels section (CE extension point):** Rendered only when at least one `ChatChannelProvider` is registered (hidden in CE). Groups options by provider (e.g., *Microsoft Teams*). Displays human-readable `"Team / Channel"` labels—**never raw channel IDs**. When Teams is not yet active or lacks channel-discovery permissions, shows a concise callout linking to **Settings → Integrations → Communication → Microsoft Teams** with remediation text.
- **Teams Integration Settings (`packages/integrations/src/components/settings/integrations/TeamsIntegrationSettings.tsx`):**
  - Surface `channel_bot` capability toggle, `new_ticket` notification category, and `change_status` allowed action.
  - Diagnostics panel displays Graph channel-discovery permission readiness (`Team.ReadBasic.All`, `Channel.ReadBasic.All`) and a **"Send test ticket card"** picker/button targeting any discovered or bot-installed channel.
  - All new UI copy lives in the existing locale files (`server/public/locales/*/features/tickets.json` and integrations locale namespace).
- **Teams Proactive Ticket Card (Adaptive Card v1.5):**
  - Full-width card (`msteams: { width: 'Full' }`) optimized for both desktop and mobile viewports (compact FactSet, clean `Action.ShowCard` panels so mobile users never scroll past walls of inputs).
  - Unassigned state uses an attention-styled banner explaining *"Unassigned — Claim or assign this ticket to acknowledge it and stop unassigned reminders."*
  - Once assigned, the banner switches to a positive *"Assigned & acknowledged by <Name>"* indicator and replaces `Claim & Acknowledge` with the `Assign` picker for reassignment.

## Requirements

### Functional Requirements

#### 1. Provider-Agnostic Chat Channel Abstraction (CE Seam, Slack-Ready)
- Define `ChatChannelProvider`, `ChatChannelOption`, `ChatChannelDestination`, `ChatTicketCardPayload`, and `ChatChannelDeliveryResult` in `shared/lib/notifications/chatChannelProvider.ts`.
- `ChatTicketCardPayload` carries normalized domain fields (`eventKind`, `ticket`, `escalation?`, `comment?`, `interactiveContext`, `acknowledgmentHint`, `destination`, `dedupeKey`) with zero Microsoft Teams-specific schema or Adaptive Card JSON.
- Maintain a CE registry (`registerChatChannelProvider`, `getChatChannelProvider`, `listChatChannelProviders`) bridged across `@alga-psa/ee-stubs/lib/notifications/chatChannelProviders` via `packages/notifications/src/realtime/chatChannelDelivery.ts`.
- In CE builds (`!isEnterprise`), the seam resolves to a no-op stub returning zero providers and `{ status: 'skipped', reason: 'ce_unavailable' }` without importing `ee/`.

#### 2. Board Notification Rules Schema, Filtering, Delivery Toggles & Escalations (CE)
- **Additive Citus-safe migrations (`server/migrations/`):**
  - Extend `board_notification_rules` with:
    - `notify_on_customer_reply boolean NOT NULL DEFAULT false`
    - `only_when_unassigned boolean NOT NULL DEFAULT false`
    - `exclude_automated_alerts boolean NOT NULL DEFAULT false`
    - `filter_priority_ids jsonb NOT NULL DEFAULT '[]'::jsonb`
    - `filter_category_ids jsonb NOT NULL DEFAULT '[]'::jsonb`
    - `filter_ticket_origins jsonb NOT NULL DEFAULT '[]'::jsonb`
    - `deliver_email boolean NOT NULL DEFAULT true`
    - `deliver_in_app boolean NOT NULL DEFAULT true`
    - `unassigned_escalation_minutes integer NULL` (CHECK `>= 5 AND <= 10080`)
    - `escalation_repeat_minutes integer NULL` (CHECK `>= 5 AND <= 10080`)
    - `escalation_max_reminders integer NOT NULL DEFAULT 3` (CHECK `>= 1 AND <= 20`)
  - Extend `board_notification_rule_recipients`:
    - Add `'chat_channel'` to `recipient_type` CHECK constraint.
    - Add nullable `channel_provider text`, `channel_external_id text`, `channel_container_id text`, `channel_display_name text`.
    - Extend shape CHECK constraint so `'chat_channel'` requires `channel_provider IS NOT NULL AND channel_external_id IS NOT NULL` and null `user_id`/`team_id`/`email`.
    - Add partial unique index `(tenant, rule_id, channel_provider, channel_external_id) WHERE recipient_type = 'chat_channel'`.
  - Create Citus-distributed `board_notification_rule_escalations`:
    - Columns: `tenant uuid NOT NULL`, `rule_id uuid NOT NULL`, `ticket_id uuid NOT NULL`, `reminder_count integer NOT NULL DEFAULT 0`, `last_sent_at timestamptz NULL`, `unassigned_since timestamptz NOT NULL DEFAULT now()`, `created_at`, `updated_at`.
    - PK: `(tenant, rule_id, ticket_id)`; FKs to `board_notification_rules(tenant, rule_id)` and `tickets(tenant, ticket_id)` with `ON DELETE CASCADE`.
  - Seed internal + email notification subtypes and 9-locale templates for `ticket-board-customer-reply` and `ticket-board-unassigned-escalation`.
- **Automated/Monitoring Ticket Classification (`shared/lib/tickets/ticketSourceClassification.ts`):**
  - `isAutomatedOrMonitoringTicket(ticket)` returns `true` for known RMM/alert `source` values (`ninjaone`, `tacticalrmm`, `datto`, `levelio`, `huntress`, or generic monitoring sources), `ticket_origin === 'recurring'`, or inbound email metadata flagged `automated.isAutomated === true`.
- **Rule Matching & Channel Partitioning (`shared/lib/tickets/boardNotificationRules.ts`):**
  - `BoardNotificationTrigger` supports `'created'`, `'status_entered'`, `'customer_reply'`, and `'unassigned_escalation'`.
  - Rule evaluation accepts a `BoardNotificationTicketContext` (`assignedTo`, `priorityId`, `categoryId`, `ticketOrigin`, `source`, `emailMetadata`) and filters rules accordingly.
  - `resolveBoardNotificationAudience` partitions recipients cleanly into `{ emailUsers, inAppUsers, emailAddresses, chatChannels }` respecting each rule's `deliver_email` and `deliver_in_app` flags (deduped across matching rules).
- **Save Validation & Actions (`packages/tickets/src/actions/board-actions/boardNotificationActions.ts`):**
  - Require at least one trigger (`notify_on_create`, `status_ids.length > 0`, `notify_on_customer_reply`, or `unassigned_escalation_minutes != null`).
  - Require at least one effective delivery path (users/teams with `deliver_email || deliver_in_app`, email addresses with `deliver_email`, or `chat_channel` recipients).
  - Validate `chat_channel` entries against registered providers (capped at 10 channels per rule) and record audit entries on changes.
  - Expose `listAvailableChatNotificationChannelsAction` (`ticket_settings:read`) delegating to the CE→EE chat channel seam.
- **Unassigned Ticket Escalation Sweep (`server/src/lib/notifications/boardUnassignedEscalationSweep.ts`):**
  - Runs every 5 minutes via `SERVER_MAINTENANCE_JOBS` (`board-unassigned-escalation-sweep`), `MAINTENANCE_FANOUT_SCHEDULES`, `registerServerMaintenanceJobs.ts` (narrowed by a `TenantSelector` selecting only tenants with an enabled rule where `unassigned_escalation_minutes IS NOT NULL`), and CE pg-boss schedule parity.
  - Evaluates open (`is_closed = false`), unassigned (`assigned_to IS NULL`) tickets matching enabled escalation rules and filters.
  - Uses atomic idempotent upserts on `board_notification_rule_escalations` to enforce `unassigned_escalation_minutes`, optional `escalation_repeat_minutes`, and `escalation_max_reminders` without duplicate sends across overlapping runs.
  - Dispatches to configured in-app/mobile push, email, and chat channels.
  - Stops immediately once `assigned_to IS NOT NULL` or `is_closed = true`; `TICKET_UNASSIGNED` resets the ticket's escalation tracking rows (`reminder_count = 0`, `unassigned_since = now()`) so re-orphaned tickets escalate again.

#### 3. Mobile Push, Unassigned Reply Fallback & Source Payload Fixes (CE)
- Add `'sla-warning'`, `'sla-breach'`, `'sla-escalation'`, `'ticket-board-customer-reply'`, `'ticket-board-unassigned-escalation'`, and `'workflow-custom'` to `server/src/lib/pushNotifications/pushNotificationDispatcher.ts` (adding `buildGenericPushMessage` to `expoPushService.ts` for non-ticket workflow notifications).
- Update `shared/workflow/runtime/actions/businessOperations/notifications.ts` (`notifications.send_in_app`) to invoke realtime broadcast and `runPostCreationHooks` inside `registerAfterCommit` so workflow notifications push to Alga Mobile after commit (never on rollback).
- Update `internalNotificationSubscriber.ts` and `ticketEmailSubscriber.ts` (`handleTicketCommentAdded`) so non-internal customer replies on unassigned tickets fall back to active members of `ticket.assigned_team_id || board.default_assigned_team_id` (visibility-filtered via `filterRecipientsWhoCanReadTicket`), and include `authorType: 'client' | 'internal'` in `ticket-comment-added` notification `metadata`.
- Expose `source` and `assigned_team_id` in workflow `tickets.find` (`shared/workflow/runtime/actions/businessOperations/tickets.ts`) and `ticket_origin` + `source` in outbound ticket webhook payloads (`server/src/lib/webhooks/payloadFields.ts`, `webhookTicketPayload.ts`).

#### 4. Native Microsoft Teams Channel Provider, Personal Delivery Fixes & Interactive Cards (EE)
- **Personal Teams Delivery Fixes (`ee/packages/microsoft-teams/src/lib/notifications/teamsNotificationDelivery.ts`):**
  - Classify MSP-facing `ticket-comment-added` (with `metadata.authorType === 'client'`) and `ticket-board-customer-reply` as `customer_reply`; do not misclassify client-portal `ticket-comment-added-client` as an MSP staff alert.
  - Add `'new_ticket'` to `TEAMS_NOTIFICATION_CATEGORIES` and map `ticket-created` and `ticket-board-created` → `'new_ticket'`, `ticket-team-assigned` and `ticket-additional-agent-assigned` → `'assignment'`, and `ticket-board-unassigned-escalation` → `'escalation'`.
- **Automatic Bot Channel Reference Capture (`teamsBotHandler.ts`):**
  - Handle `conversationUpdate` / `installationUpdate` activities when the bot is installed into a team or channel, persisting `conversation_type = 'channel'`, `conversation_id`, trusted `service_url`, `team_id`, and channel metadata into `teams_conversation_references`.
- **Microsoft Graph Team & Channel Discovery (`teamsChannelDiscovery.ts`):**
  - Query Graph `GET /groups?$filter=resourceProvisioningOptions/Any(x:x eq 'Team')&$select=id,displayName` and `GET /teams/{teamId}/channels?$select=id,displayName,membershipType` using tenant app credentials.
  - Merge discovered channels with bot-installed channel references in `teams_conversation_references` (`botInstalled` indicator).
  - Surface structured, actionable remediation when Graph returns `403` (missing `Team.ReadBasic.All` / `Channel.ReadBasic.All` consent).
- **Ticket `change_status` Action & Shared Ticket Action Core (`teamsShared.ts`, `teamsActionRegistry.ts`, `teamsPsaData.ts`):**
  - Add `'change_status'` to `TEAMS_ALLOWED_ACTIONS` and `TEAMS_ACTION_IDS`, validating board-scoped status membership, `ticket:update` RBAC, `authorizeTicketRecordAccess`, ticket close rules, `TICKET_STATUS_CHANGED` event publication, and `teams_audit_events`.
  - Add `loadChatTicketCardContext` returning ticket state, board statuses, and authorized assignable technicians.
  - Enhance `assign_ticket` with `onlyIfUnassigned?: boolean` guard and `wasUnassigned` result flag so one-tap `Claim & Acknowledge` never silently steals an already-claimed ticket.
- **Proactive Interactive Adaptive Cards & Channel Provider (`teamsAdaptiveCards.ts`, `teamsChatChannelProvider.ts`):**
  - Implement `MicrosoftTeamsChatChannelProvider` implementing `ChatChannelProvider` and registering into the EE seam.
  - Build Adaptive Card v1.5 (`buildProactiveTicketChannelCard`) with event badge, ticket metadata, reply/escalation context, unassigned-acknowledgment callout, and 5 actions: `Claim & Acknowledge`, `Assign` (`Action.ShowCard` tech picker), `Change Status` (`Action.ShowCard` status picker), `Add Note / Reply` (`Action.ShowCard` multiline text + Internal Note / Reply to Customer selector), and `Open in AlgaPSA`.
  - Reuse the interactive card builder for proactive Bot DM ticket notifications.
  - Post to Teams channels via Bot Framework (`POST {serviceUrl}/v3/conversations`), recording every attempt in `teams_notification_deliveries` (`destination_type = 'channel'`, dedupe key, provider activity ID).
- **Inline Interactive Card Handlers (`teamsBotHandler.ts`):**
  - Execute `assign_ticket` (self claim + picker assignment), `change_status`, `add_note`, and `reply_to_contact` directly from `bot_card_action` submits in both `channel` and `personal` scopes (desktop and mobile).
  - Refresh the originating card in place via `updateBotActivity` after successful mutations (`Assigned & acknowledged by <Name>`, updated status badge, latest activity).
  - Deliver validation, RBAC, close-rule, or concurrent-claim conflict errors cleanly as thread replies without breaking the card.
- **Diagnostics & Setup Documentation (`teamsSetupValidationActions.ts`, `teamsDiagnosticsActions.ts`, `docs/integrations/teams-setup.md`):**
  - Add Graph channel-discovery permission check and `sendTeamsTestChannelCardAction`.
  - Update `docs/integrations/teams-setup.md` to remove stale add-on language and document `Team.ReadBasic.All` / `Channel.ReadBasic.All`, channel app installation, and hosted multi-tenant bot setup.

### Non-functional Requirements

- **CE / EE Isolation:** CE builds (`npm run build:ce`, `EDITION=community`) must pass without importing `ee/`. All Teams code, Graph calls, Adaptive Cards, and Teams diagnostics live under `ee/`.
- **Citus Compatibility:** All new tables and unique indexes include `tenant` as the distribution key; `ALTER TABLE` migrations on distributed tables use `exports.config = { transaction: false }`, single-subcommand alters, and `NOT VALID` constraints where required (`citus-migration-gotchas`).
- **Non-blocking Event Path:** Chat channel delivery runs after transaction commit (`registerAfterCommit`) and is fire-and-forget with bounded retries; provider outages or 403/404 errors must never fail ticket creation, status changes, or comments.
- **No Raw IDs in UI:** Board Settings and Teams Diagnostics never display raw `19:…@thread.tacv2` channel IDs or UUIDs in user-facing tables or pickers.

## Data / API / Integrations

- **CE Migrations (`server/migrations/`):**
  - `board_notification_rules`: trigger, filter, delivery toggle, and escalation columns.
  - `board_notification_rule_recipients`: `'chat_channel'` recipient type + provider-agnostic channel columns + partial unique index.
  - `board_notification_rule_escalations`: new distributed table tracking reminder counts and `unassigned_since`.
  - Notification templates/subtypes seed for `ticket-board-customer-reply` and `ticket-board-unassigned-escalation`.
- **EE Tables Reused (no new EE tables required unless metadata column needed):**
  - `teams_integrations` (`enabled_capabilities`, `notification_categories`, `allowed_actions`)
  - `teams_conversation_references` (`conversation_type = 'channel'`, `conversation_id`, `service_url`, `context` metadata for team/channel names)
  - `teams_notification_deliveries` (`destination_type = 'channel'` already supported!)
  - `teams_audit_events` (`change_status`, `assign_ticket`, `add_note`, `reply_to_contact`)
- **Microsoft Graph Permissions Added:**
  - Application permissions: `Team.ReadBasic.All`, `Channel.ReadBasic.All` (optional fallback to bot-observed `teams_conversation_references` if not yet consented).
- **Bot Framework Endpoints Reused:**
  - Inbound: `POST /api/teams/bot/messages` (now also handles `conversationUpdate`/`installationUpdate` and expanded `bot_card_action` payloads).
  - Outbound: `POST {serviceUrl}/v3/conversations` (channel thread creation) and `PUT {serviceUrl}/v3/conversations/{id}/activities/{activityId}` (in-place card refresh).

## Security / Permissions

- **Board rule configuration:** Requires `ticket_settings:read` / `ticket_settings:update` (`boardNotificationActions.ts`).
- **Recipient visibility:** All internal user/team notifications (including unassigned customer-reply fallback and escalations) pass through `filterRecipientsWhoCanReadTicket` (`ticket:read` + per-record/board authorization bundles).
- **Channel privacy disclosure:** Channel notifications post to a shared Teams channel whose membership is controlled in Microsoft 365; Board Settings UI notes that channel members will see summary metadata for tickets matching the rule.
- **Interactive card actions:** Every button/form click executes strictly under the **clicking user's linked Alga identity** (resolved from Bot Framework `from.aadObjectId` → `user_auth_accounts`), enforcing `teams_integrations.install_status === 'active'`, `channel_bot` / `personal_bot` capability, tenant `allowed_actions`, RBAC (`ticket:update`, `ticket:comment`), and `authorizeTicketRecordAccess`. Unlinked users receive a sign-in card and cannot mutate tickets.
- **Trusted service URLs:** `conversationUpdate`/`installationUpdate` capture enforces `isTrustedServiceUrl(serviceUrl)` before storing any reference.

## Observability

- Every Teams channel post records a row in `teams_notification_deliveries` (`destination_type = 'channel'`, status, `error_code`, `provider_message_id`, `idempotency_key`).
- Every interactive card mutation (`assign_ticket`, `change_status`, `add_note`, `reply_to_contact`) records an entry in `teams_audit_events`.
- Unassigned escalation sweeps log per-tenant candidate counts, sent counts, and skipped/capped counts without logging sensitive ticket bodies.

## Implementation Stages & Slice Dependency Architecture

This plan is structured for parallel vertical execution via `alga-plan-breakdown` so that:
- `main` remains releasable after **every individual slice merges alone**,
- foundational schemas, bug fixes, and abstractions build first in parallel waves,
- **all user-facing UX lands last** (Wave 4) after every backend structure, delivery engine, and handler is merged and verified.

```mermaid
flowchart TD
  S1["S1: Board Rules Schema, Templates & Chat Seam (CE, dark)"]
  S2["S2: Mobile Push Fixes & Unassigned Reply Fallback (CE, complete)"]
  S3["S3: Teams Personal Delivery Fixes & Bot Install Capture (EE, complete)"]
  S6["S6: Teams change_status & Shared Ticket Action Core (EE, dark)"]

  S4["S4: Board Rule Filters, Toggles, Reply Routing & Chat Dispatch (CE, dark)"]
  S7["S7: Teams Chat Channel Provider, Graph Discovery & Proactive Cards (EE, dark)"]

  S5["S5: Unassigned Ticket Escalation Sweep Engine (CE, dark)"]
  S8["S8: Teams Inline Interactive Card Handlers (EE, complete)"]

  S9["S9: Board Rules & Teams Settings UX, Diagnostics & Docs (CE+EE, complete)"]

  S1 --> S4
  S2 --> S4
  S1 --> S7
  S3 --> S7
  S6 --> S7
  S4 --> S5
  S6 --> S8
  S7 --> S8
  S4 --> S9
  S5 --> S9
  S8 --> S9
```

| Stage | Wave | Layer / Edition | Depends On | Posture | Feature IDs | Test IDs | Boundary & Posture Reason |
|---|---|---|---|---|---|---|---|
| **S1** | Wave 1 | CE Schema + Contracts | `[]` | `dark` | `F001`–`F007` | `T001`–`T002` | Additive Citus-safe migrations, template seeds, automated-ticket classifier, and CE→EE `ChatChannelProvider` seam. No user-visible UI or behavior changes yet. |
| **S2** | Wave 1 | CE Notifications + Push | `[]` | `complete` | `F008`–`F011` | `T003`–`T005` | Self-contained fixes: SLA/workflow mobile push, unassigned customer-reply team fallback, and `source`/`ticket_origin` exposure in workflow/webhook payloads. Ships complete immediate value. |
| **S3** | Wave 1 | EE Teams Fixes | `[]` | `complete` | `F012`–`F014` | `T006`–`T007` | Self-contained EE Teams fixes: MSP customer-reply classification bug, new-ticket/board-created/team-assigned personal mappings, and automatic `conversationUpdate` channel reference capture. Ships complete immediate value. |
| **S6** | Wave 1 | EE Ticket Action Core | `[]` | `dark` | `F015`–`F017` | `T008`–`T009` | Adds `change_status` action, shared `loadChatTicketCardContext`, and `onlyIfUnassigned` acknowledgment guard in `teamsActionRegistry`. Not yet exposed in cards or settings UI. |
| **S4** | Wave 2 | CE Rule Engine + Actions | `["S1", "S2"]` | `dark` | `F018`–`F021` | `T010`–`T011` | Extends rule evaluation, delivery channel partitioning, save actions, channel-listing action, and subscriber dispatch. Existing rules preserve identical defaults until UI exposes new controls. |
| **S7** | Wave 2 | EE Teams Channel Provider | `["S1", "S3", "S6"]` | `dark` | `F022`–`F026` | `T012`–`T013` | Implements `MicrosoftTeamsChatChannelProvider`, Graph team/channel discovery, proactive Adaptive Card v1.5 builder (channel + DM), and channel diagnostics actions. Dark until S9 wires UI (DM cards upgrade cleanly). |
| **S5** | Wave 3 | CE Escalation Worker | `["S4"]` | `dark` | `F027`–`F030` | `T014`–`T015` | Implements unassigned escalation sweep, atomic reminder state tracking, `TICKET_UNASSIGNED` reset, and maintenance schedule registration. Dormant until rules configure `unassigned_escalation_minutes`. |
| **S8** | Wave 3 | EE Bot Card Handlers | `["S6", "S7"]` | `complete` | `F031`–`F034` | `T016`–`T017` | Wires inline `Claim & Acknowledge`, `Assign` picker, `Change Status` picker, and `Add Note / Reply` submits in `teamsBotHandler.ts` with in-place card updates across channel and DM surfaces (desktop + mobile). |
| **S9** | Wave 4 | CE + EE UX & Docs | `["S4", "S5", "S8"]` | `complete` | `F035`–`F038` | `T018`–`T020` | Final UX layer: Board Notification Rules editor (triggers, filters, email/push toggles, provider-agnostic Chat Channel picker, acknowledgment copy), Teams Settings & Diagnostics UI, and updated setup docs. |

## Rollout / Migration

1. **Hosted Multi-Tenant Bot Check (Operational):** Confirm deployment-level `TEAMS_BOT_APP_ID`, `TEAMS_BOT_APP_TENANT_ID`, `TEAMS_BOT_APP_PASSWORD` and add Graph application permissions `Team.ReadBasic.All` and `Channel.ReadBasic.All` to the shared hosted app registration (for tenants using the shared app). Existing tenants without Graph read consent still work via bot-installed channel references and see clear admin-consent guidance in Teams Diagnostics.
2. **Database Migrations:** All CE migrations in S1 are strictly additive (`DEFAULT` values preserve existing rule behavior unchanged). Run standard Citus-safe migration deployment.
3. **Incremental Landing:** Merge Wave 1 (`S1`, `S2`, `S3`, `S6`) in parallel—`S2` and `S3` immediately fix mobile push, unassigned reply notifications, and Teams MSP customer-reply delivery. Follow with Wave 2 (`S4`, `S7`), Wave 3 (`S5`, `S8`), and Wave 4 (`S9`).

## Open Questions

- **Shared hosted Entra app permissions:** Verify whether the shared hosted Microsoft Teams app registration already declares `Team.ReadBasic.All` and `Channel.ReadBasic.All`, or if it needs updating ahead of S7/S9 rollout. (Mitigated in design by falling back to bot-observed `teams_conversation_references` and surfacing a clear consent prompt in diagnostics.)
- **Future Slack follow-up:** When Slack is prioritized, only a new `ee/packages/slack` provider implementing `ChatChannelProvider` (Slack `conversations.list`, Block Kit ticket card, Slack interactivity endpoint calling the shared ticket action helpers) and registering into the EE seam is needed—zero schema or Board Settings UI rewrites.

## Acceptance Criteria (Definition of Done)

- An MSP admin on an EE/Pro tenant can configure a Board Notification Rule to post new unassigned customer tickets and customer replies to a chosen Microsoft Teams channel (picked by human `"Team / Channel"` name), exclude automated/RMM alerts, turn Email off while keeping Alga Mobile push on, and configure an unassigned escalation reminder threshold with explicit copy stating that assignment acknowledges the ticket.
- When a matching customer ticket is created unassigned, an interactive Adaptive Card appears in the configured Teams channel and native mobile push fires without sending email.
- From Teams desktop or mobile, a technician can tap **Claim & Acknowledge**, **Assign** to another technician, **Change Status**, **Add Note**, **Reply to Customer**, or **Open in AlgaPSA**, with full RBAC/record-authz enforcement and in-place card updates.
- If a matching ticket remains unassigned past the configured threshold, reminders fire on schedule across configured channels and stop immediately once assigned or closed.
- MSP technicians receive automatic Teams personal notifications on customer replies (`ticket-comment-added`) and new/board-created tickets; unassigned customer replies notify the board/ticket default team; SLA alerts and workflow `notifications.send_in_app` push to Alga Mobile.
- CE builds (`EDITION=community`) compile and pass CE parity tests with zero runtime imports from `ee/` and inert chat channel stubs.
- Every feature (`F001`–`F038`) and test (`T001`–`T020`) is implemented and passing.
