import { describe, expect, it } from 'vitest';
import { QboSimulator, QboSimError } from './qboSimulator';

describe('QboSimulator — QBO semantics the sync engine depends on', () => {
  it('computes document totals from lines, ignoring the caller-supplied TotalAmt', async () => {
    const sim = new QboSimulator();
    const invoice = await sim.client.create('Invoice', {
      CustomerRef: { value: 'c-1' },
      TotalAmt: 999.99, // lies — QBO recomputes
      Line: [
        { DetailType: 'SalesItemLineDetail', Amount: 100.0 },
        { DetailType: 'SalesItemLineDetail', Amount: 50.5 }
      ]
    });

    expect(invoice.TotalAmt).toBe(150.5);
    expect(invoice.Balance).toBe(150.5);
    expect(invoice.SyncToken).toBe('0');
  });

  it('rejects a sales line whose Qty × UnitPrice does not round to its Amount (6070)', async () => {
    const sim = new QboSimulator();
    const line = (qty: number) => ({
      DetailType: 'SalesItemLineDetail',
      Amount: 10.42,
      SalesItemLineDetail: { ItemRef: { value: 'i-1' }, Qty: qty, UnitPrice: 125 }
    });

    // 5 min at $125/h stored as 0.08 h: 0.08 × 125 = 10.00, not 10.42
    await expect(
      sim.client.create('Invoice', { CustomerRef: { value: 'c-1' }, Line: [line(0.08)] })
    ).rejects.toMatchObject({ code: '6070' } satisfies Partial<QboSimError>);

    const invoice = await sim.client.create('Invoice', { CustomerRef: { value: 'c-1' }, Line: [line(0.083333)] });
    expect(invoice.TotalAmt).toBe(10.42);
  });

  it('subtracts DiscountLineDetail magnitudes from the total on create and sparse update', async () => {
    const sim = new QboSimulator();
    const discount = (amount: number) => ({
      DetailType: 'DiscountLineDetail',
      Amount: amount,
      DiscountLineDetail: { PercentBased: false, DiscountAmount: amount, DiscountAccountRef: { value: 'DISCOUNT' } }
    });
    const invoice = await sim.client.create('Invoice', {
      CustomerRef: { value: 'c-1' },
      Line: [
        { DetailType: 'SalesItemLineDetail', Amount: 3000.0 },
        { DetailType: 'SalesItemLineDetail', Amount: 1050.0 },
        discount(500.0),
        discount(200.0),
        discount(100.0),
        discount(12.0)
      ]
    });

    expect(invoice.TotalAmt).toBe(3238);
    expect(invoice.Balance).toBe(3238);

    const updated = await sim.client.update('Invoice', {
      Id: invoice.Id,
      SyncToken: invoice.SyncToken,
      sparse: true,
      Line: [{ DetailType: 'SalesItemLineDetail', Amount: 100.0 }, discount(25.0)]
    });

    expect(updated.TotalAmt).toBe(75);
    expect(updated.Balance).toBe(75);
  });

  it('taxAdjustmentCents models AST changing the total at create time', async () => {
    const sim = new QboSimulator({ taxAdjustmentCents: 825 });
    const invoice = await sim.client.create('Invoice', {
      CustomerRef: { value: 'c-1' },
      Line: [{ DetailType: 'SalesItemLineDetail', Amount: 100.0 }]
    });

    // What Alga transformed is not what QBO stored — the drift-baseline trap.
    expect(invoice.TotalAmt).toBe(108.25);
  });

  it('rejects updates carrying a stale SyncToken (5010) and increments on success', async () => {
    const sim = new QboSimulator();
    const invoice = await sim.client.create('Invoice', {
      CustomerRef: { value: 'c-1' },
      Line: [{ DetailType: 'SalesItemLineDetail', Amount: 10 }]
    });

    const updated = await sim.client.update('Invoice', { Id: invoice.Id, SyncToken: '0', DocNumber: 'INV-2' });
    expect(updated.SyncToken).toBe('1');

    await expect(
      sim.client.update('Invoice', { Id: invoice.Id, SyncToken: '0', DocNumber: 'INV-3' })
    ).rejects.toMatchObject({ code: '5010' });
  });

  it('enforces DisplayName uniqueness across ACTIVE AND INACTIVE customers (6240)', async () => {
    const sim = new QboSimulator();
    sim.seedCustomer({ name: 'Smith & Sons, Inc.', active: false });

    await expect(
      sim.client.create('Customer', { DisplayName: 'Smith & Sons, Inc.' })
    ).rejects.toMatchObject({ code: '6240' });
  });

  it('name queries return ACTIVE customers only — the auto-provision blind spot', async () => {
    const sim = new QboSimulator();
    sim.seedCustomer({ name: 'Dormant LLC', active: false });

    const byQuery = await sim.client.query("SELECT Id FROM Customer WHERE DisplayName = 'Dormant LLC'");
    const byHelper = await sim.client.findCustomerByDisplayName('Dormant LLC');

    expect(byQuery).toHaveLength(0);
    expect(byHelper).toBeNull();
    // ...so createOrUpdateCustomer walks straight into the duplicate-name wall.
    await expect(sim.client.createOrUpdateCustomer({ name: 'Dormant LLC' })).rejects.toBeInstanceOf(QboSimError);
  });

  it('payments reduce linked document balances and reject over-application', async () => {
    const sim = new QboSimulator();
    const customer = sim.seedCustomer({ name: 'Acme' });
    const invoice = sim.seedInvoice({ customerId: customer.Id, amountCents: 20000 });

    sim.receivePaymentInQbo({ invoiceId: invoice.Id, amountCents: 15000 });
    expect((await sim.client.read('Invoice', invoice.Id))!.Balance).toBe(50);

    expect(() => sim.receivePaymentInQbo({ invoiceId: invoice.Id, amountCents: 10000 })).toThrow(/exceeds open balance/);
  });

  it('CDC returns only changes after the cursor, with latest state and deleted flags', async () => {
    const sim = new QboSimulator();
    const customer = sim.seedCustomer({ name: 'Acme' });
    const cm = sim.seedCreditMemo({ customerId: customer.Id, amountCents: 5000 });

    const cursor = sim.now();
    const invoice = sim.seedInvoice({ customerId: customer.Id, amountCents: 10000 });
    await sim.client.deleteCreditMemo(cm.Id, cm.SyncToken);

    const changeSet = await sim.client.fetchChanges(cursor);
    const types = changeSet.changes.map((c) => `${c.entityType}:${c.deleted}`);

    expect(types).toContain('Invoice:false');
    expect(types).toContain('CreditMemo:true');
    // The customer predates the cursor and did not change.
    expect(changeSet.changes.find((c) => c.entityType === 'Customer')).toBeUndefined();
    expect(changeSet.changes.find((c) => c.externalId === invoice.Id)!.payload.TotalAmt).toBe(100);
  });

  it('voidInvoice zeroes amounts and stamps a Voided note (the drift-detector heuristic shape)', async () => {
    const sim = new QboSimulator();
    const customer = sim.seedCustomer({ name: 'Acme' });
    const invoice = sim.seedInvoice({ customerId: customer.Id, amountCents: 10000 });

    await sim.client.voidInvoice(invoice.Id, invoice.SyncToken);
    const voided = (await sim.client.read('Invoice', invoice.Id))!;

    expect(voided.TotalAmt).toBe(0);
    expect(voided.Balance).toBe(0);
    expect(String(voided.PrivateNote)).toMatch(/voided/i);
  });

  it('autoApplyCredits consumes open customer credit the moment an invoice is created', async () => {
    const sim = new QboSimulator({ autoApplyCredits: true });
    const customer = sim.seedCustomer({ name: 'Acme' });
    const cm = sim.seedCreditMemo({ customerId: customer.Id, amountCents: 10000 });

    const invoice = sim.seedInvoice({ customerId: customer.Id, amountCents: 15000 });

    expect((sim.entities('Payment'))).toHaveLength(1);
    expect((sim.entities('Payment'))[0].TotalAmt).toBe(0);
    expect((sim.entities('CreditMemo'))[0].Balance).toBe(0);
    expect((sim.entities('Invoice'))[0].Balance).toBe(50);
    expect(cm.Id).toBeDefined();
    expect(invoice.Id).toBeDefined();
  });

  it('getPreferences reports the AutoApplyCredit preference', async () => {
    const on = new QboSimulator({ autoApplyCredits: true });
    const off = new QboSimulator();

    expect((await on.client.getPreferences()).SalesFormsPrefs.AutoApplyCredit).toBe(true);
    expect((await off.client.getPreferences()).SalesFormsPrefs.AutoApplyCredit).toBe(false);
  });
  // ── Automated Sales Tax ─────────────────────────────────────────────────

  /** A US AST company: one jurisdiction built from three rate components. */
  function astSimulator() {
    const sim = new QboSimulator({ automatedSalesTax: { defaultTaxCodeId: 'tc-ca-sc' } });
    const state = sim.seedTaxRate({ id: 'r-state', name: 'California State', ratePercent: 6.25 });
    const county = sim.seedTaxRate({ id: 'r-county', name: 'Santa Clara County', ratePercent: 1 });
    const district = sim.seedTaxRate({ id: 'r-district', name: 'Santa Clara District', ratePercent: 1.75 });
    sim.seedTaxCode({
      id: 'tc-ca-sc',
      name: 'CA-Santa Clara-Santa Clara',
      taxRateIds: [state.Id, county.Id, district.Id]
    });
    sim.seedTaxCode({ id: 'TAX', name: 'TAX', pseudo: true });
    sim.seedTaxCode({ id: 'NON', name: 'NON', pseudo: true });
    return sim;
  }

  function invoiceWith(taxCodeValue: string | undefined, amount: number) {
    return {
      CustomerRef: { value: 'customer-1' },
      Line: [
        {
          Amount: amount,
          DetailType: 'SalesItemLineDetail',
          SalesItemLineDetail: {
            ItemRef: { value: 'item-1' },
            ...(taxCodeValue ? { TaxCodeRef: { value: taxCodeValue } } : {})
          }
        }
      ]
    };
  }

  it('the TAX pseudo code makes AST tax the line at the resolved jurisdiction rate', async () => {
    const sim = astSimulator();

    const invoice: any = await sim.client.create('Invoice', invoiceWith('TAX', 200));

    // 200 * (6.25 + 1 + 1.75)% = 18.00
    expect(invoice.TxnTaxDetail.TotalTax).toBe(18);
    expect(invoice.TotalAmt).toBe(218);
    expect(invoice.TxnTaxDetail.TaxLine.map((line: any) => line.Amount)).toEqual([12.5, 2, 3.5]);
  });

  it('a mapped tax code is taxed at that code, not the AST default', async () => {
    const sim = astSimulator();
    sim.seedTaxRate({ id: 'r-flat', name: 'Flat', ratePercent: 10 });
    sim.seedTaxCode({ id: 'tc-flat', name: 'Flat 10', taxRateIds: ['r-flat'] });

    const invoice: any = await sim.client.create('Invoice', invoiceWith('tc-flat', 200));

    expect(invoice.TxnTaxDetail.TotalTax).toBe(20);
  });

  it('the NON pseudo code exempts the line', async () => {
    const sim = astSimulator();

    const invoice: any = await sim.client.create('Invoice', invoiceWith('NON', 200));

    expect(invoice.TxnTaxDetail.TotalTax).toBe(0);
    expect(invoice.TotalAmt).toBe(200);
  });

  it('an omitted tax code is taxed, not exempted — the 2018 AST behavior change', async () => {
    const sim = astSimulator();

    const invoice: any = await sim.client.create('Invoice', invoiceWith(undefined, 200));

    // This is why the exporter must send NON explicitly for non-taxable lines.
    expect(invoice.TxnTaxDetail.TotalTax).toBe(18);
  });

  it('AST overwrites the transaction-level tax code with its own', async () => {
    const sim = astSimulator();

    const invoice: any = await sim.client.create('Invoice', {
      ...invoiceWith('TAX', 100),
      TxnTaxDetail: { TxnTaxCodeRef: { value: 'whatever-the-app-sent' } }
    });

    expect(invoice.TxnTaxDetail.TxnTaxCodeRef).toEqual({ value: 'tc-ca-sc' });
  });

  it('without the AST option, invoices carry no TxnTaxDetail at all', async () => {
    const sim = new QboSimulator();

    const invoice: any = await sim.client.create('Invoice', invoiceWith('TAX', 200));

    expect(invoice.TxnTaxDetail).toBeUndefined();
    expect(invoice.TotalAmt).toBe(200);
  });

  it('serves the tax-code catalog queries the mapping UI issues', async () => {
    const sim = astSimulator();

    const taxCodes = await sim.client.query<any>('SELECT * FROM TaxCode STARTPOSITION 1 MAXRESULTS 1000');
    const taxRates = await sim.client.query<any>('SELECT Id, RateValue FROM TaxRate STARTPOSITION 1 MAXRESULTS 1000');

    expect(taxCodes.map((code) => code.Id)).toEqual(['tc-ca-sc', 'TAX', 'NON']);
    expect(taxCodes[0].SalesTaxRateList.TaxRateDetail).toHaveLength(3);
    // Intuit returns the pseudo codes with no Active field — a server-side
    // Active filter would drop exactly these two.
    expect(taxCodes[1]).not.toHaveProperty('Active');
    expect(taxRates).toEqual([
      { Id: 'r-state', RateValue: 6.25 },
      { Id: 'r-county', RateValue: 1 },
      { Id: 'r-district', RateValue: 1.75 }
    ]);
  });

  it('pages the tax-code catalog like QBO does', async () => {
    const sim = new QboSimulator();
    for (let index = 0; index < 5; index += 1) {
      sim.seedTaxCode({ id: `tc-${index}`, name: `Region ${index}` });
    }

    const firstPage = await sim.client.query<any>('SELECT * FROM TaxCode STARTPOSITION 1 MAXRESULTS 2');
    const secondPage = await sim.client.query<any>('SELECT * FROM TaxCode STARTPOSITION 3 MAXRESULTS 2');

    expect(firstPage.map((code) => code.Id)).toEqual(['tc-0', 'tc-1']);
    expect(secondPage.map((code) => code.Id)).toEqual(['tc-2', 'tc-3']);
  });

  it('pages the Item name catalog the Live QuickBooks mapping picker queries', async () => {
    const sim = new QboSimulator();
    const seeded = Array.from({ length: 5 }, (_unused, index) =>
      sim.seedItem({ name: `Service ${index}`, type: 'Service' })
    );

    const firstPage = await sim.client.query<any>('SELECT Id, Name FROM Item STARTPOSITION 1 MAXRESULTS 2');
    const secondPage = await sim.client.query<any>('SELECT Id, Name FROM Item STARTPOSITION 3 MAXRESULTS 2');

    expect(firstPage).toEqual([
      { Id: seeded[0].Id, Name: 'Service 0' },
      { Id: seeded[1].Id, Name: 'Service 1' }
    ]);
    expect(secondPage).toEqual([
      { Id: seeded[2].Id, Name: 'Service 2' },
      { Id: seeded[3].Id, Name: 'Service 3' }
    ]);
  });

  it('still serves the bare Item name catalog query with no pagination suffix', async () => {
    const sim = new QboSimulator();
    sim.seedItem({ name: 'Managed Services', type: 'Service' });
    sim.seedItem({ name: 'Retired Add-on', type: 'Service', active: false });

    const rows = await sim.client.query<any>('SELECT Id, Name FROM Item');

    expect(rows).toHaveLength(1);
    expect(rows[0].Name).toBe('Managed Services');
  });
});

