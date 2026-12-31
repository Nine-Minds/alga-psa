# Calendar Sync Operations Runbook

This runbook covers the day-to-day operational tasks for the Google and Microsoft calendar integrations. It pairs with the UI updates delivered in Phase 4 so operators can onboard tenants, monitor sync health, and respond to incidents without engineering support.

## Prerequisites
- Tenants must configure vendor OAuth credentials via tenant secrets (same flow for hosted and on-prem deployments).
- Background jobs MUST be running so webhook renewals and delta token updates proceed automatically.
- Verify Redis and the `CALENDAR_OAUTH_ENCRYPTION_KEY`/`NEXTAUTH_SECRET` variables are present in the environment.

## Connecting A Provider
1. Navigate to **Settings → Calendar Integrations**.
2. Select either **Add Google Calendar** or **Add Outlook Calendar**.
3. For Google: ensure **Settings → Integrations → Providers** is configured first (tenant-owned OAuth client + redirect URI).
4. Complete the configuration form:
   - Give the provider an operator-friendly name.
   - Supply the external calendar identifier (use `primary` for the default Google calendar or `calendar` for Outlook).
   - Choose the desired sync direction and enable the provider.
5. For Outlook on a hosted deployment, you can use the Microsoft application AlgaPSA supplies. In **Settings → Integrations → Providers → Microsoft**, choose **Set up Microsoft** with the AlgaPSA-supplied app and have a Microsoft 365 administrator approve it. That one setup covers Outlook email and Outlook Calendar: **Add Outlook Calendar** is ready without any Entra app registration, and the connect form only asks you to sign in. A customer-owned Entra app is optional; use one if your organization requires it (see the next paragraph). Tenants that set up the supplied app for email earlier get calendar the first time someone opens Add Outlook Calendar or the Microsoft provider settings. If Microsoft blocks the sign-in because an administrator has not approved calendar access for the organization, the form says so, and users who can manage provider settings get an **Approve calendar access** link (also on the Microsoft provider settings screen). A Calendar binding that points at a customer-owned Entra app is never changed.

   For a customer-owned Entra app, the Microsoft profile's **Tenant ID** selects the sign-in authority. A multi-tenant app (recommended) works with a blank or `common` Tenant ID. A single-tenant app works if you enter its directory (tenant) ID. AlgaPSA reports `AADSTS50194`, `AADSTS700016`, `AADSTS50020` and `AADSTS50011` with a specific message. Register the calendar redirect URI shown on the Microsoft app registration screen. The Outlook connect form shows the redirect URI (with a copy button) and the delegated permissions to grant before you click **Connect**: `Calendars.ReadWrite`, `MailboxSettings.ReadWrite` and `offline_access`. Outlook Calendar does not request any mail permission. If the bound profile still needs Microsoft 365 administrator approval, the form says so and hides **Connect** until an administrator has approved the app.
6. Press **Authorize**. A vendor popup appears; complete the OAuth consent flow.
7. After a successful callback you will see the `OAuth Complete` badge. Save the form to persist changes.

## Monitoring Sync Health
- Each provider card now shows **Connection Status**, **OAuth badge**, **Last Sync**, and **Sync Direction** at a glance.
- Trigger a manual sync with **Sync Now**. While the job executes the button displays `Syncing…` and a spinner badge appears.
- Successful runs emit a green confirmation banner; any issues surface as a red alert and the provider status flips to `Error` until the next healthy sync.
- Error text in the card mirrors backend status details, making it easy to copy into incident tickets.

## Conflict Handling
- When both systems edit the same entry the subscriber marks the mapping as `Conflict` and emits a notification event.
- UI surfaces show `Conflict` badges and direct users back to Calendar Settings to resolve.
- Operators should review the mapping, decide which side wins, and re-run the manual sync once conflict remediation is complete.

## Shared Calendar Entries
- Group calendar entries sync only to connected providers belonging to their assignees. Group entries with no assignees never sync externally.
- An inbound provider edit is applied to Alga only when that provider's user has edit access to the entry. Otherwise Alga stays authoritative and its current version is pushed back to that provider. An accepted edit is published as a normal schedule update, so the other assignees' copies are updated too (the provider it came from is skipped).
- An inbound provider delete removes the whole Alga entry only when the provider's user has delete-equivalent edit access and is the sole assignee. Otherwise only that user's assignment and provider mapping are removed.
- Archiving a group calendar removes its assignees' external copies and mappings; restoring the calendar recreates those copies. Webhook changes are ignored while the group calendar is archived.
- A mapped copy that no longer exists on the provider (for example, deleted while a notification was missed) is treated as already removed: archiving drops its mapping, and the next outbound sync of the entry creates a fresh copy instead of recording a sync error.

## Deleting A Provider
1. Select **Delete** in the provider card.
2. A confirmation dialog explains the blast radius (webhooks removed, sync halted). Confirm to proceed.
3. The provider is removed and a toast confirms success. Any scheduled jobs referencing the provider will skip automatically.

## Troubleshooting Checklist
- **"Calendar provider has not completed OAuth authorization yet"**: this message appears immediately when **Sync Now** is clicked on a provider that has no stored OAuth tokens — the OAuth consent flow was never finished. Open the provider's settings card, click **Authorize**, complete the consent flow until you see the **OAuth Complete** badge, save the form, then retry the sync.
- **Authorization failures (other)**: ensure the OAuth popup is not blocked, that tenant secrets are valid, and that the provider credentials have not been revoked.
- **Stale last sync**: run a manual sync to force a pass; if the timestamp does not advance check webhook subscriptions.
- **Webhook errors**: consult the `[CalendarWebhookMaintenance]` log lines from the maintenance fan-out jobs. Google uses Calendar "watch" channels (webhook) and Microsoft uses Graph subscriptions; both are kept alive by EE maintenance fan-out jobs (`verify-google-calendar-pubsub`, `renew-microsoft-calendar-webhooks`), which run on the `maintenance-fanout:<job name>` Temporal schedules and execute on the server.
- **Outlook changes stopped arriving**: a Graph subscription lasts about 60 hours. `renew-microsoft-calendar-webhooks` runs every 30 minutes and renews any subscription that expires within 180 minutes. When the subscription is missing or already expired it resets the delta baseline and then creates a new subscription. Changes made in Outlook while the subscription was dead are discarded, not imported; sync starts fresh from the recreate. The per-tenant `Microsoft webhook renewal completed` log reports how many were skipped (`backlogDiscarded.itemsSkipped`). If the baseline fails, no subscription is created and the next run retries. Check `calendar_provider_health` (`last_renewal_attempt_at`, `last_renewal_result`, `consecutive_failure_count`) and `microsoft_calendar_provider_config.webhook_expires_at`. After 3 consecutive failures, for example a revoked refresh token, the provider status becomes `error` and the user has to reconnect the calendar.
- **Multi-tenant bleed**: confirm the provider belongs to the active tenant. All actions enforce tenant scoping; mismatches result in `Forbidden` errors.
- **Conflicts stuck**: if repeated conflicts appear, reset the mapping's `sync_status` through the conflict resolution workflow and retry.

## Escalation
- Pager duty rotation: **Platform Integrations**.
- Slack channel: `#calendar-sync-ops` (monitor for automated alerts from the webhook maintenance job).
- Include provider name, tenant, last sync timestamp, and any alert messages when escalating.
