# Asset checkout: user guides

Asset checkout lets your team record who holds a piece of equipment, when it is due back, and whether the holder has accepted responsibility for it. It covers assets, software license seats and spare stock (accessories and consumables), and it extends to your clients' own contacts through the client portal.

| Guide | Read it to learn how to |
| --- | --- |
| [Checkouts](./checkouts.md) | Check assets out and in, set due dates, work from the asset list, read the checkout ledger and export it, and set your defaults |
| [Acceptance](./acceptance.md) | Ask holders to accept an agreement, follow up on pending acceptances, and record acceptance given outside the app |
| [Licenses](./licenses.md) | Track software licenses and the people or assets that hold each seat |
| [Client stock pools](./stock-pools.md) | Keep spare accessories and consumables at a client's site and hand them out |
| [Portal equipment](./portal-equipment.md) | See what your client contacts see: My equipment, the Checkouts page, accepting equipment, and requesting equipment |
| [Snipe-IT import](./snipe-it-import.md) | Bring an existing Snipe-IT inventory, with checkouts, licenses and accessories, into Alga PSA |

## Before you start

**These screens are behind the `asset-checkout` feature flag.** With the flag off for your organization, the Held by row, Checkouts panel, Checkouts ledger, bulk Check out and Check in, Checkout settings and the portal pages described in these guides do not appear, and the asset screens look the way they did before. If you cannot see something described here, ask your administrator whether the flag is on for your organization.

Self-hosted administrators turn the flag on for a tenant by listing the tenant ID in the `FEATURE_FLAG_TENANTS__ASSET_CHECKOUT` environment variable on the server (comma-separated for several tenants). The change takes effect without a rebuild. See [Feature flags](../feature-flags.md) for how flags are evaluated.

**Permissions.** What you can do depends on your role:

- Checking assets out and in needs permission to update the asset.
- Approving a requested checkout, resending an acceptance link and marking a checkout accepted need the **Asset checkout: approve** permission.
- Changing the checkout defaults and the agreement text needs permission to update system settings.
- Licenses and stock have their own read and update permissions.

If a button is missing for you but visible to a colleague, compare roles first.

## Where things are

| You want to | Go to |
| --- | --- |
| Check an asset out or in | **Assets**, then open the asset, then the **Held by** row |
| Check several assets out or in | **Assets** list, select rows, use the bar at the bottom |
| See every checkout | **Assets → Checkouts** |
| Change defaults and the agreement text | **Settings → Assets → Checkout settings** |
| Manage licenses | **Assets → Licenses** |
| See a client's spare stock | The client, then the **Assets** tab, then **Spare-stock pools** |
| Create a stock location for a client | **Inventory → Stock Locations**, type **Client site** |
| Import from Snipe-IT | **Settings → Import/Export → Upload package** |
| What your client contacts see | The client portal, **My equipment** and **Checkouts** |
