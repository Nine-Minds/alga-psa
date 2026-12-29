# Exchange and trusted ingress review

## Exchange receiver and ticket attribution

Run `src/test/integration/inboundWebhooks/emailReplyAdmission.db.test.ts` from `server/` with Vitest and an isolated PostgreSQL test database. The Exchange cases feed a sanitized Graph message response through `MicrosoftGraphAdapter.getMessageDetails`, match the ticket's original Message-ID, check the technician's active identity and ticket permissions, and inspect the stored comment or quarantine. The fixture stubs Graph HTTP and outbound events. The staged MIME path reads the same per-provider receiver setting in `buildSenderAuthEvidenceFromParsedMime`. Its header ordering and admission checks also run in `shared/services/email/__tests__/senderAuthProvenance.test.ts` and `senderAuthProvenance.v2.test.ts`.

| Fixture | Inbox and receiver evidence | Expected database result |
| --- | --- | --- |
| Mailbox submission | The fixture provider ID is in `INBOUND_MICROSOFT_TRUSTED_RECEIVER_PROVIDER_IDS`. The first Graph header is a receiver assertion from `mx.microsoft.com` with `auth=pass`, `smtp.auth=technician@example.test` matching From, and `policy.auth-mechanism=mailbox`. | One comment on the intended ticket by the active internal technician. |
| Authenticated SMTP | Same inbox and principal binding, with `policy.auth-mechanism=smtp-auth`. | One comment on the intended ticket by the active internal technician. |
| Connector-promoted | The message appears as Exchange `AuthAs: Internal`. The synthetic receiver identifies the mechanism as `connector`. | A quarantine row for the intended ticket. The ticket and comments stay as they were. |
| Inbox without receiver opt-in | Same assertion as the mailbox fixture. The provider ID is absent from the receiver allowlist. | A quarantine row for the intended ticket. The ticket and comments stay as they were. |

The assertions in this fixture model a custom verified receiver. Native Exchange and Graph evidence remains pending. In a disposable Exchange tenant, send three uniquely identified replies to the same test ticket from an authorized internal technician. Use Outlook mailbox submission for one, authenticated SMTP for the second, and an approved lab connector that yields internal transport classification for the third. Capture each received message's ordered Graph `internetMessageHeaders` and raw MIME from the configured mailbox. Match those captures to the transport trace by Message-ID and recording time. Preserve the relative header order, authserv identifier, mechanism labels, and principal equality when sanitizing the captures.

Before opting the provider in, establish from the receiver's configuration and samples that it removes inbound copies of the trusted assertion and prepends its own. For mailbox and SMTP, the receiver must bind the authenticated identity to the MIME From address and identify the mechanism. For the connector, establish the transport path and record whether the delivery carries an internal stamp without a supported principal assertion. Use the Alga email provider ID in the allowlist on each server or worker handling that inbox. If native samples lack the required first assertion or the receiver guarantees remain unverified, leave the inbox out of the allowlist and record the resulting quarantine under the current contract.

After the contract is established in the lab, capture the matched test ticket ID and stored comment author ID for each authorized reply. For the connector case, record the quarantine reason and compare ticket and comment state before and after. Record the receiver, mailbox configuration and path, submission method, and principal binding alongside those results.

## Trusted proxy and signed quote

Use a disposable Alga tenant with PostgreSQL, Redis, the quote finalization job enabled, and a captured test-mail transport. Run a single security boundary between both clients and the app. The example below uses two Linux loopback source addresses and Nginx on the same host. For clients on separate VMs, bind Nginx to a private address reachable by both clients. In Seattle, set the upstream to the workspace Tailscale listener. Restrict the backend listener so test clients can reach it only through the trusted ingress. Apply equivalent network restrictions when repeating on a deployed topology.

A minimal local Nginx configuration follows. Replace `ALGA_UPSTREAM` with the actual upstream host and port. Keep the Nginx real-IP module disabled for this listener so `$remote_addr` comes from the socket. Any internal hop between this ingress and the application must preserve the resulting `X-Forwarded-For` field.

```nginx
pid nginx.pid;
lock_file nginx.lock;
error_log stderr crit;
events {}
http {
  access_log off;
  client_body_temp_path client-body;
  proxy_temp_path proxy-body;
  fastcgi_temp_path fastcgi-body;
  scgi_temp_path scgi-body;
  uwsgi_temp_path uwsgi-body;
  server {
    listen 127.0.0.1:9080;
    client_body_timeout 5s;
    location / {
      proxy_set_header Host $http_host;
      proxy_set_header X-Forwarded-For $remote_addr;
      proxy_set_header X-Real-IP "";
      proxy_set_header CF-Connecting-IP "";
      proxy_set_header Forwarded "";
      proxy_pass http://ALGA_UPSTREAM;
    }
  }
}
```

