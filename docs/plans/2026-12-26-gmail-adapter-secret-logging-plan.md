# Gmail watch setup must not log mailbox OAuth tokens

Card `ffed0fc6`, ticket alga-2026-0003782. Security finding **f4** (high) from the
review of PR #4277 (merge `1bfd7b43dd04`), fingerprint
`packages/integrations/src/services/email/providers/GmailAdapter.ts#registerWebhookSubscription`.
Line numbers are from `origin/main` at `0e32eb5133`. Date: 2026-12-26.

## 1. Problem

Gmail watch registration logs the whole provider configuration, and the shared
email adapter base class logs raw HTTP client errors. Both can write mailbox
credentials to application logs. The fix logs named, non-secret fields only.

## 2. Design

### Shared helper

New file `shared/services/email/emailLogRedaction.ts`, with no dependencies. Both
functions build a new object from named fields. Neither copies the input and then
removes fields, so an unknown field is dropped by default.

```ts
export function describeProviderConfigForLog(config: unknown): {
  projectId?: string;
  pubsubTopicName?: string;
  pubsubSubscriptionName?: string;
  historyId?: string;
  watchExpiration?: string;
  tokenExpiresAt?: string;
  labelFilterCount: number;
  hasClientId: boolean;
  hasClientSecret: boolean;
  hasAccessToken: boolean;
  hasRefreshToken: boolean;
};

export function describeErrorForLog(error: unknown): {
  name?: string;
  message: string;
  status?: number;
  code?: string | number;
  oauthError?: string;   // only if it matches /^[a-z_]{1,64}$/
  requestId?: string;
  stack?: string;
};
```

- Metadata values must be strings, numbers or dates; anything else is omitted.
  Label names are customer content, so only a count is logged.
- `describeErrorForLog` never reads `config`, `request`, `headers`, `cause` or
  the response body, apart from the OAuth `error` code. The request id is the one
  header value it takes.
- It accepts `null`, strings and non-Error objects, and never throws.
- `message` and `stack` are free text and are kept because support needs them. If
  a provider echoed a token in its message, that token would still be logged. No
  such case was seen.

Existing redactors were considered. `packages/email/src/diagnostics/redaction.ts`
is a denylist walk for support bundles, and `shared` should not depend on
`packages/email`. `toSafeMicrosoftOAuthFailure` is an allowlist but is specific to
Microsoft error bodies.

### Changes

1. `BaseEmailAdapter` (shared): `handleError` logs `describeErrorForLog(error)`.
   `log()` applies the same projection when `data` is an Error or HTTP-client
   error, or has one as a direct property value. Other metadata is unchanged.
   The **thrown** error keeps `status`, `code`, `requestId` and `responseBody`,
   because the auth-failure auto-pause policy classifies on them.
2. `GmailAdapter`, packages and server: replace line 207 with
   `this.log('info', 'Registering Gmail watch', describeProviderConfigForLog(vendorConfig))`.
3. `GmailAdapter`, all three copies: delete the raw watch-response log.
4. `EmailProviderService`, packages and server: replace the bare config log with
   the same projection.
5. `GmailWebhookService`, packages and server: pass caught errors through
   `describeErrorForLog`.

No schema, API, UI or behavior change beyond log content.

## 3. Regression tests, written first

Capture **all** console methods and render arguments with `util.format`, as Node
does. `JSON.stringify` can miss what the console prints. Use unique dummy values
for the access token, refresh token, client secret and bearer header, and assert
that none appears in output.

| # | Test | Before the fix |
| --- | --- | --- |
| T1 | Watch setup succeeds, for packages, server and shared copies | fails: packages, server |
| T2 | `renewWebhookSubscription` succeeds, same three copies | fails: packages, server |
| T3 | Token refresh fails with `invalid_client` from a local HTTP server, so the error is a real client error; same three copies | fails: all three |
| T4 | Graph `getMessageDetails` gets a 403 from a local HTTP server | fails |
| T5 | `EmailProviderService.initializeProviderWebhook`, Google branch, packages copy | fails |
| T6 | `GmailWebhookService.registerWatch` success and failure, packages copy (the path the renewal job uses) | fails |
| T7 | Helper units: unknown keys dropped, nested secrets dropped, odd inputs do not throw | new |

Each test also asserts what must survive: project, topic, history id, expiry and
presence booleans for T1 and T2; status, code and message for T3 and T4. T3 also
checks that the thrown error keeps `status` and `responseBody`. This stops a fix
that simply deletes all logging from passing.

- **Placement:** T1–T3 in `server/src/test/unit/email/GmailAdapter.secretLogging.test.ts`,
  where existing tests already import both server and shared copies; the packages
  copy is imported there too. T4 and T7 under `shared/services/email`. T5 and T6 in
  `packages/integrations/src/services/email`.
- **Source guard:** one contract test over all adapter copies and both
  `EmailProviderService` files, rejecting a bare `vendorConfig` or `provider_config`
  argument to a log call. It is secondary to the behavioral tests.
- **Existing suites to keep green:** `gmail-adapter-secret-log-hygiene`, Gmail and
  Graph adapter tests, `inboundAuthFailureAutoPause`, and
  `gmailTenantOAuthClientRecovery`.
- **Evidence for review:** the new tests failing before the fix and passing on the
  fix, with dummy values only.

Not covered: a live Google watch, and the renewal job end to end. T6 covers the
job's logging path from `registerWatch` onward.
