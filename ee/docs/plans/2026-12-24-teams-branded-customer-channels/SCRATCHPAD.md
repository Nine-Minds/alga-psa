# Scratchpad — Branded Teams app and customer support channels

## Decisions

- (2026-12-24) The channel is in the MSP's Microsoft tenant, with customers as guests. This avoids cross-tenant bot installs and customer-side uploads.
- (2026-12-24) One app for technicians and customers. Manifest id, bot id and `webApplicationInfo` stay the same.
- (2026-12-24) The channel link, not the sender's identity, decides the client. It works for people with no contact record and cannot file a ticket under another client.
- (2026-12-24) Linked channels are submission-only for everyone. Checking who is asking is not enough, because replies are visible to the whole channel.
- (2026-12-24) Ticket cards are blocked in the provider as well as the picker, so an older board rule cannot leak.

## Discoveries

- Guest intake is personal-only: `maybeHandleGuestConversation` in `teamsBotHandler.ts`. Pinned by "keeps guest replies personal-scope only for client-tenant senders" in `teamsBotGuestClientTenant.test.ts`. Personal chat keeps that path; group chats stay blocked.
- Guest identity lookup is in `teamsGuestIntake.ts`. The directory email match works for guests because they exist in the MSP's directory.
- `resolveTeamsChannelConversationId` already strips `;messageid=`.
- `normalizeActivityText` already removes the @mention.
- `TEAMS_PACKAGE_VERSION` is a constant (`1.2.0`), and package metadata is written on every status read.
- Icons come from fixed files in `public/` in `package/download/route.ts`.
- Card delivery to channels goes through `MicrosoftTeamsChatChannelProvider.sendTicketCard`. The workflow action `teams.post_to_channel` posts separately.
- Failed channel cards and bot DMs are recorded as `retryable`, but nothing retries them today. FR27 needs new retry handling.

## References

- Guests and bots: https://learn.microsoft.com/en-us/microsoftteams/apps-external-users
- Channel limits: https://learn.microsoft.com/en-us/microsoftteams/platform/build-apps-for-shared-private-channels
- Manifest limits: https://learn.microsoft.com/en-us/microsoft-365/extensibility/schema/root
