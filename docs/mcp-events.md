# MCP event subscriptions

An MCP client can ask AlgaPSA to call it when something happens to tickets on one board. The client talks
to the remote MCP server (`POST /api/mcp`, Enterprise) with the credential it already uses for tools, and
AlgaPSA posts matching events to the client's callback URL. The wire format is the MCP events extension
([SEP-3415](https://modelcontextprotocol.io/seps/3415-events-extension)), webhook delivery only.

Subscriptions are rows of the outbound webhook system (`webhooks` with `owner_kind` other than `tenant`).
Fan-out, retries, signing and the delivery log are shared with ordinary webhooks. The code that creates,
renews and removes the rows is in `ee/server/src/lib/mcp/events/`.

## Switching it on

Events are off in every workspace until an Admin turns them on:

```
PUT /api/v1/mcp/events/settings
{ "enabled": true }
```

The switch is stored at `tenant_settings.settings.mcp.events.enabled` and each change is written to
`audit_logs`. Turning it off pauses every MCP subscription of the workspace. Turning it on again resumes
none of them. The switch is read again at every delivery, so a subscription that somebody resumes by hand while
events are off sends nothing until they are on.

## Methods

| Method | Result |
|---|---|
| `events/list` | The fourteen ticket events of `WEBHOOK_EVENT_REGISTRY`, with argument and payload schemas |
| `events/subscribe` | Creates a subscription, or renews the one with the same owner, URL, event and arguments |
| `events/unsubscribe` | `{}`, whether or not there was a subscription |

`events/subscribe` takes `name`, `arguments`, `delivery { mode: "webhook", url, secret }` and an optional
`ttlMs`. It returns `id`, `refreshBefore`, `cursor` (always `null`, these events have no replay) and
`truncated` (always `false`). A renewal also returns `deliveryStatus.active`. The `id` is the value of
`X-MCP-Subscription-Id` on every delivery.

### Arguments

`board_id` is required. `ticket_id`, `client_id`, `status_id`, `priority_id` and `assigned_to` are optional
and narrow the subscription further; all of them must match. A `ticket_id` must be on the given board.

`ticket.comment.added` also takes `comment_author_type` (`client`, `internal`, `unknown`) and
`comment_is_internal`. With neither, only public customer replies are sent, from the portal or by email, so an
agent does not wake itself with its own reply.

On `ticket.unassigned` the ticket no longer has an assignee, so there `assigned_to` means the user who was removed.

### Timing worth knowing

`ticket.sla_stage_breached` is sent when a ticket is closed after its resolution deadline. It is not sent when the
deadline passes, so it cannot be used to react while the ticket is open.

Some priority changes, unassignments and reopens do not send their event, for example a priority changed from the User
Activities list. [Ticket webhooks](api/api-rate-limiting-and-webhooks.md#transition-events) lists them and describes
when each event is sent.

### Payload

Deliveries carry ids only: `ticket_id`, `board_id`, `comment_id` for comment events and `link_id` for
`ticket.external_link.*` events, plus `origin`, which says
[which door the change came through](api/api-rate-limiting-and-webhooks.md#change-origin). The client reads the record
through the MCP tools, under its own permissions.

## What a subscription needs

`events/subscribe` checks, in this order:

1. The switch is on.
2. The caller holds `mcp_event:subscribe`.
3. The caller may read the board, and the ticket when one is given.
4. The URL is public `https`, without credentials or a fragment, at most 2048 characters.
5. The secret is `whsec_` followed by base64 of 24 to 64 bytes.
6. There is room: 50 subscriptions per owner user, 500 per workspace. Paused ones count, expired ones do not.
7. The callback echoes a signed challenge. A success is remembered for 24 hours per owner and URL. A caller
   may cause ten challenges in a row, then one a minute.

Access is checked again before each delivery.

## Lifetime, renewal and pauses

The default lifetime is 7 days and the maximum 30. `ttlMs: null` gets 30 days, and anything under a minute
becomes a minute. An expired subscription receives nothing; subscribing again creates it anew.

Renewing with a different secret replaces it. For five minutes deliveries are signed with both.

| Pause | Lifted by a renewal |
|---|---|
| Automatic, after 24 hours of failed deliveries | Yes |
| By a person, by the workspace switch, or because the owner lost access | No, a person has to resume it |

After an automatic pause is lifted, the 24 hours start again: earlier failures no longer count.

An owner can replace a paused subscription by unsubscribing and subscribing again. To stop an owner for
good, revoke the connection or the permission, or turn the switch off.

## Admin view and REST

Admins see every subscription under Settings > Security > Webhooks > MCP subscriptions, with its owner, client
connection, expiry and destination URL. They can pause, resume and delete a subscription there. Everything else
is refused, because the MCP client manages the row. The switch, with the number of active subscriptions, is on
**Settings → Data & integration → MCP server**.

Open **Profile → API & MCP** (`/msp/profile?tab=api-keys`) to review your authorized clients
and pause or stop your own subscriptions. Disconnecting a client revokes its access and deletes its event
subscriptions. Only admins can resume a paused subscription.

`GET /api/v1/webhooks` and `GET /api/v1/webhooks/analytics` leave subscriptions out unless a filter asks for them:

| Parameter | Values |
|---|---|
| `owner_kind` | `tenant` (default), `mcp` (every subscription), `all`; the list also takes `mcp_user`, `mcp_agent` and `mcp_api_key` |
| `owner_user_id` | List only. Subscriptions of one user; implies `owner_kind=mcp` when that is omitted |

Analytics for one `webhook_id` ignore `owner_kind`. Webhook records carry the read-only fields `owner_kind`,
`owner_user_id`, `expires_at` and `delivery_profile`. The delivery log keeps deliveries that were not sent
because the owner had no access, with the status `skipped_access` and the reason in `error_message`.
Deliveries given up after waiting an hour have the status `wait_expired`; like all subscription deliveries they
cannot be retried by hand.

A pause made by turning the switch off is not lifted by turning it on again or by a client's renewal. An admin
has to resume the subscription, or the client has to unsubscribe and subscribe again.

## Dialects

ChatGPT differs from the SEP in two places, so each subscription stores a dialect.

| | `spec` | `chatgpt` |
|---|---|---|
| Failed callback | `-32027` | `-32015` |
| `webhook-id` on events | random, per message | the event id |

The dialect comes from the client capabilities in the request's `_meta`
(`io.modelcontextprotocol/clientCapabilities`): the events extension means `spec`, the older `events` key
alone means `chatgpt`. A client that says neither gets `spec`, or keeps the stored dialect on a renewal. The
client's name is never used. The signals of each call are logged as `[McpEvents] Client signals`.

## Errors

| Code | Meaning |
|---|---|
| `-32601` | Events are off for this workspace |
| `-32602` | Invalid arguments, URL or secret |
| `-32023` | Unknown event name |
| `-32024` | Not permitted. The answer never says which check failed |
| `-32025` | Limit reached; `data.limit` is `subscriptions` or `verifications` |
| `-32026` | A delivery mode other than webhook |
| `-32027` / `-32015` | Callback failed; `data.reason` is `connection_refused`, `timeout`, `tls_error`, `http_4xx`, `http_5xx` or `challenge_failed` |

## Audit

Every subscribe, renewal and unsubscribe, allowed or refused, is written to `audit_logs`
(`mcp_events.subscribe`, `.renew`, `.unsubscribe`) for OAuth users, agents and API keys. Agent calls also
appear in the agent audit. The URL, the secret and the arguments are never recorded.

## Known limits

- A client on a protocol older than 2026-07-28 states its capabilities only at `initialize`, and the server
  keeps no connection state. Such a client usually gets the `spec` dialect.
- `deliveryStatus.active: false` on a renewal means the subscription is still paused. The SEP uses the same
  value for a subscription that the renewal has just reactivated.
- `server/discover` moves clients that know both protocol generations to 2026-07-28 for tools too. The `Mcp-Name`
  and `Mcp-Method` headers are not validated, the HTTP status rules of that version are not applied, and
  tool results carry no `resultType`.
