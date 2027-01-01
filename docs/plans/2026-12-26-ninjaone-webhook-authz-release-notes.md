# NinjaOne webhooks are now authenticated

**Severity: critical security fix.**

AlgaPSA now rejects a NinjaOne webhook unless it proves it knows the webhook secret for
your integration. Before this release the check did not run.

**Who is affected.** Any NinjaOne connection whose webhook setup never completed: the
connection was made before webhook secrets existed, or webhook registration failed. A
webhook you configured by hand in NinjaOne is also rejected.

**What you will see.** A banner saying the NinjaOne webhook setup is incomplete, and the same
warning under **Settings → Integrations → RMM → NinjaOne**. A **Reconnect** button is there for
every connected NinjaOne integration, with or without a warning; it is highlighted when
something needs repair.
Until webhook setup succeeds, real-time device and alert updates are not applied. Alert polling, if
you have left it on, still brings in alerts, only later. Device changes wait for the next
manual or scheduled device sync.

**What to do.** Ask a **NinjaOne system administrator** to do the reconnect: NinjaOne only
lets system administrators configure webhooks. They click **Reconnect** and sign in to
NinjaOne. Do not disconnect first: your saved client ID, client secret and organization
mappings are kept. Updates missed in the meantime are not replayed: run **Sync devices** after
reconnecting to bring device information up to date.

If webhook setup fails, AlgaPSA stays connected to NinjaOne and says that webhook setup
failed. If it says a system administrator must reconnect, the account that signed in was not
one. For any other failure, try once more, then contact support.

Webhooks must be sent to the URL AlgaPSA registers, which identifies your account. Requests
to the address without it are rejected.

## Before production rollout

Merging this change does not clear it for production. First, someone must check it with one
real NinjaOne account: that NinjaOne accepts the `Authorization` webhook header and sends it
with deliveries, that hosted ingress passes it through, and how NinjaOne reacts to repeated
`401` responses.
