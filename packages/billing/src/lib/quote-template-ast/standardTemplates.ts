import type { TemplateAst, TemplateDocumentNode, TemplateNode } from '@alga-psa/types';
import { DEFAULT_INVOICE_PRINT_SETTINGS, TEMPLATE_AST_VERSION } from '@alga-psa/types';

import { buildQuoteTemplateBindings } from './bindings';

const cloneAst = (ast: TemplateAst): TemplateAst =>
  JSON.parse(JSON.stringify(ast)) as TemplateAst;

type QuoteColumnShape = {
  id: string;
  value: { type: 'path'; path: string };
  style?: unknown;
  lines?: unknown[];
};

const QUOTE_ITEM_DESCRIPTION_LINE = {
  id: 'item-description',
  value: { type: 'path', path: 'description' },
  style: { inline: { fontWeight: 600, lineHeight: 1.3 } },
};

const QUOTE_CATALOG_DESCRIPTION_LINE = {
  id: 'catalog-description',
  value: { type: 'path', path: 'catalog_description' },
  style: { inline: { color: '#4b5563', fontSize: '12px', lineHeight: 1.4 } },
};

/**
 * Row marker for optional lines ("Optional (included)" for a selected add-on
 * that counts toward the total; "Optional (if selected)" for a pending one).
 * Empty for required rows, so the line collapses.
 */
const QUOTE_OPTIONAL_MARKER_LINE = {
  id: 'optional-marker',
  value: { type: 'path', path: 'optional_label' },
  style: { inline: { color: '#7c45d3', fontSize: '11px', fontWeight: 600, lineHeight: 1.4 } },
  // Annotates the row; never replaces a custom row's description.
  supplemental: true,
};

/**
 * Standard quote line tables show the editable line `description` above the
 * catalog description in one cell. Binding the first line to `service_name`
 * (ticket alga-2026-0002902) hid every per-item edit, because the flat `value`
 * only renders when no line resolves. Unedited catalog rows read the same as
 * before: `QuoteItem.create` defaults `description` to the service name. The
 * renderer drops a line repeating text already shown in the cell, so
 * `catalog_description` appears only when it differs. The legacy single `value`
 * stays as the cell fallback for pre-snapshot rows.
 */
const withItemDescriptionLines = <T extends QuoteColumnShape>(column: T): T =>
  column.id === 'description' && column.value.type === 'path' && column.value.path === 'description'
    ? { ...column, lines: [QUOTE_ITEM_DESCRIPTION_LINE, QUOTE_CATALOG_DESCRIPTION_LINE] }
    : column;

/** Description lines plus the optional-row marker (base bands of the grouped layout). */
const withItemDescriptionAndOptionalLines = <T extends QuoteColumnShape>(column: T): T =>
  column.id === 'description' && column.value.type === 'path' && column.value.path === 'description'
    ? { ...column, lines: [QUOTE_ITEM_DESCRIPTION_LINE, QUOTE_CATALOG_DESCRIPTION_LINE, QUOTE_OPTIONAL_MARKER_LINE] }
    : column;

/**
 * Standard Quote Default — clean, professional layout with logo, party blocks,
 * line items table, totals, terms, and signature block.
 */
