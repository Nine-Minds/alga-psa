# Refresh Watch (Pub/Sub + Gmail Watch) – Admin Guide

If a Gmail provider stops receiving webhook notifications (e.g. after 7-day Gmail watch expiry or if the push endpoint URL changed) run a **Refresh Watch**. This will:

1. Re-initialise the Pub/Sub topic & subscription (bypassing the 24-hour guard).
2. Register a fresh Gmail `users.watch` subscription.

## Using the UI

Settings → Email Providers → ••• → **Refresh Watch**

The action shows a spinner and writes an audit log entry on completion.

## Using the API

```bash
curl -X POST \
     -H "Authorization: Bearer <admin-token>" \
     -H "Content-Type: application/json" \
     -d '{"providerId":"<providerId>"}' \
     https://<host>/api/email/refresh-watch
```

`200 OK` signals success.

Only MSP users with the `ticket_settings:update` permission can call this endpoint. Client-portal users and MSP users without that permission get `403` and nothing is reconfigured. See the [API reference](../reference/api.md) for the full list of responses.

## When to Use

* “Not receiving emails” but OAuth tokens are valid.
* Google Cloud Console shows the subscription in a **deleted** state.
* After changing the application base URL in production.

> Running the refresh multiple times in a row is safe; the operation is idempotent.
