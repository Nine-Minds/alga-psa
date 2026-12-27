# Tracking licenses and seats

**Assets → Licenses** is where you record the software licenses you manage and who is using each seat. A license has a number of seats, and each seat can be checked out to a contact, one of your staff, or an asset, then checked back in. Seats that are checked out also appear in the [checkout ledger](./checkouts.md#the-checkout-ledger) and, for client contacts, on the [portal](./portal-equipment.md). These screens appear only when the `asset-checkout` flag is on; see the [overview](./README.md).

## The license list

![The Licenses list showing each license with its client, seats in use against seats owned, and an Expiring soon badge](./images/licenses-list.png)

Each row shows the license name and manufacturer, the client it belongs to, a seat meter (for example `2 / 10`), and the expiry date. A license close to its end date is marked **Expiring soon**, and one past it **Expired**. Licenses you own yourself and do not belong to a client are labelled **MSP-internal**.

Use **Search licenses** and the **Client** filter to narrow the list. The pencil and trash icons edit and delete a license. A license with seats checked out cannot be deleted until they are checked in.

## Create a license

Select **Create License**.

![The Create license dialog with name, client, seats, manufacturer, vendor, who it is licensed to, cost and dates](./images/license-form.png)

| Field | Notes |
| --- | --- |
| **License name** | Required. |
| **Client** | The client the license belongs to. Leave it as **MSP-internal (no client)** for your own software. |
| **Seats** | Required. A whole number of at least 1. |
| **Manufacturer**, **Vendor** | Optional. |
| **Licensed to (name)**, **Licensed to (email)** | The person or organization named on the license. |
| **Purchase date**, **Order number**, **Purchase cost**, **Currency** | Optional purchasing details. |
| **Expiration date** | Optional. Drives the **Expiring soon** and **Expired** badges. |
| **Seats can be reassigned (checked in)** | On by default. See [Seats that cannot be reassigned](#seats-that-cannot-be-reassigned). |
| **Product key** | Optional. Stored securely and hidden on screen; see below. |
| **Notes** | Optional. |

Select **Create license**.

## Check seats out and in

Select a license to open it. The summary shows the seat meter, expiry, whether seats are reassignable, cost, manufacturer, vendor and who it is licensed to. Under **Seat holders** you see everyone holding a seat, when it was checked out and by whom, the expected check-in date and any note.

![A license with its summary and a Seat holders table showing a user and a contact, each with a Check in button](./images/license-detail.png)

To give someone a seat:

1. Select **Check out seat**. The button is unavailable, with a hint, when every seat is already out.
2. Choose **Contact**, **User** or **Asset** and pick the holder.
3. Optionally set an **Expected check-in date** and a **Note**.
4. Select **Check out seat**.

![The Check out seat dialog](./images/license-seat-checkout.png)

To take a seat back, select **Check in** on the holder's row, add an optional return note, and confirm. The seat is free again and the history stays in the ledger.

A seat held by an asset also appears in a **License seats** card on that asset's page.

## Seats that cannot be reassigned

When **Seats can be reassigned (checked in)** is off, a seat is used up the moment it is checked out and cannot be checked back in. The seat table says so. Use this for one-time or per-user licenses that cannot move to another person.

## Product keys

A stored product key is hidden on the license page; only its last four characters show. Users with permission to update licenses can select **Reveal** to see it and **Hide** to hide it again. To change a key, select **Edit** and enter the new one in **Replace product key (leave blank to keep)**. To clear it, tick **Remove the stored product key** in the same dialog, which disables the replacement field. Select **Save changes**. Once removed, the license page shows **No product key stored**.

## Permissions

Viewing licenses needs license read permission. **Create License**, editing, deleting and checking seats in and out need the matching create, update and delete permissions; buttons you cannot use are hidden.
