/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams()
}));

import { AccountingMappingModuleView } from './AccountingMappingModuleView';
import type { AccountingMappingModule } from './types';

const loadMock = vi.fn();
const createMock = vi.fn();
const updateMock = vi.fn();

function buildModule(overrides: Partial<AccountingMappingModule> = {}): AccountingMappingModule {
  return {
    id: 'qbo-live-taxcode-mappings',
    adapterType: 'quickbooks_online',
    algaEntityType: 'tax_code',
    externalEntityType: 'TaxCode',
    labels: {
      tab: 'Tax Codes',
      description: 'Map Alga tax regions to QuickBooks tax codes.',
      addButton: 'Add Tax Code Mapping',
      algaColumn: 'Alga Tax Region',
      externalColumn: 'QuickBooks Tax Code',
      dialog: {
        addTitle: 'Add Tax Code Mapping',
        editTitle: 'Edit Tax Code Mapping',
        algaField: 'Alga Tax Region',
        externalField: 'QuickBooks Tax Code'
      },
      deleteConfirmation: {
        title: 'Delete mapping',
        message: ({ externalName }: { externalName?: string }) =>
          `Delete the mapping to ${externalName ?? 'this tax code'}?`
      }
    },
    load: loadMock,
    create: createMock,
    update: updateMock,
    remove: vi.fn(),
    ...overrides
  } as unknown as AccountingMappingModule;
}

const context = { realmId: 'realm-123', connectionId: 'conn-1' };

beforeAll(() => {
  // Both the add and edit dialogs scroll the selected option into view.
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    value: vi.fn(),
    configurable: true,
    writable: true,
  });
});

