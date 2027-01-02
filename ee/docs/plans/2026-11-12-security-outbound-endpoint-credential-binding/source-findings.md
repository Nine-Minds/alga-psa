# Source findings (verbatim)
Lossless copy of every security follow-up card this plan consolidates. Do not edit; PRD.md and features.json are the working artifacts.

---

## Source card `42434e43-45b3-58a1-a2ce-2658c56b5686`: Security: secrets in saveUniFiConfiguration

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3711** · merge `fe71ca8c8435` · review card `90e47b48-60d2-5c0d-9acc-4b21fd37e7ae`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **secrets** · high — `ee/server/src/lib/actions/integrations/uniFiActions.ts:238-238` (`saveUniFiConfiguration`)
   - Check: Changing the controller endpoint exfiltrates the stored UniFi API key
   - Fingerprint: `ee/server/src/lib/actions/integrations/uniFiActions.ts#saveUniFiConfiguration`

   **Evidence**
   The merged PR introduced this defect. The UI intentionally leaves the API-key field blank after saving and submits `undefined` when it remains blank (ee/server/src/components/settings/integrations/UniFiIntegrationSettings.tsx:143-151), while the server normally exposes only `hasApiKey` (ee/server/src/lib/actions/integrations/uniFiActions.ts:189-190). Nevertheless, `saveUniFiConfiguration` falls back to the existing tenant secret when no new key is supplied (ee/server/src/lib/actions/integrations/uniFiActions.ts:235-238), accepts a newly supplied local controller URL (lines 243-249), and tests that new destination using the recovered secret (lines 251-253). `UniFiApiClient.request` then sends the secret as `X-API-KEY` (ee/server/src/lib/integrations/unifi/unifiApiClient.ts:198-206). A user with `system_settings:update` can therefore select local mode, enter an attacker-controlled URL, leave the key blank, and receive the previously unreadable Site Manager or controller key on the attacker's server; validation may fail afterward, but the disclosure has already occurred.

   **Suggested fix**
   Bind stored credentials to their connection mode and normalized origin. Load the prior mode/origin before constructing a client, and if either changes, require a freshly supplied API key instead of falling back to the stored secret. Only reuse the stored key when the destination identity is unchanged.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `baa9e7f9-f3fb-5239-9803-85978a13e1da`: Security: secrets in writeCredentialSecrets

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4239** · merge `04ea4a8ff5ea` · review card `03e9b26c-e326-5479-b47e-a6b8a4ce89d0`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **secrets** · medium — `ee/server/src/lib/integrations/unifi/credentials/credentialStore.ts:168-168` (`writeCredentialSecrets`)
   - Check: Partial credential replacement can send a new API key to the previous controller
   - Fingerprint: `ee/server/src/lib/integrations/unifi/credentials/credentialStore.ts#writeCredentialSecrets`

   **Evidence**
   For a local credential replacement, replaceCredentialKey first verifies the new key against the requested destination (ee/server/src/lib/integrations/unifi/credentials/credentialService.ts:183), then calls writeCredentialSecrets. That function overwrites the API-key secret first (ee/server/src/lib/integrations/unifi/credentials/credentialStore.ts:174) and only afterward overwrites the destination URL secret (ee/server/src/lib/integrations/unifi/credentials/credentialStore.ts:177). If the second secret-store operation fails or the process terminates between those writes, the action fails but leaves the active credential containing the new key paired with the old URL. A later fleet client reads that mismatched pair and constructs a child client from it (ee/server/src/lib/integrations/unifi/fleetClient.ts:155), which sends the new key to the previous controller; an operator or attacker controlling that controller can capture a key intended for the replacement destination. The merged PR introduced this split per-credential persistence path. The risk check returned no accepted risk for this fingerprint.

   **Suggested fix**
   Persist the API key and its bound destination as one atomic secret envelope. If independent secret names must remain, write an immutable versioned bundle first and atomically switch a database pointer to that version only after all secret writes succeed; readers must use only the committed version.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `2311c272-3cf9-5aa6-9866-d239c1491a25`: Security: secrets in normalizeLocalBaseUrl

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3711** · merge `fe71ca8c8435` · review card `90e47b48-60d2-5c0d-9acc-4b21fd37e7ae`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **secrets** · high — `ee/server/src/lib/integrations/unifi/unifiApiClient.ts:128-128` (`normalizeLocalBaseUrl`)
   - Check: Local-controller mode transmits API keys over cleartext HTTP
   - Fingerprint: `ee/server/src/lib/integrations/unifi/unifiApiClient.ts#normalizeLocalBaseUrl`

   **Evidence**
   The merged PR introduced this defect. `normalizeLocalBaseUrl` explicitly accepts both HTTPS and HTTP controller URLs (ee/server/src/lib/integrations/unifi/unifiApiClient.ts:121-145). Every connection test, device sync, and alert poll subsequently sends the tenant's API key in the `X-API-KEY` header (lines 198-206). When a tenant configures an `http://` controller, any on-path actor between Alga and that controller can capture the key and use it directly against the controller.

   **Suggested fix**
   Require HTTPS for production controller URLs. For controllers using private or self-signed certificates, support a tenant-configured CA or certificate/public-key pin rather than allowing cleartext HTTP; keep any HTTP allowance confined to injected test transports.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `21dcf4ad-e692-545b-8435-7b5e2c1b3769`: Security: dos in UniFiApiClient.request

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4239** · merge `04ea4a8ff5ea` · review card `03e9b26c-e326-5479-b47e-a6b8a4ce89d0`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **dos** · high — `ee/server/src/lib/integrations/unifi/unifiApiClient.ts:279-279` (`UniFiApiClient.request`)
   - Check: An authenticated integration administrator can exhaust server memory with an unbounded controller response
   - Fingerprint: `ee/server/src/lib/integrations/unifi/unifiApiClient.ts#UniFiApiClient.request`

   **Evidence**
   The same system_settings:update credential flow permits a user to point a local credential at a server they control (ee/server/src/lib/actions/integrations/uniFiActions.ts:330). UniFiApiClient.request buffers every successful response completely with response.text() and JSON.parse, without checking Content-Length or enforcing a byte limit (ee/server/src/lib/integrations/unifi/unifiApiClient.ts:279). The local testConnection call does not validate the parsed object's structure (ee/server/src/lib/integrations/unifi/unifiApiClient.ts:374), so the attacker can return a very large JSON body during verification and consume the shared Node process heap; the 30-second timeout limits time but not bytes. The list methods also accept arbitrarily large data arrays despite requesting a page limit (ee/server/src/lib/integrations/unifi/unifiApiClient.ts:342). This buffering defect predates the merged PR; multi-credential local-controller support exposes additional instances of the path. The risk check returned no accepted risk for this fingerprint.

   **Suggested fix**
   Replace response.text() with a size-capped streaming JSON reader that aborts once a conservative maximum is exceeded, reject oversized Content-Length values before reading, and independently enforce maximum page and aggregate record counts rather than trusting the remote limit parameter.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `454d7394-dadb-5bd3-9178-d217bc2ecbe8`: Security: ssrf in buildHuduApiBaseUrl

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/3802** · merge `c431100390b9` · review card `a1be3ad9-228a-52cb-a2dc-72ed0ac35d55`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **ssrf** · high — `ee/server/src/lib/integrations/hudu/huduClient.ts:522-522` (`buildHuduApiBaseUrl`)
   - Check: Redirect following bypasses the Hudu private-network SSRF guard
   - Fingerprint: `ee/server/src/lib/integrations/hudu/huduClient.ts#buildHuduApiBaseUrl`

   **Evidence**
   buildHuduApiBaseUrl rejects only a private address appearing in the initially supplied hostname (ee/server/src/lib/integrations/hudu/huduClient.ts:481-507,522-536). HuduClient creates Axios without disabling redirects or installing a redirect validator (lines 139-147), and requests are issued directly through that instance (line 333). A tenant administrator can configure an attacker-controlled public HTTPS URL whose /api/v1/companies response redirects to http://127.0.0.1, an RFC1918 service, or 169.254.169.254; Axios follows the redirect, and the destination is never passed through isBlockedHostname. Connection validation accepts any successful response to that request without validating its body (lines 285-290), providing a server-side private-network request and status oracle. The merged PR did not introduce this; the credential/Hudu investigation found it in the existing integration client.

   **Suggested fix**
   Route integration HTTP through a shared egress-safe client that resolves and pins public DNS addresses, rejects private, loopback, link-local, multicast and reserved IPv4/IPv6 results, and reapplies the policy to every redirect destination. Disable automatic redirects unless that validator explicitly approves each hop.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.