Save it as `nginx.conf` in a temporary directory. Run `nginx -t -p "$proxy_dir/" -c nginx.conf`, then `nginx -p "$proxy_dir/" -c nginx.conf`. Stop it afterward with the same prefix and `-s stop`. For an offline topology check, set `ALGA_UPSTREAM` to `127.0.0.1:9081` and use this loopback echo listener.

```sh
node - <<'NODE'
const http = require('node:http');
const fields = ['x-forwarded-for', 'x-real-ip', 'cf-connecting-ip', 'forwarded'];
http.createServer((request, response) => {
  response.setHeader('Content-Type', 'application/json');
  const headers = Object.fromEntries(fields.map(name => [name, request.headers[name] ?? null]));
  response.end(JSON.stringify(headers) + '\n');
}).listen(9081, '127.0.0.1');
NODE
```

The following requests must reach it with exactly one address in `X-Forwarded-For`, corresponding to each `--interface`. The other forwarding fields should be absent. Repeat the application checks through the actual ingress during deployment review.

```sh
base=http://127.0.0.1:9080
for client in 127.0.0.2 127.0.0.3; do
  curl --noproxy '*' --interface "$client" \
    -H 'X-Forwarded-For: 203.0.113.7, 127.0.0.2' \
    -H 'X-Real-IP: 203.0.113.8' -H 'CF-Connecting-IP: 203.0.113.9' \
    -H 'Forwarded: for=203.0.113.9' "$base/"
done
```

1. **Quote decision and PDF.** Issue a fresh acceptance link to the test mailbox. Submit the normal agreement and signer details from client `127.0.0.2` through Nginx. For browser review, run the browser on a separate client VM or network namespace with a known address, then use that address for the database and PDF comparison. For the same-host fixture, use `curl --interface 127.0.0.2` to submit the UI's decision request with its agreement version, hashes and quote fingerprint to `POST /api/quote/[token]/decision`. Keep the request body and link in a local mode-0600 curl config file and add a caller-supplied forwarding address different from the client. Capture the status and tenant-scoped result of `SELECT decision_id, decision, ip FROM quote_decisions WHERE tenant = <fixture_tenant> AND quote_id = <fixture_quote>;`. Allow the finalization job to complete, retrieve the signed PDF from the accepted quote, and capture the acceptance audit block or extract it with `pdftotext`. The stored decision IP and the PDF's IP address must both show the client that connected to Nginx.
2. **IP-only webhook.** Configure a test inbound webhook with `127.0.0.2/32` as its sole allowlist entry and a fixture workflow that records an invocation. POST the same valid JSON from each client to `/api/inbound/<tenantSlug>/<webhookSlug>`. Supply `X-Forwarded-For: 127.0.0.2` and `X-Real-IP: 127.0.0.2` on both requests. Expect a successful dispatch and a delivery with `auth_status=verified` and `source_ip=127.0.0.2` for the first. Expect HTTP 401, `auth_status=rejected_ip`, `source_ip=127.0.0.3`, and no workflow dispatch for the second.
3. **Rate isolation.** Use fresh test clients or allow the Microsoft ingress bucket to refill for a minute. Send more than 60 requests in a single burst from `127.0.0.2` through Nginx, with a different caller-supplied forwarding value on each. The test value in the following example is a disposable validation echo value. This route applies its rate limiter before echoing it, so the check needs no Graph subscription.

   ```sh
   export base
   seq 1 80 | xargs -P 16 -I '{}' sh -c '
     curl --noproxy "*" --interface 127.0.0.2 -sS -o /dev/null -w "%{http_code}\n" \
       -H "X-Forwarded-For: 192.0.2.$1" -H "X-Real-IP: 198.51.100.$1" \
       "$base/api/email/webhooks/microsoft?validationToken=proxy-fixture"
   ' sh '{}' | sort | uniq -c
   curl --noproxy '*' --interface 127.0.0.3 -sS -o /dev/null -w '%{http_code}\n' \
     "$base/api/email/webhooks/microsoft?validationToken=proxy-fixture"
   ```

   Expect early requests from the first client to return 200 and later requests to return 429 despite the varying forwarding values. The second client should still receive 200. Record the source addresses, the forwarding contract, status counts, and whether the blocked responses carry `Retry-After`.

The offline Nginx fixture passed in a network namespace with loopback as its only interface. The echo listener received `X-Forwarded-For: 127.0.0.2` and `X-Forwarded-For: 127.0.0.3` from the respective socket peers. All other tested forwarding fields were absent. The offline application suites exercise the resolver, quote decision persistence, and ingress policy at the handler and database boundaries. The combined quote, signed PDF, webhook and rate-limit checks through the deployed ingress remain live review evidence to collect.
