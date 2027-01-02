// @vitest-environment jsdom

import React from 'react';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DraftQuoteItem } from './quoteLineItemDraft';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@alga-psa/email/senderActions', () => ({
  listSelectableSenders: vi.fn(async () => ({ senders: [], effectiveSenderId: null, effectiveSenderAddress: 'provider@example.test', effectiveSenderDisplayName: 'Provider', allowOverride: false })),
}));

const actionMocks = vi.hoisted(() => ({
  createQuote: vi.fn(),
  calculateQuoteDraftTax: vi.fn(),
  createQuoteFromTemplate: vi.fn(),
  addQuoteItem: vi.fn(),
  updateQuote: vi.fn(),
  saveQuoteWithItems: vi.fn(),
  createQuoteRevision: vi.fn(),
  duplicateQuote: vi.fn(),
  getQuote: vi.fn(),
  getQuoteDocumentTemplates: vi.fn(),
  getQuoteApprovalSettings: vi.fn(),
  listQuotes: vi.fn(),
  getClientByIdForBilling: vi.fn(),
  getActiveClientLocationsForBilling: vi.fn(),
  getContactsForPicker: vi.fn(),
  getDefaultBillingSettings: vi.fn(),
  updateQuoteItem: vi.fn(),
}));

vi.mock('@alga-psa/ui/editor', () => ({
  TextEditor: () => <div data-testid="terms-editor" />,
  QuoteTermsContent: () => <div data-testid="terms-readonly" />,
}));

vi.mock('../../../actions/quoteActions', () => ({
  calculateQuoteDraftTax: (...args: unknown[]) => actionMocks.calculateQuoteDraftTax(...args),
  createQuote: (...args: unknown[]) => actionMocks.createQuote(...args),
  createQuoteFromTemplate: (...args: unknown[]) => actionMocks.createQuoteFromTemplate(...args),
  updateQuote: (...args: unknown[]) => actionMocks.updateQuote(...args),
  getQuote: (...args: unknown[]) => actionMocks.getQuote(...args),
  getQuoteApprovalSettings: (...args: unknown[]) => actionMocks.getQuoteApprovalSettings(...args),
  listQuotes: (...args: unknown[]) => actionMocks.listQuotes(...args),
  addQuoteItem: (...args: unknown[]) => actionMocks.addQuoteItem(...args),
  approveQuote: vi.fn(),
  convertQuoteToContract: vi.fn(),
  convertQuoteToInvoice: vi.fn(),
  convertQuoteToSalesOrder: vi.fn(),
  createQuoteRevision: (...args: unknown[]) => actionMocks.createQuoteRevision(...args),
  downloadQuotePdf: vi.fn(),
  duplicateQuote: (...args: unknown[]) => actionMocks.duplicateQuote(...args),
  getQuoteConversionPreview: vi.fn(),
  markQuoteAccepted: vi.fn(),
  removeQuoteItem: vi.fn(),
  reorderQuoteItems: vi.fn(async () => []),
  requestQuoteApprovalChanges: vi.fn(),
  resendQuote: vi.fn(),
  sendQuote: vi.fn(),
  saveQuoteWithItems: (...args: unknown[]) => actionMocks.saveQuoteWithItems(...args),
  sendQuoteReminder: vi.fn(),
  submitQuoteForApproval: vi.fn(),
  updateQuoteItem: (...args: unknown[]) => actionMocks.updateQuoteItem(...args),
  getQuoteLineImages: vi.fn(async () => ({})),
}));
vi.mock('../../../actions/taxSettingsActions', () => ({
  getTaxRegions: vi.fn(async () => [{ region_code: 'TX', region_name: 'Texas' }]),
}));

vi.mock('../../../actions/quoteDocumentTemplates', () => ({
  getQuoteDocumentTemplates: (...args: unknown[]) => actionMocks.getQuoteDocumentTemplates(...args),
}));
vi.mock('../../../actions/billingClientsActions', () => ({
  getClientByIdForBilling: (...args: unknown[]) => actionMocks.getClientByIdForBilling(...args),
}));
vi.mock('../../../actions/billingClientLocationActions', () => ({
  getActiveClientLocationsForBilling: (...args: unknown[]) => actionMocks.getActiveClientLocationsForBilling(...args),
}));
vi.mock('@alga-psa/user-composition/actions/contactQueryActions', () => ({
  getContactsForPicker: (...args: unknown[]) => actionMocks.getContactsForPicker(...args),
}));
vi.mock('@alga-psa/billing/actions/billingSettingsActions', () => ({
  getDefaultBillingSettings: (...args: unknown[]) => actionMocks.getDefaultBillingSettings(...args),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ formatCurrency: (v: number) => `$${v}`, formatDate: (v: string) => v }),
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string; defaultValue_one?: string; defaultValue_other?: string; count?: number }) =>
      (options?.defaultValue ?? (options?.count === 1 ? options?.defaultValue_one : options?.defaultValue_other) ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) => String((options as any)?.[name] ?? '')),
  }),
}));


vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ id, children, onClick, disabled, type }: any) => (
    <button id={id} type={type ?? 'button'} onClick={onClick} disabled={disabled}>{children}</button>
  ),
}));
vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: (props: any) => <input {...props} />,
}));
vi.mock('@alga-psa/ui/components/TextArea', () => ({
  TextArea: (props: any) => <textarea {...props} />,
}));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  DatePicker: (props: any) => <input id={props.id} type="date" value={props.value ? props.value.toISOString().slice(0, 10) : ''} onChange={(event) => props.onChange?.(event.target.value ? new Date(`${event.target.value}T00:00:00`) : undefined)} />,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, onValueChange, options, placeholder }: any) => (
    <select id={id} value={value ?? ''} onChange={(event) => onValueChange?.(event.target.value)}>
      <option value="">{placeholder}</option>
      {(options ?? []).map((option: any) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/CurrencyPicker', () => ({
  default: () => <div data-testid="currency-picker" />,
}));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: ({ id, onSelect }: any) => (
    <div data-testid="client-picker">
      <button id={`${id}-pick-client-1`} onClick={() => onSelect('client-1')}>client one</button>
      <button id={`${id}-pick-client-2`} onClick={() => onSelect('client-2')}>client two</button>
    </div>
  ),
}));
vi.mock('@alga-psa/ui/components/ContactPicker', () => ({
  ContactPicker: () => <div data-testid="contact-picker" />,
}));
vi.mock('@alga-psa/ui/components/LoadingIndicator', () => ({
  default: () => <div data-testid="loading" />,
}));
vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: any) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: any) => <div>{children}</div>,
  DropdownMenuItem: ({ children, id, onClick }: any) => <button id={id} onClick={onClick}>{children}</button>,
  DropdownMenuTrigger: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ children }: any) => <div>{children}</div>,
  DialogContent: ({ children }: any) => <div>{children}</div>,
  DialogDescription: ({ children }: any) => <div>{children}</div>,
  DialogHeader: ({ children }: any) => <div>{children}</div>,
  DialogTitle: ({ children }: any) => <div>{children}</div>,
}));
// Each option is a button that confirms with that choice, so a test picks
// "move" or "delete" exactly the way the radio + confirm pair does.
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: ({ id, isOpen, title, message, options, onConfirm, onClose }: any) => (
    isOpen ? (
      <div id={id}>
        <div data-testid="location-remove-title">{title}</div>
        <div data-testid="location-remove-message">{message}</div>
        {(options ?? []).map((option: any) => (
          <button key={option.value} id={`${id}-option-${option.value}`} onClick={() => onConfirm(option.value)}>
            {option.label}
          </button>
        ))}
        <button id={`${id}-dismiss`} onClick={onClose}>dismiss</button>
      </div>
    ) : null
  ),
}));
vi.mock('@alga-psa/ui/context', () => ({
  useQuickAddClient: () => ({ renderQuickAddClient: () => null }),
}));
vi.mock('./QuoteSendRecipientsField', () => ({
  QuoteSendRecipientsField: () => <div data-testid="send-recipients" />,
}));
vi.mock('./QuoteStatusBadge', () => ({ default: () => <div data-testid="status-badge" /> }));