describe('AccountingMappingModuleView external label rendering', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it.each(['quickbooks_csv', 'quickbooks_desktop'])('accepts a legacy %s mapping without rule metadata', async adapterType => {
    loadMock.mockResolvedValue({
      mappings: [{ id: 'map', alga_entity_id: 'net_30', external_entity_id: '30 Days' }],
      algaEntities: [{ id: 'net_30', name: 'Net 30', rule: { kind: 'days', days: 30 } }],
      externalEntities: [],
    });
    render(<AccountingMappingModuleView module={buildModule({ adapterType, algaEntityType: 'payment_term' })} context={context} />);
    expect(await screen.findByText('30 Days')).toBeInTheDocument();
    expect(screen.queryByText(/different or unknown rule/)).not.toBeInTheDocument();
  });

  it('marks archived terms in the mapping table and keeps them available for mapping', async () => {
    const rule = { kind: 'days', days: 20 };
    loadMock.mockResolvedValue({
      mappings: [{ id: 'map', alga_entity_id: 'old', external_entity_id: '20' }],
      algaEntities: [
        { id: 'old', name: 'Old terms', active: false, rule },
        { id: 'other', name: 'Other terms', active: false, rule },
      ],
      externalEntities: [{ id: '20', name: 'Net 20', rule }],
    });
    render(<AccountingMappingModuleView module={buildModule({ algaEntityType: 'payment_term' })} context={context} />);
    expect(await screen.findByText('Old terms (Archived)')).toBeInTheDocument();
    const addButton = screen.getByRole('button', { name: 'Add Tax Code Mapping' });
    expect(addButton.querySelector('svg.lucide-plus')).toBeInTheDocument();
    fireEvent.click(addButton);
    fireEvent.click(await screen.findByText('Select Alga Tax Region...'));
    expect(await screen.findByText('Other terms (Archived)')).toBeInTheDocument();
  });

  it('uses paymentTermsLabels for built-in system terms while keeping custom term names', async () => {
    loadMock.mockResolvedValue({
      mappings: [{ id: 'map-1', alga_entity_id: 'due_on_receipt', external_entity_id: '0' }],
      algaEntities: [
        { id: 'due_on_receipt', name: 'raw_english_fallback', active: true, rule: { kind: 'days', days: 0 } },
        { id: 'custom-1', name: 'Custom 25', active: true, rule: { kind: 'days', days: 25 } },
      ],
      externalEntities: [{ id: '0', name: 'Due on receipt', rule: { kind: 'days', days: 0 } }],
    });
    render(<AccountingMappingModuleView module={buildModule({ algaEntityType: 'payment_term' })} context={context} />);
    expect(await screen.findByText('Due on Receipt')).toBeInTheDocument();
    expect(screen.queryByText('raw_english_fallback')).not.toBeInTheDocument();
  });

  it('explains conditional term export for matching days of the following and current month', async () => {
    loadMock.mockResolvedValue({
      mappings: [{ id: 'map', alga_entity_id: 'first', external_entity_id: '1' }],
      algaEntities: [{ id: 'first', name: 'First of next month', rule: { kind: 'next_month_day', days: 1 } }],
      externalEntities: [{ id: '1', name: 'First', rule: { kind: 'month_day', days: 1 } }],
    });
    render(<AccountingMappingModuleView module={buildModule({ algaEntityType: 'payment_term' })} context={context} />);
    expect(await screen.findByText(/both rules give the same due date/)).toBeInTheDocument();
    expect(screen.queryByText(/different or unknown rule/)).not.toBeInTheDocument();
  });

  it('warns when a named term was edited after mapping to QuickBooks', async () => {
    loadMock.mockResolvedValue({
      mappings: [{ id: 'map', alga_entity_id: 'first', external_entity_id: '1' }],
      algaEntities: [{ id: 'first', name: 'First', rule: { kind: 'next_month_day', days: 1 } }],
      externalEntities: [{ id: '1', name: 'Net 30', rule: { kind: 'days', days: 30 } }],
    });
    render(<AccountingMappingModuleView module={buildModule({ algaEntityType: 'payment_term' })} context={context} />);
    expect(await screen.findByText(/Only the due date will be exported/)).toBeInTheDocument();
  });

  it('renders the live catalog label when the external id is present in the catalog', async () => {
    loadMock.mockResolvedValue({
      mappings: [
        {
          id: 'mapping-1',
          alga_entity_id: 'US-NY',
          external_entity_id: '4',
          metadata: { externalDisplayName: 'stale label' }
        }
      ],
      algaEntities: [{ id: 'US-NY', name: 'New York' }],
      externalEntities: [{ id: '4', name: 'CA-Santa Clara (9.125%)' }]
    });

    render(<AccountingMappingModuleView module={buildModule()} context={context} />);

    // The catalog is the current truth and must win over the saved label.
    expect(await screen.findByText('CA-Santa Clara (9.125%)')).toBeInTheDocument();
    expect(screen.queryByText('stale label')).not.toBeInTheDocument();
  });

  it('falls back to the saved display name when the catalog no longer carries the id', async () => {
    // This is the reported bug: a QuickBooks tax code id such as "101" is
    // meaningless to a user, and it is exactly what showed before the fallback.
    loadMock.mockResolvedValue({
      mappings: [
        {
          id: 'mapping-1',
          alga_entity_id: 'US-NM',
          external_entity_id: '101',
          metadata: { externalDisplayName: 'NM-Roosevelt-Roosevelt (5.5%)' }
        }
      ],
      algaEntities: [{ id: 'US-NM', name: 'New Mexico' }],
      externalEntities: []
    });

    render(<AccountingMappingModuleView module={buildModule()} context={context} />);

    expect(await screen.findByText('NM-Roosevelt-Roosevelt (5.5%)')).toBeInTheDocument();
    expect(screen.queryByText('101')).not.toBeInTheDocument();
  });

  it('keeps the AST pseudo codes readable after the catalog stops offering them', async () => {
    loadMock.mockResolvedValue({
      mappings: [
        {
          id: 'mapping-1',
          alga_entity_id: 'US-NY',
          external_entity_id: 'TAX',
          metadata: { externalDisplayName: 'TAX — taxable (Automated Sales Tax picks the rate)' }
        }
      ],
      algaEntities: [{ id: 'US-NY', name: 'New York' }],
      externalEntities: []
    });

    render(<AccountingMappingModuleView module={buildModule()} context={context} />);

    expect(
      await screen.findByText('TAX — taxable (Automated Sales Tax picks the rate)')
    ).toBeInTheDocument();
  });

  it('falls back to the raw id only when nothing readable was ever stored', async () => {
    loadMock.mockResolvedValue({
      mappings: [
        { id: 'mapping-1', alga_entity_id: 'US-NY', external_entity_id: '175', metadata: null }
      ],
      algaEntities: [{ id: 'US-NY', name: 'New York' }],
      externalEntities: []
    });

    render(<AccountingMappingModuleView module={buildModule()} context={context} />);

    expect(await screen.findByText('175')).toBeInTheDocument();
  });

  it('ignores a blank stored display name rather than rendering empty space', async () => {
    loadMock.mockResolvedValue({
      mappings: [
        {
          id: 'mapping-1',
          alga_entity_id: 'US-NY',
          external_entity_id: '175',
          metadata: { externalDisplayName: '   ' }
        }
      ],
      algaEntities: [{ id: 'US-NY', name: 'New York' }],
      externalEntities: []
    });

    render(<AccountingMappingModuleView module={buildModule()} context={context} />);

    expect(await screen.findByText('175')).toBeInTheDocument();
  });

  it('resolves external labels by (kind, code) and flags targets missing from the catalog', async () => {
    // Xero-style module: the same code "200" exists as an Item and an Account.
    const externalTarget = {
      label: 'Map To',
      kinds: [
        { id: 'item', label: 'Xero Item' },
        { id: 'account', label: 'Xero Revenue Account' }
      ],
      defaultKindId: 'item',
      kindForMapping: (mapping: any) =>
        mapping.metadata?.xeroTargetKind === 'account' ? 'account' : 'item',
      optionIdForMapping: (mapping: any) =>
        `${mapping.metadata?.xeroTargetKind === 'account' ? 'account' : 'item'}:${mapping.external_entity_id}`,
      isExclusiveKind: (kindId: string) => kindId === 'item',
      invalidNotice: 'Pick a valid Xero Item, or explicitly switch to a Revenue Account.'
    };

    loadMock.mockResolvedValue({
      mappings: [
        {
          id: 'mapping-account',
          alga_entity_id: 'svc-1',
          external_entity_id: '200',
          metadata: { xeroTargetKind: 'account' }
        },
        {
          // Legacy kind-less mapping whose code is NOT an item: must render as
          // invalid — never silently borrow the same-code account's label.
          id: 'mapping-legacy',
          alga_entity_id: 'svc-2',
          external_entity_id: '200',
          metadata: { externalDisplayName: 'Old item label (200)' }
        }
      ],
      algaEntities: [
        { id: 'svc-1', name: 'IT Professional Services' },
        { id: 'svc-2', name: 'Legacy Service' }
      ],
      externalEntities: [
        { id: 'account:200', name: 'Revenue account · Sales (200)', kind: 'account' }
      ]
    });

    render(
      <AccountingMappingModuleView
        module={buildModule({ externalTarget } as any)}
        context={context}
      />
    );

    expect(await screen.findByText('Revenue account · Sales (200)')).toBeInTheDocument();
    expect(screen.getByText('Old item label (200)')).toBeInTheDocument();
    expect(
      screen.getByText('Pick a valid Xero Item, or explicitly switch to a Revenue Account.')
    ).toBeInTheDocument();
  });

  it('waits for the catalog before rendering, then shows the enriched label', async () => {
    loadMock.mockResolvedValue({
      mappings: [
        { id: 'mapping-1', alga_entity_id: 'US-NY', external_entity_id: '4', metadata: null }
      ],
      algaEntities: [{ id: 'US-NY', name: 'New York' }],
      externalEntities: [{ id: '4', name: 'NY State (8.875%)' }]
    });

    render(<AccountingMappingModuleView module={buildModule()} context={context} />);

    await waitFor(() => expect(loadMock).toHaveBeenCalled());
    expect(await screen.findByText('NY State (8.875%)')).toBeInTheDocument();
  });
});

