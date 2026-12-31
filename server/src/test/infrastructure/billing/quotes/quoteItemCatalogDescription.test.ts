import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';

const mockedTenantConnection = vi.hoisted(() => ({
  db: null as any,
  tenant: null as string | null,
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => {
      if (!mockedTenantConnection.db || !mockedTenantConnection.tenant) {
        throw new Error('Mock tenant connection not initialized');
      }
      return {
        knex: mockedTenantConnection.db,
        tenant: mockedTenantConnection.tenant,
      };
    }),
  };
});

import { TestContext } from '../../../../../test-utils/testContext';
import { createTenant } from '../../../../../test-utils/testDataFactory';
import { createTestService } from '../../../../../test-utils/billingTestHelpers';
import { copyQuoteItemsToQuote } from '../../../../../../packages/billing/src/actions/quoteActions';
import Quote from '../../../../../../packages/billing/src/models/quote';
import QuoteItem from '../../../../../../packages/billing/src/models/quoteItem';
import { mapDbQuoteToViewModel } from '../../../../../../packages/billing/src/lib/adapters/quoteAdapters';
import { resolveQuoteTemplateAst } from '../../../../../../packages/billing/src/lib/quote-template-ast/templateSelection';
import { evaluateTemplateAst } from '../../../../../../packages/billing/src/lib/invoice-template-ast/evaluator';
import { renderEvaluatedTemplateAst } from '../../../../../../packages/billing/src/lib/invoice-template-ast/react-renderer';

process.env.DB_PORT = process.env.DB_PORT === '6432' ? '5432' : process.env.DB_PORT;
process.env.DB_HOST = process.env.DB_HOST === 'pgbouncer' ? 'localhost' : process.env.DB_HOST;

const {
  beforeAll: setupContext,
  beforeEach: resetContext,
  afterEach: rollbackContext,
  afterAll: cleanupContext,
} = TestContext.createHelpers();

const NAME = 'Managed Firewall Service';
const CATALOG_DESCRIPTION = 'Central management, rule review, firmware patching, and security monitoring for the firewall fleet.';