type EditorProps = {
  items: DraftQuoteItem[];
  onChange: (items: DraftQuoteItem[]) => void;
  locations?: Array<{ location_id: string }>;
  showLocationGroups?: boolean;
  extraGroupLocationIds?: string[];
  onAddLocationGroup?: () => void;
  onChangeLocationGroup?: (fromLocationId: string | null, toLocationId: string) => void;
  onRemoveLocationGroup?: (locationId: string | null, source: 'user' | 'empty-group') => void;
};

let editorProps: EditorProps | null = null;

vi.mock('./QuoteLineItemsEditor', () => ({
  default: (props: EditorProps) => {
    editorProps = props;
    return <div data-testid="line-items-editor" />;
  },
}));

import QuoteForm from './QuoteForm';
import { createDraftQuoteItemFromService } from './quoteLineItemDraft';

const location = (id: string, clientId: string, name: string, isDefault = false) => ({
  location_id: id,
  client_id: clientId,
  location_name: name,
  address_line1: `${name} street`,
  address_line2: null,
  address_line3: null,
  city: 'Springfield',
  state_province: 'IL',
  postal_code: '62701',
  country_code: 'US',
  country_name: 'United States',
  region_code: null,
  is_active: true,
  is_default: isDefault,
  is_billing_address: isDefault,
  is_shipping_address: false,
  phone: null,
  fax: null,
  email: null,
});

const CLIENT_1_LOCATIONS = [
  location('loc-a', 'client-1', 'Site A', true),
  location('loc-b', 'client-1', 'Site B'),
  location('loc-e', 'client-1', 'Site E'),
];
const CLIENT_2_LOCATIONS = [location('loc-c', 'client-2', 'Site C', true), location('loc-d', 'client-2', 'Site D')];

const draft = (overrides: Partial<DraftQuoteItem> & { local_id: string }): DraftQuoteItem => ({
  description: overrides.local_id,
  quantity: 1,
  unit_price: 1000,
  is_optional: false,
  is_selected: true,
  is_recurring: false,
  ...overrides,
});

const TEMPLATE_WITH_LOCATIONS = {
  quote_id: 'template-1',
  title: 'Multi-site template',
  currency_code: 'USD',
  quote_items: [
    {
      quote_item_id: 'tmpl-item-1',
      quote_id: 'template-1',
      description: 'Managed endpoints',
      quantity: 2,
      unit_price: 2500,
      total_price: 5000,
      net_amount: 5000,
      tax_amount: 0,
      display_order: 0,
      is_optional: false,
      is_selected: true,
      is_recurring: false,
      // Belongs to whichever client the template was authored for.
      location_id: 'loc-foreign',
    },
    {
      quote_item_id: 'tmpl-item-2',
      quote_id: 'template-1',
      description: 'Loyalty discount',
      quantity: 1,
      unit_price: 0,
      total_price: 0,
      net_amount: 0,
      tax_amount: 0,
      display_order: 1,
      is_optional: false,
      is_selected: true,
      is_recurring: false,
      is_discount: true,
      discount_type: 'percentage',
      discount_percentage: 10,
      applies_to_item_id: 'tmpl-item-1',
      location_id: 'loc-foreign',
    },
  ],
};

const renderForm = async () => {
  const utils = render(
    <QuoteForm
      quoteId={null}
      initialContext={{ clientId: 'client-1' }}
      onCancel={vi.fn()}
      onSaved={vi.fn()}
    />,
  );
  await waitFor(() => expect(editorProps).not.toBeNull());
  await waitFor(() => expect(actionMocks.getActiveClientLocationsForBilling).toHaveBeenCalledWith('client-1'));
  return utils;
};

const setItems = async (items: DraftQuoteItem[]) => {
  await act(async () => {
    editorProps!.onChange(items);
  });
};

const currentItems = () => editorProps!.items;