const buildStandardQuoteDefaultAst = (): TemplateAst => ({
  kind: 'invoice-template-ast',
  version: TEMPLATE_AST_VERSION,
  metadata: {
    templateName: 'Standard Quote Default',
    printSettings: DEFAULT_INVOICE_PRINT_SETTINGS,
  },
  bindings: buildQuoteTemplateBindings(),
  layout: {
    id: 'root',
    type: 'document',
    children: [
      // ── Header: logo + quote meta card ────────────────────────────
      {
        id: 'header-top',
        type: 'stack',
        direction: 'row',
        style: { inline: { justifyContent: 'space-between', alignItems: 'flex-start', gap: '24px', margin: '0 0 20px 0' } },
        children: [
          {
            id: 'issuer-brand',
            type: 'stack',
            direction: 'column',
            style: { inline: { gap: '6px' } },
            children: [
              {
                id: 'issuer-logo',
                type: 'image',
                src: { type: 'binding', bindingId: 'tenantLogo' },
                alt: { type: 'template', template: '{{name}} logo', args: { name: { type: 'binding', bindingId: 'tenantName' } } },
                style: { inline: { width: '180px', maxHeight: '72px', margin: '0 0 6px 0', objectFit: 'contain', objectPosition: 'left' } },
              },
              {
                id: 'issuer-name',
                type: 'text',
                content: { type: 'binding', bindingId: 'tenantName' },
                style: { inline: { fontSize: '18px', fontWeight: 700, lineHeight: 1.2 } },
              },
              {
                id: 'issuer-address',
                type: 'text',
                content: { type: 'binding', bindingId: 'tenantAddress' },
                style: { inline: { color: '#4b5563', lineHeight: 1.4 } },
              },
            ],
          },
          {
            id: 'quote-meta-card',
            type: 'stack',
            direction: 'column',
            style: { inline: { minWidth: '280px', border: '1px solid #d1d5db', borderRadius: '10px', padding: '14px 16px', backgroundColor: '#f9fafb', gap: '6px' } },
            children: [
              { id: 'quote-title', type: 'text', content: { type: 'i18n', i18nKey: 'labels.quoteTitle', defaultValue: 'QUOTE' }, style: { inline: { fontSize: '22px', fontWeight: 700, margin: '0 0 4px 0', lineHeight: 1.1 } } },
              { id: 'quote-number', type: 'field', label: { i18nKey: 'labels.quoteNumber', defaultValue: 'Quote #' }, binding: { bindingId: 'quoteNumber' }, style: { inline: { justifyContent: 'space-between' } } },
              { id: 'quote-date', type: 'field', label: { i18nKey: 'labels.date', defaultValue: 'Date' }, binding: { bindingId: 'quoteDate' }, format: 'date', style: { inline: { justifyContent: 'space-between' } } },
              { id: 'valid-until', type: 'field', label: { i18nKey: 'labels.validUntil', defaultValue: 'Valid Until' }, binding: { bindingId: 'validUntil' }, format: 'date', style: { inline: { justifyContent: 'space-between' } } },
              { id: 'po-number', type: 'field', label: { i18nKey: 'labels.poNumber', defaultValue: 'PO #' }, binding: { bindingId: 'poNumber' }, emptyValue: '-', style: { inline: { justifyContent: 'space-between' } } },
            ],
          },
        ],
      },
      // ── Divider ────────────────────────────────────────────────────
      { id: 'header-divider', type: 'divider', style: { inline: { margin: '0 0 20px 0' } } },
      // ── Party blocks: From / Prepared For ─────────────────────────
      {
        id: 'party-blocks',
        type: 'stack',
        direction: 'row',
        style: { inline: { gap: '24px', margin: '0 0 20px 0' } },
        children: [
          {
            id: 'from-card',
            type: 'stack',
            direction: 'column',
            style: { inline: { flex: '1', gap: '4px', border: '1px solid #e5e7eb', borderRadius: '10px', padding: '12px 14px' } },
            children: [
              { id: 'from-label', type: 'text', content: { type: 'i18n', i18nKey: 'labels.from', defaultValue: 'From' }, style: { inline: { color: '#6b7280', fontSize: '12px', fontWeight: 700, margin: '0 0 2px 0' } } },
              { id: 'from-name', type: 'text', content: { type: 'binding', bindingId: 'tenantName' }, style: { inline: { fontSize: '15px', fontWeight: 600, lineHeight: 1.3 } } },
              { id: 'from-address', type: 'text', content: { type: 'binding', bindingId: 'tenantAddress' }, style: { inline: { color: '#4b5563', lineHeight: 1.4 } } },
            ],
          },
          {
            id: 'prepared-for-card',
            type: 'stack',
            direction: 'column',
            style: { inline: { flex: '1', gap: '4px', border: '1px solid #e5e7eb', borderRadius: '10px', padding: '12px 14px' } },
            children: [
              { id: 'prepared-for-label', type: 'text', content: { type: 'i18n', i18nKey: 'labels.preparedFor', defaultValue: 'Prepared For' }, style: { inline: { color: '#6b7280', fontSize: '12px', fontWeight: 700, margin: '0 0 2px 0' } } },
              { id: 'client-name', type: 'text', content: { type: 'binding', bindingId: 'clientName' }, style: { inline: { fontSize: '15px', fontWeight: 600, lineHeight: 1.3 } } },
              { id: 'client-address', type: 'text', content: { type: 'binding', bindingId: 'clientAddress' }, style: { inline: { color: '#4b5563', lineHeight: 1.4 } } },
              { id: 'contact-name', type: 'text', content: { type: 'binding', bindingId: 'contactName' }, style: { inline: { color: '#4b5563', lineHeight: 1.4 } } },
            ],
          },
        ],
      },
      // ── Quote title & scope ───────────────────────────────────────
      {
        id: 'overview-section',
        type: 'stack',
        direction: 'column',
        style: { inline: { margin: '0 0 20px 0', gap: '8px' } },
        children: [
          { id: 'quote-heading', type: 'text', content: { type: 'binding', bindingId: 'title' }, style: { inline: { fontSize: '18px', fontWeight: 700, lineHeight: 1.3 } } },
          { id: 'scope-text', type: 'text', content: { type: 'binding', bindingId: 'scope' }, style: { inline: { color: '#374151', lineHeight: 1.5 } } },
        ],
      },
      // ── Line items table ──────────────────────────────────────────
      {
        id: 'line-items',
        type: 'dynamic-table',
        style: { inline: { margin: '0 0 16px 0', border: '1px solid #e5e7eb', borderRadius: '10px' } },
        repeat: { sourceBinding: { bindingId: 'lineItems' }, itemBinding: 'item' },
        emptyStateText: { i18nKey: 'labels.emptyState.noLineItems', defaultValue: 'No line items' },
        columns: [
          withItemDescriptionLines({ id: 'description', header: { i18nKey: 'labels.description', defaultValue: 'Description' }, value: { type: 'path', path: 'description' }, style: { inline: { width: '50%' } } }),
          { id: 'quantity', header: { i18nKey: 'labels.qty', defaultValue: 'Qty' }, value: { type: 'path', path: 'quantity' }, format: 'number', style: { inline: { textAlign: 'right', width: '14%' } } },
          { id: 'unit-price', header: { i18nKey: 'labels.rate', defaultValue: 'Rate' }, value: { type: 'path', path: 'unit_price' }, format: 'currency', style: { inline: { textAlign: 'right', width: '18%' } } },
          { id: 'amount', header: { i18nKey: 'labels.amount', defaultValue: 'Amount' }, value: { type: 'path', path: 'total_price' }, format: 'currency', style: { inline: { textAlign: 'right', width: '18%' } } },
        ],
      },
      // ── Totals (right-aligned card) ───────────────────────────────
      {
        id: 'totals-wrap',
        type: 'stack',
        direction: 'row',
        style: { inline: { justifyContent: 'flex-end', margin: '0 0 24px 0' } },
        children: [
          {
            id: 'totals',
            type: 'totals',
            style: { inline: { width: '300px', border: '1px solid #e5e7eb', borderRadius: '10px', padding: '10px 12px', backgroundColor: '#f9fafb' } },
            sourceBinding: { bindingId: 'lineItems' },
            rows: [
              { id: 'subtotal', label: { i18nKey: 'labels.subtotal', defaultValue: 'Subtotal' }, value: { type: 'binding', bindingId: 'subtotal' }, format: 'currency' },
              { id: 'discounts', label: { i18nKey: 'labels.discounts', defaultValue: 'Discounts' }, value: { type: 'binding', bindingId: 'discountTotal' }, format: 'currency' },
              { id: 'tax', label: { i18nKey: 'labels.tax', defaultValue: 'Tax' }, value: { type: 'binding', bindingId: 'tax' }, format: 'currency' },
              { id: 'grand-total', label: { i18nKey: 'labels.total', defaultValue: 'Total' }, value: { type: 'binding', bindingId: 'total' }, format: 'currency', emphasize: true },
            ],
          },
        ],
      },
      // ── Client notes ──────────────────────────────────────────────
      {
        id: 'client-notes-section',
        type: 'section',
        title: { i18nKey: 'labels.notes', defaultValue: 'Notes' },
        children: [
          { id: 'client-notes-copy', type: 'text', content: { type: 'binding', bindingId: 'clientNotes' }, style: { inline: { color: '#374151', lineHeight: 1.5 } } },
        ],
      },
      // ── Terms & Conditions ────────────────────────────────────────
      {
        id: 'terms-section',
        type: 'section',
        title: { i18nKey: 'labels.termsAndConditions', defaultValue: 'Terms & Conditions' },
        children: [
          { id: 'terms-copy', type: 'richText', content: { type: 'binding', bindingId: 'termsAndConditionsRich' }, style: { inline: { color: '#374151', lineHeight: 1.5, fontSize: '13px' } } },
        ],
      },
      // ── Signature block ───────────────────────────────────────────
      {
        id: 'signature-block',
        type: 'stack',
        direction: 'row',
        style: { inline: { gap: '48px', margin: '40px 0 0 0' } },
        children: [
          {
            id: 'sig-client',
            type: 'stack',
            direction: 'column',
            style: { inline: { flex: '1', gap: '4px' } },
            children: [
              { id: 'sig-client-label', type: 'text', content: { type: 'i18n', i18nKey: 'labels.acceptedBy', defaultValue: 'Accepted By' }, style: { inline: { color: '#6b7280', fontSize: '12px', fontWeight: 700 } } },
              { id: 'sig-client-line', type: 'divider', style: { inline: { margin: '24px 0 4px 0', borderColor: '#000' } } },
              { id: 'sig-client-name', type: 'text', content: { type: 'binding', bindingId: 'acceptedByName' }, style: { inline: { color: '#9ca3af', fontSize: '12px' } } },
              { id: 'sig-client-date-line', type: 'divider', style: { inline: { margin: '20px 0 4px 0', borderColor: '#000' } } },
              { id: 'sig-client-date', type: 'text', content: { type: 'binding', bindingId: 'acceptedAt' }, style: { inline: { color: '#9ca3af', fontSize: '12px' } } },
            ],
          },
          {
            id: 'sig-issuer',
            type: 'stack',
            direction: 'column',
            style: { inline: { flex: '1', gap: '4px' } },
            children: [
              { id: 'sig-issuer-label', type: 'text', content: { type: 'i18n', i18nKey: 'labels.authorizedBy', defaultValue: 'Authorized By' }, style: { inline: { color: '#6b7280', fontSize: '12px', fontWeight: 700 } } },
              { id: 'sig-issuer-line', type: 'divider', style: { inline: { margin: '24px 0 4px 0', borderColor: '#000' } } },
              { id: 'sig-issuer-name', type: 'text', content: { type: 'i18n', i18nKey: 'labels.signature', defaultValue: 'Signature' }, style: { inline: { color: '#9ca3af', fontSize: '12px' } } },
              { id: 'sig-issuer-date-line', type: 'divider', style: { inline: { margin: '20px 0 4px 0', borderColor: '#000' } } },
              { id: 'sig-issuer-date', type: 'text', content: { type: 'i18n', i18nKey: 'labels.date', defaultValue: 'Date' }, style: { inline: { color: '#9ca3af', fontSize: '12px' } } },
            ],
          },
        ],
      },
    ],
  },
});

/**
 * Standard Quote Detailed — includes phases, optional/recurring flags,
 * PO number, version, and a more detailed line items table.
 */
