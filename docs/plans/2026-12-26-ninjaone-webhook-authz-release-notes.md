# NinjaOne webhooks are now authenticated

AlgaPSA now rejects a NinjaOne webhook unless it proves it knows the webhook secret for
your integration. Before this release the check did not run.

**Who is affected.** Any NinjaOne connection whose webhook setup never completed: the
connection was made before webhook secrets existed, or webhook registration failed. A
webhook you configured by hand in NinjaOne is also rejected.

**What you will see.** A banner saying the NinjaOne webhook setup is incomplete, and the same
warning with a **Reconnect** button under **Settings → Integrations → RMM → NinjaOne**.
Until you reconnect, real-time device and alert updates are not applied. Alert polling, if
you have left it on, still brings in alerts, only later. Device changes wait for the next
manual or scheduled device sync.

**What to do.** Click **Reconnect** and sign in to NinjaOne. Do not disconnect first: your
saved client ID, client secret and organization mappings are kept. Reconnecting registers
the webhook again. If the warning is still there afterwards, registration failed again;
contact support.

Webhooks must be sent to the URL AlgaPSA registers, which identifies your account. Requests
to the address without it are rejected.
