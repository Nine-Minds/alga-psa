# Design: SSRF in `verifyOidcDiscovery` (Keycloak SSO)

- Card `f404254e-c873-559a-8abb-c00f75b6e9ca`, ticket alga-2026-0003769, finding f2 (medium) from PR 4336
- Verified against `origin/main` at `0e32eb5133`. The action file is unchanged since the reviewed merge `c698aecd2a00`.
- Status: design only. Section 5 lists the decisions the captain needs to make.

## 1. Defect confirmation and audit

### The finding is real

All references are to `packages/integrations/src/actions/integrations/keycloakSsoActions.ts`.

| Claim | Evidence |
| --- | --- |
| Any `http` or `https` URL is accepted | `normalizeServerUrl`, lines 55-67. No address or DNS check. |
| The server fetches it | `saveKeycloakSsoSettings` (line 184) calls `verifyOidcDiscovery`, which calls global `fetch` (line 100). |
| Redirects are followed | No `redirect` option is set, so `fetch` uses `follow`. |
| Errors form an oracle | Lines 104-119 return the HTTP status, "unexpected document", the remote `issuer` value, "timed out", or the raw error message. |
| Response size is unbounded | `response.json()` has no byte limit. |

The caller must be an internal user with `system_settings:update`. The path always ends in `/realms/<realm>/.well-known/openid-configuration`, but a redirect removes that restriction.

### The runtime path is also exposed, and carries more

`buildKeycloakProvider` (`packages/auth/src/lib/nextAuthOptions.ts:787`) passes only an issuer to Auth.js. `getOAuthSecrets` fills it from tenant secrets at lines 1838-1845. Auth.js 0.41.3 then uses global `fetch` with insecure HTTP allowed.

A throwaway probe ran the installed `Auth()` with its Keycloak provider against a loopback server. It observed:

1. Sign-in: `GET <issuer>/.well-known/openid-configuration`.
2. Callback: the same discovery `GET` again.
3. Callback: `POST <token_endpoint>` with the client ID and secret in the `Authorization` header.

`token_endpoint` comes from the discovery document. A public issuer that passes the save-time check can therefore name an internal `token_endpoint`, and can change it after saving. Guarding only the configured URL would leave this open.

All three requests use `redirect: manual`, so redirect following is a save-time problem only. The probe also confirmed that a provider-level `customFetch` receives all three requests. In this version the Keycloak flow does not fetch JWKS or userinfo.

### Existing helpers

| Helper | HTTPS only | Pins address | Redirects | Private allowlist | Fit here |
| --- | --- | --- | --- | --- | --- |
| `shared/lib/net/safeFetch.ts` | Yes, port 443 only | Yes | Up to 3, each validated | No, by design | GET only, fixed headers |
| `packages/core/src/lib/net/safeFetch.ts` | HTTPS only for form POST | Yes | GET validates each; POST refuses | No | Image and form oriented |
| `shared/lib/net/outboundTarget.ts` | Caller chooses | Supplies a pinned lookup | Caller's job | Yes, exact host | **Best base** |
| `shared/services/net/outboundAddressPolicy.ts` | Yes, port 443 | Yes | Refused | IMAP only | Email specific |
| `server/src/lib/webhooks/{ssrf,transport}.ts` | No | Yes | Handled in transport | All-or-nothing env switch | Webhook specific |
| `ee/server/src/lib/mcp/idpNetwork.ts` (alga-2026-0003033) | Yes | Yes, via shared `safeFetch` | Validated | No | EE only; Keycloak also ships in CE |

`outboundTarget.ts` admits some IPv6 space outside `2000::/3` that `isGlobalUnicastAddress` in `publicAddress.ts` rejects. The new code must apply the stricter check.

### Sibling callers

The SSO discovery paths this card covers are the two described above. Google and Microsoft SSO use fixed or operator-set hosts, and no SAML metadata fetcher was found (SAML is brokered through Keycloak). Review of other outbound callers is tracked internally, outside this card.

## 2. Design

### One guarded fetch, two callers

Add `shared/lib/net/oidcFetch.ts`:

```ts
createOidcFetch(options?, deps?): (input, init?) => Promise<Response>
assertOidcEndpoint(url, options?, deps?): Promise<void>   // policy check only, no connection
```

