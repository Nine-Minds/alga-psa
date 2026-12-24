# PRD — Branded Teams app and customer support channels

- Slug: `teams-branded-customer-channels`
- Date: `2026-12-24`
- Status: Draft

## Summary

Let an MSP install the Teams app under its own name and icon, and let customers' staff submit tickets by @mentioning it in a channel. The channel lives in the MSP's own Microsoft tenant, customers join as guests, and each channel is linked to one client record. One app serves both technicians and customers.

## Problem

- The Teams app is always "AlgaPSA": name, icons, accent color, developer details and bot wording are hardcoded. An MSP cannot present it to customers as its own support channel.
- External users can submit tickets only in a personal chat with the bot. Group chats and channels are blocked in `maybeHandleGuestConversation` because replies are visible to every member.
- `channel_bot` is one switch for the whole tenant. A technician who runs `my tickets` in a channel shows the result to everyone there. That is acceptable in an internal channel and is a data leak in one that customers can read.

## Goals

1. An MSP admin can set the app's name, icons, accent color and developer details, and download a package that uses them.
2. Bot messages that customers can see use the MSP's name, never "AlgaPSA".
3. A guest in a linked channel can submit a ticket without signing in, and it is filed under the right client.
4. A linked channel never shows another client's data or internal ticket data.
5. Tenants that configure nothing see no change.

## Non-goals

- A separate app for technicians. Technicians see the branded name too.
- Channels in a customer's own Microsoft tenant, or uploading the package to customer tenants.
- Shared channels, private channels and group chats. See Constraints.
- Reading channel messages that do not @mention the bot.
- A per-customer name or icon. Branding is per MSP.
- Branding card colors or fonts, which Teams controls.
- Publishing to the Teams store.

## Users and Primary Flows

**MSP admin, setup**
1. In Teams settings, opens Branding, sets the app name and icons, and saves.
2. Downloads the package and uploads it in the Teams admin center, as a new app or as an update to the installed one.
3. Creates one team per customer, invites the customer's staff as guests, and adds the app to the team.
4. In Teams settings, opens Customer channels, picks the channel and links it to a client.

**Customer guest**
1. Writes `@<app name> my printer is down` in the channel.
2. The bot replies in the thread with a card: "Submit this as a support ticket for <client>?"
3. Presses **Submit ticket**. The bot replies "Ticket 1234 was submitted for <client>."

**Technician in a linked channel**
1. @mentions the bot with a command. The bot replies that commands are not available in customer channels and to use a personal chat.
2. Can still use "Create ticket from message" on a customer's message.

## UX / UI Notes

- **Branding section** in Teams settings: app name with a 30-character counter, full name, short description, developer name, website, privacy and terms links, color icon, outline icon, accent color, and a preview. Empty fields show the default they fall back to.
- Suggested values come from client portal branding (`clientName`, `logoUrl`, `primaryColor`). They are suggestions; nothing is applied until saved.
- Saving a branding change shows the existing "Teams app package is out of date" warning until the package is regenerated.
- **Customer channels section**: a list of linked channels with client name, an add dialog (channel picker and client picker), and unlink.
- The add dialog states that everyone in the team can read the channel, so each customer needs its own team.
- Unlink asks for confirmation and warns that technician commands become available in that channel again.
- Board notification rules show linked channels as unavailable, with the reason.
- All new copy goes through `t()` for every shipped locale.

## Requirements

### Functional Requirements

**Branding**

- FR1. Teams settings store optional branding per tenant: short name (max 30), full name (max 100), short description (max 80), full description (max 4000), developer name (max 32), website, privacy and terms URLs (HTTPS), accent color (hex), color icon and outline icon. Limits are enforced on the server.
- FR2. The manifest uses branding where set and today's values otherwise. The static tab name uses the short name.
- FR3. The package contains a 192x192 color PNG and a 32x32 white-on-transparent outline PNG. Uploaded icons are validated and resized. With a custom color icon and no outline icon, a white monogram of the app name's first letter is generated.
- FR4. The package version increases whenever the manifest or icons change and stays the same otherwise, starting above the current fixed `1.2.0`.
- FR5. Manifest `id`, `botId` and `webApplicationInfo` do not change, so a branded package updates an installed app instead of creating a second one.
- FR6. Bot and card text that can reach a customer uses the app's short name: guest greeting, confirmation, success and failure messages, sign-in card, capability-disabled messages and unsupported-conversation messages.

**Linking channels**

- FR7. An admin can link a Teams channel where the app is installed to one active client. A channel has at most one client; a client can have several channels.
- FR8. Linking requires `channel_bot`. If it is off, the UI explains why linking is unavailable.
- FR9. Linking a channel that a board notification rule targets is refused, naming the rule.

**Guest tickets in linked channels**