const buildStandardQuoteDetailedAst = (): TemplateAst => ({
  kind: 'invoice-template-ast',
  version: TEMPLATE_AST_VERSION,
  metadata: {
    templateName: 'Standard Quote Detailed',
    printSettings: DEFAULT_INVOICE_PRINT_SETTINGS,
  },
  bindings: buildQuoteTemplateBindings(),
  layout: {
    id: 'root',
    type: 'document',
    children: [
      // ── Header: logo + quote meta card ────────────────────────────
      {
        id: 'header-top',
        type: 'stack',
        direction: 'row',
        style: { inline: { justifyContent: 'space-between', alignItems: 'flex-start', gap: '24px', margin: '0 0 20px 0' } },
        children: [
          {
            id: 'issuer-brand',
            type: 'stack',
            direction: 'column',
            style: { inline: { gap: '6px' } },
            children: [
              {
                id: 'issuer-logo',
                type: 'image',
                src: { type: 'binding', bindingId: 'tenantLogo' },
                alt: { type: 'template', template: '{{name}} logo', args: { name: { type: 'binding', bindingId: 'tenantName' } } },
                style: { inline: { width: '180px', maxHeight: '72px', margin: '0 0 6px 0', objectFit: 'contain', objectPosition: 'left' } },
              },
              { id: 'issuer-name', type: 'text', content: { type: 'binding', bindingId: 'tenantName' }, style: { inline: { fontSize: '18px', fontWeight: 700, lineHeight: 1.2 } } },
              { id: 'issuer-address', type: 'text', content: { type: 'binding', bindingId: 'tenantAddress' }, style: { inline: { color: '#4b5563', lineHeight: 1.4 } } },
            ],
          },
          {
            id: 'quote-meta-card',
            type: 'stack',
            direction: 'column',
            style: { inline: { minWidth: '280px', border: '1px solid #d1d5db', borderRadius: '10px', padding: '14px 16px', backgroundColor: '#f9fafb', gap: '6px' } },
            children: [
              { id: 'quote-title', type: 'text', content: { type: 'i18n', i18nKey: 'labels.quoteTitle', defaultValue: 'QUOTE' }, style: { inline: { fontSize: '22px', fontWeight: 700, margin: '0 0 4px 0', lineHeight: 1.1 } } },
              { id: 'quote-number', type: 'field', label: { i18nKey: 'labels.quoteNumber', defaultValue: 'Quote #' }, binding: { bindingId: 'quoteNumber' }, style: { inline: { justifyContent: 'space-between' } } },
              { id: 'quote-date', type: 'field', label: { i18nKey: 'labels.date', defaultValue: 'Date' }, binding: { bindingId: 'quoteDate' }, format: 'date', style: { inline: { justifyContent: 'space-between' } } },
              { id: 'valid-until', type: 'field', label: { i18nKey: 'labels.validUntil', defaultValue: 'Valid Until' }, binding: { bindingId: 'validUntil' }, format: 'date', style: { inline: { justifyContent: 'space-between' } } },
              { id: 'po-number', type: 'field', label: { i18nKey: 'labels.poNumber', defaultValue: 'PO #' }, binding: { bindingId: 'poNumber' }, emptyValue: '-', style: { inline: { justifyContent: 'space-between' } } },
              { id: 'version', type: 'field', label: { i18nKey: 'labels.version', defaultValue: 'Version' }, binding: { bindingId: 'version' }, style: { inline: { justifyContent: 'space-between' } } },
            ],
          },
        ],
      },
      { id: 'header-divider', type: 'divider', style: { inline: { margin: '0 0 20px 0' } } },
      // ── Party blocks ──────────────────────────────────────────────
      {
        id: 'party-blocks',
        type: 'stack',
        direction: 'row',
        style: { inline: { gap: '24px', margin: '0 0 20px 0' } },
        children: [
          {
            id: 'from-card',
            type: 'stack',
            direction: 'column',
            style: { inline: { flex: '1', gap: '4px', border: '1px solid #e5e7eb', borderRadius: '10px', padding: '12px 14px' } },
            children: [
              { id: 'from-label', type: 'text', content: { type: 'i18n', i18nKey: 'labels.from', defaultValue: 'From' }, style: { inline: { color: '#6b7280', fontSize: '12px', fontWeight: 700, margin: '0 0 2px 0' } } },
              { id: 'from-name', type: 'text', content: { type: 'binding', bindingId: 'tenantName' }, style: { inline: { fontSize: '15px', fontWeight: 600, lineHeight: 1.3 } } },
              { id: 'from-address', type: 'text', content: { type: 'binding', bindingId: 'tenantAddress' }, style: { inline: { color: '#4b5563', lineHeight: 1.4 } } },
            ],
          },
          {
            id: 'prepared-for-card',
            type: 'stack',
            direction: 'column',
            style: { inline: { flex: '1', gap: '4px', border: '1px solid #e5e7eb', borderRadius: '10px', padding: '12px 14px' } },
            children: [
              { id: 'prepared-for-label', type: 'text', content: { type: 'i18n', i18nKey: 'labels.preparedFor', defaultValue: 'Prepared For' }, style: { inline: { color: '#6b7280', fontSize: '12px', fontWeight: 700, margin: '0 0 2px 0' } } },
              { id: 'client-name', type: 'text', content: { type: 'binding', bindingId: 'clientName' }, style: { inline: { fontSize: '15px', fontWeight: 600, lineHeight: 1.3 } } },
              { id: 'client-address', type: 'text', content: { type: 'binding', bindingId: 'clientAddress' }, style: { inline: { color: '#4b5563', lineHeight: 1.4 } } },
              { id: 'contact-name', type: 'text', content: { type: 'binding', bindingId: 'contactName' }, style: { inline: { color: '#4b5563', lineHeight: 1.4 } } },
            ],
          },
        ],
      },
      // ── Overview: title, scope, client notes ──────────────────────
      {
        id: 'overview-section',
        type: 'stack',
        direction: 'column',
        style: { inline: { margin: '0 0 20px 0', gap: '8px' } },
        children: [
          { id: 'quote-heading', type: 'text', content: { type: 'binding', bindingId: 'title' }, style: { inline: { fontSize: '18px', fontWeight: 700, lineHeight: 1.3 } } },
          { id: 'scope-text', type: 'text', content: { type: 'binding', bindingId: 'scope' }, style: { inline: { color: '#374151', lineHeight: 1.5 } } },
          { id: 'client-notes-text', type: 'text', content: { type: 'binding', bindingId: 'clientNotes' }, style: { inline: { color: '#374151', lineHeight: 1.5, fontStyle: 'italic' } } },
        ],
      },
      // ── Phase summary table ───────────────────────────────────────
      {
        id: 'phase-summary',
        type: 'dynamic-table',
        style: { inline: { margin: '0 0 16px 0', border: '1px solid #e5e7eb', borderRadius: '10px' } },
        repeat: { sourceBinding: { bindingId: 'phases' }, itemBinding: 'phase' },
        emptyStateText: { i18nKey: 'labels.emptyState.noPhasesDefined', defaultValue: 'No phases defined' },
        columns: [
          { id: 'phase-name', header: { i18nKey: 'labels.projectPhase', defaultValue: 'Project Phase' }, value: { type: 'path', path: 'name' }, style: { inline: { width: '100%' } } },
        ],
      },
      // ── Detailed line items table ─────────────────────────────────
      {
        id: 'line-items-detailed',
        type: 'dynamic-table',
        style: { inline: { margin: '0 0 16px 0', border: '1px solid #e5e7eb', borderRadius: '10px' } },
        repeat: { sourceBinding: { bindingId: 'lineItems' }, itemBinding: 'item' },
        emptyStateText: { i18nKey: 'labels.emptyState.noLineItems', defaultValue: 'No line items' },
        columns: [
          withItemDescriptionLines({ id: 'description', header: { i18nKey: 'labels.description', defaultValue: 'Description' }, value: { type: 'path', path: 'description' }, style: { inline: { width: '36%' } } }),
          { id: 'phase', header: { i18nKey: 'labels.phase', defaultValue: 'Phase' }, value: { type: 'path', path: 'phase' }, style: { inline: { width: '14%' } } },
          { id: 'optional', header: { i18nKey: 'labels.optional', defaultValue: 'Optional' }, value: { type: 'path', path: 'optional_label' }, style: { inline: { width: '8%', textAlign: 'center' } } },
          { id: 'recurring', header: { i18nKey: 'labels.recurring', defaultValue: 'Recurring' }, value: { type: 'path', path: 'is_recurring' }, style: { inline: { width: '8%', textAlign: 'center' } } },
          { id: 'quantity', header: { i18nKey: 'labels.qty', defaultValue: 'Qty' }, value: { type: 'path', path: 'quantity' }, format: 'number', style: { inline: { textAlign: 'right', width: '8%' } } },
          { id: 'unit-price', header: { i18nKey: 'labels.rate', defaultValue: 'Rate' }, value: { type: 'path', path: 'unit_price' }, format: 'currency', style: { inline: { textAlign: 'right', width: '13%' } } },
          { id: 'amount', header: { i18nKey: 'labels.amount', defaultValue: 'Amount' }, value: { type: 'path', path: 'total_price' }, format: 'currency', style: { inline: { textAlign: 'right', width: '13%' } } },
        ],
      },
      // ── Totals ────────────────────────────────────────────────────
      {
        id: 'totals-wrap',
        type: 'stack',
        direction: 'row',
        style: { inline: { justifyContent: 'flex-end', margin: '0 0 24px 0' } },
        children: [
          {
            id: 'totals',
            type: 'totals',
            style: { inline: { width: '300px', border: '1px solid #e5e7eb', borderRadius: '10px', padding: '10px 12px', backgroundColor: '#f9fafb' } },
            sourceBinding: { bindingId: 'lineItems' },
            rows: [
              { id: 'subtotal', label: { i18nKey: 'labels.subtotal', defaultValue: 'Subtotal' }, value: { type: 'binding', bindingId: 'subtotal' }, format: 'currency' },
              { id: 'discounts', label: { i18nKey: 'labels.discounts', defaultValue: 'Discounts' }, value: { type: 'binding', bindingId: 'discountTotal' }, format: 'currency' },
              { id: 'tax', label: { i18nKey: 'labels.tax', defaultValue: 'Tax' }, value: { type: 'binding', bindingId: 'tax' }, format: 'currency' },
              { id: 'grand-total', label: { i18nKey: 'labels.total', defaultValue: 'Total' }, value: { type: 'binding', bindingId: 'total' }, format: 'currency', emphasize: true },
            ],
          },
        ],
      },
      // ── Terms & Conditions ────────────────────────────────────────
      {
        id: 'terms-section',
        type: 'section',
        title: { i18nKey: 'labels.termsAndConditions', defaultValue: 'Terms & Conditions' },
        children: [
          { id: 'terms-copy', type: 'richText', content: { type: 'binding', bindingId: 'termsAndConditionsRich' }, style: { inline: { color: '#374151', lineHeight: 1.5, fontSize: '13px' } } },
        ],
      },
      // ── Signature block ───────────────────────────────────────────
      {
        id: 'signature-block',
        type: 'stack',
        direction: 'row',
        style: { inline: { gap: '48px', margin: '40px 0 0 0' } },
        children: [
          {
            id: 'sig-client',
            type: 'stack',
            direction: 'column',
            style: { inline: { flex: '1', gap: '4px' } },
            children: [
              { id: 'sig-client-label', type: 'text', content: { type: 'i18n', i18nKey: 'labels.acceptedBy', defaultValue: 'Accepted By' }, style: { inline: { color: '#6b7280', fontSize: '12px', fontWeight: 700 } } },
              { id: 'sig-client-line', type: 'divider', style: { inline: { margin: '24px 0 4px 0', borderColor: '#000' } } },
              { id: 'sig-client-name', type: 'text', content: { type: 'binding', bindingId: 'acceptedByName' }, style: { inline: { color: '#9ca3af', fontSize: '12px' } } },
              { id: 'sig-client-date-line', type: 'divider', style: { inline: { margin: '20px 0 4px 0', borderColor: '#000' } } },
              { id: 'sig-client-date', type: 'text', content: { type: 'binding', bindingId: 'acceptedAt' }, style: { inline: { color: '#9ca3af', fontSize: '12px' } } },
            ],
          },
          {
            id: 'sig-issuer',
            type: 'stack',
            direction: 'column',
            style: { inline: { flex: '1', gap: '4px' } },
            children: [
              { id: 'sig-issuer-label', type: 'text', content: { type: 'i18n', i18nKey: 'labels.authorizedBy', defaultValue: 'Authorized By' }, style: { inline: { color: '#6b7280', fontSize: '12px', fontWeight: 700 } } },
              { id: 'sig-issuer-line', type: 'divider', style: { inline: { margin: '24px 0 4px 0', borderColor: '#000' } } },
              { id: 'sig-issuer-name', type: 'text', content: { type: 'i18n', i18nKey: 'labels.signature', defaultValue: 'Signature' }, style: { inline: { color: '#9ca3af', fontSize: '12px' } } },
              { id: 'sig-issuer-date-line', type: 'divider', style: { inline: { margin: '20px 0 4px 0', borderColor: '#000' } } },
              { id: 'sig-issuer-date', type: 'text', content: { type: 'i18n', i18nKey: 'labels.date', defaultValue: 'Date' }, style: { inline: { color: '#9ca3af', fontSize: '12px' } } },
            ],
          },
        ],
      },
    ],
  },
});