For every request it will:

1. **Check the URL.** HTTPS only, no embedded credentials, no `localhost` or `*.localhost`.
2. **Resolve and check every A and AAAA answer** through `resolveSafeOutboundTarget`, plus `isGlobalUnicastAddress`. One bad answer rejects the host. This covers loopback, private, CGNAT, link-local and metadata, multicast, reserved, and IPv4-mapped IPv6 addresses. IP literals take the same path.
3. **Pin the connection** to the checked address with an undici `Agent` and `createPinnedOutboundLookup`. There is no second DNS lookup. The URL keeps its hostname, so `Host`, SNI and certificate checks are unchanged.
4. **Refuse redirects.** Any 3xx is an error. Sign-in already fails on a redirecting issuer, so the save-time check becomes consistent with it.
5. **Apply limits.** 8 seconds overall, including DNS and body; 256 KB for discovery and 1 MB for other responses, counted while streaming.
6. **Preserve the request.** Method, headers, body and abort signal pass through, because Auth.js sends a form `POST`.

### Save time

- `normalizeServerUrl` rejects `http://` with a clear message. This depends only on the input, so it reveals nothing.
- `verifyOidcDiscovery` uses the guarded fetch.
- It also runs `assertOidcEndpoint` on the document's `token_endpoint`. An administrator then learns at save time about an endpoint that sign-in would refuse.

### Sign-in time

- `getOAuthSecrets` records whether the Keycloak settings came from the tenant or the deployment.
- For tenant settings, `buildKeycloakProvider` sets `[customFetch]` to the guarded fetch. That covers both discovery requests and the token `POST`, and re-checks settings saved before this fix.
- Deployment settings (`KEYCLOAK_*`) keep today's behaviour. The operator controls them, and they may point to an in-cluster HTTP address. See decision D2.
- The guarded module is loaded inside the fetch function, to keep `undici` out of bundles that import the auth options.

### Error messages

| Situation | Message shown |
| --- | --- |
| Bad URL or `http://` | Specific input error |
| Blocked address, DNS failure, refused, timeout, TLS, redirect, non-200, oversized, malformed, unsafe `token_endpoint` | One message: "AlgaPSA could not verify this realm. Check that the server URL is a public HTTPS address and the realm name is correct." |
| Valid document, different issuer | "The realm reports a different issuer than `<expected>`." The remote value is not shown |

The server log records a reason code and hostname, never a response body, secret or resolved address. Timing can still separate a fast refusal from a timeout. A blocked target is never contacted, so what remains is a weak DNS signal.

### On-premises and private Keycloak

**What the product assumes today:** examples and the settings placeholder all use public HTTPS. However:

- CE and the appliance are self-hosted, and Keycloak is the only SSO provider in CE.
- `.env.example` describes the `KEYCLOAK_*` values as a fallback for single-tenant self-hosts.
- Current code accepts HTTP and private addresses, and nothing documents them as unsupported.

So private or HTTP realms may exist in the field. The repository cannot show how many.

**Proposal:** add `OIDC_PRIVATE_TARGET_ALLOWLIST`, a deployment-only list of exact hosts, empty by default. It follows the existing `EMAIL_PROVIDER_IMAP_PRIVATE_TARGET_ALLOWLIST`. A match permits only RFC 1918 and IPv6 unique-local answers; loopback, link-local and metadata stay blocked. HTTPS is still required.

## 3. Files and risks

| File | Change |
| --- | --- |
| `shared/lib/net/oidcFetch.ts` (new) | Guarded fetch and endpoint check |
| `shared/lib/net/outboundTarget.ts` | Let the allowlist parser name the variable in its error; it currently always names the IMAP one |
| `packages/integrations/src/actions/integrations/keycloakSsoActions.ts` | HTTPS rule, guarded fetch, normalized errors |
| `packages/auth/src/lib/nextAuthOptions.ts` | Track settings source; attach `customFetch` |
| Compose files, `helm/values.yaml`, `helm/templates/deployment*.yaml`, appliance `alga-core.single-node.yaml` | Pass the allowlist through (D1) |
| `.env.example`, `docs/security/oidc-private-target-allowlist.md` (new) | Operator documentation |
| Tests listed in section 4 | New and updated |

