# MCP ticket events

Clients can subscribe to ticket changes on an Alga board over the [remote MCP server](mcp-server.md). Alga sends signed notifications. The client decides whether to act and can use the existing MCP tools with its usual permissions. Connecting alone creates no subscriptions.

## Subscribe to a board

1. Refresh discovery on an existing OAuth, agent JWT or API key connection. A compatible server advertises `events` alongside `tools` in the `initialize` result. The local stdio connector checks support at startup, so restart it after a server upgrade.
2. Call `events/list` for the available names and schemas. Use the existing API registry and `GET /api/v1/boards` to find an accessible board UUID.
3. Provide a public HTTPS callback and a new signing secret. For example, to watch for public customer replies, send the following request to `POST /api/mcp`. Replace the sample identifiers, URL and secret. Generate the secret as `whsec_` followed by the standard Base64 encoding of 32 random bytes.

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "events/subscribe",
  "params": {
    "name": "ticket.comment.added",
    "arguments": { "board_id": "eda5c0ee-b35c-4d37-8e32-39e94af21561" },
    "delivery": {
      "mode": "webhook",
      "url": "https://client.example.org/events",
      "secret": "whsec_<replace-with-base64-key>"
    }
  }
}
```

4. Verify the [Standard Webhooks](https://www.standardwebhooks.com/) signature on the raw request body using `webhook-id`, `webhook-timestamp` and `webhook-signature`. Reject stale requests. For a verified body with `type` set to `verification`, return a 2xx JSON response containing the same `challenge` string. The subscription response includes `id` and `refreshBefore`.
5. In **Settings → MCP Server**, refresh the subscription list. A public reply from a test customer should produce one delivery. A staff note should produce none. Pause the subscription and repeat the customer reply to verify the pause. Stop the subscription when finished.

## Supported events

All subscriptions require `board_id`. Optional UUID filters are `ticket_id`, `client_id`, `status_id`, `priority_id` and `assigned_to`. Every filter must match the current ticket at enqueue and delivery.

| Event | When it fires |
| --- | --- |
| `ticket.created` | A ticket is created |
| `ticket.assigned` | An assignee is added |
| `ticket.unassigned` | An assignee is removed |
| `ticket.priority_changed` | The priority changes |
| `ticket.status_changed` | The status changes |
| `ticket.response_state_changed` | The party expected to reply changes |
| `ticket.sla_stage_breached` | A ticket breaches an SLA stage |
| `ticket.closed` | A ticket closes |
| `ticket.reopened` | A closed ticket reopens |
| `ticket.comment.added` | A customer or contact adds a published public reply to a public thread |

The notification contains `eventId`, `name`, `timestamp` and a `data` object with `ticket_id`, `subscription_id` and, for replies, `comment_id`. Alga also sends the subscription ID in the `X-MCP-Subscription-Id` header. Ticket descriptions and reply bodies stay out of the notification.

## Managing delivery

- Each subscription belongs to a tenant, user and specific grant, agent or API key. Alga rechecks the connection, user, board and ticket permissions before each delivery attempt. Expired keys and disabled agents lose access.
- Users can review, pause, resume and stop their subscriptions. Internal tenant admins can also manage service account subscriptions. Manual pauses survive refresh. Stopping deletes the subscription and its delivery records. A client with access can request a new subscription.
- `initialize` advertises `events` alongside `tools`. Use `events/list` for schemas, `events/subscribe` to create or refresh and `events/unsubscribe` with the same event, arguments and callback to stop. A connection can hold 50 unexpired subscriptions. The default lifetime is seven days, capped at 30 days. Renew before `refreshBefore`. There is no historical replay.
- Callbacks must be public HTTPS endpoints. Alga verifies a signed challenge, rejects redirects and private addresses, and encrypts the URL and signing secrets at rest. Refreshes can reuse verification for five minutes. Rotating a secret signs with both keys for five minutes.
- The worker retries transient errors, HTTP 408, 429 and 5xx up to six total attempts. HTTP 410 pauses the subscription. Other unsuccessful responses, including 413, end delivery for that event. Deduplicate on subscription ID and event ID. Delivery records expire after 30 days or when the subscription is removed, whichever comes first.

## Deployment

Apply the [EE migration](../ee/server/migrations/20261220010000_mcp_events.cjs) before deploying the server. Set `NEXT_PUBLIC_BASE_URL` or `NEXTAUTH_URL` to the public HTTPS origin used by MCP OAuth. Configure the existing credential encryption provider (Vault Transit or `CREDENTIAL_ENCRYPTION_KEY`), PostgreSQL and the Redis event bus. Run the normal Alga event subscribers continuously and allow outbound HTTPS to the client's callback. The delivery worker runs with the subscribers. A local stdio connector forwards subscriptions to a supporting server and does not run a webhook listener.

If discovery works but no subscription appears, check the client's event support, the user's board access, encryption configuration and callback challenge. If a subscription appears without deliveries, check the event subscribers, current filters and permissions. If delivery succeeds, further actions depend on the client.
