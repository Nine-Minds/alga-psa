# Equipment in the client portal

Your client contacts can see what is checked out to them, accept or decline it, and ask for more, without calling you. Client administrators can also see every checkout for their company. These pages appear in the client portal only when the `asset-checkout` flag is on for your organization; see the [overview](./README.md).

## My equipment

**My equipment** is in the portal menu next to **My devices**. It lists everything the signed-in contact holds, whether it was checked out directly to them or reaches them through another item, such as a dock that belongs with their laptop. Loaners that you, the provider, checked out to them are included.

![My equipment with a pending acceptance at the top, then tables of assets, license seats and accessories](./images/portal-my-equipment.png)

- **Waiting for your response** appears at the top when something needs the contact's acceptance. Each item has **Accept** and **Decline** buttons and its due date.
- **Assets**, **License seats** and **Accessories** each list the item, who holds it, the **Due back** date and the **Acceptance** state. An item held through something else shows *Through* and the name of that item. **Overdue** is shown in red once the due date has passed.
- With nothing checked out, the page says **No equipment yet**.

What a contact sees depends on how you set their portal access:

- **Contact scope**: the contact's own equipment and that of the people who report to them.
- **Client scope**: every contact at the company, plus items held by the company's locations and by the company itself. Client administrators always have client scope.

Staff names are not shown to portal users: equipment held by your technicians appears as **Provider staff**.

## Accept or decline equipment

When you check something out with **Requires acceptance** on (see [Acceptance](./acceptance.md)), a contact with a portal account can answer from **My equipment** as well as from the emailed link.

1. Select **Accept** next to the item under **Waiting for your response**.
2. Read the agreement. Your provider's wording and version are shown exactly as recorded.
3. Type your full name and select **Accept equipment**.

![The Accept dialog showing the agreement and a name field](./images/portal-accept-dialog.png)

To decline, select **Decline**, optionally explain why, and select **Decline equipment**. Your provider is told. If the agreement changed while the dialog was open, you are asked to reload the page and read it again.

Once answered, the item shows **Accepted** (or **Declined**) in the Acceptance column. Accepting in the portal files the same stamped PDF receipt on the asset and on the holder as the emailed link and **Mark accepted** do. It is created in the background, so it can take a moment to appear (see [Declined and accepted](./acceptance.md#declined-and-accepted)).

![My equipment after accepting, with the Accepted badge and no waiting section](./images/portal-my-equipment-accepted.png)

## The Checkouts page

Client administrators, and other contacts whose access is set to client scope, also get **Checkouts** in the portal menu. It is a read-only list of checkouts for their company, with no way to change anything.

![The portal Checkouts page listing products, license seats and assets with who holds each and its status](./images/portal-checkouts-ledger.png)

It lists open, overdue and closed checkouts of assets, license seats and stock items, including equipment you lent to the company's people. Filter by status and type, and select the button with the number of hidden columns, such as **+3**, at the right end of the header row to see every column. It shows item names and holders only; your staff appear as **Provider staff**, and other clients' checkouts never appear. Contacts on contact scope do not see the **Checkouts** menu item.

## Request equipment

Contacts can ask for equipment through a service request. A request does not hand anything out. It goes to your team, and the item is only held once someone approves it.

![The Request equipment form with the equipment list open, showing a patch cable and a keyboard and how many of each are available](./images/portal-request-equipment.png)

1. In the portal, open **Service Requests** and choose the equipment request form.
2. Select the item from the equipment list. Each entry shows what is available, for example *Logitech MX Keys wireless keyboard - 4 available*.
3. Select **Submit Request**.

The portal confirms the request and gives the ticket number, and the request appears under **Your requests**.

![The Request submitted banner with the ticket number, and the request listed under Your requests](./images/portal-request-submitted.png)

A contact is offered only items that belong to their own company and are marked **Requestable**:

- **Assets** that are not held and have no open or pending checkout.
- **Accessories and consumables** that have units left in the company's [stock pool](./stock-pools.md).

If nothing qualifies, the list says *Nothing is available to request.*

### Set up an equipment request form

Administrators build the form in **Service Requests**.

1. Select **New service request**, name the request, and select **Open form builder**.
2. Add an **Equipment** question from the palette. It offers the signed-in requester's own company's requestable items. Set the question text and, if you like, make it required.

   ![The form builder with an Equipment question titled Which equipment do you need?](./images/service-request-equipment-builder.png)

3. On the request's page, set the ticket routing (board, status and priority), then **Publish**.
4. To let requests become checkouts, add an **Answer Mapping** rule: select **Add rule**, choose the Equipment question, set both **Destination** and **Field** to **Check out to requester**, select **Save rule**, then **Publish mapping**.
5. Mark the items you are willing to lend as **Requestable**: in the asset form for assets, and in the product's inventory settings for accessories and consumables.

With the mapping published, a submission does not create the checkout by itself. Someone on your team opens the request in **Service Requests**, selects **View Detail** on the submission, and selects **Apply mapping** (**Dry run** shows what it would do first). That creates a requested checkout for the contact. It appears as **Requested** on the asset and under **Pending requests** in the client's stock pool, and approvers use **Approve** and **Reject** as described in [Checkouts](./checkouts.md#requested-checkouts) and [Client stock pools](./stock-pools.md#pending-requests). Rejecting leaves the item available. Without the mapping, a submission still creates a ticket, and your team can check the item out by hand.