describe('QuoteForm multi-location editing (alga-2026-0002902)', () => {
  beforeEach(() => {
    editorProps = null;
    vi.clearAllMocks();

    actionMocks.getDefaultBillingSettings.mockResolvedValue({ defaultCurrencyCode: 'USD' });
    actionMocks.getClientByIdForBilling.mockResolvedValue(null);
    actionMocks.getContactsForPicker.mockResolvedValue([]);
    actionMocks.getActiveClientLocationsForBilling.mockImplementation(async (clientId: string) =>
      (clientId === 'client-2' ? CLIENT_2_LOCATIONS : CLIENT_1_LOCATIONS));
    actionMocks.getQuoteDocumentTemplates.mockResolvedValue([]);
    actionMocks.getQuoteApprovalSettings.mockResolvedValue({ approvalRequired: false });
    actionMocks.listQuotes.mockResolvedValue({ data: [TEMPLATE_WITH_LOCATIONS], total: 1, page: 1, pageSize: 200, totalPages: 1 });
    actionMocks.getQuote.mockResolvedValue(TEMPLATE_WITH_LOCATIONS);
    actionMocks.createQuoteFromTemplate.mockResolvedValue({ quote_id: 'quote-new', quote_number: 'Q-100', quote_items: [] });
    actionMocks.createQuote.mockResolvedValue({ quote_id: 'quote-new', quote_number: 'Q-100', quote_items: [] });
    actionMocks.addQuoteItem.mockResolvedValue({ quote_item_id: 'new-quote-item' });
  });

  afterEach(() => {
    cleanup();
  });

  it('clears foreign locations on a client change and re-stamps the new client primary', async () => {
    await renderForm();
    await setItems([
      draft({ local_id: 'item-1', location_id: 'loc-a' }),
      draft({ local_id: 'item-2', location_id: 'loc-b' }),
    ]);

    await act(async () => {
      (document.getElementById('quote-client-pick-client-2') as HTMLButtonElement).click();
    });

    await waitFor(() => expect(actionMocks.getActiveClientLocationsForBilling).toHaveBeenCalledWith('client-2'));
    await waitFor(() => {
      expect(currentItems().map((item) => item.location_id)).toEqual(['loc-c', 'loc-c']);
    });
  });

  it('never assigns a location to a discount line', async () => {
    await renderForm();
    await setItems([
      draft({ local_id: 'item-1' }),
      draft({ local_id: 'discount-1', is_discount: true, discount_type: 'percentage', discount_percentage: 10 }),
    ]);

    await waitFor(() => expect(currentItems()[0].location_id).toBe('loc-a'));
    expect(currentItems()[1].location_id).toBeFalsy();
  });

  it('moves a removed location group to the default group when the user chooses move', async () => {
    await renderForm();
    await setItems([
      draft({ local_id: 'item-1', location_id: 'loc-a' }),
      draft({ local_id: 'item-2', location_id: 'loc-b' }),
    ]);

    await act(async () => {
      editorProps!.onRemoveLocationGroup?.('loc-b', 'user');
    });

    const dialog = document.getElementById('quote-location-remove-dialog');
    expect(dialog).toBeTruthy();
    expect(dialog!.textContent).toContain('Site A');

    await act(async () => {
      (document.getElementById('quote-location-remove-dialog-option-move') as HTMLButtonElement).click();
    });

    expect(currentItems().map((item) => item.local_id)).toEqual(['item-1', 'item-2']);
    expect(currentItems().map((item) => item.location_id)).toEqual(['loc-a', 'loc-a']);
    expect(document.getElementById('quote-location-remove-dialog')).toBeNull();
  });

  it('keeps the surviving band on screen when one location is removed', async () => {
    await renderForm();
    await setItems([
      draft({ local_id: 'item-1', location_id: 'loc-a' }),
      draft({ local_id: 'item-2', location_id: 'loc-b' }),
    ]);
    await waitFor(() => expect(editorProps!.showLocationGroups).toBe(true));

    await act(async () => {
      editorProps!.onRemoveLocationGroup?.('loc-b', 'user');
    });
    await act(async () => {
      (document.getElementById('quote-location-remove-dialog-option-move') as HTMLButtonElement).click();
    });

    // Removing the second location must not tear down the first one's band.
    expect(editorProps!.showLocationGroups).toBe(true);
    expect(editorProps!.extraGroupLocationIds ?? []).toEqual([]);
  });

  it('keeps the first band when a seeded empty band is removed', async () => {
    await renderForm();
    await setItems([draft({ local_id: 'item-1', location_id: 'loc-a' })]);

    await act(async () => {
      editorProps!.onAddLocationGroup?.();
    });
    await waitFor(() => expect(editorProps!.extraGroupLocationIds).toEqual(['loc-b']));

    await act(async () => {
      editorProps!.onRemoveLocationGroup?.('loc-b', 'user');
    });

    // Nothing to move or delete, so no prompt — and Site A stays grouped.
    expect(document.getElementById('quote-location-remove-dialog')).toBeNull();
    expect(editorProps!.extraGroupLocationIds ?? []).toEqual([]);
    expect(editorProps!.showLocationGroups).toBe(true);
  });

  it('stops grouping only when the last band is removed, keeping its items', async () => {
    await renderForm();
    await setItems([draft({ local_id: 'item-1', location_id: 'loc-a' }), draft({ local_id: 'item-2', location_id: 'loc-b' })]);
    await waitFor(() => expect(editorProps!.showLocationGroups).toBe(true));

    await act(async () => {
      editorProps!.onRemoveLocationGroup?.('loc-b', 'user');
    });
    await act(async () => {
      (document.getElementById('quote-location-remove-dialog-option-move') as HTMLButtonElement).click();
    });

    await act(async () => {
      editorProps!.onRemoveLocationGroup?.('loc-a', 'user');
    });

    // The last band has nowhere to move items to, so the safe choice is to
    // keep them and stop grouping.
    const dialog = document.getElementById('quote-location-remove-dialog');
    expect(dialog).toBeTruthy();
    expect(document.getElementById('quote-location-remove-dialog-option-move')).toBeNull();

    await act(async () => {
      (document.getElementById('quote-location-remove-dialog-option-ungroup') as HTMLButtonElement).click();
    });

    expect(currentItems().map((item) => item.local_id)).toEqual(['item-1', 'item-2']);
    expect(currentItems().every((item) => item.location_id === 'loc-a')).toBe(true);
    expect(editorProps!.showLocationGroups).toBe(false);
  });

  it('re-points a seeded empty band at the location the user picks', async () => {
    await renderForm();
    await setItems([draft({ local_id: 'item-1', location_id: 'loc-a' })]);

    await act(async () => {
      editorProps!.onAddLocationGroup?.();
    });
    await waitFor(() => expect(editorProps!.extraGroupLocationIds).toEqual(['loc-b']));

    await act(async () => {
      editorProps!.onChangeLocationGroup?.('loc-b', 'loc-e');
    });

    expect(editorProps!.extraGroupLocationIds).toEqual(['loc-e']);
    expect(currentItems().map((item) => item.location_id)).toEqual(['loc-a']);
  });

  it('swaps two bands instead of merging them when the picked location is taken', async () => {
    await renderForm();
    await setItems([
      draft({ local_id: 'item-1', location_id: 'loc-a' }),
      draft({ local_id: 'item-2', location_id: 'loc-b' }),
    ]);

    await act(async () => {
      editorProps!.onChangeLocationGroup?.('loc-a', 'loc-b');
    });

    expect(currentItems().map((item) => item.location_id)).toEqual(['loc-b', 'loc-a']);
    expect(editorProps!.showLocationGroups).toBe(true);
  });

  it('moves a band to a free location without leaving an empty one behind', async () => {
    await renderForm();
    await setItems([
      draft({ local_id: 'item-1', location_id: 'loc-a' }),
      draft({ local_id: 'item-2', location_id: 'loc-b' }),
    ]);

    await act(async () => {
      editorProps!.onChangeLocationGroup?.('loc-b', 'loc-e');
    });

    expect(currentItems().map((item) => item.location_id)).toEqual(['loc-a', 'loc-e']);
    expect(editorProps!.extraGroupLocationIds ?? []).toEqual([]);
  });

  it('refuses a location that does not belong to the selected client', async () => {
    await renderForm();
    await setItems([draft({ local_id: 'item-1', location_id: 'loc-a' })]);

    await act(async () => {
      editorProps!.onChangeLocationGroup?.('loc-a', 'loc-c');
    });

    expect(currentItems().map((item) => item.location_id)).toEqual(['loc-a']);
  });

  it('deletes the group items only when the user explicitly chooses delete', async () => {
    await renderForm();
    await setItems([
      draft({ local_id: 'item-1', location_id: 'loc-a' }),
      draft({ local_id: 'item-2', location_id: 'loc-b' }),
    ]);

    await act(async () => {
      editorProps!.onRemoveLocationGroup?.('loc-b', 'user');
    });
    await act(async () => {
      (document.getElementById('quote-location-remove-dialog-option-delete') as HTMLButtonElement).click();
    });

    expect(currentItems().map((item) => item.local_id)).toEqual(['item-1']);
  });

  it('keeps the dialog shut when the editor reports an emptied group', async () => {
    await renderForm();
    await setItems([draft({ local_id: 'item-1', location_id: 'loc-a' })]);

    await act(async () => {
      editorProps!.onRemoveLocationGroup?.('loc-b', 'empty-group');
    });

    expect(document.getElementById('quote-location-remove-dialog')).toBeNull();
    expect(currentItems().map((item) => item.local_id)).toEqual(['item-1']);
  });

  it('ignores "+ Add location" while the new client\'s locations are still loading', async () => {
    let releaseClient2Locations: (() => void) | null = null;
    actionMocks.getActiveClientLocationsForBilling.mockImplementation(async (clientId: string) => {
      if (clientId !== 'client-2') return CLIENT_1_LOCATIONS;
      await new Promise<void>((resolve) => { releaseClient2Locations = resolve; });
      return CLIENT_2_LOCATIONS;
    });

    await renderForm();
    await setItems([
      draft({ local_id: 'item-1', location_id: 'loc-a' }),
      draft({ local_id: 'item-2', location_id: 'loc-b' }),
    ]);

    await act(async () => {
      (document.getElementById('quote-client-pick-client-2') as HTMLButtonElement).click();
    });

    // Mid-switch the editor is offered no locations at all, so its own
    // "+ Add location" is disabled; the handler refuses too.
    expect(editorProps!.locations).toEqual([]);
    await act(async () => {
      editorProps!.onAddLocationGroup?.();
    });
    expect(currentItems().every((item) => !item.location_id)).toBe(true);
    expect(editorProps!.extraGroupLocationIds ?? []).toEqual([]);

    await act(async () => {
      releaseClient2Locations?.();
    });
    await waitFor(() => {
      expect(currentItems().map((item) => item.location_id)).toEqual(['loc-c', 'loc-c']);
    });
  });

  it('discards a previous client location re-stamped during the switch window', async () => {
    let releaseClient2Locations: (() => void) | null = null;
    actionMocks.getActiveClientLocationsForBilling.mockImplementation(async (clientId: string) => {
      if (clientId !== 'client-2') return CLIENT_1_LOCATIONS;
      await new Promise<void>((resolve) => { releaseClient2Locations = resolve; });
      return CLIENT_2_LOCATIONS;
    });

    await renderForm();
    await setItems([draft({ local_id: 'item-1', location_id: 'loc-a' })]);

    await act(async () => {
      (document.getElementById('quote-client-pick-client-2') as HTMLButtonElement).click();
    });

    // Stand in for any edit landing inside the lookup window that re-applies
    // the old client's site (a drag, a stale group header, a queued click).
    await setItems([
      draft({ local_id: 'item-1', location_id: 'loc-a' }),
      draft({ local_id: 'discount-1', is_discount: true, location_id: 'loc-b' }),
    ]);

    await act(async () => {
      releaseClient2Locations?.();
    });

    await waitFor(() => {
      expect(currentItems().map((item) => item.location_id)).toEqual(['loc-c', null]);
    });
  });

  it('offers the freed primary location when the only group was re-pointed', async () => {
    await renderForm();
    // The single group was switched from the primary (loc-a) to loc-b, so
    // loc-a is free again and must be what "+ Add location" seeds.
    await setItems([draft({ local_id: 'item-1', location_id: 'loc-b' })]);

    await act(async () => {
      editorProps!.onAddLocationGroup?.();
    });

    await waitFor(() => expect(editorProps!.extraGroupLocationIds).toEqual(['loc-a']));
    expect(currentItems().map((item) => item.location_id)).toEqual(['loc-b']);
  });

  it('sends the current drafts — locations and remapped discount targets — to createQuoteFromTemplate', async () => {
    await renderForm();

    await act(async () => {
      const picker = document.getElementById('quote-form-template-picker') as HTMLSelectElement;
      picker.value = 'template-1';
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // The template's own (foreign) location is dropped and the client's
    // primary is stamped on the base row; the discount stays unsited.
    await waitFor(() => expect(currentItems().length).toBe(2));
    await waitFor(() => expect(currentItems()[0].location_id).toBe('loc-a'));

    await act(async () => {
      (document.getElementById('quote-form-save') as HTMLButtonElement).click();
    });

    await waitFor(() => expect(actionMocks.createQuoteFromTemplate).toHaveBeenCalled());
    const [templateId, payload] = actionMocks.createQuoteFromTemplate.mock.calls[0];
    expect(templateId).toBe('template-1');
    expect(payload.items).toHaveLength(2);
    expect(payload.items[0]).toMatchObject({ description: 'Managed endpoints', location_id: 'loc-a' });
    expect(payload.items[1]).toMatchObject({ is_discount: true, location_id: null });
    // Targets the draft's local id, not the template's quote_item_id.
    expect(payload.items[1].applies_to_item_id).toBe(payload.items[0].local_id);
    expect(payload.items[1].applies_to_item_id).not.toBe('tmpl-item-1');
  });

  it('blocks a foreign-only picker item before quote creation and saves an intentionally entered zero', async () => {
    await renderForm();
    const titleInput = Array.from(document.querySelectorAll('label'))
      .find((label) => label.textContent?.trim() === 'Title')?.querySelector('input');
    expect(titleInput).toBeTruthy();
    fireEvent.change(titleInput!, { target: { value: 'Foreign price quote' } });
    const picked = createDraftQuoteItemFromService({
      service_id: 'foreign-only-service',
      service_name: 'Foreign-only item',
      item_kind: 'product',
      billing_method: 'fixed',
      default_rate: 1700,
      currency_rate: null,
      has_currency_prices: true,
      unit_of_measure: 'unit',
      description: 'Foreign-only catalog item',
      tax_rate_id: null,
      cost: null,
      cost_currency: null,
    } as any, 'USD');
    expect(picked).toMatchObject({ needs_price: true, unit_price: 0 });
    await setItems([picked]);

    await act(async () => {
      (document.getElementById('quote-form-save') as HTMLButtonElement).click();
    });
    await waitFor(() => expect(document.body.textContent).toMatch(/Set an explicit price for Foreign-only item/i));
    expect(actionMocks.createQuote).not.toHaveBeenCalled();
    expect(actionMocks.addQuoteItem).not.toHaveBeenCalled();

    // This is the item editor's committed change event after the operator
    // deliberately enters zero; the missing-price sentinel is cleared while
    // the numeric zero remains intact.
    await setItems([{ ...currentItems()[0], unit_price: 0, needs_price: false }]);
    await act(async () => {
      (document.getElementById('quote-form-save') as HTMLButtonElement).click();
    });
    await waitFor(() => expect(actionMocks.addQuoteItem).toHaveBeenCalledWith(expect.objectContaining({
      quote_id: 'quote-new', service_id: 'foreign-only-service', unit_price: 0,
    })));
  });
});

const storedLine = (id: string, overrides: Record<string, unknown> = {}) => ({
  quote_item_id: id,
  quote_id: 'quote-1',
  description: id,
  quantity: 1,
  unit_price: 1000,
  is_optional: false,
  is_selected: true,
  is_recurring: false,
  ...overrides,
});

/** A changed draft can be saved once the preview of the change has arrived. */
const saveEnabled = () => waitFor(
  () => expect((document.getElementById('quote-form-save') as HTMLButtonElement).disabled).toBe(false),
  { timeout: 3000 },
);

const SAVED_DRAFT = {
  quote_id: 'quote-1',
  quote_number: 'Q-001',
  status: 'draft',
  client_id: 'client-1',
  title: 'Saved draft',
  quote_date: '2026-12-01',
  valid_until: '2027-01-31',
  currency_code: 'USD',
  quote_items: [
    storedLine('item-a', { location_id: 'loc-a' }),
    storedLine('item-b', { location_id: 'loc-b' }),
    storedLine('item-gone', { location_id: 'loc-a' }),
  ],
};

describe('QuoteForm saving a stored draft', () => {
  const onSaved = vi.fn();

  beforeEach(() => {
    editorProps = null;
    vi.clearAllMocks();

    actionMocks.getDefaultBillingSettings.mockResolvedValue({ defaultCurrencyCode: 'USD' });
    actionMocks.getContactsForPicker.mockResolvedValue([]);
    actionMocks.getActiveClientLocationsForBilling.mockImplementation(async (clientId: string) =>
      (clientId === 'client-2' ? CLIENT_2_LOCATIONS : CLIENT_1_LOCATIONS));
    actionMocks.getQuoteDocumentTemplates.mockResolvedValue([]);
    actionMocks.getQuoteApprovalSettings.mockResolvedValue({ approvalRequired: false });
    actionMocks.listQuotes.mockResolvedValue({ data: [], total: 0, page: 1, pageSize: 200, totalPages: 1 });
    actionMocks.getQuote.mockResolvedValue(SAVED_DRAFT);
    actionMocks.saveQuoteWithItems.mockResolvedValue(SAVED_DRAFT);
  });

  afterEach(() => {
    cleanup();
  });

  const switchClientAndEdit = async () => {
    render(<QuoteForm quoteId="quote-1" onCancel={vi.fn()} onSaved={onSaved} />);
    await waitFor(() => expect(editorProps?.items).toHaveLength(3));
    await act(async () => {
      (document.getElementById('quote-client-pick-client-2') as HTMLButtonElement).click();
    });
    await waitFor(() => expect(currentItems().every((item) => item.location_id === 'loc-c')).toBe(true));
    await setItems([
      ...currentItems().filter((item) => item.local_id !== 'item-gone'),
      draft({ local_id: 'new-line', location_id: 'loc-d' }),
      draft({ local_id: 'new-discount', is_discount: true, discount_type: 'percentage', discount_percentage: 10, applies_to_item_id: 'new-line' }),
    ]);
  };

  const clickSave = async () => {
    await saveEnabled();
    await act(async () => {
      (document.getElementById('quote-form-save') as HTMLButtonElement).click();
    });
  };

  it('sends the new client, the re-sited lines and the removals in one request', async () => {
    await switchClientAndEdit();
    await clickSave();

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith('quote-1'));
    expect(actionMocks.saveQuoteWithItems).toHaveBeenCalledTimes(1);
    const [quoteId, input] = actionMocks.saveQuoteWithItems.mock.calls[0];
    expect(quoteId).toBe('quote-1');
    expect(input.quote).toMatchObject({ client_id: 'client-2', title: 'Saved draft' });
    expect(input.removed_item_ids).toEqual(['item-gone']);
    expect(input.items.map((item: any) => [item.local_id, item.quote_item_id, item.location_id, item.applies_to_item_id])).toEqual([
      ['item-a', 'item-a', 'loc-c', null],
      ['item-b', 'item-b', 'loc-c', null],
      ['new-line', undefined, 'loc-d', null],
      ['new-discount', undefined, null, 'new-line'],
    ]);
    expect(actionMocks.updateQuote).not.toHaveBeenCalled();
    expect(actionMocks.addQuoteItem).not.toHaveBeenCalled();
  });

  it.each([
    ['Revise', 'rejected', 'quote-form-revise', 'createQuoteRevision'],
    ['Duplicate', 'draft', 'quote-form-duplicate', 'duplicateQuote'],
  ] as const)('%s opens the newly created quote', async (_label, status, buttonId, action) => {
    actionMocks.getQuote.mockResolvedValue({ ...SAVED_DRAFT, status });
    actionMocks[action].mockResolvedValue({ ...SAVED_DRAFT, quote_id: 'quote-2', status: 'draft' });
    render(<QuoteForm quoteId="quote-1" onCancel={vi.fn()} onSaved={onSaved} />);
    await waitFor(() => expect(document.getElementById(buttonId)).not.toBeNull());

    await act(async () => {
      (document.getElementById(buttonId) as HTMLButtonElement).click();
    });

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(actionMocks[action]).toHaveBeenCalledWith('quote-1');
    expect(onSaved.mock.calls).toEqual([['quote-2']]);
  });

  it('shows a returned error, keeps the edits and sends them again on retry', async () => {
    actionMocks.saveQuoteWithItems.mockResolvedValueOnce({ actionError: 'Quote lines changed. Please refresh and try again.' });
    await switchClientAndEdit();
    await clickSave();

    await waitFor(() => expect(document.body.textContent).toContain('Quote lines changed. Please refresh and try again.'));
    expect(onSaved).not.toHaveBeenCalled();
    expect(currentItems().map((item) => item.local_id)).toEqual(['item-a', 'item-b', 'new-line', 'new-discount']);
    expect(currentItems().map((item) => item.location_id)).toEqual(['loc-c', 'loc-c', 'loc-d', undefined]);

    await clickSave();
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith('quote-1'));
    expect(actionMocks.saveQuoteWithItems.mock.calls[1]).toEqual(actionMocks.saveQuoteWithItems.mock.calls[0]);
  });
});

