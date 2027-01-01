# Pub/Sub Architecture – Single-Initialisation Design

> Last updated: 2025-07-19

This document explains the **single-run** Google Pub/Sub initialisation strategy that replaced the previous logic where the same topic/subscription could be created up to four times during a single Gmail OAuth flow.  The refactor prevents Google from disabling subscriptions due to excessive creation attempts and clarifies the separation of concerns in the codebase.

## Problem Recap

Previously the stack ran Pub/Sub setup four times:

1. `upsertEmailProvider → finalizeGoogleProvider`  
2. `finalizeGoogleProvider → GmailWebhookService.setupGmailWebhook`  
3. `updateEmailProvider → finalizeGoogleProvider` (when the user hit **Save**)  
4. Same nested path as #2

Google interpreted this as spammy topic/subscription creation and suspended the push subscription.

## Target Design

```mermaid
sequenceDiagram
    participant OAuth as OAuth Callback
    participant CFG as configureGmailProvider
    participant PubSub as provisionGmailPubSub
    participant Gmail as GmailWebhookService.registerWatch

    OAuth->>CFG: providerId, tenant, projectId
    CFG->>PubSub: create-or-update topic+sub (once)
    PubSub-->>CFG: OK
    CFG->>Gmail: register watch (no Pub/Sub)
    Gmail-->>CFG: historyId, expiration
```

Key points:

* **`configureGmailProvider`** is the *only* function that may call `provisionGmailPubSub`.
* Provider CRUD operations set `skipAutomation=true`, so normal **Save** does *not* touch Pub/Sub.
* A timestamp `pubsub_initialised_at` in `google_email_provider_config` guards against accidental extra runs (24-hour cool-down) unless `force=true`.

### Code Pointers

* Orchestration: `packages/integrations/src/services/email/gmailProviderConfiguration.ts`
* Gmail watch only: `server/src/services/email/GmailWebhookService.ts`
* Low-level GCP client: `packages/integrations/src/services/email/gmailPubSubProvisioning.ts`

### Authorization boundary

Neither module is a Server Action. They carry no `'use server'` directive, are not exported from any barrel, and are imported by their deep path. Do not re-export them from an action module: that would make them callable by anyone, with any tenant.

They do not authorize anything themselves, so each caller must:

| Caller | Authority |
|--------|-----------|
| Provider save actions, refresh-watch route, Google OAuth callback | MSP (internal) user with `ticket_settings:update`, tenant from the session |
| Watch renewal job | Trusted system work, tenant from the job |

`provisionGmailPubSub({ tenant, projectId })` derives the topic, subscription and webhook URL itself. `configureGmailProvider` does nothing unless the provider is a Google provider of that tenant.

## Refresh Endpoint

Admins can explicitly refresh the topic/subscription:

```http
POST /api/email/refresh-watch
```

Internally this calls `configureGmailProvider({ force: true })` and therefore bypasses the 24-hour guard.

## Migration Notes

Details of the implementation phases, testing matrix and roll-out strategy are preserved in the original engineering plan (git history of this file).
