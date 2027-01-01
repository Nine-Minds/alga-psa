import { ApiOpenApiRegistry, zOpenApi } from '../registry';
import {
  CONTRACT_START_DATE_DESCRIPTION,
  CONTRACT_END_DATE_DESCRIPTION,
  LINE_BILLING_PROFILE_DESCRIPTION,
  contractBillingTraceQuerySchema,
  contractBillingTraceResponseSchema,
} from '../../schemas/contractLineSchemas';

export function registerQuotesContractsV1Routes(registry: ApiOpenApiRegistry) {
  const tag = 'Quotes & Contracts v1';

  const QuoteIdParam = registry.registerSchema(
    'QuoteIdParamV1',
    zOpenApi.object({ id: zOpenApi.string().guid().describe('Quote UUID from quotes.quote_id.') }),
  );

  const QuoteItemParams = registry.registerSchema(
    'QuoteItemParamsV1',
    zOpenApi.object({
      id: zOpenApi.string().guid().describe('Quote UUID from quotes.quote_id.'),
      itemId: zOpenApi.string().guid().describe('Quote item UUID from quote_items.quote_item_id.'),
    }),
  );

  const ContractLineParams = registry.registerSchema(
    'ContractLineParamsV1',
    zOpenApi.object({
      contractId: zOpenApi.string().guid().describe('Contract UUID from contracts.contract_id.'),
      contractLineId: zOpenApi.string().guid().describe('Contract line UUID from contract_lines.contract_line_id.'),
    }),
  );

  const ContractBillingTraceQuery = registry.registerSchema('ContractBillingTraceQueryV1', contractBillingTraceQuerySchema);
  const ContractBillingTraceResponse = registry.registerSchema(
    'ContractBillingTraceResponseV1',
    zOpenApi.object({ data: contractBillingTraceResponseSchema }),
  );

  const ContractIdParam = registry.registerSchema(
    'ContractIdParamV1',
    zOpenApi.object({ contractId: zOpenApi.string().guid().describe('Contract UUID from contracts.contract_id.') }),
  );

  const ContractTemplateIdParam = registry.registerSchema(
    'ContractTemplateIdParamV1',
    zOpenApi.object({
      templateId: zOpenApi.string().guid().describe('Contract template UUID from contract_templates.template_id.'),
    }),
  );

  const ContractTemplateLineParams = registry.registerSchema(
    'ContractTemplateLineParamsV1',
    zOpenApi.object({
      templateId: zOpenApi.string().guid().describe('Contract template UUID from contract_templates.template_id.'),
      templateLineId: zOpenApi.string().guid().describe('Contract template line UUID from contract_template_lines.template_line_id.'),
    }),
  );

  const UpdateContractTemplateLineBody = registry.registerSchema(
    'UpdateContractTemplateLineBodyV1',
    zOpenApi.object({
      template_line_name: zOpenApi.string().min(1).max(255).optional().describe('Template line display name.'),
      contract_line_name: zOpenApi.string().min(1).max(255).optional().describe('Alias for template_line_name.'),
      billing_frequency: zOpenApi.enum(['weekly', 'bi-weekly', 'monthly', 'quarterly', 'semi-annually', 'annually']).optional(),
      billing_timing: zOpenApi.enum(['arrears', 'advance']).optional().describe('Advance is allowed on Fixed template lines only; Hourly/Usage lines must use arrears.'),
      cadence_owner: zOpenApi.enum(['client', 'contract']).optional(),
      custom_rate: zOpenApi.number().min(0).nullable().optional().describe('Template line rate in minor units; synchronized with base_rate on Fixed template lines.'),
      base_rate: zOpenApi.number().min(0).nullable().optional().describe('Fixed template line base_rate in minor units; synchronized with custom_rate.'),
      enable_proration: zOpenApi.boolean().optional().describe('Partial-period proration setting for Fixed template lines.'),
      billing_cycle_alignment: zOpenApi.enum(['start', 'end', 'prorated']).optional().describe('Billing cycle alignment for Fixed template lines.'),
      invoice_line_description: zOpenApi.string().max(500).nullable().optional(),
      invoice_line_subtitle: zOpenApi.string().max(500).nullable().optional(),
      minimum_billable_time: zOpenApi.number().int().min(0).nullable().optional(),
      round_up_to_nearest: zOpenApi.number().int().min(0).nullable().optional(),
      is_active: zOpenApi.boolean().optional(),
    }).strict(),
  );

  const ListQuery = registry.registerSchema(
    'QuotesContractsListQueryV1',
    zOpenApi.object({
      page: zOpenApi.string().optional(),
      limit: zOpenApi.string().optional(),
      sort: zOpenApi.string().optional(),
      order: zOpenApi.enum(['asc', 'desc']).optional(),
      search: zOpenApi.string().optional(),
      status: zOpenApi.string().optional(),
      include_items: zOpenApi.enum(['true', 'false']).optional(),
      include_client: zOpenApi.enum(['true', 'false']).optional(),
    }),
  );

  const GenericBody = registry.registerSchema(
    'QuotesContractsGenericBodyV1',
    zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).describe('Controller/service-specific payload; see quote/contract controller schemas for exact required fields.'),
  );

  const QUOTE_DATE_DESCRIPTION = 'Calendar date as YYYY-MM-DD.';
  const UNIT_PRICE_DESCRIPTION =
    'Integer price in minor units (cents), >= 0. A fixed discount is NOT a negative price: send a positive unit_price with is_discount: true and discount_type: "fixed", optionally naming the line it reduces via applies_to_item_id.';

  const QuoteItemBody = registry.registerSchema(
    'QuoteItemBodyV1',
    zOpenApi.object({
      service_id: zOpenApi.string().guid().nullable().optional().describe('Catalog service to snapshot name, SKU, unit, cost and tax treatment from. Omit for a custom or discount line.'),
      description: zOpenApi.string().min(1).max(1000).describe('Line description shown on the quote.'),
      quantity: zOpenApi.number().int().min(1).describe('Integer quantity, >= 1.'),
      unit_price: zOpenApi.number().int().min(0).describe(UNIT_PRICE_DESCRIPTION),
      unit_of_measure: zOpenApi.string().max(100).nullable().optional().describe('Human-readable unit label, e.g. "hours".'),
      unit_code: zOpenApi.string().nullable().optional().describe('UN/CEFACT REC 20 unit code, e.g. C62 (each) or HUR (hour). Resolved from unit_of_measure when omitted.'),
      phase: zOpenApi.string().max(255).nullable().optional().describe('Free-text grouping label for the line.'),
      location_id: zOpenApi.string().guid().nullable().optional().describe('client_locations.location_id the line is delivered to. Must belong to the quote\'s client, otherwise the request is rejected with 400.'),
      cost: zOpenApi.number().int().min(0).nullable().optional().describe('Integer cost in minor units, used for margin display. Snapshotted from the catalog for product lines.'),
      cost_currency: zOpenApi.string().length(3).nullable().optional().describe('ISO 4217 code for cost.'),
      is_optional: zOpenApi.boolean().optional().describe('Marks the line as optional on the quote. Defaults to false.'),
      is_selected: zOpenApi.boolean().nullable().optional().describe('Whether an optional line is selected. Defaults to true.'),
      is_recurring: zOpenApi.boolean().optional().describe('Recurring (contract) line rather than one-time. Defaults to false.'),
      billing_frequency: zOpenApi.string().max(50).nullable().optional().describe('Required by the editor for recurring lines, e.g. "monthly".'),
      billing_method: zOpenApi.string().max(50).nullable().optional().describe('Billing method, e.g. fixed or per_unit. Falls back to the service default.'),
      is_discount: zOpenApi.boolean().optional().describe('Marks the line as a discount. Defaults to false.'),
      discount_type: zOpenApi.enum(['percentage', 'fixed']).nullable().optional().describe('With is_discount: "percentage" uses discount_percentage, "fixed" uses the positive unit_price.'),
      discount_percentage: zOpenApi.number().min(0).max(100).nullable().optional().describe('Percentage discount, 0-100.'),
      applies_to_item_id: zOpenApi.string().guid().nullable().optional().describe('Restricts a discount to one quote item; omit to spread it across the quote.'),
      applies_to_service_id: zOpenApi.string().guid().nullable().optional().describe('Restricts a discount to lines of one service.'),
      is_taxable: zOpenApi.boolean().optional().describe('Omit to derive the treatment from the service tax configuration; an explicit value overrides it.'),
      tax_region: zOpenApi.string().max(100).nullable().optional().describe('Tax region override for the line.'),
      tax_rate: zOpenApi.number().min(0).nullable().optional().describe('Tax rate percentage override; fractional values are kept as sent.'),
      service_name: zOpenApi.string().max(255).nullable().optional().describe('Overrides the snapshotted catalog service name.'),
      service_sku: zOpenApi.string().max(100).nullable().optional().describe('Overrides the snapshotted catalog SKU.'),
      service_item_kind: zOpenApi.string().max(50).nullable().optional().describe('Item kind, e.g. product or service. Falls back to the catalog value.'),
      catalog_description: zOpenApi.string().max(4000).nullable().optional().describe('Product description printed under the line. Send it only to change it on a catalog-backed line (service_id set and unchanged); omitted means unchanged, and custom, discount and deleted-product lines ignore it. Writing the product\'s current catalog text resets the line to match the product.'),
    }).describe('Quote item body for POST /quotes/{id}/items. PUT /quotes/{id}/items/{itemId} takes any subset of the same fields. catalog_description is described on its own field. The server derives catalog_description_edited; it is never accepted.'),
  );

  const QuoteBodyFields = {
    client_id: zOpenApi.string().guid().nullable().optional().describe('Owning client. Required before the quote can be converted, and required when any item carries a location_id.'),
    contact_id: zOpenApi.string().guid().nullable().optional().describe('Primary contact at the client.'),
    description: zOpenApi.string().nullable().optional().describe('Internal summary of the quote.'),
    quote_date: zOpenApi.string().nullable().optional().describe(`Quote issue date. ${QUOTE_DATE_DESCRIPTION}`),
    valid_until: zOpenApi.string().nullable().optional().describe(`Expiry date. ${QUOTE_DATE_DESCRIPTION}`),
    po_number: zOpenApi.string().max(255).nullable().optional().describe('Client purchase-order number.'),
    recurring_section_title: zOpenApi.string().max(255).nullable().optional().describe('Heading for the recurring section on the rendered quote.'),
    onetime_section_title: zOpenApi.string().max(255).nullable().optional().describe('Heading for the one-time section on the rendered quote.'),
    internal_notes: zOpenApi.string().nullable().optional().describe('Notes kept internal to the MSP. This is the real field name; the published `notes` alias is deprecated.'),
    client_notes: zOpenApi.string().nullable().optional().describe('Notes shown to the client on the quote.'),
    terms_and_conditions: zOpenApi.string().nullable().optional().describe('Terms text rendered on the quote. This is the real field name; the published `terms` alias is deprecated.'),
    currency_code: zOpenApi.string().length(3).optional().describe('ISO 4217 code. Resolved from the client default, then the tenant billing default, when omitted.'),
    tax_source: zOpenApi.enum(['internal', 'external', 'pending_external']).optional().describe('Where tax figures come from. Defaults to internal.'),
    is_template: zOpenApi.boolean().optional().describe('Creates a reusable template instead of a live quote. Defaults to false.'),
    template_id: zOpenApi.string().guid().nullable().optional().describe('Template this quote was created from.'),
  };

  const CreateQuoteBody = registry.registerSchema(
    'CreateQuoteBodyV1',
    zOpenApi.object({
      title: zOpenApi.string().min(1).max(500).describe('Quote title. The only required field.'),
      ...QuoteBodyFields,
      items: zOpenApi.array(QuoteItemBody).optional().describe('Line items created with the quote, in order.'),
      notes: zOpenApi.string().nullable().optional().describe('DEPRECATED alias for internal_notes, honoured for one release. Previously documented here but never persisted.'),
      terms: zOpenApi.string().nullable().optional().describe('DEPRECATED alias for terms_and_conditions, honoured for one release. Previously documented here but never persisted.'),
      quote_number: zOpenApi.string().nullable().optional().describe('DEPRECATED and ignored: quote numbers are assigned by the server.'),
    }).describe('Create body for POST /api/v1/quotes. Unknown keys other than the deprecated aliases are rejected with 400 rather than silently dropped.'),
  );

  const UpdateQuoteBody = registry.registerSchema(
    'UpdateQuoteBodyV1',
    zOpenApi.object({
      title: zOpenApi.string().min(1).max(500).optional().describe('Quote title.'),
      ...QuoteBodyFields,
    }).describe('Update body for PUT /api/v1/quotes/{id}. Every field is optional and absent keys are left untouched. Items are not updatable here: use the /quotes/{id}/items endpoints. status is not an update field (400 if sent): use a lifecycle command (submit-for-approval, approve, send, cancel, archive).'),
  );

  const CreateContractBody = registry.registerSchema(
    'CreateContractBodyV1',
    zOpenApi.object({
      client_id: zOpenApi.string().uuid().describe('REQUIRED. Owning client (owner_client_id is accepted as an alias). A contract is always client-owned; creating without a client is rejected with 400 so no unassigned, UI-invisible contract can be created.'),
      contract_name: zOpenApi.string().min(1),
      contract_description: zOpenApi.string().optional(),
      billing_frequency: zOpenApi.string().describe('monthly | quarterly | semi-annually | annually.'),
      start_date: zOpenApi.string().describe('YYYY-MM-DD (or ISO datetime). Required: it is the assignment start date.'),
      end_date: zOpenApi.string().nullable().optional(),
      status: zOpenApi.enum(['active', 'draft', 'terminated', 'expired', 'published', 'archived']).optional().describe('Defaults to draft semantics: a draft contract gets an inactive assignment.'),
      is_active: zOpenApi.boolean().optional(),
      billing_profile_id: zOpenApi.string().uuid().nullable().optional().describe('Billing profile for every line that has none of its own. null or unset: the client\'s default profile.'),
      po_required: zOpenApi.boolean().optional(),
      po_number: zOpenApi.string().nullable().optional(),
      po_amount: zOpenApi.number().nullable().optional(),
      lines: zOpenApi.array(zOpenApi.object({
        contract_line_id: zOpenApi.string().uuid(),
        custom_rate: zOpenApi.number().min(0).optional(),
        divergent_frequency_resolution: zOpenApi.enum(['contract-cadence', 'client-period']).optional(),
        billing_profile_id: zOpenApi.string().uuid().nullable().optional().describe(LINE_BILLING_PROFILE_DESCRIPTION),
      })).optional().describe('Optional contract lines attached in the same transaction. Any invalid line rolls back the header, the assignment and all lines.'),
    }),
  );

  const UpdateContractBody = registry.registerSchema(
    'UpdateContractBodyV1',
    zOpenApi.object({
      contract_name: zOpenApi.string().min(1).optional(),
      contract_description: zOpenApi.string().nullable().optional(),
      billing_frequency: zOpenApi.string().optional(),
      status: zOpenApi.enum(['active', 'draft', 'terminated', 'expired', 'published', 'archived']).optional(),
      is_active: zOpenApi.boolean().optional(),
    }),
  );

  const AssignmentParams = registry.registerSchema(
    'ContractAssignmentParamsV1',
    zOpenApi.object({
      contractId: zOpenApi.string().uuid().describe('Contract UUID from contracts.contract_id.'),
      clientContractId: zOpenApi.string().uuid().describe('Assignment UUID from client_contracts.client_contract_id.'),
    }),
  );

  const CreateAssignmentBody = registry.registerSchema(
    'CreateContractAssignmentBodyV1',
    zOpenApi.object({
      client_id: zOpenApi.string().uuid().optional().describe('Defaults to the contract owner; must equal it when supplied.'),
      start_date: zOpenApi.string(),
      end_date: zOpenApi.string().nullable().optional(),
      is_active: zOpenApi.boolean().optional().describe('Defaults to true only when the contract header is active and not draft.'),
      billing_profile_id: zOpenApi.string().uuid().nullable().optional(),
      po_required: zOpenApi.boolean().optional(),
      po_number: zOpenApi.string().nullable().optional(),
      po_amount: zOpenApi.number().nullable().optional(),
    }),
  );

  const UpdateAssignmentBody = registry.registerSchema(
    'UpdateContractAssignmentBodyV1',
    zOpenApi.object({
      start_date: zOpenApi.string().optional(),
      end_date: zOpenApi.string().nullable().optional(),
      is_active: zOpenApi.boolean().optional().describe('true activates the assignment and its contract header (UI "Set to Active").'),
      billing_profile_id: zOpenApi.string().uuid().nullable().optional(),
      po_required: zOpenApi.boolean().optional(),
      po_number: zOpenApi.string().nullable().optional(),
      po_amount: zOpenApi.number().nullable().optional(),
    }),
  );

  const ConvertQuoteBody = registry.registerSchema(
    'ConvertQuoteBodyV1',
    zOpenApi.object({
      conversion_type: zOpenApi.enum(['contract', 'invoice', 'both', 'sales_order'])
        .describe('contract: recurring lines to a draft contract. invoice: one-time lines to a draft invoice. both: the two together. sales_order: one-time product lines to a draft sales order (needs billing:create and billing:update); those lines are then left out of an invoice conversion.'),
    }),
  );

  const ConvertQuoteResult = registry.registerSchema(
    'ConvertQuoteResultV1',
    zOpenApi.object({
      data: zOpenApi.object({
        contract_id: zOpenApi.string().guid().optional(),
        invoice_id: zOpenApi.string().guid().optional(),
        sales_order_id: zOpenApi.string().guid().optional(),
        so_number: zOpenApi.string().nullable().optional(),
      }),
    }),
  );

  const TaxAreaLineId = zOpenApi.string().guid();
  const UpdateQuoteResult = registry.registerSchema(
    'UpdateQuoteResultV1',
    zOpenApi.object({
      data: zOpenApi.object({
        tax_area_changes: zOpenApi.object({
          changed: zOpenApi.array(zOpenApi.object({
            quote_item_id: TaxAreaLineId,
            from: zOpenApi.string().nullable(),
            to: zOpenApi.string().nullable(),
          })),
          kept: zOpenApi.array(zOpenApi.object({
            quote_item_id: TaxAreaLineId,
            tax_region: zOpenApi.string().nullable(),
          })),
        }).optional().describe('Present only when client_id changed on a draft quote. changed: lines whose tax area was one of the old client\'s and was replaced. kept: lines whose own tax area was left as it was. To override either, update the line\'s tax_region; null means automatic. Values the caller may not see are null.'),
      }).passthrough(),
    }),
  );

  const MINOR_UNITS = 'Integer in minor units (e.g. cents) of the quote currency.';

  const ImportOrderedQuoteBody = registry.registerSchema(
    'ImportOrderedQuoteBodyV1',
    zOpenApi.object({
      source: zOpenApi.object({
        system: zOpenApi.string().regex(/^[a-z0-9][a-z0-9_-]{1,49}$/).describe('Key of the outside tool, e.g. "salesbuildr". With external_quote_id it identifies the import: the same pair is imported once.'),
        external_quote_id: zOpenApi.string().min(1).max(255).describe('Quote id in the outside tool.'),
        external_number: zOpenApi.string().max(255).nullable().optional().describe('Quote number people see in the outside tool; shown on the quote.'),
        url: zOpenApi.string().url().max(2000).nullable().optional().describe('http(s) link back to the quote; shown on the quote.'),
      }).strict(),
      client_id: zOpenApi.string().guid(),
      contact_id: zOpenApi.string().guid().nullable().optional().describe('Must belong to the client.'),
      opportunity_id: zOpenApi.string().guid().nullable().optional().describe('Must belong to the client. The quote is linked to it, which records evidence and locks its values. Needs opportunities:update.'),
      currency_code: zOpenApi.string().length(3).describe('ISO 4217 code of every amount in the body. May differ from the client currency.'),
      title: zOpenApi.string().min(1).max(500),
      po_number: zOpenApi.string().max(255).nullable().optional(),
      accepted_at: zOpenApi.string().datetime({ offset: true }).describe('When the client accepted, with a UTC offset. Not in the future.'),
      accepted_by: zOpenApi.object({
        name: zOpenApi.string().max(255).nullable().optional(),
        email: zOpenApi.string().email().max(320).nullable().optional(),
      }).strict().describe('Who accepted at the client. At least one of name and email.'),
      lines: zOpenApi.array(zOpenApi.object({
        service_id: zOpenApi.string().guid().nullable().optional().describe('Catalog item. Send exactly one of service_id, product and custom.'),
        product: zOpenApi.object({
          name: zOpenApi.string().min(1).max(255),
          sku: zOpenApi.string().max(255).nullable().optional().describe('Matched against product SKUs, then service SKUs.'),
          mpn: zOpenApi.string().max(255).nullable().optional().describe('Matched against product SKUs after sku; becomes the SKU of a created product without one.'),
          cost: zOpenApi.number().int().min(0).nullable().optional().describe(`${MINOR_UNITS} Used when the line has no cost. Never stored on the catalog.`),
          vendor: zOpenApi.string().max(255).nullable().optional().describe('Stored as text on a created product.'),
          manufacturer: zOpenApi.string().max(255).nullable().optional().describe('Stored as text on a created product.'),
          serialized: zOpenApi.boolean().optional().describe('A created product is tracked by serial number. Needs inventory:create. Defaults to false.'),
        }).strict().nullable().optional().describe('A product to find in the catalog, or to create when options.create_missing_products is true.'),
        custom: zOpenApi.literal(true).optional().describe('A free-text line (labour, a setup fee) that is no catalog item. Not on a recurring line. It stays on the accepted quote.'),
        description: zOpenApi.string().min(1).max(1000),
        quantity: zOpenApi.number().int().min(1),
        unit_price: zOpenApi.number().int().min(0).describe(`${MINOR_UNITS} Before discount. Kept on the quote line only; catalog prices are never changed.`),
        cost: zOpenApi.number().int().min(0).nullable().optional().describe(`${MINOR_UNITS} Cost per unit, kept on the quote line only.`),
        discount: zOpenApi.union([
          zOpenApi.object({ type: zOpenApi.literal('percentage'), percentage: zOpenApi.number().gt(0).max(100), description: zOpenApi.string().max(1000).nullable().optional() }).strict(),
          zOpenApi.object({ type: zOpenApi.literal('fixed'), amount: zOpenApi.number().int().min(1).describe(`${MINOR_UNITS} Off the whole line.`), description: zOpenApi.string().max(1000).nullable().optional() }).strict(),
        ]).nullable().optional(),
        is_recurring: zOpenApi.boolean().optional().describe('Defaults to false.'),
        billing_frequency: zOpenApi.enum(['weekly', 'bi-weekly', 'monthly', 'quarterly', 'semi-annually', 'annually']).nullable().optional().describe('Required on a recurring line, and only there.'),
      }).strict()).min(1).max(500),
      discount: zOpenApi.union([
        zOpenApi.object({ type: zOpenApi.literal('percentage'), percentage: zOpenApi.number().gt(0).max(100), description: zOpenApi.string().max(1000).nullable().optional() }).strict(),
        zOpenApi.object({ type: zOpenApi.literal('fixed'), amount: zOpenApi.number().int().min(1).describe(`${MINOR_UNITS} Off the whole order.`), description: zOpenApi.string().max(1000).nullable().optional() }).strict(),
      ]).nullable().optional().describe('Discount on the whole order, spread over its lines on top of their own discounts.'),
      options: zOpenApi.object({
        one_time_products: zOpenApi.enum(['sales_order', 'ticket_materials', 'project_materials', 'none']).optional().describe('What to do with one-time product lines. Defaults to none.'),
        ticket_id: zOpenApi.string().guid().nullable().optional().describe('With ticket_materials, send this or new_ticket. Needs ticket:update and access to the ticket.'),
        new_ticket: zOpenApi.object({
          board_id: zOpenApi.string().guid().describe('An active board. Its default status and priority are used.'),
          title: zOpenApi.string().min(1).max(255).nullable().optional().describe('Defaults to the title of the order.'),
        }).strict().nullable().optional().describe('With ticket_materials, open a ticket for this order and add the materials there. The contact is not notified. Needs ticket:create.'),
        project_id: zOpenApi.string().guid().nullable().optional().describe('Required with project_materials. Needs project:update and access to the project.'),
        recurring_lines: zOpenApi.enum(['draft_contract', 'none']).optional().describe('What to do with recurring lines. Defaults to none.'),
        create_missing_products: zOpenApi.boolean().optional().describe('Create a product that matches nothing in the catalog. Needs service:create. It gets no catalog price; products_created lists what still needs one. Defaults to false, which fails the import naming the line.'),
        product_service_type_id: zOpenApi.string().guid().nullable().optional().describe('Service type of created products. Required when create_missing_products is true.'),
        win_opportunity: zOpenApi.boolean().optional().describe('Mark the linked opportunity won. A close gate can refuse; the import still succeeds and says why. Defaults to false.'),
      }).strict().optional(),
    }).strict().describe('Unknown keys are rejected with 400.'),
  );

  const ImportStep = registry.registerSchema(
    'ImportOrderedQuoteStepV1',
    zOpenApi.object({
      status: zOpenApi.enum(['done', 'not_requested', 'nothing_to_do', 'not_done']),
      code: zOpenApi.string().optional().describe('Machine-readable reason, e.g. close_gate_refused, frequency_not_allowed, lines_refused, quote_changed, already_invoiced, failed.'),
      reason: zOpenApi.string().optional(),
      refusal: zOpenApi.object({
        code: zOpenApi.enum(['open_commitments']), count: zOpenApi.number().int(),
      }).optional().describe('With close_gate_refused: what has to be settled before the opportunity can be won. Absent when the gate gives only a reason.'),
    }).passthrough(),
  );

  const ImportOrderedQuoteResult = registry.registerSchema(
    'ImportOrderedQuoteResultV1',
    zOpenApi.object({
      data: zOpenApi.object({
        outcome: zOpenApi.enum(['imported', 'already_imported']),
        complete: zOpenApi.boolean().describe('False when a step failed unexpectedly. Send the same quote again to run what is missing.'),
        content_differs: zOpenApi.boolean().describe('The quote was imported before with other content. Nothing was changed; the first result is returned.'),
        options_differ: zOpenApi.boolean().describe('The quote was imported before with other options. The first options count.'),
        source: zOpenApi.object({
          system: zOpenApi.string(), external_quote_id: zOpenApi.string(),
          external_number: zOpenApi.string().nullable(), url: zOpenApi.string().nullable(),
        }).optional(),
        quote: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).nullable().describe('quote_id, quote_number, status, currency_code, subtotal, discount_total, tax, total_amount. Null when the API key may not read the quote; the other detail is then left out too.'),
        products_created: zOpenApi.array(zOpenApi.object({
          line: zOpenApi.number().int().describe('Index into lines.'),
          service_id: zOpenApi.string().guid(), name: zOpenApi.string(), sku: zOpenApi.string().nullable(),
          needs: zOpenApi.enum(['catalog_price']),
          quoted_unit_price: zOpenApi.number().int().nullable().describe('For reference only; not stored on the catalog.'),
          currency_code: zOpenApi.string(),
        })).optional(),
        contract: zOpenApi.object({ contract_id: zOpenApi.string().guid() }).nullable().optional(),
        sales_order: zOpenApi.object({ so_id: zOpenApi.string().guid(), so_number: zOpenApi.string().nullable() }).nullable().optional(),
        ticket: zOpenApi.object({ ticket_id: zOpenApi.string().guid(), ticket_number: zOpenApi.string() }).nullable().optional().describe('The ticket opened for options.new_ticket.'),
        materials: zOpenApi.array(zOpenApi.object({
          material_id: zOpenApi.string().guid(), quote_item_id: zOpenApi.string().guid(), service_id: zOpenApi.string().guid(),
          quantity: zOpenApi.number().int(), rate: zOpenApi.number().int().nullable(),
          parent_type: zOpenApi.enum(['ticket', 'project']), parent_id: zOpenApi.string().guid(),
        })).optional(),
        opportunity: zOpenApi.object({
          opportunity_id: zOpenApi.string().guid(), opportunity_number: zOpenApi.string().nullable(), status: zOpenApi.string().nullable(),
        }).nullable().optional(),
        steps: zOpenApi.object({ contract: ImportStep, products: ImportStep, opportunity: ImportStep }).optional(),
        not_converted: zOpenApi.array(zOpenApi.object({
          line: zOpenApi.number().int().describe('Index into lines.'),
          quote_item_id: zOpenApi.string().guid(), description: zOpenApi.string().nullable(),
          code: zOpenApi.string().describe('e.g. one_time_service, not_requested, insufficient_stock, needs_serial_number.'),
          reason: zOpenApi.string(),
        })).optional().describe('Lines that are still only on the accepted quote; convert them in AlgaPSA.'),
        warnings: zOpenApi.array(zOpenApi.string()).optional(),
      }),
      meta: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
    }),
  );

  const ApiError = registry.registerSchema(
    'QuotesContractsApiErrorV1',
    zOpenApi.object({
      error: zOpenApi.object({
        code: zOpenApi.string(),
        message: zOpenApi.string(),
        details: zOpenApi.unknown().optional(),
      }),
    }),
  );

  const ApiSuccess = registry.registerSchema(
    'QuotesContractsApiSuccessV1',
    zOpenApi.object({
      data: zOpenApi.union([
        zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()),
        zOpenApi.array(zOpenApi.record(zOpenApi.string(), zOpenApi.unknown())),
      ]),
      meta: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
    }),
  );

  const ApiPaginated = registry.registerSchema(
    'QuotesContractsApiPaginatedV1',
    zOpenApi.object({
      data: zOpenApi.array(zOpenApi.record(zOpenApi.string(), zOpenApi.unknown())),
      pagination: zOpenApi.object({
        page: zOpenApi.number().int(),
        limit: zOpenApi.number().int(),
        total: zOpenApi.number().int(),
        totalPages: zOpenApi.number().int(),
      }).optional(),
      meta: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
      _links: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
    }),
  );

  const ContractListItem = registry.registerSchema(
    'ContractListItemV1',
    zOpenApi.object({
      contract_id: zOpenApi.string().guid(),
      contract_name: zOpenApi.string(),
      start_date: zOpenApi.string().datetime().nullable().optional().describe(CONTRACT_START_DATE_DESCRIPTION),
      end_date: zOpenApi.string().datetime().nullable().optional().describe(CONTRACT_END_DATE_DESCRIPTION),
      total_plans: zOpenApi.number().int().optional().describe('Count of contract lines on the contract.'),
      clients_using_contract: zOpenApi.number().int().optional().describe('Count of distinct clients assigned the contract.'),
    }).passthrough().describe('Contract header as returned by the list endpoint; see contractResponseSchema for the full field set.'),
  );

  const ApiPaginatedContracts = registry.registerSchema(
    'ContractsApiPaginatedV1',
    zOpenApi.object({
      data: zOpenApi.array(ContractListItem),
      pagination: zOpenApi.object({
        page: zOpenApi.number().int(),
        limit: zOpenApi.number().int(),
        total: zOpenApi.number().int(),
        totalPages: zOpenApi.number().int(),
      }).optional(),
      meta: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
      _links: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).optional(),
    }),
  );

  type Def = {
    method: 'get' | 'post' | 'put' | 'patch' | 'delete';
    path: string;
    summary: string;
    description: string;
    family: 'quote' | 'contract';
  };

  const defs: Def[] = [
    { method: 'get', path: '/api/v1/quotes', summary: 'List quotes', description: 'Lists quotes via ApiQuoteController.list() with authorization-aware filtering.', family: 'quote' },
    { method: 'post', path: '/api/v1/quotes', summary: 'Create quote', description: 'Creates quote via ApiQuoteController.create(). Notes and terms are internal_notes and terms_and_conditions; the previously documented notes/terms aliases still map onto them for one release, quote_number is server-assigned and ignored, and any other unknown key is rejected with 400.', family: 'quote' },
    { method: 'post', path: '/api/v1/quotes/import-ordered', summary: 'Import an ordered quote', description: 'Imports one quote the client already ordered in an outside quoting tool via importOrdered(): an accepted quote (nothing is emailed), then, as the options ask, a draft contract, a sales order or materials, and a won opportunity. Idempotent on source.system + source.external_quote_id: a repeat returns the first result with 200 and runs only steps that did not finish. Requires billing:create and billing:update, plus what the chosen options need.', family: 'quote' },
    { method: 'get', path: '/api/v1/quotes/{id}', summary: 'Get quote', description: 'Gets quote UUID via ApiQuoteController.getById().', family: 'quote' },
    { method: 'put', path: '/api/v1/quotes/{id}', summary: 'Update quote', description: 'Updates quote UUID via ApiQuoteController.update(). Changing client_id is allowed only while the quote is a draft (409 otherwise). It is refused (400) while any line is sited at a location the new client does not own. It re-resolves the tax areas that belonged to the old client and reports the outcome in tax_area_changes.', family: 'quote' },
    { method: 'delete', path: '/api/v1/quotes/{id}', summary: 'Delete quote', description: 'Deletes quote UUID via ApiQuoteController.delete().', family: 'quote' },
    { method: 'get', path: '/api/v1/quotes/{id}/activities', summary: 'List quote activities', description: 'Lists quote activity history via listActivities().', family: 'quote' },
    { method: 'post', path: '/api/v1/quotes/{id}/archive', summary: 'Archive quote', description: 'Archives a quote via archive(): allowed from draft, cancelled, rejected and expired; sets status archived plus archived_at and writes a status_changed activity. Any other source status returns 409. This is the Archive alternative offered when DELETE is refused with DEPENDENCIES_EXIST.', family: 'quote' },
    { method: 'post', path: '/api/v1/quotes/{id}/approve', summary: 'Approve quote', description: 'Approves quote pending-approval state via approve(); includes self-approval guard.', family: 'quote' },
    { method: 'post', path: '/api/v1/quotes/{id}/convert', summary: 'Convert quote', description: 'Converts an accepted quote via convert(): a draft contract, a draft invoice, both, or a draft sales order for the one-time product lines. Needs billing:create, billing:read and billing:update.', family: 'quote' },
    { method: 'get', path: '/api/v1/quotes/{id}/convert/preview', summary: 'Preview quote conversion', description: 'Returns conversion preview via conversionPreview().', family: 'quote' },
    { method: 'get', path: '/api/v1/quotes/{id}/items', summary: 'List quote items', description: 'Lists quote items via listItems().', family: 'quote' },
    { method: 'post', path: '/api/v1/quotes/{id}/items', summary: 'Add quote item', description: 'Adds quote item via addItem().', family: 'quote' },
    { method: 'put', path: '/api/v1/quotes/{id}/items/{itemId}', summary: 'Update quote item', description: 'Updates quote item via updateItem().', family: 'quote' },
    { method: 'delete', path: '/api/v1/quotes/{id}/items/{itemId}', summary: 'Delete quote item', description: 'Deletes quote item via deleteItem().', family: 'quote' },
    { method: 'post', path: '/api/v1/quotes/{id}/items/reorder', summary: 'Reorder quote items', description: 'Reorders quote item sequence via reorderItems().', family: 'quote' },
    { method: 'post', path: '/api/v1/quotes/{id}/cancel', summary: 'Cancel quote', description: 'Cancels quote via cancel(); requires billing:update. Quote status is not editable through PUT /api/v1/quotes/{id}.', family: 'quote' },
    { method: 'post', path: '/api/v1/quotes/{id}/remind', summary: 'Send quote reminder', description: 'Sends reminder for quote via remind().', family: 'quote' },
    { method: 'post', path: '/api/v1/quotes/{id}/request-changes', summary: 'Request quote changes', description: 'Requests changes on pending-approval quote via requestChanges().', family: 'quote' },
    { method: 'post', path: '/api/v1/quotes/{id}/resend', summary: 'Resend quote', description: 'Resends quote via resend(). Only a sent quote can be resent; any other status returns 409.', family: 'quote' },
    { method: 'get', path: '/api/v1/quotes/{id}/revisions', summary: 'List quote revisions', description: 'Lists quote versions via listVersions().', family: 'quote' },
    { method: 'post', path: '/api/v1/quotes/{id}/revisions', summary: 'Create quote revision', description: 'Creates quote revision via createRevision().', family: 'quote' },
    { method: 'post', path: '/api/v1/quotes/{id}/send', summary: 'Send quote', description: 'Sends quote to recipient workflow via send().', family: 'quote' },
    { method: 'post', path: '/api/v1/quotes/{id}/submit-for-approval', summary: 'Submit quote for approval', description: 'Moves quote to pending-approval state via submitForApproval().', family: 'quote' },

    { method: 'get', path: '/api/v1/contracts', summary: 'List contracts', description: 'Lists contracts via ApiContractLineController.listContracts() (v2 controller mounted under v1 route). Requires billing:read.', family: 'contract' },
    { method: 'post', path: '/api/v1/contracts', summary: 'Create contract', description: 'Creates a client-owned contract the way the UI wizard does: header + client_contracts assignment (+ optional lines) in ONE transaction, so the contract appears in the product. client_id is required (400 otherwise). Responds 201. Requires billing:create.', family: 'contract' },
    { method: 'get', path: '/api/v1/contracts/{contractId}', summary: 'Get contract', description: 'Gets a contract with its assignments and contract lines. Each line carries its own billing_profile_id; null means it follows the contract\'s billing profile, and after that the client\'s default.', family: 'contract' },
    { method: 'put', path: '/api/v1/contracts/{contractId}', summary: 'Update contract', description: 'Updates contract header fields with the UI rules (system-managed contracts: 422; invoiced/expired restrictions: 409).', family: 'contract' },
    { method: 'patch', path: '/api/v1/contracts/{contractId}', summary: 'Patch contract', description: 'Alias of PUT (partial header update).', family: 'contract' },
    { method: 'delete', path: '/api/v1/contracts/{contractId}', summary: 'Delete contract', description: 'Deletes a contract with the UI rules: 404 not found, 422 system-managed, 409 has invoices. 204 on success.', family: 'contract' },
    { method: 'get', path: '/api/v1/contracts/{contractId}/assignments', summary: 'List contract assignments', description: 'Lists client_contracts rows for the contract.', family: 'contract' },
    { method: 'post', path: '/api/v1/contracts/{contractId}/assignments', summary: 'Create contract assignment', description: 'Assigns an existing contract to its owning client (e.g. repairs a contract with no client_contracts row). 409 if already assigned, 422 if system-managed or client is not the owner.', family: 'contract' },
    { method: 'get', path: '/api/v1/contracts/{contractId}/assignments/{clientContractId}', summary: 'Get contract assignment', description: 'Gets one assignment.', family: 'contract' },
    { method: 'put', path: '/api/v1/contracts/{contractId}/assignments/{clientContractId}', summary: 'Update contract assignment', description: 'Updates dates/terms; is_active:true activates the assignment and contract.', family: 'contract' },
    { method: 'patch', path: '/api/v1/contracts/{contractId}/assignments/{clientContractId}', summary: 'Patch contract assignment', description: 'Alias of PUT.', family: 'contract' },
    { method: 'delete', path: '/api/v1/contracts/{contractId}/assignments/{clientContractId}', summary: 'Delete contract assignment', description: 'Removes an assignment unless invoices reference it (409; end it with an update instead). 204 on success.', family: 'contract' },
    { method: 'get', path: '/api/v1/contracts/{contractId}/billing-trace', summary: 'Get contract billing trace', description: 'Shows which billing profile each line of the contract is invoiced on and where that comes from: the line, its contract, or the client\'s default profile. Works for draft contracts, so the split can be checked before activation; periods and amounts exist only once the contract, its assignment and the line are active. Lists active lines only. Time on an hourly line without a line or contract profile can follow the profile of its ticket or project instead, see work_item_profiles. 404 for a template or a contract without a client. Requires billing:read.', family: 'contract' },
    { method: 'post', path: '/api/v1/contracts/{contractId}/contract-lines', summary: 'Attach contract line', description: 'Attaches contract line to contract via addContractLine() using body contract_line_id/custom_rate, and assigns it to billing_profile_id when one is sent. A template line that invoices on the client billing schedule at a frequency other than the billing cycle it would bill on requires divergent_frequency_resolution; without it the request is refused (400). Requires billing:create.', family: 'contract' },
    { method: 'delete', path: '/api/v1/contracts/{contractId}/contract-lines/{contractLineId}', summary: 'Detach contract line', description: 'Detaches contract line from contract via removeContractLine(). Requires billing:delete.', family: 'contract' },

    { method: 'get', path: '/api/v1/contract-templates', summary: 'List contract templates', description: 'Lists canonical contract templates from contract_templates. Requires billing:read.', family: 'contract' },
    { method: 'get', path: '/api/v1/contract-templates/{templateId}', summary: 'Get contract template', description: 'Gets a contract template together with its canonical lines from contract_template_lines and contract_template_line_fixed_config. Requires billing:read.', family: 'contract' },
    { method: 'get', path: '/api/v1/contract-templates/{templateId}/lines/{templateLineId}', summary: 'Get contract template line', description: 'Gets one canonical contract template line (including Fixed enable_proration, billing_cycle_alignment, and base_rate). Requires billing:read.', family: 'contract' },
    { method: 'put', path: '/api/v1/contract-templates/{templateId}/lines/{templateLineId}', summary: 'Update contract template line', description: 'Updates a canonical contract template line in contract_template_lines and contract_template_line_fixed_config (the sole supported REST endpoint for editing template lines; shared with the template editor). Requires billing:update.', family: 'contract' },
    { method: 'patch', path: '/api/v1/contract-templates/{templateId}/lines/{templateLineId}', summary: 'Patch contract template line', description: 'Partial update alias of PUT /api/v1/contract-templates/{templateId}/lines/{templateLineId}. Requires billing:update.', family: 'contract' },
  ];

  function requestFor(def: Def) {
    const req: Record<string, unknown> = {};

    if (def.path.includes('/quotes/{id}/items/{itemId}')) req.params = QuoteItemParams;
    if (def.path.includes('/quotes/{id}')) req.params = QuoteIdParam;
    if (def.path.includes('/contracts/{contractId}/contract-lines/{contractLineId}')) req.params = ContractLineParams;
    else if (def.path.includes('/contracts/{contractId}/assignments/{clientContractId}')) req.params = AssignmentParams;
    else if (def.path.includes('/contracts/{contractId}')) req.params = ContractIdParam;
    else if (def.path.includes('/contract-templates/{templateId}/lines/{templateLineId}')) req.params = ContractTemplateLineParams;
    else if (def.path.includes('/contract-templates/{templateId}')) req.params = ContractTemplateIdParam;

    if (def.path === '/api/v1/quotes' || def.path === '/api/v1/contracts' || def.path === '/api/v1/contract-templates') req.query = ListQuery;

    if (def.path === '/api/v1/contracts/{contractId}/billing-trace') req.query = ContractBillingTraceQuery;

    if (def.path === '/api/v1/quotes' && def.method === 'post') req.body = { schema: CreateQuoteBody };
    if (def.path.startsWith('/api/v1/quotes/') && ['post', 'put'].includes(def.method)) req.body = { schema: GenericBody };
    if (def.path === '/api/v1/quotes/{id}' && def.method === 'put') req.body = { schema: UpdateQuoteBody };
    if (def.path === '/api/v1/quotes/{id}/items' && def.method === 'post') req.body = { schema: QuoteItemBody };
    if (def.path === '/api/v1/quotes/{id}/items/{itemId}' && def.method === 'put') req.body = { schema: QuoteItemBody };
    if (def.path === '/api/v1/quotes/{id}/convert') req.body = { schema: ConvertQuoteBody };
    if (def.path === '/api/v1/quotes/import-ordered') req.body = { schema: ImportOrderedQuoteBody };
    // Command with no body; anything sent is ignored.
    if (def.path === '/api/v1/quotes/{id}/archive') delete req.body;

    if (def.path === '/api/v1/contracts' && def.method === 'post') req.body = { schema: CreateContractBody };
    if (def.path === '/api/v1/contracts/{contractId}' && ['put', 'patch'].includes(def.method)) req.body = { schema: UpdateContractBody };
    if (def.path === '/api/v1/contracts/{contractId}/assignments' && def.method === 'post') req.body = { schema: CreateAssignmentBody };
    if (def.path === '/api/v1/contracts/{contractId}/assignments/{clientContractId}' && ['put', 'patch'].includes(def.method)) req.body = { schema: UpdateAssignmentBody };
    if (def.path === '/api/v1/contract-templates/{templateId}/lines/{templateLineId}' && ['put', 'patch'].includes(def.method)) {
      req.body = { schema: UpdateContractTemplateLineBody };
    }
    if (def.path === '/api/v1/contracts/{contractId}/contract-lines') {
      req.body = {
        schema: zOpenApi.object({
          contract_line_id: zOpenApi.string().guid(),
          custom_rate: zOpenApi.number().optional(),
          // A template line that bills on the client's schedule at a frequency
          // the client's cycle does not match needs an explicit answer: the
          // engine bills one client period at a time and would otherwise charge
          // the full rate every client period. Omitting it on such a copy is a
          // 400 describing both options.
          divergent_frequency_resolution: zOpenApi
            .enum(['contract-cadence', 'client-period'])
            .optional(),
          billing_profile_id: zOpenApi.string().guid().nullable().optional().describe(LINE_BILLING_PROFILE_DESCRIPTION),
        }),
      };
    }

    return req;
  }

  function responsesFor(def: Def) {
    const responses: Record<number, any> = {
      400: { description: 'Validation or request parsing failure.', schema: ApiError },
      401: { description: 'API key missing/invalid or associated user missing.', schema: ApiError },
      403: { description: `RBAC denied for ${def.family} resource action.`, schema: ApiError },
      500: { description: 'Unexpected controller/service failure.', schema: ApiError },
    };

    if (def.path === '/api/v1/quotes' && def.method === 'get') {
      responses[200] = { description: 'Paginated quotes returned.', schema: ApiPaginated };
      return responses;
    }
    if (def.path === '/api/v1/contracts' && def.method === 'get') {
      responses[200] = { description: 'Paginated contracts returned.', schema: ApiPaginatedContracts };
      return responses;
    }
    if (def.path === '/api/v1/contract-templates' && def.method === 'get') {
      responses[200] = { description: 'Paginated contract templates returned.', schema: ApiPaginated };
      return responses;
    }

    responses[200] = { description: 'Operation succeeded.', schema: ApiSuccess };
    if (def.path === '/api/v1/contracts/{contractId}/billing-trace') {
      responses[200] = { description: 'Billing profile and invoice of every active line.', schema: ContractBillingTraceResponse };
      responses[409] = { description: 'The contract or a line points at a billing profile of a different client.', schema: ApiError };
    }

    if (def.family === 'contract' && (def.method === 'put' || def.method === 'patch' || def.method === 'delete' || def.method === 'post')) {
      responses[409] = { description: 'Conflicts with current state (invoices exist, already assigned, mixed currency).', schema: ApiError };
      responses[422] = { description: 'Refused by business rule (system-managed contract).', schema: ApiError };
    }

    if (def.method === 'post') responses[201] = { description: 'Create-like operation succeeded.', schema: ApiSuccess };
    if (def.method === 'delete') responses[204] = { description: 'Delete-like operation can return no content.', emptyBody: true };

    if (def.path === '/api/v1/quotes/{id}/convert') {
      responses[201] = { description: 'Converted; the ids of the created records.', schema: ConvertQuoteResult };
      responses[409] = { description: 'The quote is not accepted, or has nothing to convert to this target.', schema: ApiError };
    }
    if (def.path === '/api/v1/quotes/import-ordered') {
      responses[200] = { description: 'The quote was imported before; the first result, with any unfinished step completed now.', schema: ImportOrderedQuoteResult };
      responses[201] = { description: 'Imported.', schema: ImportOrderedQuoteResult };
      responses[404] = { description: 'A named record does not exist or is not visible to the API key.', schema: ApiError };
      responses[409] = { description: 'Conflict: a SKU matches several catalog items, or the opportunity has accepted quotes in another currency.', schema: ApiError };
    }
    if (def.path === '/api/v1/quotes/{id}' && def.method === 'put') {
      responses[200] = { description: 'Quote updated.', schema: UpdateQuoteResult };
      responses[409] = { description: 'client_id differs from that of a quote that is no longer a draft. Nothing is written.', schema: ApiError };
    }
    if (def.path === '/api/v1/quotes/{id}/archive') {
      responses[409] = {
        description: 'Quote status does not allow archiving; only draft, cancelled, rejected and expired quotes can be archived.',
        schema: ApiError,
      };
    }
    if (def.path === '/api/v1/quotes/{id}' && def.method === 'delete') {
      responses[409] = {
        description: 'DEPENDENCIES_EXIST: blocking records remain. error.details.dependencies names each blocking record type with its count, and error.details.alternatives offers Archive (POST /api/v1/quotes/{id}/archive).',
        schema: ApiError,
      };
    }
    if (
      def.path.includes('{id}')
      || def.path.includes('{itemId}')
      || def.path.includes('{contractId}')
      || def.path.includes('{contractLineId}')
      || def.path.includes('{templateId}')
      || def.path.includes('{templateLineId}')
    ) {
      responses[404] = { description: 'Target record not found.', schema: ApiError };
    }

    return responses;
  }

  for (const def of defs) {
    const extensions: Record<string, unknown> = {
      'x-tenant-scoped': true,
      'x-auth-mechanism': 'x-api-key validated in ApiBaseController.authenticate() or route middleware before handler',
      'x-tenant-header': 'x-tenant-id (optional; inferred from API key when omitted)',
      'x-rbac-resource': def.family === 'quote' ? 'quote' : 'contract_line',
    };

    if (def.family === 'quote') {
      extensions['x-read-authorization-resource'] = 'billing';
    }

    if (def.family === 'contract') {
      extensions['x-controller-origin'] = 'ApiContractLineController (v2) mounted under v1 routes';
      extensions['x-request-context-wiring-gap'] = 'Controller requires req.context via requireRequestContext(req); v1 route lacks explicit withApiKeyAuth wrapper.';
    }

    registry.registerRoute({
      method: def.method,
      path: def.path,
      summary: def.summary,
      description: def.description,
      tags: [tag],
      security: [{ ApiKeyAuth: [] }],
      request: requestFor(def),
      responses: responsesFor(def),
      extensions,
      edition: 'both',
    });
  }
}
