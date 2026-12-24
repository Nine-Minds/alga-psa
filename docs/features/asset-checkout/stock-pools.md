# Client stock pools

A client stock pool is the spare equipment you keep at a client's site: keyboards, cables, spare drives and other items you can hand out to their people without a trip to your own stockroom. Each client's pool is visible on that client's page, and every item you hand out is recorded as a checkout. These screens appear only when the `asset-checkout` flag is on; see the [overview](./README.md).

## What a pool holds

A pool holds products that track inventory and have an **Asset role** of:

- **Accessory**: something a person keeps, such as a keyboard or a headset.
- **Consumable**: something used up, such as a patch cable or a toner cartridge.
- **Component**: a part that goes into an asset, such as a memory module.

Serialized products (tracked one unit at a time) are not handled here.

## Set up a pool

1. **Add a stock location for the client.** Go to **Inventory → Stock Locations**, select **Add Location**, give it a name such as *Emerald City spare closet*, set **Type** to **Client site**, and pick the **Client**. Client-site locations cannot be your default location.
2. **Make the product trackable.** When you add a product (Quick Create → **Product**, or **Billing → Products**), open **Inventory**, tick **Track inventory**, and set **Asset role** to Accessory, Consumable or Component. Leave **Serialized** off.
3. **Receive stock into the location.** Go to **Inventory → Stock**, select **Receive stock**, choose the product, the client's location, the quantity and the unit cost.

## Use a pool

Open the client, go to the **Assets** tab, and scroll to **Spare-stock pools**.

![The Spare-stock pools section on a client's Assets tab, listing an accessory with units on hand and checked out, and a consumable](./images/client-stock-pools.png)

Items are grouped as **Accessories**, **Consumables** and **Components**. For each product you see its location, how many are **On hand** and how many are **Checked out**. When a client has no spare stock yet, the section says so and explains how to add some.

| Role | Action | What happens |
| --- | --- | --- |
| Accessory | **Check out** | Records a checkout to a contact, user, location or the client, with an optional due date and note. The unit is out until you check it back in. |
| Consumable | **Issue** | Hands out a quantity to the same kinds of holder. |
| Component | **Install** | Installs a quantity into one of the client's assets. |

Each action takes a **Quantity** between 1 and the number available, and stops with a message if there is not enough stock at that location.

![The Check out accessory dialog for a keyboard, showing the product, location, units available, holder, due date, note and quantity](./images/stock-pool-checkout-dialog.png)

Everything you hand out appears in [Assets → Checkouts](./checkouts.md#the-checkout-ledger) as a product checkout, and for client contacts in [My equipment](./portal-equipment.md).

## Pending requests

When a client contact [requests an accessory or consumable through the portal](./portal-equipment.md#request-equipment), and your team applies the request's answer mapping (see [Set up an equipment request form](./portal-equipment.md#set-up-an-equipment-request-form)), the request shows in a **Pending requests** list with the product, quantity, who asked and when. Someone with the **Asset checkout: approve** permission selects **Approve** to hand the item out, or **Reject** to leave the stock untouched. Nothing leaves the pool until a request is approved.

To let a client ask for a product, turn on **Requestable** in the product's inventory settings. To let them ask for an asset, turn on **Requestable** in the asset form. Both toggles appear only with the `asset-checkout` flag on.
