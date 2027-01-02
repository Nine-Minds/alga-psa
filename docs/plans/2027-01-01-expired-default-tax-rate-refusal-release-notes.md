# Release note: invoices are refused when the default tax rate they need cannot be used

An invoice could save with no tax, without any warning, when the default tax rate it depended on had expired or
was inactive. Alga PSA now refuses it and names the rate. Extend that rate or choose another default, then try
again. Where the same region has another active rate, that rate is used instead.

- Tenants with an affected setup will see invoices and quote conversions refused until the rate is fixed.
- Some clients charged no tax until now will be charged tax. A client with tax settings but no default rate of
  its own is now taxed at the valid tenant default.
- Recurring billing now works for clients with no tax setup, and for exempt clients with no default rate.
- Clients taxed outside Alga, by the accounting system or a tax provider, are not refused because of an Alga
  rate.
- Invoices created through the API or by an extension for a client taxed by the accounting system now save with
  no Alga tax, even when a line has a region. They wait for imported tax before they can be finalized.
- A refused recurring run or quote conversion through the API returns `422` with the reason.
- A quote saved before this release keeps the tax it stored. An accepted quote that stored $0 tax still converts
  at $0 after the rate is fixed, until it is revised. See below.

## Correct a quote that stored $0 tax

Fix the default tax rate first. Then find the quote in **Billing > Quotes**. Both the **Total** column in that
list and the open quote show the stored amount (with $0 tax) until the quote is revised or edited and saved.

**The quote is accepted and not yet converted**

It is read-only, so create a new version. The client has to accept the new total.

1. Open the quote and choose **Revise**. In a narrow window it is in the **…** menu. Version 2 opens as a draft
   with the tax recalculated and stored, and the accepted version is superseded.
2. Choose **Send to client**, then **Send quote**. If your quotes need approval, submit and approve it first.
3. When the client agrees to the new total, they accept it in the client portal, or you choose **… > Mark as
   accepted**.
4. Choose **Convert to… > Create draft invoice**. Check that the draft invoice includes the tax.

**The quote is still a draft**

Unchanged drafts keep their stored total and disable **Save quote**, so edit a field first to trigger a
recalculation.

1. Open the quote and make an edit (for example, add or update **Description / scope**). Wait for **Quote total**
   to update with the recalculated tax and notice showing the previous saved total.
2. Choose **Save quote** (in a narrow window, **… > Save quote**). Saving stores the recalculated tax.
3. Send, accept and convert it as usual.

**The quote is sent and not yet accepted**

Choosing **… > Mark as accepted** recalculates and stores the tax, so the quote converts with tax. Because the
client was sent the old total, choose **Revise** instead if you want to send the updated total first, then follow
steps 2–4 for an accepted quote.