/**
 * Standard Quote Grouped — separates line items into Monthly and One-time
 * sections with independent subtotals, tax, and totals for each group.
 */
const buildStandardQuoteGroupedAst = (): TemplateAst => ({
  kind: 'invoice-template-ast',
  version: TEMPLATE_AST_VERSION,
  metadata: {
    templateName: 'Standard Quote Grouped',
    printSettings: DEFAULT_INVOICE_PRINT_SETTINGS,
  },
  bindings: buildQuoteTemplateBindings(),
  layout: {
    id: 'root',
    type: 'document',
    children: [
      // ── Header: logo + quote meta card ────────────────────────────
      {
        id: 'header-top',
        type: 'stack',
        direction: 'row',
        style: { inline: { justifyContent: 'space-between', alignItems: 'flex-start', gap: '24px', margin: '0 0 20px 0' } },
        children: [
          {
            id: 'issuer-brand',
            type: 'stack',
            direction: 'column',
            style: { inline: { gap: '6px' } },
            children: [
              {
                id: 'issuer-logo',
                type: 'image',
                src: { type: 'binding', bindingId: 'tenantLogo' },
                alt: { type: 'template', template: '{{name}} logo', args: { name: { type: 'binding', bindingId: 'tenantName' } } },
                style: { inline: { width: '180px', maxHeight: '72px', margin: '0 0 6px 0', objectFit: 'contain', objectPosition: 'left' } },
              },
              { id: 'issuer-name', type: 'text', content: { type: 'binding', bindingId: 'tenantName' }, style: { inline: { fontSize: '18px', fontWeight: 700, lineHeight: 1.2 } } },
              { id: 'issuer-address', type: 'text', content: { type: 'binding', bindingId: 'tenantAddress' }, style: { inline: { color: '#4b5563', lineHeight: 1.4 } } },
            ],
          },
          {
            id: 'quote-meta-card',
            type: 'stack',
            direction: 'column',
            style: { inline: { minWidth: '280px', border: '1px solid #d1d5db', borderRadius: '10px', padding: '14px 16px', backgroundColor: '#f9fafb', gap: '6px' } },
            children: [
              { id: 'quote-title', type: 'text', content: { type: 'i18n', i18nKey: 'labels.quoteTitle', defaultValue: 'QUOTE' }, style: { inline: { fontSize: '22px', fontWeight: 700, margin: '0 0 4px 0', lineHeight: 1.1 } } },
              { id: 'quote-number', type: 'field', label: { i18nKey: 'labels.quoteNumber', defaultValue: 'Quote #' }, binding: { bindingId: 'quoteNumber' }, style: { inline: { justifyContent: 'space-between' } } },
              { id: 'quote-date', type: 'field', label: { i18nKey: 'labels.date', defaultValue: 'Date' }, binding: { bindingId: 'quoteDate' }, format: 'date', style: { inline: { justifyContent: 'space-between' } } },
              { id: 'valid-until', type: 'field', label: { i18nKey: 'labels.validUntil', defaultValue: 'Valid Until' }, binding: { bindingId: 'validUntil' }, format: 'date', style: { inline: { justifyContent: 'space-between' } } },
              { id: 'po-number', type: 'field', label: { i18nKey: 'labels.poNumber', defaultValue: 'PO #' }, binding: { bindingId: 'poNumber' }, emptyValue: '-', style: { inline: { justifyContent: 'space-between' } } },
            ],
          },
        ],
      },
      // ── Divider ────────────────────────────────────────────────────
      { id: 'header-divider', type: 'divider', style: { inline: { margin: '0 0 20px 0' } } },
      // ── Party blocks ──────────────────────────────────────────────
      {
        id: 'party-blocks',
        type: 'stack',
        direction: 'row',
        style: { inline: { gap: '24px', margin: '0 0 20px 0' } },
        children: [
          {
            id: 'from-card',
            type: 'stack',
            direction: 'column',
            style: { inline: { flex: '1', gap: '4px', border: '1px solid #e5e7eb', borderRadius: '10px', padding: '12px 14px' } },
            children: [
              { id: 'from-label', type: 'text', content: { type: 'i18n', i18nKey: 'labels.from', defaultValue: 'From' }, style: { inline: { color: '#6b7280', fontSize: '12px', fontWeight: 700, margin: '0 0 2px 0' } } },
              { id: 'from-name', type: 'text', content: { type: 'binding', bindingId: 'tenantName' }, style: { inline: { fontSize: '15px', fontWeight: 600, lineHeight: 1.3 } } },
              { id: 'from-address', type: 'text', content: { type: 'binding', bindingId: 'tenantAddress' }, style: { inline: { color: '#4b5563', lineHeight: 1.4 } } },
            ],
          },
          {
            id: 'prepared-for-card',
            type: 'stack',
            direction: 'column',
            style: { inline: { flex: '1', gap: '4px', border: '1px solid #e5e7eb', borderRadius: '10px', padding: '12px 14px' } },
            children: [
              { id: 'prepared-for-label', type: 'text', content: { type: 'i18n', i18nKey: 'labels.preparedFor', defaultValue: 'Prepared For' }, style: { inline: { color: '#6b7280', fontSize: '12px', fontWeight: 700, margin: '0 0 2px 0' } } },
              { id: 'client-name', type: 'text', content: { type: 'binding', bindingId: 'clientName' }, style: { inline: { fontSize: '15px', fontWeight: 600, lineHeight: 1.3 } } },
              { id: 'client-address', type: 'text', content: { type: 'binding', bindingId: 'clientAddress' }, style: { inline: { color: '#4b5563', lineHeight: 1.4 } } },
              { id: 'contact-name', type: 'text', content: { type: 'binding', bindingId: 'contactName' }, style: { inline: { color: '#4b5563', lineHeight: 1.4 } } },
            ],
          },
        ],
      },
      // ── Quote title & scope ───────────────────────────────────────
      {
        id: 'overview-section',
        type: 'stack',
        direction: 'column',
        style: { inline: { margin: '0 0 20px 0', gap: '8px' } },
        children: [
          { id: 'quote-heading', type: 'text', content: { type: 'binding', bindingId: 'title' }, style: { inline: { fontSize: '18px', fontWeight: 700, lineHeight: 1.3 } } },
          { id: 'scope-text', type: 'text', content: { type: 'binding', bindingId: 'scope' }, style: { inline: { color: '#374151', lineHeight: 1.5 } } },
        ],
      },
      // ── Per-cadence bands: header + items table + subtotal/tax/total ──
      // One iteration per non-empty cadence, in canonical order (monthly →
      // quarterly → semi-annually → annually → other → one-time). The band
      // name is data-driven (`groups_by_cadence[].name`, localized by the PDF
      // service); the per-band figures are computed by the renderer.
      // Bands flow as blocks (not a flex column): Chromium only honours the
      // keep-with-next / keep-together hints below in block fragmentation, so a
      // band header can never be left alone at the foot of a page or split
      // across one.
      {
        id: 'cadence-bands',
        type: 'stack',
        direction: 'column',
        style: { inline: { display: 'block', margin: '0 0 16px 0' } },
        repeat: { sourceBinding: { bindingId: 'groupsByCadence' }, itemBinding: 'group' },
        children: [
          {
            id: 'cadence-band-header',
            type: 'stack',
            direction: 'column',
            style: { inline: { gap: '2px', backgroundColor: '#7c45d3', color: '#ffffff', padding: '6px 12px', borderRadius: '6px 6px 0 0', breakInside: 'avoid', breakAfter: 'avoid' } },
            children: [
              { id: 'cadence-band-name', type: 'text', content: { type: 'path', path: 'name' }, style: { inline: { fontSize: '14px', fontWeight: 700, color: '#ffffff' } } },
            ],
          },
          {
            id: 'cadence-band-items',
            type: 'dynamic-table',
            style: { inline: { margin: '0', border: '1px solid #e5e7eb', borderRadius: '0' } },
            headerStyle: { inline: { backgroundColor: '#7c45d3', color: '#ffffff' } },
            repeat: { sourceBinding: { bindingId: 'group.items' }, itemBinding: 'item' },
            emptyStateText: { i18nKey: 'labels.emptyState.noLineItems', defaultValue: 'No line items' },
            columns: [
              withItemDescriptionAndOptionalLines({ id: 'description', header: { i18nKey: 'labels.description', defaultValue: 'Description' }, value: { type: 'path', path: 'description' }, style: { inline: { width: '50%' } } }),
              { id: 'quantity', header: { i18nKey: 'labels.qty', defaultValue: 'Qty' }, value: { type: 'path', path: 'quantity' }, format: 'number', style: { inline: { textAlign: 'right', width: '14%' } } },
              { id: 'unit-price', header: { i18nKey: 'labels.price', defaultValue: 'Price' }, value: { type: 'path', path: 'unit_price' }, format: 'currency', style: { inline: { textAlign: 'right', width: '18%' } } },
              { id: 'amount', header: { i18nKey: 'labels.amount', defaultValue: 'Amount' }, value: { type: 'path', path: 'total_price' }, format: 'currency', style: { inline: { textAlign: 'right', width: '18%' } } },
            ],
          },
          {
            id: 'cadence-band-totals',
            type: 'stack',
            direction: 'column',
            style: { inline: { padding: '6px 12px', backgroundColor: '#f9fafb', borderRadius: '0 0 6px 6px', gap: '2px', margin: '0 0 8px 0', breakInside: 'avoid' } },
            children: [
              {
                id: 'cadence-band-subtotal',
                type: 'stack',
                direction: 'row',
                style: { inline: { justifyContent: 'space-between' } },
                children: [
                  { id: 'cadence-band-subtotal-label', type: 'text', content: { type: 'i18n', i18nKey: 'labels.subtotal', defaultValue: 'Subtotal' }, style: { inline: { fontWeight: 600 } } },
                  { id: 'cadence-band-subtotal-value', type: 'text', content: { type: 'path', path: 'subtotal|currency' }, style: { inline: { fontWeight: 600, textAlign: 'right' } } },
                ],
              },
              {
                id: 'cadence-band-tax',
                type: 'stack',
                direction: 'row',
                style: { inline: { justifyContent: 'space-between' } },
                children: [
                  { id: 'cadence-band-tax-label', type: 'text', content: { type: 'i18n', i18nKey: 'labels.tax', defaultValue: 'Tax' }, style: { inline: { color: '#4b5563' } } },
                  { id: 'cadence-band-tax-value', type: 'text', content: { type: 'path', path: 'tax|currency' }, style: { inline: { color: '#4b5563', textAlign: 'right' } } },
                ],
              },
              {
                id: 'cadence-band-total',
                type: 'stack',
                direction: 'row',
                style: { inline: { justifyContent: 'space-between' } },
                children: [
                  { id: 'cadence-band-total-label', type: 'text', content: { type: 'path', path: 'total_label' }, style: { inline: { fontWeight: 700 } } },
                  { id: 'cadence-band-total-value', type: 'text', content: { type: 'path', path: 'total|currency' }, style: { inline: { fontWeight: 700, textAlign: 'right' } } },
                ],
              },
            ],
          },
        ],
      },
      // ── Optional (if selected) bands ──────────────────────────────
      // Only cadences that actually carry optional items iterate here, so an
      // empty optional section is never rendered. Optional amounts are
      // excluded from every base/required total.
      {
        id: 'cadence-optional-bands',
        type: 'stack',
        direction: 'column',
        style: { inline: { display: 'block', margin: '0 0 16px 0' } },
        repeat: { sourceBinding: { bindingId: 'groupsByCadenceWithOptionals' }, itemBinding: 'group' },
        children: [
          {
            id: 'cadence-optional-header',
            type: 'stack',
            direction: 'row',
            style: { inline: { justifyContent: 'space-between', alignItems: 'baseline', backgroundColor: '#f3f4f6', border: '1px solid #e5e7eb', borderRadius: '6px 6px 0 0', padding: '6px 12px', breakInside: 'avoid', breakAfter: 'avoid' } },
            children: [
              { id: 'cadence-optional-name', type: 'text', content: { type: 'path', path: 'name' }, style: { inline: { fontSize: '13px', fontWeight: 700 } } },
              { id: 'cadence-optional-label', type: 'text', content: { type: 'i18n', i18nKey: 'labels.optionalSection', defaultValue: 'Optional (if selected)' }, style: { inline: { fontSize: '12px', color: '#6b7280' } } },
            ],
          },
          {
            id: 'cadence-optional-items',
            type: 'dynamic-table',
            style: { inline: { margin: '0', border: '1px solid #e5e7eb', borderRadius: '0' } },
            repeat: { sourceBinding: { bindingId: 'group.optional_items' }, itemBinding: 'item' },
            emptyStateText: { i18nKey: 'labels.emptyState.noLineItems', defaultValue: 'No line items' },
            columns: [
              withItemDescriptionLines({ id: 'description', header: { i18nKey: 'labels.description', defaultValue: 'Description' }, value: { type: 'path', path: 'description' }, style: { inline: { width: '50%' } } }),
              { id: 'quantity', header: { i18nKey: 'labels.qty', defaultValue: 'Qty' }, value: { type: 'path', path: 'quantity' }, format: 'number', style: { inline: { textAlign: 'right', width: '14%' } } },
              { id: 'unit-price', header: { i18nKey: 'labels.price', defaultValue: 'Price' }, value: { type: 'path', path: 'unit_price' }, format: 'currency', style: { inline: { textAlign: 'right', width: '18%' } } },
              { id: 'amount', header: { i18nKey: 'labels.amount', defaultValue: 'Amount' }, value: { type: 'path', path: 'total_price' }, format: 'currency', style: { inline: { textAlign: 'right', width: '18%' } } },
            ],
          },
          {
            id: 'cadence-optional-subtotal',
            type: 'stack',
            direction: 'row',
            style: { inline: { justifyContent: 'space-between', padding: '6px 12px', backgroundColor: '#f9fafb', borderRadius: '0 0 6px 6px', margin: '0 0 8px 0', breakInside: 'avoid' } },
            children: [
              { id: 'cadence-optional-subtotal-label', type: 'text', content: { type: 'i18n', i18nKey: 'labels.optionalSubtotal', defaultValue: 'Optional Subtotal' }, style: { inline: { fontWeight: 600 } } },
              { id: 'cadence-optional-subtotal-value', type: 'text', content: { type: 'path', path: 'optional_subtotal|currency' }, style: { inline: { fontWeight: 600, textAlign: 'right' } } },
            ],
          },
        ],
      },
      // ── Notes + Totals side-by-side ───────────────────────────────
      {
        id: 'notes-totals-row',
        type: 'stack',
        direction: 'row',
        style: { inline: { gap: '24px', margin: '0 0 24px 0', alignItems: 'flex-start', breakInside: 'avoid' } },
        children: [
          {
            id: 'notes-card',
            type: 'stack',
            direction: 'column',
            style: { inline: { flex: '1', border: '1px solid #e5e7eb', borderRadius: '10px', padding: '12px 14px', minHeight: '80px' } },
            children: [
              { id: 'notes-label', type: 'text', content: { type: 'i18n', i18nKey: 'labels.notes', defaultValue: 'Notes' }, style: { inline: { fontWeight: 700, fontSize: '14px', margin: '0 0 6px 0' } } },
              { id: 'client-notes-text', type: 'text', content: { type: 'binding', bindingId: 'clientNotes' }, style: { inline: { color: '#374151', lineHeight: 1.5 } } },
            ],
          },
          {
            id: 'totals',
            type: 'totals',
            style: { inline: { flex: '1', border: '1px solid #e5e7eb', borderRadius: '10px', padding: '10px 12px', backgroundColor: '#f9fafb' } },
            sourceBinding: { bindingId: 'lineItems' },
            rows: [
              { id: 'subtotal', label: { i18nKey: 'labels.subtotal', defaultValue: 'Subtotal' }, value: { type: 'binding', bindingId: 'subtotal' }, format: 'currency' },
              { id: 'discounts', label: { i18nKey: 'labels.discounts', defaultValue: 'Discounts' }, value: { type: 'binding', bindingId: 'discountTotal' }, format: 'currency' },
              { id: 'tax', label: { i18nKey: 'labels.tax', defaultValue: 'Tax' }, value: { type: 'binding', bindingId: 'tax' }, format: 'currency' },
              { id: 'grand-total', label: { i18nKey: 'labels.total', defaultValue: 'Total' }, value: { type: 'binding', bindingId: 'total' }, format: 'currency', emphasize: true, style: { inline: { backgroundColor: '#7c45d3', color: '#ffffff', padding: '4px 6px', borderRadius: '4px', margin: '2px 0' } } },
              { id: 'optional-total', label: { i18nKey: 'labels.optionalTotal', defaultValue: 'Optional if selected' }, value: { type: 'binding', bindingId: 'optionalTotal' }, format: 'currency', hideWhenZero: true },
            ],
          },
        ],
      },
      // ── Terms & Conditions ────────────────────────────────────────
      {
        id: 'terms-section',
        type: 'section',
        title: { i18nKey: 'labels.termsAndConditions', defaultValue: 'Terms & Conditions' },
        children: [
          { id: 'terms-copy', type: 'richText', content: { type: 'binding', bindingId: 'termsAndConditionsRich' }, style: { inline: { color: '#374151', lineHeight: 1.5, fontSize: '13px' } } },
        ],
      },
      // ── Signature block ───────────────────────────────────────────
      {
        id: 'signature-block',
        type: 'stack',
        direction: 'row',
        style: { inline: { gap: '48px', margin: '40px 0 0 0' } },
        children: [
          {
            id: 'sig-client',
            type: 'stack',
            direction: 'column',
            style: { inline: { flex: '1', gap: '4px' } },
            children: [
              { id: 'sig-client-label', type: 'text', content: { type: 'i18n', i18nKey: 'labels.acceptedBy', defaultValue: 'Accepted By' }, style: { inline: { color: '#6b7280', fontSize: '12px', fontWeight: 700 } } },
              { id: 'sig-client-line', type: 'divider', style: { inline: { margin: '24px 0 4px 0', borderColor: '#000' } } },
              { id: 'sig-client-name', type: 'text', content: { type: 'binding', bindingId: 'acceptedByName' }, style: { inline: { color: '#9ca3af', fontSize: '12px' } } },
              { id: 'sig-client-date-line', type: 'divider', style: { inline: { margin: '20px 0 4px 0', borderColor: '#000' } } },
              { id: 'sig-client-date', type: 'text', content: { type: 'binding', bindingId: 'acceptedAt' }, style: { inline: { color: '#9ca3af', fontSize: '12px' } } },
            ],
          },
          {
            id: 'sig-issuer',
            type: 'stack',
            direction: 'column',
            style: { inline: { flex: '1', gap: '4px' } },
            children: [
              { id: 'sig-issuer-label', type: 'text', content: { type: 'i18n', i18nKey: 'labels.authorizedBy', defaultValue: 'Authorized By' }, style: { inline: { color: '#6b7280', fontSize: '12px', fontWeight: 700 } } },
              { id: 'sig-issuer-line', type: 'divider', style: { inline: { margin: '24px 0 4px 0', borderColor: '#000' } } },
              { id: 'sig-issuer-name', type: 'text', content: { type: 'i18n', i18nKey: 'labels.signature', defaultValue: 'Signature' }, style: { inline: { color: '#9ca3af', fontSize: '12px' } } },
              { id: 'sig-issuer-date-line', type: 'divider', style: { inline: { margin: '20px 0 4px 0', borderColor: '#000' } } },
              { id: 'sig-issuer-date', type: 'text', content: { type: 'i18n', i18nKey: 'labels.date', defaultValue: 'Date' }, style: { inline: { color: '#9ca3af', fontSize: '12px' } } },
            ],
          },
        ],
      },
    ],
  },
});