describe('QuoteForm with prices and costs the user cannot read', () => {
  // The read projection leaves hidden keys out altogether.
  const withoutMoney = ({ unit_price: _price, total_price: _total, cost: _cost, cost_currency: _currency, ...line }: any) => line;
  const storedLine = {
    quote_item_id: 'tmpl-item-1', quote_id: 'template-1', description: 'Managed endpoints', quantity: 2,
    unit_price: 2500, total_price: 5000, cost: 900, cost_currency: 'USD', display_order: 0,
    is_optional: false, is_selected: true, is_recurring: false,
  };
  const template = (line: any) => ({
    quote_id: 'template-1', title: 'Hidden prices', currency_code: 'USD', is_template: true, quote_items: [line],
  });
  const onSaved = vi.fn();

  beforeEach(() => {
    editorProps = null;
    vi.clearAllMocks();
    actionMocks.getDefaultBillingSettings.mockResolvedValue({ defaultCurrencyCode: 'USD' });
    actionMocks.getClientByIdForBilling.mockResolvedValue(null);
    actionMocks.getContactsForPicker.mockResolvedValue([]);
    actionMocks.getActiveClientLocationsForBilling.mockResolvedValue(CLIENT_1_LOCATIONS);
    actionMocks.getQuoteDocumentTemplates.mockResolvedValue([]);
    actionMocks.getQuoteApprovalSettings.mockResolvedValue({ approvalRequired: false });
    actionMocks.listQuotes.mockResolvedValue({ data: [template(storedLine), { quote_id: 'empty', title: 'Empty', quote_items: [] }] });
    actionMocks.createQuoteFromTemplate.mockResolvedValue({ quote_id: 'quote-new', quote_items: [] });
    actionMocks.calculateQuoteDraftTax.mockResolvedValue({
      rows: {},
      totals: { subtotal: 0, discount_total: 0, tax: 0, total_amount: 0, optional_subtotal: 0, optional_tax: 0, optional_total: 0 },
    });
  });

  afterEach(() => {
    cleanup();
  });

  const pickTemplate = async (templateId: string) => {
    await act(async () => {
      fireEvent.change(document.getElementById('quote-form-template-picker') as HTMLSelectElement, { target: { value: templateId } });
    });
  };
  const save = async () => {
    await act(async () => {
      (document.getElementById('quote-form-save') as HTMLButtonElement).click();
    });
  };
  const expectNoMoney = (row: any) => {
    expect(row).not.toHaveProperty('unit_price');
    expect(row).not.toHaveProperty('cost');
    expect(row).not.toHaveProperty('cost_currency');
  };

  it('creates from a template without sending hidden values, naming the template line of each row', async () => {
    actionMocks.getQuote.mockResolvedValue(template(withoutMoney(storedLine)));
    await renderForm();
    await pickTemplate('template-1');
    await waitFor(() => expect(currentItems()).toHaveLength(1));
    for (const figure of ['Quote totalHidden', 'SubtotalHidden']) expect(document.body.textContent).toContain(figure);
    // The engine is never given a number for the hidden price, and its figures over that row are not shown.
    await waitFor(() => expect(actionMocks.calculateQuoteDraftTax).toHaveBeenCalledWith(
      expect.objectContaining({ items: [expect.objectContaining({ quantity: 2 })] }),
    ), { timeout: 3000 });
    expect(actionMocks.calculateQuoteDraftTax.mock.lastCall![0].items[0]).not.toHaveProperty('unit_price');
    await waitFor(() => expect(document.getElementById('quote-form-sidebar-total')?.getAttribute('aria-busy')).toBe('false'), { timeout: 3000 });
    for (const figure of ['Quote totalHidden', 'SubtotalHidden', 'TaxHidden']) expect(document.body.textContent).toContain(figure);

    await setItems([...currentItems(), draft({ local_id: 'added', unit_price: 0 })]);
    await save();

    await waitFor(() => expect(actionMocks.createQuoteFromTemplate).toHaveBeenCalledTimes(1));
    const [, input] = actionMocks.createQuoteFromTemplate.mock.calls[0];
    expect(input.items[0].template_item_id).toBe('tmpl-item-1');
    expectNoMoney(input.items[0]);
    // A row the user added says so, and a real 0 is sent as 0.
    expect(input.items[1]).toMatchObject({ template_item_id: null, unit_price: 0 });
  });

  it('leaves the line unmarked when its template id cannot be read', async () => {
    const { quote_item_id: _id, ...anonymous } = withoutMoney(storedLine);
    actionMocks.getQuote.mockResolvedValue(template(anonymous));
    await renderForm();
    await pickTemplate('template-1');
    await waitFor(() => expect(currentItems()).toHaveLength(1));
    await save();

    await waitFor(() => expect(actionMocks.createQuoteFromTemplate).toHaveBeenCalledTimes(1));
    expect(actionMocks.createQuoteFromTemplate.mock.calls[0][1].items[0]).not.toHaveProperty('template_item_id');
  });

  it('drops the hidden rows when switching to a template without lines', async () => {
    actionMocks.getQuote.mockImplementation(async (id: string) => (id === 'empty'
      ? { quote_id: 'empty', title: 'Empty', quote_items: [] }
      : template(withoutMoney(storedLine))));
    await renderForm();
    await pickTemplate('template-1');
    await waitFor(() => expect(currentItems()).toHaveLength(1));
    await setItems([...currentItems(), draft({ local_id: 'added' })]);

    await pickTemplate('empty');
    await waitFor(() => expect(currentItems().map((item) => item.local_id)).toEqual(['added']));
  });

  it('saves a stored quote without the hidden values and keeps them hidden afterwards', async () => {
    const stored = { ...SAVED_DRAFT, quote_items: [withoutMoney({ ...storedLine, location_id: 'loc-a' })] };
    actionMocks.getQuote.mockResolvedValue(stored);
    actionMocks.saveQuoteWithItems.mockResolvedValue(stored);
    render(<QuoteForm quoteId="quote-1" onCancel={vi.fn()} onSaved={onSaved} />);
    await waitFor(() => expect(editorProps?.items).toHaveLength(1));

    // An unchanged draft cannot be saved; a quantity change keeps the hidden values hidden.
    await setItems(currentItems().map((item) => ({ ...item, quantity: 3 })));
    await saveEnabled();
    await save();

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith('quote-1'));
    expectNoMoney(actionMocks.saveQuoteWithItems.mock.calls[0][1].items[0]);
    expect(currentItems()[0]).toMatchObject({ price_hidden: true, cost_hidden: true });
    expectNoMoney(currentItems()[0]);
  });
});