- FR10. In a linked channel, a sender who is not an MSP user can submit a ticket. This applies whether or not `guest_ticket_submission` is on; that setting keeps controlling personal chat.
- FR11. The ticket's client is always the linked client. No sender identity overrides it.
- FR12. A contact is attached only when the sender resolves to an active contact of the linked client, through a linked client portal user or a directory email match.
- FR13. A sender with no such contact can still submit. The ticket has no contact and records the sender's Teams display name, Microsoft object ID and channel ID.
- FR14. Only the person who wrote the original message can submit its confirmation card. Anyone else who presses it gets a short refusal, and no ticket is created.
- FR15. Submission is idempotent, using the existing guest-intake idempotency key.
- FR16. Replies contain only the ticket number, client name and the sender's own text.
- FR17. If the linked client is inactive, the bot declines without creating a ticket.

**Customer channel safety**

- FR18. In a linked channel the bot does not run technician commands, natural-language intents or ticket card actions for anyone, including linked MSP users.
- FR19. Ticket cards are never sent to a linked channel. This is enforced in the delivery provider, not only in the board rule picker, and is recorded as skipped in the delivery log.
- FR20. If the link lookup fails for a channel message, the bot returns a generic error and runs no command.
- FR21. Link lookup uses the channel ID without the `;messageid=` suffix, so replies in a thread are treated like the channel itself.
- FR22. Unlinked channels behave as they do today.

**Phase 2: two-way conversation**

- FR23. When a ticket is created from a linked channel, its thread is stored against the ticket.
- FR24. A public technician comment on that ticket is posted to the thread. Internal notes are never posted.
- FR25. When a guest @mentions the bot in that thread, the text is added to the ticket as a customer reply instead of starting a new ticket.
- FR26. A comment that came from the thread is not posted back to it.
- FR27. Failed thread posts are retried on throttling and server errors.

### Non-functional Requirements

- NFR1. A channel message costs at most one extra lookup, by tenant and channel ID. Personal and group chats cost none.
- NFR2. Community Edition builds are unaffected.

## Constraints from Microsoft

- Guests can @mention a bot in a channel and use its cards, but cannot install apps. If the MSP's app policies block the app, guests cannot use it.
- By default a bot receives only messages that @mention it.
- Standard channels are readable by the whole team, so each customer needs its own team.
- Bots cannot post in private channels.
- Shared channels support bots, but external participants there are not guests in the MSP's directory, so the directory email match is not expected to work.
- Admins can customize store apps but not uploaded ones, so branding has to be in the package.

## Data / API / Integrations

- `teams_integrations`: new nullable `branding` jsonb for text fields and icon file references. Icons are stored through the existing file storage.
- New table `teams_customer_channels`: `tenant`, `channel_id`, `team_id`, `client_id`, `created_by`, timestamps. Primary key `(tenant, channel_id)`. Distributed on `tenant` and registered in the tenant table manifest, metadata, tenant deletion and Citus shape manifest.
- Phase 2: new table `teams_ticket_threads` with `tenant`, `ticket_id`, `channel_id`, `conversation_id`, `service_url`.
- The channel picker reuses `discoverTeamsChannels`.
- The manifest builder exists twice, in `ee/packages/microsoft-teams` and `packages/integrations`, and the copies have already diverged. Consolidate them, or change both.

## Security / Permissions

- Branding and channel links require `system_settings` update.
- Membership of a linked channel is what allows someone to submit a ticket. The MSP controls that through Teams guest membership, and the UI says so.
- FR11, FR16, FR18, FR19 and FR20 are what prevent cross-client disclosure. They ship together with FR10, never after it.
- A linked channel does not stop a technician from pasting data into it, sharing a message extension search result, or running a workflow with "Post to channel". These are deliberate posts and stay allowed.
- URLs are validated as HTTPS, and icons are decoded and re-encoded on the server.

## Observability

Existing delivery and audit logs only. Channel submissions use the existing guest-intake audit event.

## Rollout / Migration

- Additive migrations. Without branding, the generated manifest differs from today's only in its version.
- Phase 1 ships FR1–FR22 together. Phase 2 is a separate release.
- `docs/integrations/teams-setup.md` gains sections on branding and on customer channels.
- Before build: install a hand-edited package in a test tenant and confirm which name and icon Teams shows for the bot in channel messages, that a guest's activity carries `aadObjectId`, and that uploading the branded version updates the installed app.

## Open Questions

1. Is Phase 1 useful to the requesting MSP on its own? Without Phase 2, customers get a confirmation in Teams and nothing after it.
2. Should branding be available to every tenant with Teams, or only with the white-label entitlement?
3. Should each linked channel be able to choose its board, or is the default intake board enough? This draft assumes the default.
4. Should guests with no matching contact be allowed to submit (FR13), or should the MSP be able to require a contact?

## Acceptance Criteria (Definition of Done)

- A package with a custom name and icons uploads to Teams, updates the installed app, and shows the MSP's branding.
- A guest in a linked channel submits a ticket, and it appears under the linked client with the right contact when one exists.
- A technician running `my tickets` in a linked channel gets no ticket data.
- A board rule cannot deliver a ticket card to a linked channel, even if the rule was saved before the link.
- No customer-visible bot message contains "AlgaPSA" when branding is set.
- A tenant with no branding and no linked channels sees the same bot behavior as before.
