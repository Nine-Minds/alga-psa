# Inbound Email Overall Architecture

Inbound email providers detect a message, enqueue a provider pointer, and fetch
the message only inside a worker. The processing pipeline then normalizes the
provider payload and creates a new ticket or adds a reply to an existing ticket.

```mermaid
flowchart LR
    subgraph Providers
        MS[Microsoft Graph]
        G[Gmail and Pub/Sub]
        IMAP[IMAP mailbox]
    end

    MS -->|Validated webhook| INGRESS[Provider ingress handlers]
    MS -->|Reconciliation or polling| POLL[Background maintenance]
    G -->|Validated Pub/Sub push| INGRESS
    IMAP -->|Mailbox notification or resync| INGRESS

    INGRESS --> QUEUE[Unified inbound pointer queue]
    POLL --> QUEUE
    QUEUE --> FETCH[Provider-specific message fetch]
    FETCH --> NORMALIZE[Normalized inbound message]
    NORMALIZE --> PROCESS[Rules, threading, and client matching]
    PROCESS --> TICKET[Create ticket or append comment]
    PROCESS --> FILES[Store attachments and original message]
```

The queue contains a provider, tenant, provider ID, and remote message pointer.
It does not need the full message body. The worker uses the tenant-scoped
provider configuration to fetch the source message, normalize headers and MIME
content, and pass it to the common ticket-processing path. Processed-message
records and queue idempotency prevent the same provider message from creating
duplicate work.

See [`workflow.md`](workflow.md) for the detailed ticket decision flow.

## Microsoft 365 path

1. An administrator authorizes delegated `Mail.Read`, `Mail.Read.Shared`, and
   `offline_access`. AlgaPSA stores the OAuth tokens server-side with the
   provider configuration. The Email-bound Microsoft profile supplies the app
   credentials used for token refresh. Hosted deployments can use the platform
   app when no tenant Email binding exists.
2. For a user mailbox, AlgaPSA attempts to create a Microsoft Graph
   change-notification subscription for the watched folder. Graph validates the
   public HTTPS notification URL during creation.
3. A notification is accepted only when its subscription maps to an active
   provider and its `clientState` matches the stored verification token. The
   handler then enqueues the Graph message ID.
4. A maintenance cycle renews subscriptions and reconciles Inbox. If webhook
   validation fails or webhook delivery repeatedly misses messages, polling
   enqueues the same kind of message pointer instead.
5. The queue worker uses Graph to download the message source and passes the
   normalized message to the shared processing pipeline.

Microsoft's delegated shared-mail scopes can read mailboxes the signed-in user
already has access to, but they do not support change-notification subscriptions
on shared or delegated folders. Shared-mailbox providers therefore normally use
polling. See [`../setup/microsoft.md`](../setup/microsoft.md) for the setup and
permission checklist.

## Other provider paths

| Provider | Detection path | Provider-specific state |
| --- | --- | --- |
| Gmail | Google Pub/Sub push and Gmail history | OAuth tokens, Pub/Sub topic/subscription, Gmail watch, and history cursor |
| IMAP | IMAP mailbox notification/resync path | Host, TLS and authentication settings, mailbox folder, and message UID |

Google Pub/Sub provisioning is initialized separately from the shared queue
pipeline. See [`pubsub.md`](pubsub.md) for that design. See
[`../setup/imap.md`](../setup/imap.md) for the current IMAP in-app processing
flags.

## Trust boundaries

* Inbound connectors read source mail. Processing state is stored in AlgaPSA;
  the connectors do not mark source messages as read, move them, or send mail.
* Provider credentials are persisted in AlgaPSA's server-side configuration.
  During hosted Microsoft setup, the provider form receives app configuration
  that includes the client secret. The OAuth callback also returns newly issued
  access and refresh tokens to the opener after persisting them. These browser
  payloads are sensitive and must not be logged or exposed to other clients.
* Provider webhooks are validated before queueing. Microsoft notifications are
  matched by subscription and `clientState`; Gmail Pub/Sub requests require a
  Google-signed bearer token.
* Sender authentication comes from evidence stamped at ingestion, not from raw
  headers read later. Only the topmost `Authentication-Results` block counts,
  and only when its authserv-id is trusted for the provider: `mx.google.com`
  for Gmail, `mx.microsoft.com` (or an omitted authserv-id) for Microsoft 365,
  and the per-mailbox **Trusted Authentication-Results Servers** list for IMAP,
  which is empty by default. Without a trusted result, internal-user
  attribution fails closed. IMAP mailboxes can still credit a known contact
  through a verified, aligned DKIM signature. See
  [`../setup/imap.md`](../setup/imap.md#sender-authentication-on-imap-mailboxes).
* Provider lookup, queue jobs, message fetches, and ticket writes retain tenant
  and provider identity across the pipeline.