No database migration is needed. No settings-page change is needed, since it already displays the returned error.

| Risk | Handling |
| --- | --- |
| Tenants with a private or HTTP realm lose Keycloak sign-in on upgrade | Allowlist, release note, and a pre-deploy check of saved URLs. Password sign-in still works unless a policy requires SSO, so check those tenants first |
| Split DNS resolves a public name to a private address inside the network | Same allowlist |
| Keycloak advertises an internal `token_endpoint` | Fails at save with a logged reason; allowlist the host or fix Keycloak's hostname settings |
| Private certificate authority | Continues to use Node's trust store, including `NODE_EXTRA_CA_CERTS` |
| Outbound proxy | A pinned connection goes direct. No global proxy setup was found in the code searched |
| Auth.js upgrade adds requests that skip `customFetch` | The end-to-end test in section 4 checks all observed requests |

## 4. Tests, written first

**Must fail on current main**

`keycloakSsoActions.ssrf.test.ts`, using a real loopback HTTP server that counts hits:

1. Saving a loopback URL fails, the server receives **zero** requests, and no secret is written.
2. Status 200, 404, 500, malformed body, refused port and timeout all return the same message.
3. A discovery redirect to a second server gives that server zero requests.
4. A public issuer naming a private `token_endpoint` is refused, and nothing is saved.

`nextAuthOptions.keycloakSsrf.test.ts`, using the real Auth.js handler:

5. Tenant settings pointing at loopback: starting sign-in gives zero requests.
6. Safe discovery with an internal `token_endpoint`: the callback sends no `POST`, so the client secret never leaves.

**Guard tests**, `shared/lib/net/__tests__/oidcFetch.test.ts`

7. Address table: loopback, RFC 1918, CGNAT, `169.254.169.254`, multicast, reserved, `::1`, `fc00::/7`, `fe80::/10`, `::ffff:127.0.0.1`, `4000::1`, and decimal or hex IPv4 forms.
8. Mixed public and private answers are refused.
9. Rebinding: the resolver returns a public address first and a private one second. It is called once, and the connection uses the first.
10. Pinned HTTPS transport against a local TLS server: an unresolvable hostname still connects, `Host` and SNI carry that hostname, and a certificate for another name fails.
11. Declared and streamed oversize bodies, a stalled body, and slow DNS all stop within limits.
12. Allowlist: an exact host may use RFC 1918; other hosts, loopback and metadata remain blocked.

**Negative controls**

13. A valid public HTTPS realm saves, with DNS and transport injected so CI needs no network.
14. A tenant sign-in through the guard completes discovery and sends the token `POST` with method, headers and body intact.
15. Deployment-level `KEYCLOAK_*` settings can still reach an internal HTTP realm.
16. Existing validation, permission, masking and saved-secret tests pass. Those that stub global `fetch` move to the injected transport.

**Evidence for Human Review:** the failing run on main, the passing run on the fix, and a loopback canary log showing zero hits through the running app.

## 5. Decisions and follow-ups

| # | Decision | Recommendation |
| --- | --- | --- |
| D1 | How to treat private-network realms entered by a tenant | Block by default, with the operator allowlist. Without it, on-premises tenants have no supported tenant-level option |
| D2 | Whether to guard deployment-level `KEYCLOAK_*` settings | Leave them alone: they are operator-controlled. The trade-off is that a compromised operator IdP is still trusted |
| D3 | Whether to allow plain HTTP for tenant realms | No, even for allowlisted hosts, because the client secret would travel unencrypted. Operators who need HTTP can use D2's path |
| D4 | Which HTTPS ports to allow | Any port. Keycloak commonly uses 8443, and the address check is the security boundary. The cost is that an administrator could probe ports on public hosts, with normalized errors. The stricter choice is 443 and 8443 |
| D5 | How to roll out | Enforce at once with a release note, after operations counts saved private or HTTP URLs. A warning-only period would leave the hole open |

**Follow-ups** are tracked internally. Merging the duplicate address tables marked `LEVERAGE: pattern ssrf-address-policy` is one of them.

**Not established:** how many tenants use private or HTTP realms, whether production network policy already limits outbound traffic, and any exploitation against a deployed system.
