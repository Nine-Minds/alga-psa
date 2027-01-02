# UniFi and Hudu connection security

## UniFi local controllers now require HTTPS

AlgaPSA can still reach private LAN controllers over HTTPS. If a saved controller
uses HTTP, its key shows **Reconnect required** and AlgaPSA stops using it.
Enable HTTPS on the controller before replacing the key.

1. Open **Settings → Integrations → RMM → UniFi**. On the affected key, choose
   **Replace key**.
2. In **Controller URL**, enter the final HTTPS URL, including the port if your
   controller uses a non-default HTTPS port. The hostname or IP in the URL must
   match the certificate.
3. If the controller uses a private CA, paste its PEM CA certificate in
   **Controller certificate (optional)** and configure the controller to serve
   any intermediate certificates. For a self-signed controller, paste the
   controller's PEM certificate. The field accepts one certificate up to
   16 KiB, including the BEGIN and END CERTIFICATE lines. Hostname verification
   still applies. Leave the field empty for a certificate that AlgaPSA already trusts.
4. Enter a **New API key** from the destination controller and choose
   **Replace key**. Verify that the credential shows **Active** and the expected
   consoles are available. Run a device sync and check the next scheduled
   alert poll for the recovered controller.

Supply a fresh API key whenever you change the **Controller URL**, change or
clear **Controller certificate (optional)**, or switch **Connection mode**.
To switch between **Local controller** and **Site Manager (cloud)**, use
**Add key** with the new mode and a key issued for that mode. Verify the
replacement before removing the old entry.

If the certificate fails verification, confirm its validity dates, the
hostname in **Controller URL**, and the certificate chain. Then replace the
key with the correct certificate and a fresh API key.

## Use the final endpoint for UniFi and Hudu

Both integrations stop when the endpoint sends a redirect. Enter the final
HTTPS endpoint directly. If a reverse proxy redirects the API path itself,
configure it to serve that path directly. For a UniFi Site Manager endpoint
configured by your deployment, have your deployment administrator correct the
configured origin and replace any keys affected by the change.

For Hudu, open **Settings → Integrations → Hudu**. Set **Base URL** to the final
HTTPS instance URL, including its installation subpath if it has one. In
production, Hudu must resolve to public addresses. A private LAN, loopback, or
link-local Hudu endpoint cannot be used.

If Hudu prompts you to reconnect, supply the final **Base URL** and a new
**API key**, choose **Test connection**, then choose **Connect**. Reload the
settings and check that the expected Hudu instance is connected. When moving
to a different instance, rebuild your mappings and review your asset and contact
layout selections before resuming scheduled sync. Run a manual sync and confirm
that it fetches records from the intended instance.

## What happens until you reconnect

Connection tests using unavailable saved credentials fail. UniFi device sync
and alert polling cannot use affected keys until they are replaced. Hudu
reference data and synchronization are unavailable if the saved credentials
cannot be matched to the connection. A successful recovery restores access
for the next sync or poll.

See the [UniFi Integration Admin Guide](../integrations/unifi.md) and
[Hudu Integration Admin Guide](../integrations/hudu.md).