/**
 * Standard Quote By Location — groups line items by client location, with
 * a per-location summary band, address header, subtotal, and the full line
 * items table (which includes a Location column). Mirrors the `phases` /
 * grouped-by-type shape of `buildStandardQuoteGroupedAst` using the
 * `groupsByLocation` collection binding from `QuoteViewModel`.
 *
 * Intended usage: `pdfGenerationService` / `resolveQuoteTemplateAst` pick
 * this template when the underlying quote spans ≥2 distinct locations;
 * otherwise the default flat template is used.
 */
const buildStandardQuoteByLocationAst = (): TemplateAst => ({
  kind: 'invoice-template-ast',
  version: TEMPLATE_AST_VERSION,
  metadata: {
    templateName: 'Standard Quote By Location',
    printSettings: DEFAULT_INVOICE_PRINT_SETTINGS,
  },
  bindings: buildQuoteTemplateBindings(),
  layout: {
    id: 'root',
    type: 'document',
    children: [
      // ── Header: logo + quote meta card ────────────────────────────
      {
        id: 'header-top',
        type: 'stack',
        direction: 'row',
        style: { inline: { justifyContent: 'space-between', alignItems: 'flex-start', gap: '24px', margin: '0 0 20px 0' } },
        children: [
          {
            id: 'issuer-brand',
            type: 'stack',
            direction: 'column',
            style: { inline: { gap: '6px' } },
            children: [
              {
                id: 'issuer-logo',
                type: 'image',
                src: { type: 'binding', bindingId: 'tenantLogo' },
                alt: { type: 'template', template: '{{name}} logo', args: { name: { type: 'binding', bindingId: 'tenantName' } } },
                style: { inline: { width: '180px', maxHeight: '72px', margin: '0 0 6px 0', objectFit: 'contain', objectPosition: 'left' } },
              },
              { id: 'issuer-name', type: 'text', content: { type: 'binding', bindingId: 'tenantName' }, style: { inline: { fontSize: '18px', fontWeight: 700, lineHeight: 1.2 } } },
              { id: 'issuer-address', type: 'text', content: { type: 'binding', bindingId: 'tenantAddress' }, style: { inline: { color: '#4b5563', lineHeight: 1.4 } } },
            ],
          },
          {
            id: 'quote-meta-card',
            type: 'stack',
            direction: 'column',
            style: { inline: { minWidth: '280px', border: '1px solid #d1d5db', borderRadius: '10px', padding: '14px 16px', backgroundColor: '#f9fafb', gap: '6px' } },
            children: [
              { id: 'quote-title', type: 'text', content: { type: 'i18n', i18nKey: 'labels.quoteTitle', defaultValue: 'QUOTE' }, style: { inline: { fontSize: '22px', fontWeight: 700, margin: '0 0 4px 0', lineHeight: 1.1 } } },
              { id: 'quote-number', type: 'field', label: { i18nKey: 'labels.quoteNumber', defaultValue: 'Quote #' }, binding: { bindingId: 'quoteNumber' }, style: { inline: { justifyContent: 'space-between' } } },
              { id: 'quote-date', type: 'field', label: { i18nKey: 'labels.date', defaultValue: 'Date' }, binding: { bindingId: 'quoteDate' }, format: 'date', style: { inline: { justifyContent: 'space-between' } } },
              { id: 'valid-until', type: 'field', label: { i18nKey: 'labels.validUntil', defaultValue: 'Valid Until' }, binding: { bindingId: 'validUntil' }, format: 'date', style: { inline: { justifyContent: 'space-between' } } },
              { id: 'po-number', type: 'field', label: { i18nKey: 'labels.poNumber', defaultValue: 'PO #' }, binding: { bindingId: 'poNumber' }, emptyValue: '-', style: { inline: { justifyContent: 'space-between' } } },
            ],
          },
        ],
      },
      { id: 'header-divider', type: 'divider', style: { inline: { margin: '0 0 20px 0' } } },
      // ── Party blocks ──────────────────────────────────────────────
      {
        id: 'party-blocks',
        type: 'stack',
        direction: 'row',
        style: { inline: { gap: '24px', margin: '0 0 20px 0' } },
        children: [
          {
            id: 'from-card',
            type: 'stack',
            direction: 'column',
            style: { inline: { flex: '1', gap: '4px', border: '1px solid #e5e7eb', borderRadius: '10px', padding: '12px 14px' } },
            children: [
              { id: 'from-label', type: 'text', content: { type: 'i18n', i18nKey: 'labels.from', defaultValue: 'From' }, style: { inline: { color: '#6b7280', fontSize: '12px', fontWeight: 700, margin: '0 0 2px 0' } } },
              { id: 'from-name', type: 'text', content: { type: 'binding', bindingId: 'tenantName' }, style: { inline: { fontSize: '15px', fontWeight: 600, lineHeight: 1.3 } } },
              { id: 'from-address', type: 'text', content: { type: 'binding', bindingId: 'tenantAddress' }, style: { inline: { color: '#4b5563', lineHeight: 1.4 } } },
            ],
          },
          {
            id: 'prepared-for-card',
            type: 'stack',
            direction: 'column',
            style: { inline: { flex: '1', gap: '4px', border: '1px solid #e5e7eb', borderRadius: '10px', padding: '12px 14px' } },
            children: [
              { id: 'prepared-for-label', type: 'text', content: { type: 'i18n', i18nKey: 'labels.preparedFor', defaultValue: 'Prepared For' }, style: { inline: { color: '#6b7280', fontSize: '12px', fontWeight: 700, margin: '0 0 2px 0' } } },
              { id: 'client-name', type: 'text', content: { type: 'binding', bindingId: 'clientName' }, style: { inline: { fontSize: '15px', fontWeight: 600, lineHeight: 1.3 } } },
              { id: 'client-address', type: 'text', content: { type: 'binding', bindingId: 'clientAddress' }, style: { inline: { color: '#4b5563', lineHeight: 1.4 } } },
              { id: 'contact-name', type: 'text', content: { type: 'binding', bindingId: 'contactName' }, style: { inline: { color: '#4b5563', lineHeight: 1.4 } } },
            ],
          },
        ],
      },
      // ── Quote title & scope ───────────────────────────────────────
      {
        id: 'overview-section',
        type: 'stack',
        direction: 'column',
        style: { inline: { margin: '0 0 20px 0', gap: '8px' } },
        children: [
          { id: 'quote-heading', type: 'text', content: { type: 'binding', bindingId: 'title' }, style: { inline: { fontSize: '18px', fontWeight: 700, lineHeight: 1.3 } } },
          { id: 'scope-text', type: 'text', content: { type: 'binding', bindingId: 'scope' }, style: { inline: { color: '#374151', lineHeight: 1.5 } } },
        ],
      },
      // ── Per-location bands: header + items table + subtotal row ───
      // Each iteration of `location-bands` renders one location "band":
      //   - a text header with the location name + address
      //   - a dynamic-table bound to the current group's `items`
      //   - a per-location subtotal row
      // The outer stack uses `repeat.itemBinding = 'group'` so inner nodes
      // can address the current group via `group.<field>` or via plain
      // `path` expressions (which resolve against `scope.row`).
      {
        id: 'location-bands',
        type: 'stack',
        direction: 'column',
        style: { inline: { gap: '8px', margin: '0 0 16px 0' } },
        repeat: { sourceBinding: { bindingId: 'groupsByLocation' }, itemBinding: 'group' },
        children: [
          {
            id: 'location-band-header',
            type: 'stack',
            direction: 'column',
            style: { inline: { gap: '2px', backgroundColor: '#7c45d3', color: '#ffffff', padding: '6px 12px', borderRadius: '6px 6px 0 0' } },
            children: [
              { id: 'location-band-name', type: 'text', content: { type: 'path', path: 'name' }, style: { inline: { fontSize: '14px', fontWeight: 700, color: '#ffffff' } } },
              { id: 'location-band-address', type: 'text', content: { type: 'path', path: 'address' }, style: { inline: { fontSize: '12px', color: '#ffffff', lineHeight: 1.4 } } },
            ],
          },
          {
            id: 'location-band-items',
            type: 'dynamic-table',
            style: { inline: { margin: '0', border: '1px solid #e5e7eb', borderRadius: '0 0 6px 6px' } },
            repeat: { sourceBinding: { bindingId: 'group.items' }, itemBinding: 'item' },
            emptyStateText: { i18nKey: 'labels.emptyState.noLineItems', defaultValue: 'No line items' },
            columns: [
              withItemDescriptionLines({ id: 'description', header: { i18nKey: 'labels.description', defaultValue: 'Description' }, value: { type: 'path', path: 'description' }, style: { inline: { width: '52%' } } }),
              { id: 'quantity', header: { i18nKey: 'labels.qty', defaultValue: 'Qty' }, value: { type: 'path', path: 'quantity' }, format: 'number', style: { inline: { textAlign: 'right', width: '12%' } } },
              { id: 'unit-price', header: { i18nKey: 'labels.rate', defaultValue: 'Rate' }, value: { type: 'path', path: 'unit_price' }, format: 'currency', style: { inline: { textAlign: 'right', width: '18%' } } },
              { id: 'amount', header: { i18nKey: 'labels.amount', defaultValue: 'Amount' }, value: { type: 'path', path: 'total_price' }, format: 'currency', style: { inline: { textAlign: 'right', width: '18%' } } },
            ],
          },
          {
            id: 'location-band-subtotal',
            type: 'stack',
            direction: 'row',
            style: { inline: { justifyContent: 'space-between', padding: '6px 12px', backgroundColor: '#f9fafb', borderRadius: '0 0 6px 6px' } },
            children: [
              { id: 'location-band-subtotal-label', type: 'text', content: { type: 'i18n', i18nKey: 'labels.locationSubtotal', defaultValue: 'Location Subtotal' }, style: { inline: { fontWeight: 700 } } },
              { id: 'location-band-subtotal-value', type: 'text', content: { type: 'path', path: 'subtotal|currency' }, style: { inline: { fontWeight: 700, textAlign: 'right' } } },
            ],
          },
        ],
      },
      // ── Grand totals ──────────────────────────────────────────────
      {
        id: 'totals-wrap',
        type: 'stack',
        direction: 'row',
        style: { inline: { justifyContent: 'flex-end', margin: '0 0 24px 0' } },
        children: [
          {
            id: 'totals',
            type: 'totals',
            style: { inline: { width: '300px', border: '1px solid #e5e7eb', borderRadius: '10px', padding: '10px 12px', backgroundColor: '#f9fafb' } },
            sourceBinding: { bindingId: 'lineItems' },
            rows: [
              { id: 'subtotal', label: { i18nKey: 'labels.subtotal', defaultValue: 'Subtotal' }, value: { type: 'binding', bindingId: 'subtotal' }, format: 'currency' },
              { id: 'discounts', label: { i18nKey: 'labels.discounts', defaultValue: 'Discounts' }, value: { type: 'binding', bindingId: 'discountTotal' }, format: 'currency' },
              { id: 'tax', label: { i18nKey: 'labels.tax', defaultValue: 'Tax' }, value: { type: 'binding', bindingId: 'tax' }, format: 'currency' },
              { id: 'grand-total', label: { i18nKey: 'labels.total', defaultValue: 'Total' }, value: { type: 'binding', bindingId: 'total' }, format: 'currency', emphasize: true },
            ],
          },
        ],
      },
      // ── Client notes ──────────────────────────────────────────────
      {
        id: 'client-notes-section',
        type: 'section',
        title: { i18nKey: 'labels.notes', defaultValue: 'Notes' },
        children: [
          { id: 'client-notes-copy', type: 'text', content: { type: 'binding', bindingId: 'clientNotes' }, style: { inline: { color: '#374151', lineHeight: 1.5 } } },
        ],
      },
      // ── Terms & Conditions ────────────────────────────────────────
      {
        id: 'terms-section',
        type: 'section',
        title: { i18nKey: 'labels.termsAndConditions', defaultValue: 'Terms & Conditions' },
        children: [
          { id: 'terms-copy', type: 'richText', content: { type: 'binding', bindingId: 'termsAndConditionsRich' }, style: { inline: { color: '#374151', lineHeight: 1.5, fontSize: '13px' } } },
        ],
      },
      // ── Signature block ───────────────────────────────────────────
      {
        id: 'signature-block',
        type: 'stack',
        direction: 'row',
        style: { inline: { gap: '48px', margin: '40px 0 0 0' } },
        children: [
          {
            id: 'sig-client',
            type: 'stack',
            direction: 'column',
            style: { inline: { flex: '1', gap: '4px' } },
            children: [
              { id: 'sig-client-label', type: 'text', content: { type: 'i18n', i18nKey: 'labels.acceptedBy', defaultValue: 'Accepted By' }, style: { inline: { color: '#6b7280', fontSize: '12px', fontWeight: 700 } } },
              { id: 'sig-client-line', type: 'divider', style: { inline: { margin: '24px 0 4px 0', borderColor: '#000' } } },
              { id: 'sig-client-name', type: 'text', content: { type: 'binding', bindingId: 'acceptedByName' }, style: { inline: { color: '#9ca3af', fontSize: '12px' } } },
              { id: 'sig-client-date-line', type: 'divider', style: { inline: { margin: '20px 0 4px 0', borderColor: '#000' } } },
              { id: 'sig-client-date', type: 'text', content: { type: 'binding', bindingId: 'acceptedAt' }, style: { inline: { color: '#9ca3af', fontSize: '12px' } } },
            ],
          },
          {
            id: 'sig-issuer',
            type: 'stack',
            direction: 'column',
            style: { inline: { flex: '1', gap: '4px' } },
            children: [
              { id: 'sig-issuer-label', type: 'text', content: { type: 'i18n', i18nKey: 'labels.authorizedBy', defaultValue: 'Authorized By' }, style: { inline: { color: '#6b7280', fontSize: '12px', fontWeight: 700 } } },
              { id: 'sig-issuer-line', type: 'divider', style: { inline: { margin: '24px 0 4px 0', borderColor: '#000' } } },
              { id: 'sig-issuer-name', type: 'text', content: { type: 'i18n', i18nKey: 'labels.signature', defaultValue: 'Signature' }, style: { inline: { color: '#9ca3af', fontSize: '12px' } } },
              { id: 'sig-issuer-date-line', type: 'divider', style: { inline: { margin: '20px 0 4px 0', borderColor: '#000' } } },
              { id: 'sig-issuer-date', type: 'text', content: { type: 'i18n', i18nKey: 'labels.date', defaultValue: 'Date' }, style: { inline: { color: '#9ca3af', fontSize: '12px' } } },
            ],
          },
        ],
      },
    ],
  },
});

