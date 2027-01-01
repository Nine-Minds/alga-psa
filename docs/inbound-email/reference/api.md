# API Reference – Inbound Email

Canonical reference for all HTTP endpoints and callback payloads used by the inbound-email feature.

## 1. OAuth

### Initiate OAuth

`POST /api/email/oauth/initiate`

| Body              | Type   | Description |
|-------------------|--------|-------------|
| providerId        | string | Draft provider record ID |
| successRedirect   | string | URL to redirect popup on success |

### Callback

`GET /api/email/oauth/google/callback`

The signed-in session must belong to the tenant in `state` and be an MSP (internal) user with `ticket_settings:update`; otherwise no code is exchanged and nothing is written. Upon success the endpoint stores tokens, then calls
`configureGmailProvider({ tenant, providerId, projectId, force: true })`.

#### Query Parameters

| Param | Desc |
|-------|------|
| code  | OAuth grant code |
| state | Encrypted JSON with tenant, user, nonce |

## 2. Refresh Watch (Pub/Sub + Gmail Watch)

`POST /api/email/refresh-watch`

Triggers `configureGmailProvider({ force:true })` for a specific Gmail provider.

| Body       | Type   | Description |
|------------|--------|-------------|
| providerId | string | Gmail provider record ID |

**Authorization.** The route is exempt from API-key middleware and authorizes the signed-in session itself. The caller must be an MSP (internal) user with the `ticket_settings:update` permission, the same permission required to manage outbound email. Client-portal users and MSP users without that permission are refused before the request body is read, before any provider lookup, and before the refresh throttle is consumed, so a refused call never triggers Gmail reconfiguration. The provider is always looked up within the caller's own tenant.

| Status | Meaning |
|--------|---------|
| `200`  | Refresh succeeded (`success: true`, with `providerId`, `mailbox`, and any `warnings`) |
| `400`  | Body is not valid JSON, `providerId` is missing, or the provider has no `project_id` |
| `401`  | No authenticated session |
| `403`  | Client user, or MSP user without `ticket_settings:update` (the error names the missing permission) |
| `404`  | No active Gmail provider or Gmail configuration with that ID in the caller's tenant |
| `409`  | Refresh ran but Pub/Sub or watch setup failed (`success: false`, `error`, `pubsubConfigured`, `watchRegistered`) |
| `429`  | Already refreshed within the last 60 seconds (one refresh per tenant and provider per minute) |

## 3. skipAutomation Flag

`upsertEmailProvider` and `updateEmailProvider` now accept an **optional** JSON key :

```json
{
  "skipAutomation": true
}
```

When true, Pub/Sub orchestration is skipped; used by UI **Save** button to avoid extra initialisations.
