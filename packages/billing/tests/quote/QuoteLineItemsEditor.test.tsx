// @vitest-environment jsdom

import React from 'react';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => undefined,
  useFormatters: () => ({
    formatCurrency: (value: number) => `$${Number(value ?? 0).toFixed(2)}`,
    formatDate: (value: string) => String(value),
  }),
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) =>
      (options?.defaultValue ?? key).replace(
        /\{\{(\w+)\}\}/g,
        (_match: string, name: string) => String((options as Record<string, unknown> | undefined)?.[name] ?? ''),
      ),
  }),
}));

vi.mock('@alga-psa/billing/hooks/useBillingEnumOptions', () => ({
  useBillingFrequencyOptions: () => [{ value: 'monthly', label: 'Monthly' }],
  useFormatBillingFrequency: () => (value: string) => value,
}));

vi.mock('@alga-psa/billing/actions/unitOfMeasureActions', () => ({
  listTenantUnitsOfMeasure: vi.fn(async () => []),
  registerTenantUnitOfMeasure: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, id, onClick, disabled }: any) =>
    React.createElement('button', { id, onClick, disabled, type: 'button' }, children),
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ value, ...props }: any) => React.createElement('input', { value: value ?? '', ...props }),
}));

vi.mock('@alga-psa/ui/components/Checkbox', () => ({
  Checkbox: ({ id, checked, onChange, disabled }: any) =>
    React.createElement('input', { id, type: 'checkbox', checked: Boolean(checked), onChange, disabled }),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, onValueChange, options }: any) =>
    React.createElement(
      'select',
      { id, value: value ?? '', onChange: (event: any) => onValueChange(event.target.value) },
      (options ?? []).map((option: any) =>
        React.createElement('option', { key: option.value, value: option.value }, option.label),
      ),
    ),
}));

vi.mock('@alga-psa/ui/components/UnitOfMeasureInput', () => ({
  UnitOfMeasureInput: () => null,
}));

vi.mock('@alga-psa/ui/components/Tooltip', () => ({
  Tooltip: ({ children }: any) => React.createElement('div', null, children),
}));

vi.mock('../../src/components/billing-dashboard/contracts/ServiceCatalogPicker', () => ({
  default: () => null,
}));

import QuoteLineItemsEditor from '../../src/components/billing-dashboard/quotes/QuoteLineItemsEditor';
import type { DraftQuoteItem } from '../../src/components/billing-dashboard/quotes/quoteLineItemDraft';

const draftItem = (local_id: string, description: string, phase: string): DraftQuoteItem => ({
  local_id,
  description,
  phase,
  quantity: 1,
  unit_price: 10000,
  is_optional: false,
  is_selected: true,
  is_recurring: false,
  location_id: null,
});

const items = (): DraftQuoteItem[] => [
  draftItem('item-1', 'Managed Endpoint', 'Discovery'),
  draftItem('item-2', 'Onboarding', 'Rollout'),
];

/**
 * The editor is a controlled component: QuoteForm owns the draft items and
 * feeds them back through `items`. The section grouping is derived from
 * `phase`, so a committed phase re-keys (and remounts) the section the row
 * lives in — which is exactly what used to steal focus mid-word. Drive the
 * editor through a stateful parent so that feedback loop stays under test.
 */
const Harness: React.FC<{ onChange: (next: DraftQuoteItem[]) => void }> = ({ onChange }) => {
  const [draftItems, setDraftItems] = React.useState<DraftQuoteItem[]>(items);
  return (
    <QuoteLineItemsEditor
      items={draftItems}
      currencyCode="USD"
      onChange={(next) => {
        setDraftItems(next);
        onChange(next);
      }}
    />
  );
};

const phaseInput = (localId: string) =>
  document.getElementById(`quote-line-phase-${localId}`) as HTMLInputElement;

const rowFor = (localId: string) =>
  (document.getElementById(`quote-line-remove-${localId}`) as HTMLElement).closest('tr') as HTMLTableRowElement;

const dragHandleFor = (localId: string) =>
  rowFor(localId).querySelector('[draggable]') as HTMLElement;