describe('AccountingMappingModuleView metadata handling on save', () => {
  beforeAll(() => {
    // Radix dropdown interaction helpers missing in jsdom. defineProperty, not
    // assignment: another suite may have stubbed these non-writable already.
    for (const [name, impl] of [
      ['hasPointerCapture', vi.fn(() => false)],
      ['releasePointerCapture', vi.fn()],
    ] as const) {
      Object.defineProperty(HTMLElement.prototype, name, {
        value: impl,
        configurable: true,
        writable: true,
      });
    }

    // The dialog's save button submits via form.requestSubmit().
    if (!HTMLFormElement.prototype.requestSubmit) {
      Object.defineProperty(HTMLFormElement.prototype, 'requestSubmit', {
        value(this: HTMLFormElement) {
          this.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        },
        configurable: true,
        writable: true,
      });
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    updateMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
  });

  /** Opens the row's edit dialog through the actions menu. */
  async function openEditDialog() {
    const trigger = (await screen.findAllByRole('button')).find(
      (button) => button.getAttribute('aria-haspopup') === 'menu'
    );
    expect(trigger).toBeDefined();
    trigger!.focus();
    fireEvent.keyDown(trigger!, { key: 'Enter', code: 'Enter' });

    const editItem = await screen.findByRole('menuitem', { name: /^Edit$/i });
    fireEvent.click(editItem);
    return screen.findByRole('button', { name: /Save mapping/i });
  }

  it('clears metadata when the JSON editor is emptied', async () => {
    // The editor is seeded from the stored row, so an emptied editor is a real
    // request to clear — not the "no opinion" that a module without the editor
    // reports. The external id is absent from the catalog so no display name is
    // re-added on top.
    loadMock.mockResolvedValue({
      mappings: [
        {
          id: 'mapping-1',
          alga_entity_id: 'US-NY',
          external_entity_id: '101',
          metadata: { classId: 'CLASS-1' }
        }
      ],
      algaEntities: [{ id: 'US-NY', name: 'New York' }],
      externalEntities: []
    });

    render(
      <AccountingMappingModuleView
        module={buildModule({ metadata: { enableJsonEditor: true } } as Partial<AccountingMappingModule>)}
        context={context}
      />
    );

    const save = await openEditDialog();

    const textarea = document.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();
    expect(textarea.value).toContain('CLASS-1');
    fireEvent.change(textarea, { target: { value: '' } });

    fireEvent.click(save);

    await waitFor(() => expect(updateMock).toHaveBeenCalled());
    expect(updateMock.mock.calls[0][2]).toEqual({
      externalEntityId: '101',
      metadata: null
    });
  });

  it('leaves stored metadata alone when the module has no JSON editor', async () => {
    // Without the editor the dialog always reports null. Sending that through
    // would erase module-owned keys the user never had a chance to resend.
    loadMock.mockResolvedValue({
      mappings: [
        {
          id: 'mapping-1',
          alga_entity_id: 'US-NY',
          external_entity_id: '101',
          metadata: { chargeLineMappings: [{ chargeId: 'c1', qboLineId: '1' }] }
        }
      ],
      algaEntities: [{ id: 'US-NY', name: 'New York' }],
      externalEntities: []
    });

    render(<AccountingMappingModuleView module={buildModule()} context={context} />);

    const save = await openEditDialog();
    expect(document.querySelector('textarea')).toBeNull();

    fireEvent.click(save);

    await waitFor(() => expect(updateMock).toHaveBeenCalled());
    expect(updateMock.mock.calls[0][2]).toEqual({
      externalEntityId: '101',
      metadata: { chargeLineMappings: [{ chargeId: 'c1', qboLineId: '1' }] }
    });
  });

  it('stamps the chosen label onto metadata when the option is in the catalog', async () => {
    loadMock.mockResolvedValue({
      mappings: [
        {
          id: 'mapping-1',
          alga_entity_id: 'US-NY',
          external_entity_id: '4',
          metadata: { classId: 'CLASS-1' }
        }
      ],
      algaEntities: [{ id: 'US-NY', name: 'New York' }],
      externalEntities: [{ id: '4', name: 'NY State (8.875%)' }]
    });

    render(
      <AccountingMappingModuleView
        module={buildModule({ metadata: { enableJsonEditor: true } } as Partial<AccountingMappingModule>)}
        context={context}
      />
    );

    const save = await openEditDialog();
    fireEvent.click(save);

    await waitFor(() => expect(updateMock).toHaveBeenCalled());
    expect(updateMock.mock.calls[0][2]).toEqual({
      externalEntityId: '4',
      metadata: { classId: 'CLASS-1', externalDisplayName: 'NY State (8.875%)' }
    });
  });

  it('surfaces unmapped active tax regions, excludes inactive ones in add mode, and clears/restores on save/delete', async () => {
    let currentMappings = [
      {
        id: 'map-default',
        alga_entity_id: 'DEFAULT',
        external_entity_id: 'OUTPUT',
        deleted_at: null,
        metadata: null
      },
      {
        id: 'map-inactive',
        alga_entity_id: 'US-OLD',
        external_entity_id: 'NONE',
        deleted_at: null,
        metadata: null
      }
    ];
    const algaEntities = [
      { id: 'DEFAULT', name: 'Default', baseName: 'Default', active: true },
      { id: 'US-NY', name: 'New York', baseName: 'New York', active: true },
      { id: 'US-OLD', name: 'Old Region', baseName: 'Old Region', active: false },
      { id: 'US-DEAD', name: 'Dead Region', baseName: 'Dead Region', active: false }
    ];
    const externalEntities = [
      { id: 'OUTPUT', name: 'Sales Tax (OUTPUT)' },
      { id: 'OUTPUT2', name: 'NY Sales Tax (OUTPUT2)' },
      { id: 'NONE', name: 'Tax Exempt (NONE)' }
    ];

    loadMock.mockImplementation(async () => ({
      mappings: [...currentMappings],
      algaEntities,
      externalEntities
    }));

    const removeMock = vi.fn(async (_ctx, mappingId: string) => {
      currentMappings = currentMappings.filter((m) => m.id !== mappingId);
    });
    createMock.mockImplementation(async (_ctx, input: { algaEntityId: string; externalEntityId: string }) => {
      const created = {
        id: `map-${input.algaEntityId}`,
        alga_entity_id: input.algaEntityId,
        external_entity_id: input.externalEntityId,
        deleted_at: null,
        metadata: null
      };
      currentMappings = [...currentMappings, created];
      return created;
    });

    const onCountChange = vi.fn();
    const xeroTaxModule = buildModule({
      id: 'xero-live-tax-code-mappings',
      adapterType: 'xero',
      algaEntityType: 'tax_code',
      elements: {
        addButton: 'add-xero-live-taxcode-mapping-button',
        table: 'xero-live-taxcode-mappings-table',
        dialog: 'xero-live-taxcode-mapping-dialog',
        deleteDialogPrefix: 'confirm-delete-xero-live-taxcode-mapping-dialog',
        editMenuPrefix: 'edit-xero-live-taxcode-mapping-menu-item-',
        deleteMenuPrefix: 'delete-xero-live-taxcode-mapping-menu-item-'
      },
      unmappedActiveWarning: {
        alertId: 'xero-live-tax-code-unmapped-warning',
        title: (count) => `${count} active tax region(s) not mapped to Xero`,
        description: (regions) =>
          `Active tax regions without a Xero tax type mapping: ${regions.map((r) => `${r.name} (${r.id})`).join(', ')}. Draft and finalized Xero invoice exports referencing these regions will fail validation until mapped.`,
        actionLabel: 'Map missing tax regions'
      },
      remove: removeMock
    });

    render(
      <AccountingMappingModuleView
        module={xeroTaxModule}
        context={context}
        onUnmappedActiveCountChange={onCountChange}
      />
    );

    const warning = await waitFor(() => {
      const el = document.getElementById('xero-live-tax-code-unmapped-warning');
      expect(el).toBeTruthy();
      return el!;
    });
    expect(warning.textContent).toContain('New York (US-NY)');
    expect(warning.textContent).not.toContain('Old Region');
    expect(warning.textContent).not.toContain('Dead Region');
    expect(await screen.findByText('Old Region (Inactive)')).toBeInTheDocument();
    expect(onCountChange).toHaveBeenCalledWith('xero-live-tax-code-mappings', 1);

    // Clicking the inline action button with 1 unmapped region opens the add dialog
    // with that region pre-selected and excludes inactive entities from the picker.
    fireEvent.click(document.getElementById('xero-live-tax-code-unmapped-warning-action')!);
    expect(await screen.findByRole('heading', { name: 'Add Tax Code Mapping' })).toBeInTheDocument();
    expect(screen.queryByText('Dead Region (Inactive)')).not.toBeInTheDocument();

    // Pick a Xero tax rate and save -> warning clears immediately without reload.
    fireEvent.click(await screen.findByText('Select QuickBooks Tax Code...'));
    fireEvent.click(await screen.findByText('NY Sales Tax (OUTPUT2)'));
    fireEvent.click(document.getElementById('xero-live-taxcode-mapping-dialog-save-button')!);

    await waitFor(() => {
      expect(document.getElementById('xero-live-tax-code-unmapped-warning')).toBeNull();
    });
    expect(onCountChange).toHaveBeenLastCalledWith('xero-live-tax-code-mappings', 0);

    // Deleting the newly created mapping restores the warning immediately.
    const actionsBtn = document.getElementById('xero-live-tax-code-mappings-actions-map-US-NY')!;
    actionsBtn.focus();
    fireEvent.keyDown(actionsBtn, { key: 'Enter', code: 'Enter' });
    const deleteItem = await screen.findByRole('menuitem', { name: /^Delete$/i });
    fireEvent.click(deleteItem);
    const confirmButton = await screen.findByRole('button', { name: 'Delete' });
    fireEvent.click(confirmButton);

    await waitFor(() => {
      expect(document.getElementById('xero-live-tax-code-unmapped-warning')).toBeTruthy();
    });
    expect(onCountChange).toHaveBeenLastCalledWith('xero-live-tax-code-mappings', 1);
  });

  it('clears the unmapped tax-region warning immediately after bulk save without reload', async () => {
    let currentMappings = [
      { id: 'map-default', alga_entity_id: 'DEFAULT', external_entity_id: 'OUTPUT', deleted_at: null, metadata: null }
    ];
    const algaEntities = [
      { id: 'DEFAULT', name: 'Default', baseName: 'Default', active: true },
      { id: 'US-CA', name: 'California', baseName: 'California', active: true },
      { id: 'US-NY', name: 'New York', baseName: 'New York', active: true }
    ];
    const externalEntities = [
      { id: 'OUTPUT', name: 'Sales Tax (OUTPUT)' },
      { id: 'OUTPUT2', name: 'State Tax (OUTPUT2)' }
    ];

    loadMock.mockImplementation(async () => ({
      mappings: [...currentMappings],
      algaEntities,
      externalEntities
    }));

    const createManyMock = vi.fn(async (_ctx, inputs: Array<{ algaEntityId: string; externalEntityId: string }>) => {
      for (const input of inputs) {
        currentMappings = [
          ...currentMappings,
          {
            id: `map-${input.algaEntityId}`,
            alga_entity_id: input.algaEntityId,
            external_entity_id: input.externalEntityId,
            deleted_at: null,
            metadata: null
          }
        ];
      }
      return inputs.map((input) => ({ algaEntityId: input.algaEntityId, ok: true }));
    });

    const onCountChange = vi.fn();
    const xeroTaxModule = buildModule({
      id: 'xero-live-tax-code-mappings',
      adapterType: 'xero',
      algaEntityType: 'tax_code',
      createMany: createManyMock,
      unmappedActiveWarning: {
        alertId: 'xero-live-tax-code-unmapped-warning',
        title: (count) => `${count} active tax region(s) not mapped to Xero`,
        description: (regions) => regions.map((r) => `${r.name} (${r.id})`).join(', '),
        actionLabel: 'Map missing tax regions'
      }
    });

    render(
      <AccountingMappingModuleView
        module={xeroTaxModule}
        context={context}
        onUnmappedActiveCountChange={onCountChange}
      />
    );

    const warning = await waitFor(() => {
      const el = document.getElementById('xero-live-tax-code-unmapped-warning');
      expect(el).toBeTruthy();
      return el!;
    });
    expect(warning.textContent).toContain('California (US-CA)');
    expect(warning.textContent).toContain('New York (US-NY)');

    // With 2+ unmapped regions, clicking the warning action opens bulk mode.
    fireEvent.click(document.getElementById('xero-live-tax-code-unmapped-warning-action')!);
    expect(await screen.findByTestId('xero-live-tax-code-mappings-bulk-grid')).toBeInTheDocument();

    for (const regionId of ['US-CA', 'US-NY']) {
      const picker = document.getElementById(`xero-live-tax-code-mappings-bulk-external-${regionId}`)!;
      fireEvent.click(picker);
      const options = await screen.findAllByText('State Tax (OUTPUT2)');
      fireEvent.click(options[options.length - 1]);
    }

    fireEvent.click(document.getElementById('xero-live-tax-code-mappings-bulk-save-all')!);

    await waitFor(() => {
      expect(document.getElementById('xero-live-tax-code-unmapped-warning')).toBeNull();
    });
    expect(onCountChange).toHaveBeenLastCalledWith('xero-live-tax-code-mappings', 0);
  });
});