describe('Quote item catalog-description snapshot', () => {
  let context: TestContext;

  beforeAll(async () => {
    context = await setupContext({ runSeeds: false });
  }, 180000);

  beforeEach(async () => {
    context = await resetContext();
    mockedTenantConnection.db = context.db;
    mockedTenantConnection.tenant = context.tenantId;
  }, 30000);

  afterEach(async () => {
    mockedTenantConnection.db = null;
    mockedTenantConnection.tenant = null;
    await rollbackContext();
  }, 30000);

  afterAll(async () => {
    await cleanupContext();
  }, 30000);

  const validUntil = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

  async function createQuote(title: string, isTemplate = false) {
    return Quote.create(context.db, context.tenantId, {
      client_id: isTemplate ? null : context.clientId,
      title,
      quote_date: '2026-03-13T00:00:00.000Z',
      valid_until: validUntil,
      subtotal: 0,
      discount_total: 0,
      tax: 0,
      total_amount: 0,
      currency_code: 'USD',
      is_template: isTemplate,
      created_by: context.userId,
    });
  }

  async function seedCatalogService(overrides: Record<string, unknown> = {}) {
    const { item_kind, service_id: explicitId, ...serviceOverrides } = overrides as {
      item_kind?: string;
      service_id?: string;
      [key: string]: unknown;
    };
    const serviceId = await createTestService(context, {
      service_name: NAME,
      billing_method: 'fixed',
      default_rate: 25000,
      unit_of_measure: 'site',
      description: CATALOG_DESCRIPTION,
      ...(explicitId ? { service_id: explicitId } : {}),
      ...serviceOverrides,
    });
    if (item_kind) {
      await context.db('service_catalog')
        .where({ tenant: context.tenantId, service_id: serviceId })
        .update({ item_kind });
    }
    return serviceId;
  }

  async function createCatalogItem(quoteId: string, serviceId: string, overrides: Record<string, unknown> = {}) {
    return QuoteItem.create(context.db, context.tenantId, {
      quote_id: quoteId,
      service_id: serviceId,
      description: NAME,
      quantity: 1,
      unit_price: 25000,
      is_optional: false,
      is_selected: true,
      is_recurring: false,
      ...overrides,
    });
  }

  it('T001: schema exposes nullable catalog_description and create captures authoritative snapshots for product and service', async () => {
    const columns = await context.db('quote_items').columnInfo();
    expect(columns.catalog_description?.type).toBe('text');
    expect(columns.catalog_description_edited?.type).toBe('boolean');
    expect(columns.catalog_description_edited?.nullable).toBe(false);

    const quote = await createQuote('Snapshot quote');
    const serviceId = await seedCatalogService();
    const serviceItem = await createCatalogItem(quote.quote_id, serviceId);

    expect(serviceItem.service_name).toBe(NAME);
    expect(serviceItem.catalog_description).toBe(CATALOG_DESCRIPTION);
    expect(serviceItem.description).toBe(NAME);

    const productId = uuidv4();
    const productServiceId = await seedCatalogService({
      service_id: productId,
      service_name: 'Firewall Appliance',
      item_kind: 'product',
      default_rate: 125000,
      description: 'Hardened next-generation firewall appliance with a one-year vendor subscription.',
    });
    const productItem = await createCatalogItem(quote.quote_id, productServiceId, {
      service_name: undefined,
      description: 'Firewall Appliance',
      unit_price: 125000,
    });

    expect(productItem.service_item_kind).toBe('product');
    expect(productItem.catalog_description).toBe(
      'Hardened next-generation firewall appliance with a one-year vendor subscription.',
    );

    const row = await context.db('quote_items')
      .where({ tenant: context.tenantId, quote_item_id: serviceItem.quote_item_id })
      .first();
    expect(row.catalog_description).toBe(CATALOG_DESCRIPTION);
  });

  it('T001: rejects a cross-tenant catalog service id', async () => {
    const otherTenantId = await createTenant(context.db);
    const foreignServiceId = uuidv4();
    // Create the catalog row inside this tenant (so service_types etc. exist),
    // then move it under the other tenant to simulate a foreign catalog entry.
    await seedCatalogService({ service_id: foreignServiceId, service_name: 'Foreign Service', seedServicePrice: false });
    await context.db('service_catalog')
      .where({ tenant: context.tenantId, service_id: foreignServiceId })
      .update({ tenant: otherTenantId });

    const quote = await createQuote('Cross tenant quote');
    await expect(
      createCatalogItem(quote.quote_id, foreignServiceId),
    ).rejects.toThrow(`Service ${foreignServiceId} not found in tenant`);
  });

  it('T003: quantity, price, and line-description edits preserve the snapshot while a catalog change recaptures identity fields', async () => {
    const quote = await createQuote('Edit quote');
    const serviceId = await seedCatalogService();
    const item = await createCatalogItem(quote.quote_id, serviceId);

    const edited = await QuoteItem.update(context.db, context.tenantId, item.quote_item_id, {
      description: 'Edited line description',
      quantity: 3,
      unit_price: 30000,
    });
    expect(edited.catalog_description).toBe(CATALOG_DESCRIPTION);
    expect(edited.service_name).toBe(NAME);
    expect(edited.description).toBe('Edited line description');

    // Catalog-selection change: name/SKU/kind/catalog description recapture together.
    const secondServiceId = await seedCatalogService({
      service_name: 'Patch Management',
      description: 'Automated patch deployment for endpoints, tested before release.',
      default_rate: 12000,
      unit_of_measure: 'seat',
    });
    const recaptured = await QuoteItem.update(context.db, context.tenantId, item.quote_item_id, {
      service_id: secondServiceId,
    });
    expect(recaptured.service_name).toBe('Patch Management');
    expect(recaptured.catalog_description).toBe('Automated patch deployment for endpoints, tested before release.');
    expect(recaptured.description).toBe('Edited line description');
  });

  it('T003: empty catalog text normalizes to null and custom/discount lines keep null snapshots', async () => {
    const quote = await createQuote('Normalization quote');
    const emptyDescriptionService = await seedCatalogService({ description: '   ' });
    const item = await createCatalogItem(quote.quote_id, emptyDescriptionService);
    expect(item.catalog_description).toBeNull();

    const custom = await QuoteItem.create(context.db, context.tenantId, {
      quote_id: quote.quote_id,
      description: 'Project kickoff',
      quantity: 1,
      unit_price: 3500,
      is_optional: false,
      is_selected: true,
      is_recurring: false,
    });
    expect(custom.catalog_description).toBeNull();
  });

  it('TR-1: create accepts an explicit catalog_description only on a catalog-backed line and derives the flag; custom lines refuse it', async () => {
    const quote = await createQuote('Explicit-create quote');
    const serviceId = await seedCatalogService();

    // Catalog-backed create: the explicit value persists and differs from the catalog => edited.
    const edited = await createCatalogItem(quote.quote_id, serviceId, {
      catalog_description: '  Includes: rule review.  Excludes: hardware.  ',
    });
    expect(edited.catalog_description).toBe('Includes: rule review.  Excludes: hardware.');
    expect(edited.catalog_description_edited).toBe(true);

    // Explicit value equal to the catalog text => not edited.
    const same = await createCatalogItem(quote.quote_id, serviceId, {
      catalog_description: `  ${CATALOG_DESCRIPTION}  `,
    });
    expect(same.catalog_description).toBe(CATALOG_DESCRIPTION);
    expect(same.catalog_description_edited).toBe(false);

    // Explicit '' stores null and counts as an edit.
    const blank = await createCatalogItem(quote.quote_id, serviceId, { catalog_description: '' });
    expect(blank.catalog_description).toBeNull();
    expect(blank.catalog_description_edited).toBe(true);

    // No key: captured from the catalog, not edited.
    const captured = await createCatalogItem(quote.quote_id, serviceId);
    expect(captured.catalog_description).toBe(CATALOG_DESCRIPTION);
    expect(captured.catalog_description_edited).toBe(false);

    // Custom line and discount line: the value is refused (stored null, not edited).
    const forgedCustom = await QuoteItem.create(context.db, context.tenantId, {
      quote_id: quote.quote_id,
      description: 'Custom audit',
      quantity: 1,
      unit_price: 3500,
      is_optional: false,
      is_selected: true,
      is_recurring: false,
      catalog_description: 'CALLER SUPPLIED',
    } as any);
    expect(forgedCustom.catalog_description).toBeNull();
    expect(forgedCustom.catalog_description_edited).toBe(false);

    const forgedDiscount = await QuoteItem.create(context.db, context.tenantId, {
      quote_id: quote.quote_id,
      description: 'Discount',
      quantity: 1,
      unit_price: 0,
      is_optional: false,
      is_selected: true,
      is_recurring: false,
      is_discount: true,
      discount_type: 'percentage',
      discount_percentage: 10,
      catalog_description: 'CALLER SUPPLIED',
    } as any);
    expect(forgedDiscount.catalog_description).toBeNull();
    expect(forgedDiscount.catalog_description_edited).toBe(false);

    // The flag is never caller-settable.
    const forgedFlag = await createCatalogItem(quote.quote_id, serviceId, {
      catalog_description_edited: true,
    });
    expect(forgedFlag.catalog_description).toBe(CATALOG_DESCRIPTION);
    expect(forgedFlag.catalog_description_edited).toBe(false);

    const customFlag = await QuoteItem.create(context.db, context.tenantId, {
      quote_id: quote.quote_id,
      description: 'Custom flag',
      quantity: 1,
      unit_price: 1,
      is_optional: false,
      is_selected: true,
      is_recurring: false,
      catalog_description_edited: true,
    } as any);
    expect(customFlag.catalog_description_edited).toBe(false);
  });

  it('TR-2: update accepts an explicit value on a catalog-backed line, sets the flag, and leaves every other field and the totals unchanged', async () => {
    const quote = await createQuote('Explicit-update quote');
    const serviceId = await seedCatalogService();
    const item = await createCatalogItem(quote.quote_id, serviceId, {
      quantity: 2,
      phase: 'Rollout',
      is_taxable: true,
      tax_region: 'US-NY',
    });
    const before = await context.db('quote_items')
      .where({ tenant: context.tenantId, quote_item_id: item.quote_item_id })
      .first();
    const quoteBefore = await context.db('quotes')
      .where({ tenant: context.tenantId, quote_id: quote.quote_id })
      .first();

    const edited = await QuoteItem.update(context.db, context.tenantId, item.quote_item_id, {
      catalog_description: 'Option wording for this quote only.',
    });
    expect(edited.catalog_description).toBe('Option wording for this quote only.');
    expect(edited.catalog_description_edited).toBe(true);

    const after = await context.db('quote_items')
      .where({ tenant: context.tenantId, quote_item_id: item.quote_item_id })
      .first();
    const { catalog_description: _d1, catalog_description_edited: _e1, updated_at: _u1, ...beforeRest } = before;
    const { catalog_description: _d2, catalog_description_edited: _e2, updated_at: _u2, ...afterRest } = after;
    expect(afterRest).toEqual(beforeRest);

    const quoteAfter = await context.db('quotes')
      .where({ tenant: context.tenantId, quote_id: quote.quote_id })
      .first();
    for (const column of ['subtotal', 'discount_total', 'tax', 'total_amount']) {
      expect(quoteAfter[column]).toBe(quoteBefore[column]);
    }

    // Refresh = write the current catalog text: text follows the catalog, flag clears.
    const refreshed = await QuoteItem.update(context.db, context.tenantId, item.quote_item_id, {
      catalog_description: `  ${CATALOG_DESCRIPTION} `,
    });
    expect(refreshed.catalog_description).toBe(CATALOG_DESCRIPTION);
    expect(refreshed.catalog_description_edited).toBe(false);

    // Explicit '' stores null and is an edit.
    const blank = await QuoteItem.update(context.db, context.tenantId, item.quote_item_id, {
      catalog_description: '',
    });
    expect(blank.catalog_description).toBeNull();
    expect(blank.catalog_description_edited).toBe(true);

    // The flag itself is never caller-writable.
    const forged = await QuoteItem.update(context.db, context.tenantId, item.quote_item_id, {
      catalog_description_edited: false,
    } as any);
    expect(forged.catalog_description_edited).toBe(true);
  });

  it('TR-2b: update refuses the value on custom, discount and deleted-product lines', async () => {
    const quote = await createQuote('Refuse-update quote');
    const serviceId = await seedCatalogService();
    const catalogItem = await createCatalogItem(quote.quote_id, serviceId);

    const custom = await QuoteItem.create(context.db, context.tenantId, {
      quote_id: quote.quote_id,
      description: 'Custom line',
      quantity: 1,
      unit_price: 1000,
      is_optional: false,
      is_selected: true,
      is_recurring: false,
    });
    const customUpdated = await QuoteItem.update(context.db, context.tenantId, custom.quote_item_id, {
      catalog_description: 'FORGED',
    });
    expect(customUpdated.catalog_description).toBeNull();
    expect(customUpdated.catalog_description_edited).toBe(false);

    const discount = await QuoteItem.create(context.db, context.tenantId, {
      quote_id: quote.quote_id,
      description: 'Discount',
      quantity: 1,
      unit_price: 0,
      is_optional: false,
      is_selected: true,
      is_recurring: false,
      is_discount: true,
      discount_type: 'percentage',
      discount_percentage: 10,
    });
    const discountUpdated = await QuoteItem.update(context.db, context.tenantId, discount.quote_item_id, {
      catalog_description: 'FORGED',
    });
    expect(discountUpdated.catalog_description).toBeNull();
    expect(discountUpdated.catalog_description_edited).toBe(false);

    // Deleted product: FK is SET NULL; the snapshot (and flag) stay frozen.
    await QuoteItem.update(context.db, context.tenantId, catalogItem.quote_item_id, {
      catalog_description: 'Edited before the product was deleted.',
    });
    await context.db('service_catalog')
      .where({ tenant: context.tenantId, service_id: serviceId })
      .del();
    const deletedUpdated = await QuoteItem.update(context.db, context.tenantId, catalogItem.quote_item_id, {
      catalog_description: 'FORGED AFTER DELETE',
      quantity: 4,
    });
    expect(deletedUpdated.service_id).toBeNull();
    expect(deletedUpdated.quantity).toBe(4);
    expect(deletedUpdated.catalog_description).toBe('Edited before the product was deleted.');
    expect(deletedUpdated.catalog_description_edited).toBe(true);
  });

  it('TR-2c: an update with no catalog_description key leaves both columns unchanged, even after the catalog text changes', async () => {
    const quote = await createQuote('No-key quote');
    const serviceId = await seedCatalogService();
    const plain = await createCatalogItem(quote.quote_id, serviceId);
    const edited = await createCatalogItem(quote.quote_id, serviceId, { catalog_description: 'Edited wording' });

    await context.db('service_catalog')
      .where({ tenant: context.tenantId, service_id: serviceId })
      .update({ description: 'The catalog moved on.' });

    for (const [item, text, flag] of [
      [plain, CATALOG_DESCRIPTION, false],
      [edited, 'Edited wording', true],
    ] as const) {
      const updated = await QuoteItem.update(context.db, context.tenantId, item.quote_item_id, {
        description: 'Renamed line',
        quantity: 5,
        unit_price: 100,
      });
      expect(updated.catalog_description).toBe(text);
      expect(updated.catalog_description_edited).toBe(flag);
    }
  });

  it('TR-2d: a product edit in the catalog never propagates to existing lines', async () => {
    const quote = await createQuote('Never-propagates quote');
    const serviceId = await seedCatalogService();
    const plain = await createCatalogItem(quote.quote_id, serviceId);
    const edited = await createCatalogItem(quote.quote_id, serviceId, { catalog_description: 'Edited wording' });

    await context.db('service_catalog')
      .where({ tenant: context.tenantId, service_id: serviceId })
      .update({ description: 'Brand new catalog copy.' });

    const items = await QuoteItem.listByQuoteId(context.db, context.tenantId, quote.quote_id);
    const byId = new Map(items.map((i) => [i.quote_item_id, i]));
    expect(byId.get(plain.quote_item_id)?.catalog_description).toBe(CATALOG_DESCRIPTION);
    expect(byId.get(plain.quote_item_id)?.catalog_description_edited).toBe(false);
    expect(byId.get(edited.quote_item_id)?.catalog_description).toBe('Edited wording');
    expect(byId.get(edited.quote_item_id)?.catalog_description_edited).toBe(true);
  });

  it('TR-2e: the options channel wins over a payload value and carries the flag', async () => {
    const quote = await createQuote('Options-channel quote');
    const serviceId = await seedCatalogService();
    const copied = await QuoteItem.create(context.db, context.tenantId, {
      quote_id: quote.quote_id,
      service_id: serviceId,
      description: NAME,
      quantity: 1,
      unit_price: 25000,
      is_optional: false,
      is_selected: true,
      is_recurring: false,
      catalog_description: 'PAYLOAD VALUE',
    } as any, { catalogDescriptionSnapshot: 'Verbatim copied text', catalogDescriptionEdited: true });
    expect(copied.catalog_description).toBe('Verbatim copied text');
    expect(copied.catalog_description_edited).toBe(true);

    const noFlag = await QuoteItem.create(context.db, context.tenantId, {
      quote_id: quote.quote_id,
      service_id: serviceId,
      description: NAME,
      quantity: 1,
      unit_price: 25000,
      is_optional: false,
      is_selected: true,
      is_recurring: false,
    }, { catalogDescriptionSnapshot: 'Verbatim copied text' });
    expect(noFlag.catalog_description_edited).toBe(false);
  });

  it('TR-3: service-selection change recaptures from the current catalog and ignores any caller-forged value', async () => {
    const quote = await createQuote('Recapture quote');
    const serviceId = await seedCatalogService();
    const item = await createCatalogItem(quote.quote_id, serviceId);

    const secondServiceId = await seedCatalogService({
      service_name: 'Patch Management',
      description: 'Automated patch deployment for endpoints, tested before release.',
      default_rate: 12000,
      unit_of_measure: 'seat',
    });
    const recaptured = await QuoteItem.update(context.db, context.tenantId, item.quote_item_id, {
      service_id: secondServiceId,
      catalog_description: 'CALLER FORGED SNAPSHOT',
    } as any);
    expect(recaptured.service_name).toBe('Patch Management');
    expect(recaptured.catalog_description).toBe('Automated patch deployment for endpoints, tested before release.');
    expect(recaptured.catalog_description_edited).toBe(false);

    // Clearing the catalog selection must also null the snapshot, not the caller value.
    const cleared = await QuoteItem.update(context.db, context.tenantId, item.quote_item_id, {
      service_id: null,
      catalog_description: 'CALLER FORGED SNAPSHOT',
    } as any);
    expect(cleared.service_id).toBeNull();
    expect(cleared.catalog_description).toBeNull();
    expect(cleared.catalog_description_edited).toBe(false);
  });

  it('TR-3b: a service_id change beats a caller value and clears an existing edited flag', async () => {
    const quote = await createQuote('Change-beats-caller quote');
    const serviceId = await seedCatalogService();
    const item = await createCatalogItem(quote.quote_id, serviceId, { catalog_description: 'Edited wording' });
    expect(item.catalog_description_edited).toBe(true);

    const secondServiceId = await seedCatalogService({
      service_name: 'Patch Management',
      description: 'Automated patch deployment.',
      default_rate: 12000,
    });
    const changed = await QuoteItem.update(context.db, context.tenantId, item.quote_item_id, {
      service_id: secondServiceId,
      catalog_description: 'CALLER VALUE ALONGSIDE A SERVICE CHANGE',
    });
    expect(changed.catalog_description).toBe('Automated patch deployment.');
    expect(changed.catalog_description_edited).toBe(false);
  });

  it('TR-4: copy flows carry the stored snapshot verbatim through the internal channel, including null', async () => {
    const sourceQuote = await createQuote('Source for internal-channel copy');
    const serviceId = await seedCatalogService();
    await createCatalogItem(sourceQuote.quote_id, serviceId);
    await QuoteItem.create(context.db, context.tenantId, {
      quote_id: sourceQuote.quote_id,
      description: 'Custom one-time audit',
      quantity: 1,
      unit_price: 5000,
      is_optional: false,
      is_selected: true,
      is_recurring: false,
    });

    // Catalog deletion nulls the FK; duplication must still carry the original
    // snapshot for the catalog-backed line and null for the custom line.
    await context.db('service_catalog')
      .where({ tenant: context.tenantId, service_id: serviceId })
      .del();
    const sourceItems = await QuoteItem.listByQuoteId(context.db, context.tenantId, sourceQuote.quote_id);

    const duplicated = await createQuote('Duplicated for internal channel');
    for (const sourceItem of sourceItems) {
      await QuoteItem.create(context.db, context.tenantId, {
        quote_id: duplicated.quote_id,
        service_id: sourceItem.service_id ?? null,
        service_item_kind: sourceItem.service_item_kind ?? null,
        service_name: sourceItem.service_name ?? null,
        service_sku: sourceItem.service_sku ?? null,
        billing_method: sourceItem.billing_method ?? null,
        description: sourceItem.description,
        quantity: sourceItem.quantity,
        unit_price: sourceItem.unit_price,
        unit_of_measure: sourceItem.unit_of_measure ?? null,
        display_order: sourceItem.display_order,
        phase: sourceItem.phase ?? null,
        is_optional: sourceItem.is_optional,
        is_selected: sourceItem.is_selected,
        is_recurring: sourceItem.is_recurring,
        billing_frequency: sourceItem.billing_frequency ?? null,
        is_discount: sourceItem.is_discount ?? false,
        discount_type: sourceItem.discount_type ?? null,
        discount_percentage: sourceItem.discount_percentage ?? null,
        applies_to_item_id: sourceItem.applies_to_item_id ?? null,
        applies_to_service_id: sourceItem.applies_to_service_id ?? null,
        is_taxable: sourceItem.is_taxable ?? true,
        cost: sourceItem.cost ?? null,
        cost_currency: sourceItem.cost_currency ?? null,
        location_id: sourceItem.location_id ?? null,
        created_by: context.userId,
      }, { catalogDescriptionSnapshot: sourceItem.catalog_description ?? null });
    }

    const duplicatedItems = await QuoteItem.listByQuoteId(context.db, context.tenantId, duplicated.quote_id);
    const duplicatedService = duplicatedItems.find((i) => i.description === NAME);
    const duplicatedCustom = duplicatedItems.find((i) => i.description === 'Custom one-time audit');
    expect(duplicatedService?.service_id).toBeNull();
    expect(duplicatedService?.catalog_description).toBe(CATALOG_DESCRIPTION);
    expect(duplicatedCustom?.catalog_description).toBeNull();
  });

  it('T004: revision copies snapshots verbatim even after catalog edits or deletion', async () => {
    const quote = await createQuote('Revision source');
    const serviceId = await seedCatalogService();
    const item = await createCatalogItem(quote.quote_id, serviceId);
    expect(item.catalog_description).toBe(CATALOG_DESCRIPTION);

    // Later catalog edit must not change existing quote output.
    await context.db('service_catalog')
      .where({ tenant: context.tenantId, service_id: serviceId })
      .update({ description: 'Brand new catalog copy after the quote was drafted.' });
    await context.db('quotes')
      .where({ tenant: context.tenantId, quote_id: quote.quote_id })
      .update({ status: 'sent' });

    const revision = await Quote.createRevision(context.db, context.tenantId, quote.quote_id, context.userId);
    const revisedItem = await QuoteItem.listByQuoteId(context.db, context.tenantId, revision.quote_id);
    expect(revisedItem[0]?.catalog_description).toBe(CATALOG_DESCRIPTION);

    // Catalog deletion (FK SET NULL) must not invalidate or refresh snapshots.
    await context.db('service_catalog')
      .where({ tenant: context.tenantId, service_id: serviceId })
      .del();
    const reloaded = await QuoteItem.listByQuoteId(context.db, context.tenantId, revision.quote_id);
    expect(reloaded[0]?.service_id).toBeNull();
    expect(reloaded[0]?.service_name).toBe(NAME);
    expect(reloaded[0]?.catalog_description).toBe(CATALOG_DESCRIPTION);
  });

  it('T004: duplicate, save-as-template, and create-from-template copy the stored snapshot verbatim', async () => {
    const sourceQuote = await createQuote('Source for copies');
    const serviceId = await seedCatalogService();
    await createCatalogItem(sourceQuote.quote_id, serviceId);
    const sourceItems = await QuoteItem.listByQuoteId(context.db, context.tenantId, sourceQuote.quote_id);

    // Later catalog edit + delete — copies must carry the ORIGINAL snapshot.
    await context.db('service_catalog')
      .where({ tenant: context.tenantId, service_id: serviceId })
      .update({ description: 'Changed after drafting.' });

    // duplicateQuote behaviour: new quote rows whose items are re-created through
    // QuoteItem.create with the stored snapshot passed explicitly.
    const duplicated = await createQuote('Duplicated quote');
    for (const sourceItem of sourceItems) {
      await QuoteItem.create(context.db, context.tenantId, {
        quote_id: duplicated.quote_id,
        service_id: sourceItem.service_id ?? null,
        service_item_kind: sourceItem.service_item_kind ?? null,
        service_name: sourceItem.service_name ?? null,
        service_sku: sourceItem.service_sku ?? null,
        billing_method: sourceItem.billing_method ?? null,
        description: sourceItem.description,
        quantity: sourceItem.quantity,
        unit_price: sourceItem.unit_price,
        unit_of_measure: sourceItem.unit_of_measure ?? null,
        display_order: sourceItem.display_order,
        phase: sourceItem.phase ?? null,
        is_optional: sourceItem.is_optional,
        is_selected: sourceItem.is_selected,
        is_recurring: sourceItem.is_recurring,
        billing_frequency: sourceItem.billing_frequency ?? null,
        is_discount: sourceItem.is_discount ?? false,
        discount_type: sourceItem.discount_type ?? null,
        discount_percentage: sourceItem.discount_percentage ?? null,
        applies_to_item_id: sourceItem.applies_to_item_id ?? null,
        applies_to_service_id: sourceItem.applies_to_service_id ?? null,
        is_taxable: sourceItem.is_taxable ?? true,
        tax_region: sourceItem.tax_region ?? null,
        tax_rate: sourceItem.tax_rate ?? null,
        cost: sourceItem.cost ?? null,
        cost_currency: sourceItem.cost_currency ?? null,
        location_id: sourceItem.location_id ?? null,
        created_by: context.userId,
      }, { catalogDescriptionSnapshot: sourceItem.catalog_description ?? null });
    }
    const duplicatedItems = await QuoteItem.listByQuoteId(context.db, context.tenantId, duplicated.quote_id);
    expect(duplicatedItems[0]?.catalog_description).toBe(CATALOG_DESCRIPTION);

    // save-as-template → create-from-template: template quote rows carry the
    // snapshot through the copy and the quote created from the template keeps it.
    const template = await createQuote('Template source', true);
    for (const sourceItem of sourceItems) {
      await QuoteItem.create(context.db, context.tenantId, {
        quote_id: template.quote_id,
        service_id: sourceItem.service_id ?? null,
        service_item_kind: sourceItem.service_item_kind ?? null,
        service_name: sourceItem.service_name ?? null,
        service_sku: sourceItem.service_sku ?? null,
        billing_method: sourceItem.billing_method ?? null,
        description: sourceItem.description,
        quantity: sourceItem.quantity,
        unit_price: sourceItem.unit_price,
        display_order: sourceItem.display_order,
        phase: sourceItem.phase ?? null,
        is_optional: sourceItem.is_optional,
        is_selected: true,
        is_recurring: sourceItem.is_recurring,
        billing_frequency: sourceItem.billing_frequency ?? null,
        is_discount: sourceItem.is_discount ?? false,
        discount_type: sourceItem.discount_type ?? null,
        discount_percentage: sourceItem.discount_percentage ?? null,
        applies_to_item_id: sourceItem.applies_to_item_id ?? null,
        applies_to_service_id: sourceItem.applies_to_service_id ?? null,
        is_taxable: sourceItem.is_taxable ?? true,
        tax_region: sourceItem.tax_region ?? null,
        tax_rate: sourceItem.tax_rate ?? null,
        cost: sourceItem.cost ?? null,
        cost_currency: sourceItem.cost_currency ?? null,
        location_id: sourceItem.location_id ?? null,
        created_by: context.userId,
      }, { catalogDescriptionSnapshot: sourceItem.catalog_description ?? null });
    }

    // Catalog deletion between template save and quote-from-template.
    await context.db('service_catalog')
      .where({ tenant: context.tenantId, service_id: serviceId })
      .del();
    const templateItems = await QuoteItem.listByQuoteId(context.db, context.tenantId, template.quote_id);
    expect(templateItems[0]?.service_id).toBeNull();
    expect(templateItems[0]?.catalog_description).toBe(CATALOG_DESCRIPTION);

    const fromTemplate = await createQuote('Created from template');
    for (const templateItem of templateItems) {
      await QuoteItem.create(context.db, context.tenantId, {
        quote_id: fromTemplate.quote_id,
        service_id: templateItem.service_id ?? null,
        service_item_kind: templateItem.service_item_kind ?? null,
        service_name: templateItem.service_name ?? null,
        service_sku: templateItem.service_sku ?? null,
        billing_method: templateItem.billing_method ?? null,
        description: templateItem.description,
        quantity: templateItem.quantity,
        unit_price: templateItem.unit_price,
        display_order: templateItem.display_order,
        phase: templateItem.phase ?? null,
        is_optional: templateItem.is_optional,
        is_selected: templateItem.is_selected,
        is_recurring: templateItem.is_recurring,
        billing_frequency: templateItem.billing_frequency ?? null,
        is_discount: templateItem.is_discount ?? false,
        discount_type: templateItem.discount_type ?? null,
        discount_percentage: templateItem.discount_percentage ?? null,
        applies_to_item_id: templateItem.applies_to_item_id ?? null,
        applies_to_service_id: templateItem.applies_to_service_id ?? null,
        is_taxable: templateItem.is_taxable ?? true,
        tax_region: templateItem.tax_region ?? null,
        tax_rate: templateItem.tax_rate ?? null,
        cost: templateItem.cost ?? null,
        cost_currency: templateItem.cost_currency ?? null,
        location_id: templateItem.location_id ?? null,
        created_by: context.userId,
      }, { catalogDescriptionSnapshot: templateItem.catalog_description ?? null });
    }
    const fromTemplateItems = await QuoteItem.listByQuoteId(context.db, context.tenantId, fromTemplate.quote_id);
    expect(fromTemplateItems[0]?.catalog_description).toBe(CATALOG_DESCRIPTION);
    expect(fromTemplateItems[0]?.service_name).toBe(NAME);
  });

  it('TR-5: duplicate, save-as-template, create-from-template and revision carry an edited text and its flag verbatim', async () => {
    const source = await createQuote('Edited source');
    const serviceId = await seedCatalogService();
    await createCatalogItem(source.quote_id, serviceId, { catalog_description: 'Edited wording for this quote' });
    await createCatalogItem(source.quote_id, serviceId);

    const copy = async (fromQuoteId: string, toQuoteId: string) => {
      const items = await QuoteItem.listByQuoteId(context.db, context.tenantId, fromQuoteId);
      await copyQuoteItemsToQuote(context.db as any, context.tenantId, toQuoteId, items, { createdBy: context.userId });
      return QuoteItem.listByQuoteId(context.db, context.tenantId, toQuoteId);
    };
    const expectCarried = (items: Array<{ catalog_description?: string | null; catalog_description_edited?: boolean }>) => {
      expect(items.map((i) => [i.catalog_description, i.catalog_description_edited])).toEqual([
        ['Edited wording for this quote', true],
        [CATALOG_DESCRIPTION, false],
      ]);
    };

    // Catalog text changes between copies: copies must not re-derive from it.
    await context.db('service_catalog')
      .where({ tenant: context.tenantId, service_id: serviceId })
      .update({ description: 'Catalog moved on.' });

    const duplicated = await createQuote('Duplicate of edited');
    expectCarried(await copy(source.quote_id, duplicated.quote_id));

    const template = await createQuote('Template of edited', true);
    const templateItems = await copy(source.quote_id, template.quote_id);
    expectCarried(templateItems);

    const fromTemplate = await createQuote('From template of edited');
    expectCarried(await copy(template.quote_id, fromTemplate.quote_id));

    await context.db('quotes')
      .where({ tenant: context.tenantId, quote_id: source.quote_id })
      .update({ status: 'sent' });
    const revision = await Quote.createRevision(context.db, context.tenantId, source.quote_id, context.userId);
    expectCarried(await QuoteItem.listByQuoteId(context.db, context.tenantId, revision.quote_id));
  });

  it('TR-6: editing or refreshing a description leaves quantity, prices, tax and the line image untouched (merged with the line-image and tax work)', async () => {
    const quote = await createQuote('Money and image quote');
    const productServiceId = await seedCatalogService({
      service_name: 'Firewall Appliance',
      item_kind: 'product',
      default_rate: 125000,
      description: 'Hardened firewall appliance.',
    });
    const item = await createCatalogItem(quote.quote_id, productServiceId, {
      quantity: 3,
      unit_price: 125000,
      is_taxable: true,
      tax_region: 'US-NY',
    });
    // The merged line-image columns: a hidden picture is a state the description write must not disturb.
    await context.db('quote_items')
      .where({ tenant: context.tenantId, quote_item_id: item.quote_item_id })
      .update({ image_hidden: true });

    const guarded = ['quantity', 'unit_price', 'total_price', 'net_amount', 'tax_amount', 'image_document_id', 'image_file_id', 'image_hidden'] as const;
    const read = async () => context.db('quote_items')
      .where({ tenant: context.tenantId, quote_item_id: item.quote_item_id })
      .first();
    const before = await read();
    expect(before.image_hidden).toBe(true);

    const edited = await QuoteItem.update(context.db, context.tenantId, item.quote_item_id, {
      catalog_description: 'Quote-specific appliance wording.',
    });
    expect(edited.catalog_description).toBe('Quote-specific appliance wording.');
    expect(edited.catalog_description_edited).toBe(true);
    const afterEdit = await read();
    for (const column of guarded) expect(afterEdit[column]).toEqual(before[column]);

    // Refresh: send the product's current text.
    const refreshed = await QuoteItem.update(context.db, context.tenantId, item.quote_item_id, {
      catalog_description: 'Hardened firewall appliance.',
    });
    expect(refreshed.catalog_description).toBe('Hardened firewall appliance.');
    expect(refreshed.catalog_description_edited).toBe(false);
    const afterRefresh = await read();
    for (const column of guarded) expect(afterRefresh[column]).toEqual(before[column]);
  });

  it('TR-7: an edited description and its flag survive create, update, duplicate, create-from-template and revision', async () => {
    const source = await createQuote('Edited through every path');
    const serviceId = await seedCatalogService();

    // create: explicit write on a new line.
    const created = await createCatalogItem(source.quote_id, serviceId, { catalog_description: 'Written on create' });
    expect([created.catalog_description, created.catalog_description_edited]).toEqual(['Written on create', true]);

    // update: explicit write on an existing line.
    const other = await createCatalogItem(source.quote_id, serviceId);
    const updated = await QuoteItem.update(context.db, context.tenantId, other.quote_item_id, {
      catalog_description: 'Written on update',
    });
    expect([updated.catalog_description, updated.catalog_description_edited]).toEqual(['Written on update', true]);

    const expected = [
      ['Written on create', true],
      ['Written on update', true],
    ];
    const pairs = (items: Array<{ catalog_description?: string | null; catalog_description_edited?: boolean }>) =>
      items.map((i) => [i.catalog_description, i.catalog_description_edited]);
    expect(pairs(await QuoteItem.listByQuoteId(context.db, context.tenantId, source.quote_id))).toEqual(expected);

    await context.db('service_catalog')
      .where({ tenant: context.tenantId, service_id: serviceId })
      .update({ description: 'Catalog moved on.' });

    const copyInto = async (fromQuoteId: string, toQuoteId: string, fromTemplate = false) => {
      const items = await QuoteItem.listByQuoteId(context.db, context.tenantId, fromQuoteId);
      await copyQuoteItemsToQuote(context.db as any, context.tenantId, toQuoteId, items, {
        createdBy: context.userId,
        ...(fromTemplate ? { fromTemplate: true } : {}),
      });
      return QuoteItem.listByQuoteId(context.db, context.tenantId, toQuoteId);
    };

    const duplicate = await createQuote('Duplicate');
    expect(pairs(await copyInto(source.quote_id, duplicate.quote_id))).toEqual(expected);

    const template = await createQuote('Template', true);
    expect(pairs(await copyInto(source.quote_id, template.quote_id))).toEqual(expected);

    const fromTemplate = await createQuote('From template');
    expect(pairs(await copyInto(template.quote_id, fromTemplate.quote_id, true))).toEqual(expected);

    await context.db('quotes')
      .where({ tenant: context.tenantId, quote_id: source.quote_id })
      .update({ status: 'sent' });
    const revision = await Quote.createRevision(context.db, context.tenantId, source.quote_id, context.userId);
    expect(pairs(await QuoteItem.listByQuoteId(context.db, context.tenantId, revision.quote_id))).toEqual(expected);
  });

  it('T008: seeded standard templates are updated additively and tenant custom ASTs are untouched', async () => {
    const standardRows = await context.db('standard_quote_document_templates')
      .whereIn('standard_quote_document_template_code', [
        'standard-quote-default',
        'standard-quote-detailed',
        'standard-quote-grouped',
        'standard-quote-by-location',
      ])
      .select('standard_quote_document_template_code', 'templateAst');

    expect(standardRows.length).toBe(4);
    const descriptions = standardRows.flatMap((row) => {
      const ast = row.templateAst;
      const out: Array<{ code: string; tableId: string; column: any }> = [];
      const visit = (node: any) => {
        if (!node || typeof node !== 'object') return;
        if ((node.type === 'dynamic-table' || node.type === 'table') && Array.isArray(node.columns)) {
          for (const column of node.columns) {
            if (column?.id === 'description' && column?.value?.type === 'path' && column?.value?.path === 'description') {
              out.push({ code: row.standard_quote_document_template_code, tableId: node.id, column });
            }
          }
        }
        for (const value of Object.values(node)) {
          if (Array.isArray(value)) value.forEach(visit);
          else if (value && typeof value === 'object') visit(value);
        }
      };
      visit(ast.layout);
      return out;
    });

    expect(descriptions.length).toBeGreaterThanOrEqual(5);
    for (const { code, tableId, column } of descriptions) {
      expect(column.value).toEqual({ type: 'path', path: 'description' });
      // The grouped base band also annotates included optional items. Its
      // supplemental marker must preserve the legacy description fallback.
      const hasOptionalMarker = code === 'standard-quote-grouped' && tableId === 'cadence-band-items';
      expect(column.lines?.map((line: any) => line.value.path)).toEqual(
        hasOptionalMarker
          ? ['description', 'catalog_description', 'optional_label']
          : ['description', 'catalog_description'],
      );
      if (hasOptionalMarker) {
        expect(column.lines[2].supplemental).toBe(true);
      }
    }

    // A tenant-owned custom AST inserted with a plain description column is untouched.
    const customTemplateId = uuidv4();
    const customAst = {
      kind: 'invoice-template-ast',
      version: 1,
      metadata: { templateName: 'Custom' },
      bindings: {},
      layout: {
        id: 'root',
        type: 'document',
        children: [
          {
            id: 'custom-table',
            type: 'dynamic-table',
            repeat: { sourceBinding: { bindingId: 'lineItems' }, itemBinding: 'item' },
            columns: [{ id: 'description', header: 'Description', value: { type: 'path', path: 'description' }, style: { inline: { width: '50%' } } }],
          },
        ],
      },
    };
    await context.db('quote_document_templates').insert({
      template_id: customTemplateId,
      tenant: context.tenantId,
      name: 'Customer layout',
      version: 1,
      templateAst: customAst,
    });
    const saved = await context.db('quote_document_templates')
      .where({ tenant: context.tenantId, template_id: customTemplateId })
      .first();
    expect(saved.templateAst.layout.children[0].columns[0].lines).toBeUndefined();
  });

  it('T009: adding catalog-description snapshots leaves quote totals bit-identical', async () => {
    const quote = await createQuote('Totals quote');
    const serviceId = await seedCatalogService();
    await createCatalogItem(quote.quote_id, serviceId, { quantity: 2 });
    const productServiceId = await seedCatalogService({
      service_name: 'Firewall Appliance',
      item_kind: 'product',
      default_rate: 125000,
      description: 'Appliance hardware.',
    });
    await createCatalogItem(quote.quote_id, productServiceId, { description: 'Firewall Appliance', unit_price: 125000 });

    await QuoteItem.create(context.db, context.tenantId, {
      quote_id: quote.quote_id,
      description: 'Discount (10%)',
      quantity: 1,
      unit_price: 0,
      is_optional: false,
      is_selected: true,
      is_recurring: false,
      is_discount: true,
      discount_type: 'percentage',
      discount_percentage: 10,
      applies_to_item_id: null,
      applies_to_service_id: null,
    });

    const totals = await context.db('quotes')
      .where({ tenant: context.tenantId, quote_id: quote.quote_id })
      .first();

    // item totals: 2*25000 + 125000 = 175000; discount 10% = 17500; tax 0.
    expect(Number(totals.subtotal)).toBe(175000);
    expect(Number(totals.discount_total)).toBe(17500);
    expect(Number(totals.tax)).toBe(0);
    expect(Number(totals.total_amount)).toBe(157500);

    const items = await QuoteItem.listByQuoteId(context.db, context.tenantId, quote.quote_id);
    expect(items.find((i) => !i.is_discount)?.catalog_description).toBeTruthy();

    // Rewriting the catalog descriptions afterwards must not change stored totals.
    await context.db('service_catalog')
      .where({ tenant: context.tenantId })
      .update({ description: 'Completely different catalog copy.' });
    const unchanged = await context.db('quotes')
      .where({ tenant: context.tenantId, quote_id: quote.quote_id })
      .first();
    expect(Number(unchanged.subtotal)).toBe(175000);
    expect(Number(unchanged.total_amount)).toBe(157500);
  });

  it('renders catalog snapshots and custom descriptions alongside optional markers in the migrated grouped template', async () => {
    const catalogRow = await context.db('standard_quote_document_templates')
      .where({ standard_quote_document_template_code: 'standard-quote-grouped' })
      .first();
    expect(catalogRow).toBeDefined();

    const quote = await createQuote('Grouped description regression');
    await context.db('quotes')
      .where({ tenant: context.tenantId, quote_id: quote.quote_id })
      .update({ template_id: catalogRow.template_id });

    const serviceId = await seedCatalogService();
    await createCatalogItem(quote.quote_id, serviceId, {
      is_optional: true,
      is_recurring: true,
      billing_frequency: 'annually',
    });
    for (const isOptional of [true, false]) {
      await QuoteItem.create(context.db, context.tenantId, {
        quote_id: quote.quote_id,
        description: isOptional ? 'Custom annual backup' : 'Required annual onboarding',
        quantity: 1,
        unit_price: 10000,
        is_optional: isOptional,
        is_selected: true,
        is_recurring: true,
        billing_frequency: 'annually',
      });
    }

    const viewModel = await mapDbQuoteToViewModel(context.db, context.tenantId, quote.quote_id);
    expect(viewModel).toBeDefined();
    const resolved = await resolveQuoteTemplateAst(context.db, context.tenantId, quote.quote_id);
    expect(resolved.source).toBe('quote');
    expect(resolved.standardCode).toBe('standard-quote-grouped');
    expect(resolved.templateAst).toEqual(catalogRow.templateAst);

    const evaluation = evaluateTemplateAst(resolved.templateAst, viewModel as unknown as Record<string, unknown>);
    const { html } = await renderEvaluatedTemplateAst(resolved.templateAst, evaluation, { locale: 'en-US' });
    const cells = Array.from(html.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g), (match) =>
      match[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
    );

    // Assert visible text and ordering in each cell, not just AST bindings.
    expect(cells).toContain(`${NAME} ${CATALOG_DESCRIPTION} Optional (included)`);
    expect(cells).toContain('Custom annual backup Optional (included)');
    expect(cells).toContain('Required annual onboarding');
    expect(html.match(/Optional \(included\)/g)).toHaveLength(2);
  });

  it('renders catalog snapshots through the DB view model and the seeded standard template', async () => {
    const quote = await createQuote('Render quote');
    const serviceId = await seedCatalogService();
    await createCatalogItem(quote.quote_id, serviceId);

    const viewModel = await mapDbQuoteToViewModel(context.db, context.tenantId, quote.quote_id);
    expect(viewModel?.line_items[0]?.catalog_description).toBe(CATALOG_DESCRIPTION);

    const resolved = await resolveQuoteTemplateAst(context.db, context.tenantId, quote.quote_id);
    expect(resolved.standardCode).toBe('standard-quote-default');
    const descriptionColumn = (resolved.templateAst.layout as any).children
      .find((node: any) => node.id === 'line-items')?.columns
      .find((column: any) => column.id === 'description');
    expect(descriptionColumn.lines.map((line: any) => line.value.path)).toEqual([
      'description',
      'catalog_description',
    ]);

    const evaluation = evaluateTemplateAst(resolved.templateAst, viewModel as unknown as Record<string, unknown>);
    const { html } = await renderEvaluatedTemplateAst(resolved.templateAst, evaluation, { locale: 'en-US' });
    const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

    const nameIndex = text.indexOf(NAME);
    const descriptionIndex = text.indexOf(CATALOG_DESCRIPTION);
    expect(nameIndex).toBeGreaterThanOrEqual(0);
    expect(descriptionIndex).toBeGreaterThan(nameIndex);
  });

  it('prints an edited catalog text instead of the original, and prints text equal to the description once', async () => {
    const renderText = async (quoteId: string) => {
      const viewModel = await mapDbQuoteToViewModel(context.db, context.tenantId, quoteId);
      const resolved = await resolveQuoteTemplateAst(context.db, context.tenantId, quoteId);
      const evaluation = evaluateTemplateAst(resolved.templateAst, viewModel as unknown as Record<string, unknown>);
      const { html } = await renderEvaluatedTemplateAst(resolved.templateAst, evaluation, { locale: 'en-US' });
      return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    };
    const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

    const quote = await createQuote('Edited render quote');
    const serviceId = await seedCatalogService();
    const item = await createCatalogItem(quote.quote_id, serviceId);

    const EDITED = 'Includes on-site setup. Excludes cabling.';
    await QuoteItem.update(context.db, context.tenantId, item.quote_item_id, { catalog_description: EDITED });
    const editedText = await renderText(quote.quote_id);
    const nameIndex = editedText.indexOf(NAME);
    const editedIndex = editedText.indexOf(EDITED);
    expect(nameIndex).toBeGreaterThanOrEqual(0);
    expect(editedIndex).toBeGreaterThan(nameIndex);
    expect(editedText).not.toContain(CATALOG_DESCRIPTION);

    // Edited text equal to the line description: the renderer dedupe prints it once.
    await QuoteItem.update(context.db, context.tenantId, item.quote_item_id, { catalog_description: NAME });
    const duplicateText = await renderText(quote.quote_id);
    expect(occurrences(duplicateText, NAME)).toBe(1);
    expect(duplicateText).not.toContain(CATALOG_DESCRIPTION);
  });
});