describe('QboSimulator — journal entries, payment relinking and the closing date', () => {
  function company() {
    const sim = new QboSimulator();
    const customer = sim.seedCustomer({ name: 'Acme' });
    const receivable = sim.seedAccount({ name: 'A/R', accountType: 'Accounts Receivable' });
    const clearing = sim.seedAccount({ name: 'Clearing', accountType: 'Bank' });
    const invoice = sim.seedInvoice({ customerId: customer.Id, amountCents: 50000 });
    const payment = sim.receivePaymentInQbo({ invoiceId: invoice.Id, amountCents: 50000 });
    const line = (PostingType: string, account: string, Amount: number, Entity?: object) => ({
      Amount, DetailType: 'JournalEntryLineDetail',
      JournalEntryLineDetail: { PostingType, AccountRef: { value: account }, ...(Entity ? { Entity } : {}) }
    });
    const entry = (amount = 75, extra: object = {}) => sim.client.create('JournalEntry', {
      Line: [
        line('Debit', receivable.Id, amount, { Type: 'Customer', EntityRef: { value: customer.Id } }),
        line('Credit', clearing.Id, amount)
      ],
      ...extra
    });
    const relink = (entryId: string, amount = 75) => sim.client.update('Payment', {
      Id: payment.Id, SyncToken: payment.SyncToken, Line: [
        { Amount: 500 - amount, LinkedTxn: [{ TxnId: invoice.Id, TxnType: 'Invoice' }] },
        { Amount: amount, LinkedTxn: [{ TxnId: entryId, TxnType: 'JournalEntry' }] }
      ]
    });
    return { sim, customer, receivable, clearing, invoice, payment, line, entry, relink };
  }

  it('requires balanced lines and a customer on the receivable line', async () => {
    const { sim, receivable, clearing, line } = company();
    await expect(sim.client.create('JournalEntry', {
      Line: [line('Debit', receivable.Id, 75), line('Credit', clearing.Id, 75)]
    })).rejects.toMatchObject({ code: '6000' });
    await expect(sim.client.create('JournalEntry', {
      Line: [line('Debit', clearing.Id, 75), line('Credit', clearing.Id, 70)]
    })).rejects.toMatchObject({ code: '6000' });
    expect(sim.entities('JournalEntry')).toEqual([]);
  });

  it('reopens the invoice by the amount relinked to an entry, and closes it again when released', async () => {
    const { sim, invoice, payment, entry, relink } = company();
    const created = await entry();
    await relink(created.Id);
    expect([invoice.Balance, payment.TotalAmt]).toEqual([75, 500]);

    await sim.client.deleteJournalEntry(created.Id, created.SyncToken);
    expect(await sim.client.read('JournalEntry', created.Id)).toBeNull();
    expect(payment.Line).toHaveLength(1);
    await sim.client.update('Payment', { Id: payment.Id, SyncToken: payment.SyncToken, Line: [
      { Amount: 500, LinkedTxn: [{ TxnId: invoice.Id, TxnType: 'Invoice' }] }
    ] });
    expect(invoice.Balance).toBe(0);
  });

  it('refuses a link beyond the entry, for another customer, or over the payment total, moving nothing', async () => {
    const { sim, invoice, payment, entry, relink } = company();
    const small = await entry(50);
    await expect(relink(small.Id)).rejects.toMatchObject({ code: '6540' });
    const created = await entry();
    await expect(sim.client.update('Payment', { Id: payment.Id, SyncToken: payment.SyncToken, Line: [
      ...payment.Line, { Amount: 75, LinkedTxn: [{ TxnId: created.Id, TxnType: 'JournalEntry' }] }
    ] })).rejects.toMatchObject({ code: '6070' });
    const other = sim.seedCustomer({ name: 'Other' });
    await expect(sim.client.create('Payment', {
      CustomerRef: { value: other.Id }, TotalAmt: 75,
      Line: [{ Amount: 75, LinkedTxn: [{ TxnId: created.Id, TxnType: 'JournalEntry' }] }]
    })).rejects.toMatchObject({ code: '6540' });
    expect([invoice.Balance, payment.SyncToken]).toEqual([0, '0']);
  });

  it('refuses transaction writes dated on or before the closing date', async () => {
    const { sim, payment, entry, relink } = company();
    const created = await entry(75, { TxnDate: '2030-01-01' });
    sim.options.bookCloseDate = '2029-12-31';
    await expect(entry(75, { TxnDate: '2029-12-31' })).rejects.toMatchObject({ code: '6210' });
    // The payment itself is dated in the closed period.
    await expect(relink(created.Id)).rejects.toMatchObject({ code: '6210' });
    await expect(sim.client.voidPayment(payment.Id, payment.SyncToken)).rejects.toMatchObject({ code: '6210' });
    expect((await sim.client.getPreferences()).AccountingInfoPrefs).toEqual({ BookCloseDate: '2029-12-31' });
  });

  it('finds entries by date and keeps them out of change data capture', async () => {
    const { sim, entry } = company();
    const since = sim.now();
    await entry(75, { TxnDate: '2026-03-01' });
    const query = (from: string) => sim.client.query(
      `SELECT * FROM JournalEntry WHERE TxnDate >= '${from}' STARTPOSITION 1 MAXRESULTS 10`);
    expect(await query('2026-03-01')).toHaveLength(1);
    expect(await query('2026-03-02')).toEqual([]);
    expect((await sim.client.fetchChanges(since)).changes).toEqual([]);
  });
});
