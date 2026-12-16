# Asking holders to accept equipment

When you lend equipment, you can ask the holder to accept responsibility for it. The holder reviews the items and your agreement, types their name, and accepts or declines. You see the outcome on the asset, in the asset list and in the checkout ledger. Acceptance is available for contact and user holders. These screens appear only when the `asset-checkout` flag is on; see the [overview](./README.md).

## The agreement

The wording holders accept is set once for your organization under **Settings → Assets → Checkout settings → Acceptance agreement text**. Write it in plain language: what the holder is confirming, how they should look after the equipment, and what happens when it is returned.

The agreement is versioned. Each time you save a change, the version number goes up and the date updates. Every acceptance records the exact version and wording the holder saw, so changing the text later does not rewrite what earlier holders accepted.

You must save agreement text before you can require acceptance. Without it, checking out with **Requires acceptance** on stops with the message *Set the checkout agreement text in Asset settings before requiring acceptance*.

To have acceptance switched on by default for new checkouts, turn on **Default "Requires acceptance"** in the same section.

## Ask for acceptance

1. Check out an asset to a contact or a user. See [Checkouts](./checkouts.md#check-an-asset-out-from-its-page).
2. Turn on **Requires acceptance** in the **Check out asset** dialog.
3. Select **Check out**.

The checkout is open straight away, with an **Acceptance pending** badge on the **Held by** row, in the asset list and in the checkout ledger. The holder is emailed a link to a page where they can respond. This email is sent whenever acceptance is pending, whether or not receipt emails are on, as long as your notification settings allow it.

The acceptance states you will see are:

| State | Meaning |
| --- | --- |
| **Acceptance pending** | Waiting for the holder to answer |
| **Accepted** | The holder accepted, or you recorded acceptance for them |
| **Declined** | The holder declined; the checkout stays open |
| **Not required** | The checkout did not ask for acceptance |

You can filter the asset list and the ledger by these states.

## What the holder sees

The emailed link opens a page that needs no sign-in.

![The Equipment acceptance page showing who the items are issued to, the item name and tag, the agreement text, a name field, and Accept and Decline buttons](./images/accept-page.png)

The page shows who the equipment is issued to, each item's name and tag, and the agreement with its version. To accept, the holder types their full name and selects **Accept**. To decline, they select **Decline** and must give a reason. The page shows no other details about your organization or the asset.

Each link works for one answer and stops working after about 30 days. A holder who opens a link that no longer works sees a short explanation:

- **This link has expired.** Ask the sender for a new one.
- **This link was replaced.** A newer link was sent; use the latest email.
- **This link has already been used** or **This has already been answered.** A response is on record and cannot be changed from the link.
- **Too many attempts.** Wait a few minutes and try again.

If you change the agreement while a holder has the page open, the page asks them to reload it so they accept the current wording.

Holders who also use the client portal can respond there instead; see [Portal equipment](./portal-equipment.md#accept-or-decline-equipment).

## Follow up on pending acceptances

While acceptance is pending or declined, the **Held by** row shows two actions for users with the **Asset checkout: approve** permission:

- **Resend** emails the holder a fresh link and cancels the previous one. The toast tells you whether the new link was emailed or only created.
- **Mark accepted** records acceptance that happened outside the app, for example in person or by phone.

![The Mark checkout accepted dialog with a required note](./images/mark-accepted-dialog.png)

**Mark accepted** requires a note describing how the holder accepted. Your name and the note are saved with the decision, so the record shows it was entered by staff rather than by the holder.

To find outstanding acceptances across everything, open **Assets → Checkouts** and set **Acceptance** to pending, or use **Any acceptance** in the asset list.

## Declined and accepted

- **Declined.** The checkout is not closed. The person who did the checkout gets an in-app notification, and the holder's reason is kept on the record. Fix the problem with the holder, then use **Resend** to ask again, or **Check in** the asset.
- **Accepted.** The badge turns to **Accepted**. When the holder accepts from the emailed link, or you use **Mark accepted**, a stamped PDF receipt named after the item (for example *Acceptance receipt - Tin Man Laptop.pdf*) is filed as a document on the asset and on the holder. It lists the items, the agreement with its version and SHA-256 fingerprint, the holder, who signed, when, and how (for example *Marked by MSP*). The receipt is created in the background after the response, so it can take a little while to appear, and a receipt problem never undoes the acceptance. Accepting in the client portal records the acceptance but does not file a receipt.
