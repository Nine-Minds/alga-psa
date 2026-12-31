# Checking assets out and in

A checkout records that an asset is with someone: a contact, one of your own staff, a location, another asset, or a whole client. Every checkout and check-in is kept, so each asset has a history of who held it and when. These screens appear only when the `asset-checkout` flag is on for your organization; see the [overview](./README.md).

## Check an asset out from its page

1. Open **Assets** and select the asset.
2. In the **Identity** card, find the **Held by** row. An asset nobody holds shows **Available** and a **Check out** button.
3. Select **Check out**.

![The Held by row on an asset page, with Transfer, Check in, a due date, an acceptance badge, and the Checkouts panel below](./images/asset-held-by.png)

The **Check out asset** dialog asks for:

- **Check out to**: choose **Contact**, **User**, **Location**, **Asset** or **Client**, then pick the holder. For assets your own company owns, the picker also offers an **Internal** group with your staff and your own company's contacts. If you choose **Client** for a client-owned asset, it can only go to its own client.
- **Expected check-in date**: optional. This is the due date. Leave it empty for an open-ended loan, or let the default return period from your [checkout settings](#set-your-defaults) fill it in.
- **Note**: optional. The note is saved with the checkout and shown in the Checkouts panel.
- **Email the holder**: appears for contact and user holders when **Email holders on checkout** is on in your settings. The holder gets a receipt email.
- **Requires acceptance**: appears for contact and user holders. Turn it on to ask the holder to accept your agreement. See [Acceptance](./acceptance.md).

![The Check out asset dialog with a contact chosen, a return date, a note, Email the holder ticked and Requires acceptance on](./images/check-out-dialog.png)

Select **Check out**. The **Held by** row now shows the holder, the due date, and, if you asked for acceptance, an **Acceptance pending** badge.

## Change a due date, transfer, or check in

The **Held by** row has the day-to-day controls:

- **Edit** next to the due date changes the expected check-in date. **Set due date** appears when there is none.
- **Transfer** hands the asset straight to a new holder without checking it in first.
- **Check in** returns it. The **Check in asset** dialog asks for the **Status after check-in**, an optional **Return location** (the default keeps the current location), a **Condition note**, and, when **Email holders on check-in** is on, an **Email the holder** option.

![The Check in asset dialog showing who the asset is coming back from, a status, a return location and a condition note](./images/check-in-dialog.png)

Everything you do is listed in the **Checkouts** panel further down the asset page: holder, when it was checked out and by whom, expected check-in, when it came back, and the notes you entered when checking out and in.

### Requested checkouts

A checkout can arrive as a request, for example when a client contact asks for equipment through the [portal](./portal-equipment.md#request-equipment). It then shows a **Requested** badge on the **Held by** row and in the Checkouts panel, and nothing is held yet. Someone with the **Asset checkout: approve** permission sees **Approve** and **Reject**. **Reject** opens a dialog where you can give a reason; it is optional. The checkout then shows a **Rejected** badge, with the reason if you gave one, and the asset stays available. The person who made a request cannot approve it themselves.

## Due dates and overdue

When an open checkout passes its expected check-in date, it is marked **Overdue** in red: on the asset page, in the asset list, in the checkout ledger, and on the client portal. A checkout with no due date is never overdue.

If **Email holders on checkout** is on, contact and staff holders of a checked-out asset also get email about the due date:

- a **reminder** ("Reminder: please return …") on the day that is **Reminder lead time** days before the due date, and
- an **overdue** notice ("Overdue: … was due back N day(s) ago") on the day after the due date.

The checks run every hour, and each email is sent once per due date. If you change the due date, the holder is reminded again for the new date. With **Email holders on checkout** off, neither email is sent, and turning it on later does not send the ones that were skipped. License seats and stock items are marked Overdue but get no reminder or overdue email.

## Work from the asset list

The **Assets** list shows who holds each asset.

![The asset list with Held by and Due columns, and filters for holder, due date and acceptance](./images/asset-list-holders.png)

- **Held by** shows the holder for every holder kind, plus the acceptance badge. When an asset is held by another asset, the contact who ultimately has it is shown too.
- **Due** shows the expected check-in date and an **Overdue** badge when it has passed.
- The filters **Any holder**, **Any due date** and **Any acceptance** narrow the list by holder kind, overdue state and acceptance state.

To check several assets out or in, tick their rows. A bar at the bottom of the page offers **Check out** and **Check in** next to the existing bulk actions.

![Two assets selected, with the bulk action bar showing Check out and Check in](./images/asset-list-bulk-actions.png)

- **Check out** opens the same dialog as on a single asset. All selected assets must belong to the same client. Each asset is checked out on its own, so one that cannot be checked out (for example, it is already held) is reported and stays selected while the others go through.
- **Check in** skips assets that are not checked out.
- Bulk actions never send receipt emails.

The asset form and quick-add also have a **Held by** field. Saving a different holder on an existing asset records a transfer, and clearing the field checks the asset in.

## The checkout ledger

**Assets → Checkouts** lists every checkout across assets, license seats and stock: who holds what, when it is due, and whether it was accepted.

![The Checkouts ledger with one row per checkout, an Overdue badge and an Acceptance pending badge](./images/checkout-ledger.png)

Use the filters to narrow it:

- **Item kind**: asset, license or product.
- **Holder kind** and **Client**.
- **Status**: open, overdue or closed.
- **Acceptance**: the acceptance states described in [Acceptance](./acceptance.md).
- **Checked out from** and **Checked out to**: a date range.

Columns show the item, holder, client, who checked it out and when, due date, check-in date, acceptance, source and note. If some columns are hidden, select the button with their number, such as **+3**, at the right end of the header row.

**Export CSV** downloads exactly what you have filtered, not just the page you are on, as `checkouts-` followed by today's date. The file uses readable names and dates and has no internal IDs. An export holds at most 5,000 rows, newest first; when the filters match more, you are told how many were left out, so narrow the filters and export again.

## Set your defaults

Administrators set checkout defaults under **Settings → Assets → Checkout settings**. You need permission to update system settings; without it the section is read-only.

![Checkout settings showing the default period, reminder lead time, email switches and the acceptance agreement text](./images/settings-checkout-defaults.png)

| Setting | What it does |
| --- | --- |
| **Default checkout period (days)** | Fills in the expected check-in date for new checkouts. Leave it empty for open-ended checkouts. |
| **Reminder lead time (days before due)** | How many days before the due date the holder is reminded. Leave it empty to turn reminders off; overdue emails are still sent. |
| **Default "Requires acceptance"** | New checkouts start with **Requires acceptance** switched on. |
| **Email holders on checkout** | Sends contact and staff holders a receipt when something is checked out, and the check-in reminder and overdue emails for assets. |
| **Email holders on check-in** | Sends a receipt when something is checked back in. |
| **Notify effective holder** | For assets held by another asset or a location, also emails the contact who ends up with it. |
| **Acceptance agreement text** | The wording holders accept. It is versioned: each save shows a new version number and date. See [Acceptance](./acceptance.md#the-agreement). |

Select **Save** to apply the changes.