describe('QuoteForm client change and tax areas (alga-2026-0003921)', () => {
  const savedLine = (id: string, taxRegion: string, overrides: Record<string, unknown> = {}) => ({
    quote_item_id: id,
    quote_id: 'quote-1',
    description: id,
    quantity: 1,
    unit_price: 10000,
    total_price: 10000,
    net_amount: 10000,
    tax_amount: 0,
    display_order: 0,
    is_optional: false,
    is_selected: true,
    is_recurring: false,
    is_taxable: true,
    tax_region: taxRegion,
    location_id: 'loc-a',
    ...overrides,
  });
  const SAVED_LINES = [
    savedLine('item-ny', 'NY'),
    savedLine('item-tx', 'TX'),
    savedLine('discount-1', 'NY', { is_discount: true, discount_type: 'percentage', discount_percentage: 10, location_id: null }),
  ];
  const SAVED_QUOTE = {
    quote_id: 'quote-1', quote_number: 'Q-1', client_id: 'client-1', status: 'draft', is_template: false,
    title: 'Saved draft', currency_code: 'USD', quote_date: '2026-03-10', quote_items: SAVED_LINES, quote_activities: [],
  };

  // What the server reports: NY was client one's area, TX was not.
  const CHANGES = {
    changed: [{ quote_item_id: 'item-ny', from: 'NY', to: 'CA' }],
    kept: [{ quote_item_id: 'item-tx', tax_region: 'TX' }],
  };

  beforeEach(() => {
    editorProps = null;
    vi.clearAllMocks();

    actionMocks.getDefaultBillingSettings.mockResolvedValue({ defaultCurrencyCode: 'USD' });
    actionMocks.getClientByIdForBilling.mockImplementation(async (clientId: string) =>
      ({ client_id: clientId, client_name: clientId === 'client-2' ? 'Acme' : 'Initech' }));
    actionMocks.getContactsForPicker.mockResolvedValue([]);
    actionMocks.getActiveClientLocationsForBilling.mockImplementation(async (clientId: string) =>
      (clientId === 'client-2' ? CLIENT_2_LOCATIONS : CLIENT_1_LOCATIONS));
    actionMocks.getQuoteDocumentTemplates.mockResolvedValue([]);
    actionMocks.getQuoteApprovalSettings.mockResolvedValue({ approvalRequired: false });
    actionMocks.listQuotes.mockResolvedValue({ data: [], total: 0, page: 1, pageSize: 200, totalPages: 1 });
    actionMocks.getQuote.mockResolvedValue(SAVED_QUOTE);
    actionMocks.calculateQuoteDraftTax.mockImplementation(async (input: any) => {
      const kept = input.items.filter((item: any) => item.id === 'item-tx' && item.tax_region);
      return {
        rows: {},
        totals: {
          subtotal: 0, discount_total: 0, tax: 0, total_amount: 0,
          optional_subtotal: 0, optional_tax: 0, optional_total: 0,
        },
        ...(input.client_id === 'client-2'
          ? { tax_area_changes: { changed: CHANGES.changed, kept: kept.length ? CHANGES.kept : [] } }
          : {}),
      };
    });
    actionMocks.saveQuoteWithItems.mockResolvedValue(SAVED_QUOTE);
  });

  afterEach(() => {
    cleanup();
  });

  const renderSaved = async () => {
    const utils = render(<QuoteForm quoteId="quote-1" onCancel={vi.fn()} onSaved={vi.fn()} />);
    await waitFor(() => expect(editorProps?.items).toHaveLength(3));
    return utils;
  };
  const click = async (id: string) => {
    await act(async () => {
      (document.getElementById(id) as HTMLButtonElement).click();
    });
  };
  const pickClientTwo = async () => {
    await click('quote-client-pick-client-2');
    await waitFor(() => expect(currentItems()[0].location_id).toBe('loc-c'));
  };
  // The editor saves once; the server drops the old client's areas inside that save.
  const sentRegions = () => (actionMocks.saveQuoteWithItems.mock.lastCall?.[1].items ?? [])
    .map((item: any) => [item.quote_item_id, item.tax_region]);

  it('names the changed and kept lines before saving, and sends the lines as drafted', async () => {
    const view = await renderSaved();
    await pickClientTwo();

    await waitFor(() => expect(view.container.textContent).toContain('Tax area changed on 1 line to match Acme.'));
    expect(view.container.textContent).toContain('1 line keeps its own tax area (Texas). Check that it is right for Acme.');

    await click('quote-form-save');
    await waitFor(() => expect(sentRegions()).toHaveLength(3));
    expect(sentRegions()).toEqual([['item-ny', 'NY'], ['item-tx', 'TX'], ['discount-1', 'NY']]);
  });

  it("uses the new client's area for the kept lines when the user asks", async () => {
    const view = await renderSaved();
    await pickClientTwo();
    await waitFor(() => expect(document.getElementById('quote-tax-areas-use-client')).toBeTruthy());
    expect(document.getElementById('quote-tax-areas-use-client')!.textContent).toBe("Use Acme's tax area");

    await click('quote-tax-areas-use-client');

    expect(currentItems().map((item) => item.tax_region)).toEqual(['NY', null, 'NY']);
    await waitFor(() => expect(document.getElementById('quote-tax-areas-use-client')).toBeNull());
    expect(view.container.textContent).not.toContain('keeps its own tax area');

    await click('quote-form-save');
    await waitFor(() => expect(sentRegions()).toHaveLength(3));
    expect(sentRegions()).toEqual([['item-ny', 'NY'], ['item-tx', null], ['discount-1', 'NY']]);
  });

  it('sends the same lines again after a failed save, which wrote nothing', async () => {
    await renderSaved();
    await pickClientTwo();
    actionMocks.saveQuoteWithItems.mockResolvedValueOnce({ actionError: 'line write failed' });

    await saveEnabled();
    await click('quote-form-save');
    await waitFor(() => expect(actionMocks.saveQuoteWithItems).toHaveBeenCalledTimes(1));
    await waitFor(() => expect((document.getElementById('quote-form-save') as HTMLButtonElement).disabled).toBe(false));

    await click('quote-form-save');
    await waitFor(() => expect(actionMocks.saveQuoteWithItems).toHaveBeenCalledTimes(2));
    expect(actionMocks.saveQuoteWithItems.mock.calls[1]).toEqual(actionMocks.saveQuoteWithItems.mock.calls[0]);
  });

  it('shows no notice and keeps every saved area when the client is unchanged', async () => {
    const view = await renderSaved();
    // An unchanged draft shows its saved figures; any edit asks for a preview.
    fireEvent.change(view.getByDisplayValue('Saved draft'), { target: { value: 'Renamed draft' } });
    await waitFor(() => expect(actionMocks.calculateQuoteDraftTax).toHaveBeenCalled());
    expect(view.container.textContent).not.toContain('Tax area changed');
    expect(document.getElementById('quote-tax-areas-use-client')).toBeNull();

    await click('quote-form-save');
    await waitFor(() => expect(sentRegions()).toHaveLength(3));
    expect(sentRegions()).toEqual([['item-ny', 'NY'], ['item-tx', 'TX'], ['discount-1', 'NY']]);
  });
});

