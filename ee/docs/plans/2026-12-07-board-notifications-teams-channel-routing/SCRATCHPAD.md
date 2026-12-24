# Scratchpad — Board Notification Channel Routing, Unassigned Escalations & Interactive Teams Cards

- Plan slug: `2026-12-07-board-notifications-teams-channel-routing`
- Created: `2026-12-07`
- PSA tickets: `alga-2026-0003555`, `alga-2026-0002376`

## What This Is

Rolling implementation memory for the board notification channel routing, unassigned escalation, mobile push parity, and interactive Microsoft Teams channel card initiative.

## Decisions

- (2026-12-07) **Option A (Board Notification Rules) as primary routing surface:** Extend `board_notification_rules` with filters, customer-reply trigger, unassigned escalation reminders, per-rule Email/In-App+Push toggles, and chat channel destinations rather than forcing MSPs to hand-wire Temporal workflows for common queue triage.
- (2026-12-07) **Native Microsoft Teams bot/app only:** Focus strictly on native Teams Bot + Graph channel discovery + Adaptive Card v1.5 (no incoming webhook / generic workflow HTTP action detour).
- (2026-12-07) **Slack-ready provider abstraction across the CE/EE seam:** Store `recipient_type = 'chat_channel'` with provider-agnostic columns (`channel_provider`, `channel_external_id`, `channel_container_id`, `channel_display_name`) in `board_notification_rule_recipients`, and dispatch through a CE `ChatChannelProvider` contract (`shared/lib/notifications/chatChannelProvider.ts`) bridged via `@alga-psa/ee-stubs/lib/notifications/chatChannelProviders`. Teams registers first in EE; Slack plugs into the same contract later with zero schema, rule-engine, subscriber, escalation, or Board Settings UI rewrites.
- (2026-12-07) **Acknowledge via assignment (clear UX):** Start by treating assignment (`Claim & Acknowledge` or `Assign` picker, or assigning in AlgaPSA) as ticket acknowledgment that stops unassigned escalation reminders, and communicate this explicitly in both the Teams Adaptive Card callout and Board Notification Rules UI.
- (2026-12-07) **Full inline interactive card actions:** Support `Claim & Acknowledge` (1-tap self-assign with `onlyIfUnassigned` concurrency guard), `Assign` technician picker (`Action.ShowCard`), `Change Status` board-status picker (`Action.ShowCard`), inline `Add Note / Reply to Customer` (`Action.ShowCard`), and `Open in AlgaPSA` on both desktop and mobile Teams clients.
- (2026-12-07) **Bundle foundational notification & push fixes:** Fix `teamsNotificationDelivery.ts` MSP customer-reply classification bug, map `ticket-created`/`ticket-board-created`/`ticket-team-assigned`/`ticket-additional-agent-assigned`, fix unassigned customer-reply blind spot, enable Expo push for SLA alerts and workflow `notifications.send_in_app`, and expose `source`/`ticket_origin` consistently.
- (2026-12-07) **CE vs. EE boundary:** Generic Board Notification Rules enhancements, escalation sweep, mobile push fixes, unassigned reply fallback, automated-ticket classifier, and `ChatChannelProvider` seam live in CE (`shared/`, `packages/`, `server/`) with CE-inert parity tests. All Microsoft Teams code lives under `ee/packages/microsoft-teams/` (except the thin CE settings UI / delegator hooks already established).
- (2026-12-07) **Vertical/layered 9-stage DAG with UX last:** Wave 1 (`S1`, `S2`, `S3`, `S6`) runs 4 slices in parallel; Wave 2 (`S4`, `S7`) runs 2 in parallel; Wave 3 (`S5`, `S8`) runs 2 in parallel; Wave 4 (`S9`) lands all UX and docs last after every backend structure and handler is verified on `main`.

## Discoveries / Constraints