describe('QuoteLineItemsEditor phase/section field', () => {
  afterEach(() => {
    cleanup();
  });

  it('uses the ungrouped heading only for blank phases and preserves named phases', () => {
    const { getByText } = render(
      <QuoteLineItemsEditor
        items={[draftItem('item-1', 'Setup', '  '), draftItem('item-2', 'Support', 'North Office')]}
        currencyCode="USD"
        onChange={vi.fn()}
      />,
    );

    expect(getByText('Ungrouped items')).toBeTruthy();
    expect(getByText('North Office')).toBeTruthy();
  });

  it('keeps focus and typed spaces while editing, without committing per keystroke', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);

    const input = phaseInput('item-1');
    input.focus();
    fireEvent.focus(input);
    expect(document.activeElement).toBe(input);

    for (const value of ['Discovery ', 'Discovery P', 'Discovery Ph', 'Discovery Pha']) {
      fireEvent.change(input, { target: { value } });
      // Same DOM node: the section must not re-key (and remount) mid-word.
      expect(phaseInput('item-1')).toBe(input);
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe(value);
    }

    // Backspacing is equally free-form while the field has focus.
    fireEvent.change(input, { target: { value: 'Discovery Ph' } });
    expect(phaseInput('item-1')).toBe(input);
    expect(input.value).toBe('Discovery Ph');

    expect(onChange).not.toHaveBeenCalled();
  });

  it('commits the trimmed phase once on blur, preserving interior spaces', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);

    const input = phaseInput('item-1');
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '  Discovery Phase 1  ' } });
    fireEvent.blur(input);

    expect(onChange).toHaveBeenCalledTimes(1);
    const next = onChange.mock.calls[0][0] as DraftQuoteItem[];
    expect(next.find((item) => item.local_id === 'item-1')?.phase).toBe('Discovery Phase 1');
    expect(next.find((item) => item.local_id === 'item-2')?.phase).toBe('Rollout');
    expect(phaseInput('item-1').value).toBe('Discovery Phase 1');
  });

  it('commits on Enter and does not re-commit an unchanged value on blur', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);

    const input = phaseInput('item-1');
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'Discovery Phase 2 ' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onChange).toHaveBeenCalledTimes(1);
    const next = onChange.mock.calls[0][0] as DraftQuoteItem[];
    expect(next.find((item) => item.local_id === 'item-1')?.phase).toBe('Discovery Phase 2');

    const committedInput = phaseInput('item-1');
    expect(committedInput.value).toBe('Discovery Phase 2');
    fireEvent.blur(committedInput);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('clears the phase when the field is emptied', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);

    const input = phaseInput('item-1');
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.blur(input);

    expect(onChange).toHaveBeenCalledTimes(1);
    const next = onChange.mock.calls[0][0] as DraftQuoteItem[];
    expect(next.find((item) => item.local_id === 'item-1')?.phase).toBeNull();
  });
});