describe('QuoteForm picked locations on a saved draft (alga-2027-0003963)', () => {
  // Saved with no location: the editor fills in the client's default (loc-a) by itself.
  const unsitedLine = (id: string, overrides: Record<string, unknown> = {}) => ({
    quote_item_id: id, quote_id: 'quote-1', description: id, quantity: 1, unit_price: 50000, total_price: 50000,
    net_amount: 50000, tax_amount: 0, display_order: 0, is_optional: false, is_selected: true,
    is_recurring: false, is_taxable: true, location_id: null, ...overrides,
  });
  const quote = (items: unknown[]) => ({
    quote_id: 'quote-1', quote_number: 'Q-1', status: 'draft', client_id: 'client-1', title: 'Saved draft',
    currency_code: 'USD', quote_date: '2026-03-10', total_amount: 50000, quote_items: items,
  });

  beforeEach(() => {
    editorProps = null;
    vi.clearAllMocks();
    actionMocks.getDefaultBillingSettings.mockResolvedValue({ defaultCurrencyCode: 'USD' });
    actionMocks.getContactsForPicker.mockResolvedValue([]);
    actionMocks.getActiveClientLocationsForBilling.mockImplementation(async (clientId: string) =>
      (clientId === 'client-2' ? CLIENT_2_LOCATIONS : CLIENT_1_LOCATIONS));
    actionMocks.getQuoteDocumentTemplates.mockResolvedValue([]);
    actionMocks.getQuoteApprovalSettings.mockResolvedValue({ approvalRequired: false });
    actionMocks.listQuotes.mockResolvedValue({ data: [] });
    actionMocks.calculateQuoteDraftTax.mockResolvedValue({
      rows: {},
      totals: { subtotal: 50000, discount_total: 0, tax: 3000, total_amount: 53000, optional_subtotal: 0, optional_tax: 0, optional_total: 0 },
    });
  });

  afterEach(() => {
    cleanup();
  });

  const button = () => document.getElementById('quote-form-save') as HTMLButtonElement;
  const open = async (stored: ReturnType<typeof quote>) => {
    actionMocks.getQuote.mockResolvedValue(stored);
    actionMocks.saveQuoteWithItems.mockResolvedValue(stored);
    render(<QuoteForm quoteId="quote-1" onCancel={vi.fn()} onSaved={vi.fn()} />);
    await waitFor(() => expect(currentItems().every((item) => item.location_id)).toBe(true));
  };
  /** Past the debounce, so any calculation the form asked for has landed. */
  const settle = async () => {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
  };
  const pick = async (from: string, to: string) => {
    await act(async () => { editorProps!.onChangeLocationGroup?.(from, to); });
  };
  const expectUnchanged = async () => {
    await settle();
    expect(button().disabled).toBe(true);
    expect(document.getElementById('quote-form-sidebar-total')?.textContent).toBe('$500.00');
    expect(document.getElementById('quote-form-sidebar-total-reason')).toBeNull();
  };
  const expectPickCounted = async () => {
    await saveEnabled();
    expect(actionMocks.calculateQuoteDraftTax).toHaveBeenCalled();
    expect(document.getElementById('quote-form-sidebar-total-reason')?.textContent).toContain('Saved total:');
  };
  const save = async () => {
    await act(async () => { button().click(); });
    await waitFor(() => expect(actionMocks.saveQuoteWithItems).toHaveBeenCalledTimes(1));
    return actionMocks.saveQuoteWithItems.mock.calls[0][1];
  };

  it('neither enables Save nor asks for a preview when the editor fills in the default', async () => {
    await open(quote([unsitedLine('item-a')]));
    expect(currentItems()[0].location_id).toBe('loc-a');
    await expectUnchanged();
    expect(actionMocks.calculateQuoteDraftTax).not.toHaveBeenCalled();
  });

  it('does not count the stamping done by "+ Add location"', async () => {
    await open(quote([unsitedLine('item-a')]));
    await act(async () => { editorProps!.onAddLocationGroup?.(); });
    await expectUnchanged();
  });

  it('counts the default location picked again through the group picker, and sends no marker', async () => {
    await open(quote([unsitedLine('item-a')]));
    await pick('loc-a', 'loc-b');
    await pick('loc-b', 'loc-a');
    expect(currentItems()[0].location_id).toBe('loc-a');
    await expectPickCounted();

    const input = await save();
    expect(input.items[0].location_id).toBe('loc-a');
    const taxInput = actionMocks.calculateQuoteDraftTax.mock.lastCall![0];
    for (const payload of [input, taxInput]) expect(JSON.stringify(payload)).not.toMatch(/picked/i);
    // The save cleared the pick.
    await waitFor(() => expect(button().disabled).toBe(true));
  });

  it('counts a line dragged into another location group and back', async () => {
    await open(quote([unsitedLine('item-a'), unsitedLine('item-b', { location_id: 'loc-b' })]));
    await expectUnchanged();
    const original = currentItems();
    await setItems(original.map((item) => ({ ...item, location_id: 'loc-b' })));
    await setItems(original);
    await expectPickCounted();
  });

  it('counts lines moved to the default when their location is removed', async () => {
    await open(quote([unsitedLine('item-a'), unsitedLine('item-b', { location_id: 'loc-b' })]));
    await act(async () => { editorProps!.onRemoveLocationGroup?.('loc-b', 'user'); });
    await act(async () => {
      (document.getElementById('quote-location-remove-dialog-option-move') as HTMLButtonElement).click();
    });
    await expectPickCounted();
  });

  it('forgets the picks once a client switch has re-sited the lines', async () => {
    await open(quote([unsitedLine('item-a', { location_id: 'loc-a' })]));
    await pick('loc-a', 'loc-b');
    await pick('loc-b', 'loc-a');
    await expectPickCounted();

    for (const client of ['client-2', 'client-1']) {
      await act(async () => {
        (document.getElementById(`quote-client-pick-${client}`) as HTMLButtonElement).click();
      });
      const site = client === 'client-2' ? 'loc-c' : 'loc-a';
      await waitFor(() => expect(currentItems()[0].location_id).toBe(site));
    }
    await waitFor(() => expect(button().disabled).toBe(true));
  });
});