- (2026-12-07) **Teams add-on paywall was already removed** in commit `ca245b90a1` (2026-08-27): Teams is gated solely by EE build (`EDITION=enterprise`) + Pro tier (`TIER_FEATURES.INTEGRATIONS`). `docs/integrations/teams-setup.md:5` still has stale copy calling it a paid add-on and needs updating in S9.
- (2026-12-07) **Hosted multi-tenant bot constraint:** `teamsPackageActions.ts` sets `botId = profile.client_id`, while `TEAMS_BOT_APP_ID`/`TEAMS_BOT_APP_PASSWORD` are deployment-global env vars (`teamsBotConnector.ts:32-44`). Hosted tenants must use the shared multi-tenant Azure Bot registration; verify Graph `Team.ReadBasic.All` + `Channel.ReadBasic.All` are present on that registration during rollout.
- (2026-12-07) **Teams personal customer-reply bug:** `ee/packages/microsoft-teams/src/lib/notifications/teamsNotificationDelivery.ts:102-104` puts `'ticket-comment-added-client'` in `CUSTOMER_REPLY_TEMPLATE_NAMES`, which is the client-portal-contact template rather than the MSP staff `'ticket-comment-added'` template. Fixing this requires passing `authorType` in `ticket-comment-added` metadata from `internalNotificationSubscriber.ts` (S2) and updating classification in `teamsNotificationDelivery.ts` (S3).
- (2026-12-07) **`teams_notification_deliveries` already supports `destination_type = 'channel'`** (`ee/packages/microsoft-teams/src/lib/notifications/teamsDeliveryRecorder.ts:6`) — no EE schema migration required for delivery recording.
- (2026-12-07) **Citus migration rules:** Extending `board_notification_rules` and `board_notification_rule_recipients` (already distributed by `tenant`) must use `exports.config = { transaction: false }`, single-subcommand `ALTER TABLE` statements, `NOT VALID` CHECK constraints, and tenant-leading unique indexes (`(tenant, rule_id, ...)`). Follow `server/migrations/20261103020000_add_board_notification_email_recipients.cjs` and `20261006120000_create_board_notification_rules.cjs`.
- (2026-12-07) **Maintenance job parity:** Adding `board-unassigned-escalation-sweep` requires updating `SERVER_MAINTENANCE_JOBS`, `MAINTENANCE_FANOUT_SCHEDULES`, `registerServerMaintenanceJobs.ts`, and CE pg-boss schedule convergence so the server maintenance parity test stays green.
- (2026-12-07) **`channel_bot` capability already exists** (`teamsShared.ts:8`) and `teamsBotHandler.ts:2191-2323` already routes `conversationType === 'channel'` `Action.Submit` activities and refreshes cards via `updateBotActivity`.

## Commands / Runbooks

- Validate plan structure:
  ```bash
  python3 ~/.agents/skills/alga-plan/scripts/validate_plan.py ee/docs/plans/2026-12-07-board-notifications-teams-channel-routing
  ```
- CE build check (for S1, S4, S9 CE/EE boundary verification):
  ```bash
  EDITION=community npm run build:ce
  ```

## Links / References

- Board Notification Rules core & schema:
  - `shared/lib/tickets/boardNotificationRules.ts`
  - `server/migrations/20261006120000_create_board_notification_rules.cjs`
  - `server/migrations/20261006120100_add_board_notification_templates.cjs`
  - `server/migrations/20261103020000_add_board_notification_email_recipients.cjs`
  - `server/src/lib/notifications/boardNotificationAudience.ts`
  - `packages/tickets/src/actions/board-actions/boardNotificationActions.ts`
  - `packages/tickets/src/components/settings/BoardsSettings.tsx`
- Notification subscribers & mobile push:
  - `server/src/lib/eventBus/subscribers/internalNotificationSubscriber.ts`
  - `server/src/lib/eventBus/subscribers/ticketEmailSubscriber.ts`
  - `server/src/lib/pushNotifications/pushNotificationDispatcher.ts`
  - `server/src/lib/pushNotifications/expoPushService.ts`
  - `shared/workflow/runtime/actions/businessOperations/notifications.ts`
  - `packages/notifications/src/actions/internal-notification-actions/internalNotificationActions.ts`
- CE/EE notification seam & maintenance jobs:
  - `packages/notifications/src/realtime/teamsNotificationDelivery.ts`
  - `packages/ee/src/lib/notifications/teamsNotificationDelivery.ts`
  - `server/src/lib/jobs/registerServerMaintenanceJobs.ts`
  - `packages/types/src/constants/maintenanceFanoutSchedules.ts`
- Microsoft Teams EE package:
  - `ee/packages/microsoft-teams/src/lib/notifications/teamsNotificationDelivery.ts`
  - `ee/packages/microsoft-teams/src/lib/notifications/teamsDeliveryRecorder.ts`
  - `ee/packages/microsoft-teams/src/lib/teams/teamsShared.ts`
  - `ee/packages/microsoft-teams/src/lib/teams/teamsPsaData.ts`
  - `ee/packages/microsoft-teams/src/lib/teams/actions/teamsActionRegistry.ts`
  - `ee/packages/microsoft-teams/src/lib/teams/bot/teamsAdaptiveCards.ts`
  - `ee/packages/microsoft-teams/src/lib/teams/bot/teamsBotHandler.ts`
  - `ee/packages/microsoft-teams/src/lib/teams/bot/teamsBotConnector.ts`
  - `ee/packages/microsoft-teams/src/lib/actions/integrations/teamsSetupValidationActions.ts`
  - `ee/packages/microsoft-teams/src/lib/actions/integrations/teamsDiagnosticsActions.ts`
  - `packages/integrations/src/components/settings/integrations/TeamsIntegrationSettings.tsx`
  - `docs/integrations/teams-setup.md`

## Open Questions

- Confirm whether the shared hosted Microsoft Teams Entra app registration already includes `Team.ReadBasic.All` and `Channel.ReadBasic.All` application permissions prior to S7/S9 rollout.