const productPageFigure = (id: string, i18nKey: string, defaultValue: string, path: string): TemplateNode => ({
  id: `product-page-${id}`,
  type: 'stack',
  direction: 'column',
  style: { inline: { gap: '2px' } },
  children: [
    { id: `product-page-${id}-label`, type: 'text', content: { type: 'i18n', i18nKey, defaultValue }, style: { inline: { color: '#6b7280', fontSize: '12px', fontWeight: 700 } } },
    { id: `product-page-${id}-value`, type: 'text', content: { type: 'path', path }, style: { inline: { fontSize: '15px', fontWeight: 600 } } },
  ],
});

/**
 * Quote with product pages: the default layout, unchanged, then one page per
 * product line with its picture, name, description and price. A product without
 * a picture gets a page with text only. An example to start from; it is used
 * only when a user picks it.
 */
const buildStandardQuoteProductPagesAst = (): TemplateAst => {
  const ast = buildStandardQuoteDefaultAst();
  const layout = ast.layout as TemplateDocumentNode;
  return {
    ...ast,
    metadata: { ...ast.metadata, templateName: 'Quote With Product Pages' },
    layout: {
      ...layout,
      children: [
        ...layout.children,
        {
          id: 'product-pages',
          type: 'stack',
          direction: 'column',
          repeat: { sourceBinding: { bindingId: 'productItems' }, itemBinding: 'item' },
          children: [
            {
              id: 'product-page',
              type: 'stack',
              direction: 'column',
              style: { inline: { breakBefore: 'page', gap: '16px' } },
              children: [
                { id: 'product-page-name', type: 'text', content: { type: 'path', path: 'description' }, style: { inline: { fontSize: '22px', fontWeight: 700, lineHeight: 1.2 } } },
                {
                  id: 'product-page-image',
                  type: 'image',
                  src: { type: 'path', path: 'image_url' },
                  alt: { type: 'path', path: 'image_alt' },
                  style: { inline: { width: '100%', maxHeight: '480px', objectFit: 'contain', objectPosition: 'left' } },
                },
                { id: 'product-page-description', type: 'text', content: { type: 'path', path: 'catalog_description' }, style: { inline: { color: '#374151', lineHeight: 1.5 } } },
                { id: 'product-page-optional', type: 'text', content: { type: 'path', path: 'optional_label' }, style: { inline: { color: '#7c45d3', fontSize: '12px', fontWeight: 600 } } },
                {
                  id: 'product-page-price',
                  type: 'stack',
                  direction: 'row',
                  style: { inline: { gap: '40px', padding: '12px 14px', border: '1px solid #e5e7eb', borderRadius: '10px' } },
                  children: [
                    productPageFigure('quantity', 'labels.qty', 'Qty', 'quantity'),
                    productPageFigure('rate', 'labels.rate', 'Rate', 'unit_price|currency'),
                    productPageFigure('amount', 'labels.amount', 'Amount', 'total_price|currency'),
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  };
};

export const STANDARD_QUOTE_TEMPLATE_ASTS: Record<string, TemplateAst> = {
  'standard-quote-default': buildStandardQuoteDefaultAst(),
  'standard-quote-detailed': buildStandardQuoteDetailedAst(),
  'standard-quote-grouped': buildStandardQuoteGroupedAst(),
  'standard-quote-by-location': buildStandardQuoteByLocationAst(),
  'standard-quote-product-pages': buildStandardQuoteProductPagesAst(),
};

export const STANDARD_QUOTE_DEFAULT_CODE = 'standard-quote-default';
export const STANDARD_QUOTE_BY_LOCATION_CODE = 'standard-quote-by-location';

export const getStandardQuoteTemplateAstByCode = (code: string): TemplateAst | null => {
  const ast = STANDARD_QUOTE_TEMPLATE_ASTS[code];

  return ast ? cloneAst(ast) : null;
};

/**
 * Auto-select a standard quote template based on the supplied view model:
 *   - ≥2 distinct locations → `standard-quote-by-location`
 *   - otherwise → `standard-quote-default`
 *
 * Custom tenant templates (resolved elsewhere) are NOT affected; this helper
 * only operates over the built-in catalog.
 */
export interface AutoSelectQuoteTemplateInput {
  has_multiple_locations?: boolean;
}

export function autoSelectStandardQuoteTemplateCode(viewModel: AutoSelectQuoteTemplateInput | null | undefined): string {
  if (viewModel?.has_multiple_locations) {
    return STANDARD_QUOTE_BY_LOCATION_CODE;
  }
  return STANDARD_QUOTE_DEFAULT_CODE;
}