describe('QuoteLineItemsEditor quote-currency price commit', () => {
  afterEach(cleanup);

  const unresolved = (id = 'unpriced'): DraftQuoteItem => ({
    ...draftItem(id, 'Unpriced item', ''), unit_price: 0, needs_price: true,
  });

  const enterPrice = (currencyCode: string, value: string) => {
    const onChange = vi.fn();
    const screen = render(
      <QuoteLineItemsEditor items={[unresolved()]} currencyCode={currencyCode} onChange={onChange} />,
    );
    fireEvent.click(screen.getByText('Set price'));
    const input = screen.container.querySelector('input[inputmode="decimal"]') as HTMLInputElement;
    fireEvent.change(input, { target: { value } });
    fireEvent.blur(input);
    return onChange;
  };

  it('commits a deliberately entered JPY amount in yen minor units', () => {
    const onChange = enterPrice('JPY', '1700');
    expect(onChange.mock.calls.at(-1)?.[0][0]).toMatchObject({ unit_price: 1700, needs_price: false });
  });

  it.each(['CAD', 'USD'])('keeps two-decimal inputs for %s', (currency) => {
    const onChange = enterPrice(currency, '17.25');
    expect(onChange.mock.calls.at(-1)?.[0][0]).toMatchObject({ unit_price: 1725, needs_price: false });
  });

  it.each(['', 'not a price'])('keeps an unresolved item when the entered value is %j', (value) => {
    const onChange = enterPrice('JPY', value);
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each([
    ['JPY', '0.4'],
    ['CAD', '0.005'],
  ])('keeps an unresolved item for invalid %s decimal input %j', (currency, value) => {
    const onChange = enterPrice(currency, value);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('does not resolve a price on an untouched blur', () => {
    const untouchedChange = vi.fn();
    const untouched = render(
      <QuoteLineItemsEditor items={[unresolved()]} currencyCode="JPY" onChange={untouchedChange} />,
    );
    fireEvent.click(untouched.getByText('Set price'));
    fireEvent.blur(untouched.container.querySelector('input[inputmode="decimal"]') as HTMLInputElement);
    expect(untouchedChange).not.toHaveBeenCalled();
  });
});

describe('QuoteLineItemsEditor fixed discount in the quote currency', () => {
  afterEach(cleanup);

  const addFixedDiscount = (currencyCode: string, value: string) => {
    const onChange = vi.fn();
    const screen = render(
      <QuoteLineItemsEditor items={[draftItem('priced', 'Priced item', '')]} currencyCode={currencyCode} onChange={onChange} />,
    );
    fireEvent.click(document.getElementById('quote-line-toggle-discount') as HTMLButtonElement);
    fireEvent.change(document.getElementById('quote-discount-type') as HTMLSelectElement, { target: { value: 'fixed' } });
    const amount = screen.container.querySelector('input[inputmode="decimal"]') as HTMLInputElement;
    return { onChange, commit: () => {
      fireEvent.change(amount, { target: { value } });
      fireEvent.click(document.getElementById('quote-line-add-discount') as HTMLButtonElement);
    } };
  };

  it('commits a JPY 1700 fixed discount as 1700 yen with whole-yen input', () => {
    const { onChange, commit } = addFixedDiscount('JPY', '1700');
    commit();
    expect(onChange.mock.calls.at(-1)?.[0].at(-1)).toMatchObject({ is_discount: true, discount_type: 'fixed', unit_price: 1700 });
  });

  it.each(['CAD', 'USD'])('keeps cent precision for a %s fixed discount', (currency) => {
    const { onChange, commit } = addFixedDiscount(currency, '17.25');
    commit();
    expect(onChange.mock.calls.at(-1)?.[0].at(-1)).toMatchObject({ is_discount: true, discount_type: 'fixed', unit_price: 1725 });
  });

  it('refuses a JPY fixed discount with fractional yen instead of rounding it', () => {
    const { onChange, commit } = addFixedDiscount('JPY', '1700.5');
    commit();
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('QuoteLineItemsEditor missing quote price', () => {
  afterEach(() => cleanup());

  const MissingPriceHarness: React.FC<{ onChange: (next: DraftQuoteItem[]) => void }> = ({ onChange }) => {
    const [draftItems, setDraftItems] = React.useState<DraftQuoteItem[]>([
      { ...draftItem('missing-price', 'Foreign-only service', 'Services'), service_id: 'service-missing-rate', service_item_kind: 'service', service_name: 'Foreign-only service', unit_price: 0, needs_price: true },
    ]);
    return <QuoteLineItemsEditor items={draftItems} currencyCode="CAD" onChange={(next) => { setDraftItems(next); onChange(next); }} />;
  };

  const openPrice = () => {
    const priceButton = Array.from(rowFor('missing-price').querySelectorAll('button'))
      .find((button) => button.textContent?.includes('Set price'));
    if (!priceButton) throw new Error('Set price control was not rendered');
    fireEvent.click(priceButton);
    const priceInput = Array.from(rowFor('missing-price').querySelectorAll('input'))
      .find((input) => input.value === '0.00');
    if (!priceInput) throw new Error('Price editor was not opened');
    return priceInput;
  };

  it.each([
    ['blur without typing', (input: HTMLInputElement) => fireEvent.blur(input)],
    ['clear the field', (input: HTMLInputElement) => { fireEvent.change(input, { target: { value: '' } }); fireEvent.blur(input); }],
    ['enter invalid text', (input: HTMLInputElement) => { fireEvent.change(input, { target: { value: 'not a price' } }); fireEvent.blur(input); }],
  ])('keeps the item unresolved when the operator tries to %s', (_case, edit) => {
    const onChange = vi.fn();
    render(<MissingPriceHarness onChange={onChange} />);
    edit(openPrice());
    expect(onChange).not.toHaveBeenCalled();
    expect(rowFor('missing-price').textContent).toContain('No price in CAD');
  });

  it('accepts an explicitly entered zero', () => {
    const onChange = vi.fn();
    render(<MissingPriceHarness onChange={onChange} />);
    const input = openPrice();
    fireEvent.change(input, { target: { value: '0' } });
    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0][0]).toMatchObject({ unit_price: 0, needs_price: false });
  });
});

describe('QuoteLineItemsEditor quantity', () => {
  afterEach(cleanup);

  it('keeps room for the number while the quantity or the price is edited', () => {
    render(<Harness onChange={vi.fn()} />);
    const openField = (index: number) => {
      fireEvent.click(rowFor('item-1').querySelectorAll('button:has(svg.lucide-pencil)')[index]);
      const field = rowFor('item-1').querySelector('input[data-number-field]') as HTMLInputElement;
      // The Input mock puts every prop on the element.
      const box = field.getAttribute('containerclassname');
      fireEvent.keyDown(field, { key: 'Escape' });
      return box;
    };
    expect(openField(0)).toContain('min-w-20');
    expect(openField(1)).toContain('min-w-32');
  });

  it('scrolls the line table to a field that is opened', async () => {
    const scrolled: Element[] = [];
    // jsdom has no scrollIntoView.
    HTMLElement.prototype.scrollIntoView = function scrollIntoView() { scrolled.push(this); };
    try {
      render(<Harness onChange={vi.fn()} />);
      fireEvent.click(rowFor('item-1').querySelectorAll('button:has(svg.lucide-pencil)')[1]);
      const field = rowFor('item-1').querySelector('input[data-number-field]');
      await waitFor(() => expect(scrolled).toEqual([field]));
    } finally {
      delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
    }
  });

  const openQuantity = () => {
    fireEvent.click(Array.from(rowFor('item-1').querySelectorAll('button')).find((button) => button.textContent === '1')!);
    return rowFor('item-1').querySelector('input[inputmode="numeric"]') as HTMLInputElement;
  };

  it('stays empty while typing and is saved as 1 when left empty', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const input = openQuantity();
    fireEvent.change(input, { target: { value: '' } });
    expect(input.value).toBe('');
    fireEvent.blur(input);
    expect(onChange.mock.calls.at(-1)?.[0][0].quantity).toBe(1);
  });

  it('saves the whole number that was typed', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const input = openQuantity();
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.change(input, { target: { value: '12' } });
    fireEvent.blur(input);
    expect(onChange.mock.calls.at(-1)?.[0][0].quantity).toBe(12);
  });
});

describe('QuoteLineItemsEditor row dragging', () => {
  afterEach(() => {
    cleanup();
  });

  it('drags from the handle only, leaving the row selectable', () => {
    render(<Harness onChange={vi.fn()} />);

    const row = rowFor('item-1');
    expect(row.hasAttribute('draggable')).toBe(false);

    const handle = dragHandleFor('item-1');
    expect(handle.getAttribute('draggable')).toBe('true');
    expect(handle.textContent).toContain('⋮⋮');
  });

  it('still reorders items when a dragged handle is dropped on another row', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);

    const dataTransfer = { setData: vi.fn(), effectAllowed: 'uninitialized' };
    fireEvent.dragStart(dragHandleFor('item-2'), { dataTransfer });
    expect(dataTransfer.setData).toHaveBeenCalledWith('text/plain', 'item-2');
    expect(dataTransfer.effectAllowed).toBe('move');

    fireEvent.drop(rowFor('item-1'), { dataTransfer });

    expect(onChange).toHaveBeenCalledTimes(1);
    const next = onChange.mock.calls[0][0] as DraftQuoteItem[];
    expect(next.map((item) => item.local_id)).toEqual(['item-2', 'item-1']);
    // Dropping into another section adopts that section's phase.
    expect(next[0].phase).toBe('Discovery');
  });
});

describe('QuoteLineItemsEditor add-location affordance (alga-2026-0002902)', () => {
  afterEach(() => {
    cleanup();
  });

  const siteLocations = [
    { location_id: 'loc-a', client_id: 'client-1', location_name: 'Site A', is_default: true, is_active: true },
    { location_id: 'loc-b', client_id: 'client-1', location_name: 'Site B', is_default: false, is_active: true },
  ] as any;

  const addLocationButton = () =>
    document.getElementById('quote-line-add-location') as HTMLButtonElement;

  it('stays clickable while one of the client locations is still free', () => {
    render(
      <QuoteLineItemsEditor
        items={[{ ...draftItem('item-1', 'Managed Endpoint', ''), location_id: 'loc-b' }]}
        currencyCode="USD"
        onChange={vi.fn()}
        locations={siteLocations}
        onAddLocationGroup={vi.fn()}
      />,
    );

    expect(addLocationButton().disabled).toBe(false);
    expect(document.getElementById('quote-line-all-locations-in-use')).toBeNull();
  });

  it('reports that every location is already grouped instead of swallowing the click', () => {
    render(
      <QuoteLineItemsEditor
        items={[{ ...draftItem('item-1', 'Managed Endpoint', ''), location_id: 'loc-b' }]}
        currencyCode="USD"
        onChange={vi.fn()}
        locations={siteLocations}
        extraGroupLocationIds={['loc-a']}
        showLocationGroups
        onAddLocationGroup={vi.fn()}
      />,
    );

    expect(addLocationButton().disabled).toBe(true);
    expect(document.getElementById('quote-line-all-locations-in-use')?.textContent)
      .toContain('already has a group');
  });
});

describe('QuoteLineItemsEditor location bands (alga-2026-0002902)', () => {
  afterEach(() => {
    cleanup();
  });

  const siteLocations = [
    { location_id: 'loc-a', client_id: 'client-1', location_name: 'Site A', is_default: true, is_active: true },
    { location_id: 'loc-b', client_id: 'client-1', location_name: 'Site B', is_default: false, is_active: true },
  ] as any;

  const picker = (suffix: string) =>
    document.getElementById(`quote-location-picker-${suffix}`) as HTMLSelectElement | null;

  const sited = (localId: string, locationId: string | null): DraftQuoteItem => ({
    ...draftItem(localId, localId, ''),
    location_id: locationId,
  });

  it('offers every client location, including one another band already uses', () => {
    render(
      <QuoteLineItemsEditor
        items={[sited('item-1', 'loc-a'), sited('item-2', 'loc-b')]}
        currencyCode="USD"
        onChange={vi.fn()}
        locations={siteLocations}
        showLocationGroups
      />,
    );

    // Hiding the sibling band's location left nothing to pick, which read as
    // "the dropdown does not work".
    expect(Array.from(picker('loc-a')!.options).map((option) => option.value)).toEqual(['loc-a', 'loc-b']);
  });

  it('hands the owner both ends of the move so empty bands follow the pick', () => {
    const onChangeLocationGroup = vi.fn();
    const onChange = vi.fn();
    render(
      <QuoteLineItemsEditor
        items={[sited('item-1', 'loc-a')]}
        currencyCode="USD"
        onChange={onChange}
        locations={siteLocations}
        extraGroupLocationIds={['loc-b']}
        showLocationGroups
        onChangeLocationGroup={onChangeLocationGroup}
      />,
    );

    fireEvent.change(picker('loc-b')!, { target: { value: 'loc-a' } });

    expect(onChangeLocationGroup).toHaveBeenCalledWith('loc-b', 'loc-a');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('swaps bands rather than merging them when no owner handler is given', () => {
    const onChange = vi.fn();
    render(
      <QuoteLineItemsEditor
        items={[sited('item-1', 'loc-a'), sited('item-2', 'loc-b')]}
        currencyCode="USD"
        onChange={onChange}
        locations={siteLocations}
        showLocationGroups
      />,
    );

    fireEvent.change(picker('loc-a')!, { target: { value: 'loc-b' } });

    const next = onChange.mock.calls[0][0] as DraftQuoteItem[];
    expect(next.map((item) => item.location_id)).toEqual(['loc-b', 'loc-a']);
  });

  it('labels the discount-only band quote-wide and gives it no location picker', () => {
    render(
      <QuoteLineItemsEditor
        items={[
          sited('item-1', 'loc-a'),
          { ...sited('discount-1', null), is_discount: true, discount_type: 'percentage', discount_percentage: 10 },
        ]}
        currencyCode="USD"
        onChange={vi.fn()}
        locations={siteLocations}
        showLocationGroups
      />,
    );

    expect(picker('unassigned')).toBeNull();
    expect(document.body.textContent).toContain('Quote-wide');
    // The numbered bands stay 1..n with the quote-wide band out of the count.
    expect(document.body.textContent).toContain('Location 1');
    expect(document.body.textContent).not.toContain('Location 2');
  });
});

// alga-2026-0002902: a quote line's tax treatment was not editable anywhere, so
// a line created taxable against a non-taxable service could not be corrected.
describe('QuoteLineItemsEditor taxable toggle', () => {
  afterEach(() => {
    cleanup();
  });

  const taxableToggle = (localId: string) =>
    document.getElementById(`quote-line-taxable-${localId}`) as HTMLInputElement;

  it('renders a per-line Taxable toggle, checked unless the line is non-taxable', () => {
    render(
      <QuoteLineItemsEditor
        items={[
          { ...draftItem('item-1', 'Managed Endpoint', 'Discovery'), is_taxable: true },
          { ...draftItem('item-2', 'Project Management', 'Discovery'), is_taxable: false },
          // A legacy draft with no stored value still reads as taxable.
          draftItem('item-3', 'Legacy line', 'Discovery'),
        ]}
        currencyCode="USD"
        onChange={vi.fn()}
      />
    );

    expect(taxableToggle('item-1').checked).toBe(true);
    expect(taxableToggle('item-2').checked).toBe(false);
    expect(taxableToggle('item-3').checked).toBe(true);
  });

  it('propagates a toggle change to the owning form', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);

    fireEvent.click(taxableToggle('item-1'));

    expect(onChange).toHaveBeenCalledTimes(1);
    const next = onChange.mock.calls[0][0] as DraftQuoteItem[];
    expect(next.find((item) => item.local_id === 'item-1')?.is_taxable).toBe(false);
    expect(next.find((item) => item.local_id === 'item-2')?.is_taxable).toBeUndefined();
  });
});

describe('QuoteLineItemsEditor with prices the user cannot read', () => {
  afterEach(() => {
    cleanup();
  });

  const hidden = (local_id: string, extra: Partial<DraftQuoteItem> = {}): DraftQuoteItem => {
    const { unit_price: _price, ...line } = draftItem(local_id, local_id, 'Rollout');
    return { ...line, price_hidden: true, ...extra };
  };
  const discount = hidden('discount', { is_discount: true, discount_type: 'fixed', applies_to_item_id: 'server' });
  const product = { service_item_kind: 'product' as const, cost: 4000, cost_currency: 'USD' };
  const row = (localId: string) => rowFor(localId);
  const buttons = (localId: string) => Array.from(row(localId).querySelectorAll('button')).map((button) => button.textContent);

  it('says hidden instead of 0, offers no price control and hides what depends on it', () => {
    render(
      <QuoteLineItemsEditor
        items={[hidden('server', { ...product, location_id: 'loc-a' }), discount]}
        currencyCode="USD"
        onChange={vi.fn()}
        showLocationGroups
        locations={[]}
      />
    );

    // Unit price and total of the line, then of its fixed discount.
    for (const id of ['server', 'discount']) {
      const cells = Array.from(row(id).querySelectorAll('td')).map((cell) => cell.textContent);
      expect(cells.slice(5, 7)).toEqual(['Hidden', 'Hidden']);
      expect(buttons(id)).toEqual(['1', 'Remove']);
    }
    expect(document.body.textContent).toContain('Location subtotalHidden');
    expect(document.body.textContent).not.toContain('$0.00');
    expect(document.body.textContent).not.toContain('markup');
  });

  it('shows no markup when only the cost is hidden', () => {
    const { cost: _cost, cost_currency: _currency, ...costless } = { ...draftItem('server', 'Server', 'Rollout'), ...product };
    render(<QuoteLineItemsEditor items={[{ ...costless, cost_hidden: true }]} currencyCode="USD" onChange={vi.fn()} />);

    expect(document.body.textContent).not.toContain('markup');
    expect(row('server').textContent).toContain('$100.00');
  });

  it('shows a real 0 as 0 and lets it be edited', () => {
    render(<QuoteLineItemsEditor items={[{ ...draftItem('free', 'Free', 'Rollout'), unit_price: 0 }]} currencyCode="USD" onChange={vi.fn()} />);

    const price = Array.from(row('free').querySelectorAll('button')).find((button) => button.textContent === '$0.00')!;
    expect(price.disabled).toBe(false);
    fireEvent.click(price);
    expect(row('free').querySelectorAll('td')[5].querySelector('input')).not.toBeNull();
  });
});
