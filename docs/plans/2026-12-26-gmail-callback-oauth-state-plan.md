# Gmail OAuth callback: bind state to the user, stop posting tokens

- Card: f6a6ee84 (PR #4277 finding f3), ticket alga-2026-0003790
- Stacked card: 1a70c951
- Code read at `origin/main` `0e32eb5133`. PR #4647 read at `cbf076527e`.
- Edited for the public repository. Out-of-scope notes are kept on the internal board.
- Status: plan only. The defect is confirmed by reading code. No exploit was run and no tests were run.

## Summary

The finding is real. Open PR #4647 (card f891204a) already contains a fix for it and the shared helper it needs. That PR has 129 files, conflicts with main, and is waiting on human review.

**Recommendation:** extract the OAuth part of #4647 into a small PR on this card, close the four gaps below, and let 1a70c951 stack on top. Do not write a second helper. A trial merge of #4647 into main conflicts in eight files, none of them in the OAuth part.

## Defect confirmation

All callback lines are in `server/src/app/api/auth/google/callback/route.ts`.

| Claim | Evidence on main |
| --- | --- |
| State is unsigned | Decoded with `JSON.parse(base64)` at 103-105. Minted unsigned in `packages/integrations/src/actions/email-actions/oauthActions.ts:108-120,148` and `server/src/app/api/email/oauth/initiate/route.ts:83-98`. |
| State is not bound to the user | Lines 122-123 compare the tenant only. `userId`, `nonce` and `timestamp` are never read. |
| Tokens go to any opener | Lines 293-304 put the access token, refresh token, code and state in the payload. Line 60 posts it with target `'*'`. |
| Works without a provider ID | Lines 253-255 skip the save and carry on to the success response. |

The finding understates three things:

1. **An attacker does not need to call our initiate endpoint.** The state can be written by hand from the tenant ID and the Google client ID. The victim must still be signed in to that tenant and grant consent.
2. **A forged state can name an existing provider.** The victim's tokens then overwrite that provider's tokens (216-233).
3. **Tokens reach other browser surfaces.** The popup prints the full payload if it fails to close (69). `packages/integrations/src/components/email/GmailProviderForm.tsx` logs the OAuth data and the full save payload to the browser console.

The receiver, `useOAuthPopup.ts:99-104`, checks neither `event.origin` nor `event.source`.

The browser does not need the tokens. Both forms create the provider before starting OAuth, the callback saves the tokens, and the later form save keeps stored tokens through `COALESCE` (`emailProviderActions.ts:624-626`).

## Callbacks in scope

| Callback | State | Browser message |
| --- | --- | --- |
| Gmail | Unsigned, tenant check only | Tokens to `'*'` |
| Microsoft mailbox | Signed, single-use, user-bound | Tokens to `'*'` (`microsoft/callback/route.ts:147`, success payload near 905). This card changes the message and adds a permission re-check. |

## Design

Main has no shared state or opener helper. Take these files from #4647, starting at commit `f384da1cbe`, so the two branches converge:

- `shared/lib/oauth/signedOAuthState.ts`: HMAC-signed state holding purpose, tenant, user, record ID, client ID, redirect URI, nonce and a 10-minute expiry.
- `shared/lib/oauth/openerMessaging.ts`: `renderOpenerCallbackPage` sends allow-listed status fields to `window.location.origin`. `isTrustedOpenerMessage` checks origin, source popup, provider and resource.
- `packages/integrations/src/utils/oauth/oauthNonceStore.ts`: single-use nonce, consumed with one atomic Redis `DEL`.
- `packages/integrations/src/utils/email/googleEmailOAuthState.ts`: Gmail wrapper and relationship checks.

`window.location.origin` is the right target because the form builds the redirect URI from its own origin. A configured base URL could differ from the address the user is on.

Callback order: verify signature and expiry, consume the nonce, match tenant and user, re-check permission, match provider, client and redirect URI, exchange the code, save, then post status only.

### Gaps in #4647 to close here

1. **A failed save reports success.** The callback swallows the database error because "tokens will still be returned to frontend". That is no longer true. Return `persistence_failed`, and treat an update of zero rows as a failure.
2. **A missing provider ID still exchanges the code and reports success.** Require `providerId` for Google in both initiate paths and in the callback, before the exchange.
3. **A missing refresh token overwrites the stored one with null.** Keep the stored token only when it came from the same OAuth client. Otherwise fail and ask for a reconnect.
4. **Permissions disagree.** The HTTP initiate route requires `ticket_settings:update`. The server action and #4647's callback require `system_settings`. A user with only the first can start a flow that always fails at the end. Use one rule everywhere (see Permission rule).

Also:

- Remove the two token-related console logs.
- In both initiate paths, require `providerId` to be a Google provider in the caller's tenant, and reject a redirect URI that is not ours.
- In the callback, pass `canonicalRedirectUri` to the relationship check. #4647 supports it but does not use it.

### Permission rule

Connecting a mailbox requires an internal user with `ticket_settings:update`. This is the rule in `assertProviderMutationAuthority` (`server/src/lib/email/providerMutationAuthority.ts`), and it matches provider create, update and delete, refresh-watch and IMAP. Apply it in four places:

- HTTP initiate route: already in place, keep it.
- `oauthActions.ts` server action: replaces the `system_settings` check. The package cannot import the server helper. `requireOutboundEmailAdmin` checks the same permission but rejects only `client` users, so also require `user_type === 'internal'`.
- Google callback: check the session user again before the exchange.
- Microsoft mailbox callback: add the same check, which main does not have. A denial must leave the existing connection untouched.

Do not use `system_settings:create`. `server/migrations/utils/permissions/catalog.cjs:332` grants it to PSA only, which would lock out AlgaDesk and co-managed admins.

## Files

**This card**

- The four helper files above
- `server/src/app/api/auth/google/callback/route.ts`
- `server/src/app/api/auth/microsoft/callback/route.ts` (status-only message and permission re-check)
- `server/src/app/api/email/oauth/initiate/route.ts`
- `packages/integrations/src/actions/email-actions/oauthActions.ts`
- `oauthHelpers.ts` in `packages/integrations/src/utils/email/` and `server/src/utils/email/` (accept a signed state)
- `packages/integrations/src/components/email/`: `GmailProviderForm.tsx`, `MicrosoftProviderForm.tsx`, `providers/gmail/useOAuthPopup.ts`
- `ee/server/src/components/GmailProviderForm.tsx`

**1a70c951** stacks on this card and reuses the shared helpers.

**Not touched:** `GmailAdapter.ts` (ffed0fc6) and `configureGmailProvider.ts` (d6c64859). The callback keeps its current call to `configureGmailProvider`. If d6c64859 changes that signature, whichever card lands second adjusts the call.

## Compatibility

- **Existing connections:** unaffected. No migration, and no reconnect needed.
- **Flows open during deployment:** old unsigned states are rejected and the user starts again. During a rolling deploy, a new state that reaches an old server also fails.
- **Mixed browser and server versions:** the old form with the new callback still saves, because the callback has already stored the tokens.
- **API clients:** `POST /api/email/oauth/initiate` returns an opaque signed `state` and requires `providerId`. Clients that decode `state` or read tokens from the message will break. Update the OpenAPI text and generated registries.
- **Signing key:** uses `NEXTAUTH_SECRET`, as Microsoft mail does, so there is no new deployment setting. IMAP keeps its own key.
- **Redis:** without it the nonce falls back to process memory. With several servers, a callback on another server is rejected rather than accepted.

## Tests, written to fail first

#4647's Gmail test imports the new helper, so on main it fails on the import and proves nothing about behavior. First write a test that gets its state from the existing initiate route and run it on unmodified main. These cases must fail there on their assertions:

1. A successful callback page contains no access token, refresh token, code or state, and no `'*'` target.
2. A hand-written base64 state is rejected, with no token exchange and no database write.
3. A different user in the same tenant is rejected, with no exchange and no write.
4. Reusing a state is rejected.
5. A state without a provider ID is rejected before the exchange.
6. A failed save, or one that updates zero rows, does not report success.
7. A missing refresh token does not erase a stored token from the same client.
8. `useOAuthPopup` ignores a message from the wrong origin or the wrong window.
9. The Microsoft mailbox success page contains no tokens and no `'*'` target.

The permission and ownership cases need their own tests. Some already pass on main, so they guard the rule rather than prove the defect:

- Callback: a provider ID from another tenant is denied. A client-portal user is denied even when the permission mock returns true.
- Initiate: a Microsoft provider ID, a provider ID from another tenant and a foreign redirect URI are each denied.
- An internal user with `ticket_settings:update` and no `system_settings` permission can connect.
- Microsoft callback: a user without the permission is denied, with no exchange and no write.

Then bring over #4647's tests for signing, expiry, the Redis nonce, opener messages, client mismatch, provider mismatch and a new provider in the form. Update `gmailTenantOAuthClientRecovery.integration.test.ts`, which uses unsigned state.

For human review, open the callback from a page on another origin and show that it receives nothing, then complete a normal connection against a mocked Google token endpoint.

## Decisions

1. **How to land it.** Recommended: extract as above, then rebase #4647 onto it. Alternative: resolve and merge #4647 now, and reduce this card to the four gaps. The alternative makes a high-severity fix wait on a 129-file review.
2. **Which permission governs Gmail connection.** Settled by the XO on 2026-12-26: internal user plus `ticket_settings:update`. This replaces the earlier `system_settings` recommendation, which would have locked out AlgaDesk and co-managed admins.
3. **Where Gmail can be connected.** Settled: only from the main application address (the configured base URL). The hosted service is configured as `algapsa.com`, which matches the registered Google redirect URI.
