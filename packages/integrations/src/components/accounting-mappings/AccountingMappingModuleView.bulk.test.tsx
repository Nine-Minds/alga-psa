/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccountingMappingModuleView } from './AccountingMappingModuleView';
import { isManualEntryModule } from './AccountingMappingBulkGrid';
import type { AccountingMappingModule } from './types';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

const loadMock = vi.fn();
const createMock = vi.fn();
const createManyMock = vi.fn();

const externalTarget = {
  label: 'Map To',
  kinds: [
    { id: 'item', label: 'Xero Item' },
    { id: 'account', label: 'Xero Revenue Account' }
  ],
  defaultKindId: 'item',
  kindForMapping: (m: any) => (m.metadata?.xeroTargetKind === 'account' ? 'account' : 'item'),
  optionIdForMapping: (m: any) =>
    `${m.metadata?.xeroTargetKind === 'account' ? 'account' : 'item'}:${m.external_entity_id}`,
  isExclusiveKind: (kindId: string) => kindId === 'item',
  invalidNotice: 'invalid'
};

function buildModule(overrides: Partial<AccountingMappingModule> = {}): AccountingMappingModule {
  return {
    id: 'xero-live-service-mappings',
    adapterType: 'xero',
    algaEntityType: 'service',
    externalEntityType: 'Item',
    labels: {
      tab: 'Items',
      addButton: 'Add Service Mapping',
      algaColumn: 'Alga Service',
      externalColumn: 'Xero Target',
      dialog: { addTitle: 'Add', editTitle: 'Edit', algaField: 'Alga Service', externalField: 'Xero Item or Account' },
      deleteConfirmation: { title: 'Delete', message: () => 'Delete?' }
    },
    externalTarget,
    load: loadMock,
    create: createMock,
    update: vi.fn(),
    remove: vi.fn(),
    createMany: createManyMock,
    ...overrides
  } as unknown as AccountingMappingModule;
}

const context = { realmId: 'realm-1', connectionId: 'conn-1' };

const item = (code: string, baseName: string) => ({
  id: `item:${code}`,
  name: `Item · ${baseName} (${code})`,
  kind: 'item',
  code,
  baseName
});

function loadResult(mapped: string[] = ['svc-mapped']) {
  return {
    mappings: mapped.map((id) => ({
      id: `m-${id}`,
      alga_entity_id: id,
      external_entity_id: 'OLD',
      metadata: { xeroTargetKind: 'item', externalDisplayName: 'Old target' }
    })),
    algaEntities: [
      { id: 'svc-basic', name: 'Microsoft 365 Business Basic (M365-BASIC)', code: 'M365-BASIC', baseName: 'Microsoft 365 Business Basic' },
      { id: 'svc-std', name: 'Microsoft 365 Business Standard (M365-STD)', code: 'M365-STD', baseName: 'Microsoft 365 Business Standard' },
      { id: 'svc-host', name: 'Hosting', baseName: 'Hosting' },
      { id: 'svc-backup', name: 'Backup', baseName: 'Backup' },
      { id: 'svc-mapped', name: 'Already Done', baseName: 'Already Done' }
    ],
    externalEntities: [
      item('M365-BASIC', 'M365 Basic'),
      item('M365-STD', 'M365 Standard'),
      item('HOST', 'Hosting'),
      item('MISC', 'Misc'),
      { id: 'account:200', name: 'Revenue account · Sales (200)', kind: 'account', code: '200', baseName: 'Sales' },
      item('200', 'Item two hundred')
    ]
  };
}

const el = (id: string) => document.getElementById(id) as HTMLInputElement;
const P = 'xero-live-service-mappings-bulk';
const saveAll = () => screen.getByRole('button', { name: 'Save all' });

async function openBulk() {
  render(<AccountingMappingModuleView module={buildModule()} context={context} />);
  fireEvent.click(await screen.findByText('Bulk map'));
  await screen.findByTestId(`${P}-grid`);
}

describe('AccountingMappingModuleView bulk grid', () => {
  beforeAll(() => {
    if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
  });
  beforeEach(() => {
    vi.clearAllMocks();
    loadMock.mockResolvedValue(loadResult());
  });
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, '', '/');
  });

  it('shows prefilled suggestions with a Suggested badge, only unmapped rows by default', async () => {
    await openBulk();
    expect(screen.getByTestId(`${P}-suggested-svc-basic`)).toBeInTheDocument();
    expect(screen.getByTestId(`${P}-suggested-svc-std`)).toBeInTheDocument();
    expect(screen.getByTestId(`${P}-suggested-svc-host`)).toBeInTheDocument();
    expect(screen.queryByTestId(`${P}-suggested-svc-backup`)).not.toBeInTheDocument();
    expect(screen.queryByText('Already Done')).not.toBeInTheDocument();
    // Each SKU got its own item.
    expect(screen.getByText('Item · M365 Basic (M365-BASIC)')).toBeInTheDocument();
    expect(screen.getByText('Item · M365 Standard (M365-STD)')).toBeInTheDocument();
    expect(screen.getByTestId(`${P}-count`)).toHaveTextContent('3');
  });

  it('search "365" narrows to the M365 family', async () => {
    await openBulk();
    fireEvent.change(el(`${P}-search`), { target: { value: '365' } });
    expect(screen.getByText(/Microsoft 365 Business Basic/)).toBeInTheDocument();
    expect(screen.getByText(/Microsoft 365 Business Standard/)).toBeInTheDocument();
    expect(screen.queryByText('Hosting', { selector: 'span' })).not.toBeInTheDocument();
    expect(screen.queryByText('Backup')).not.toBeInTheDocument();
  });

  it('the mapped/unmapped/all filter works', async () => {
    await openBulk();
    // Switch to "All" through the select.
    fireEvent.click(el(`${P}-filter-status`));
    fireEvent.click(await screen.findByRole('option', { name: 'All' }));
    expect(await screen.findByText('Already Done')).toBeInTheDocument();
    expect(screen.getByText('Old target')).toBeInTheDocument();
    expect(screen.getByTestId(`${P}-status-svc-mapped`)).toHaveTextContent('Mapped');
  });

  it('ignore all and select all act on the visible rows only', async () => {
    await openBulk();
    fireEvent.change(el(`${P}-search`), { target: { value: '365' } });
    fireEvent.click(el(`${P}-ignore-all`));
    expect(el(`${P}-ignore-svc-basic`).checked).toBe(true);
    expect(el(`${P}-ignore-svc-std`).checked).toBe(true);
    // The count is visible-only: both visible rows are ignored.
    expect(screen.getByTestId(`${P}-count`)).toHaveTextContent('0');
    fireEvent.change(el(`${P}-search`), { target: { value: '' } });
    // Hidden Hosting was untouched and is the only thing left to save.
    expect(screen.getByTestId(`${P}-count`)).toHaveTextContent('1');
    expect(el(`${P}-ignore-svc-host`).checked).toBe(false);

    // Select-all on a filtered view only touches visible rows with a target.
    fireEvent.click(el(`${P}-ignore-all`)); // all visible ignored? no -> ignore every visible
    fireEvent.click(el(`${P}-ignore-all`)); // now all ignored -> un-ignore all
    fireEvent.click(el(`${P}-select-all`)); // currently all with targets selected -> deselect
    expect(screen.getByTestId(`${P}-count`)).toHaveTextContent('0');
    fireEvent.click(el(`${P}-select-all`));
    expect(screen.getByTestId(`${P}-count`)).toHaveTextContent('3');
    // Backup has no target so select-all cannot make it saveable.
    expect(el(`${P}-select-svc-backup`).checked).toBe(false);
  });

  it('saves with ONE createMany call containing only checked, non-ignored, targeted rows', async () => {
    createManyMock.mockImplementation(async (_ctx: unknown, inputs: any[]) =>
      inputs.map((i) => ({ algaEntityId: i.algaEntityId, ok: true }))
    );
    await openBulk();
    fireEvent.click(el(`${P}-ignore-svc-host`));
    fireEvent.click(saveAll());

    await waitFor(() => expect(createManyMock).toHaveBeenCalledTimes(1));
    const inputs = createManyMock.mock.calls[0][1];
    expect(inputs.map((i: any) => i.algaEntityId).sort()).toEqual(['svc-basic', 'svc-std']);
    expect(inputs.find((i: any) => i.algaEntityId === 'svc-basic')).toMatchObject({
      externalEntityId: 'item:M365-BASIC',
      metadata: { externalDisplayName: 'Item · M365 Basic (M365-BASIC)' }
    });
    expect(createMock).not.toHaveBeenCalled();
  });

  it('saves the stored label, not the translated option name', async () => {
    const result = loadResult();
    loadMock.mockResolvedValue({
      ...result,
      externalEntities: result.externalEntities.map((option) =>
        option.id === 'item:M365-BASIC'
          ? { ...option, name: 'Artikel · M365 Basic (M365-BASIC)', storedName: option.name }
          : option
      )
    });
    createManyMock.mockImplementation(async (_ctx: unknown, inputs: any[]) =>
      inputs.map((i) => ({ algaEntityId: i.algaEntityId, ok: true }))
    );
    await openBulk();
    expect(screen.getByText('Artikel · M365 Basic (M365-BASIC)')).toBeInTheDocument();
    fireEvent.click(saveAll());

    await waitFor(() => expect(createManyMock).toHaveBeenCalledTimes(1));
    const inputs = createManyMock.mock.calls[0][1];
    expect(inputs.find((i: any) => i.algaEntityId === 'svc-basic').metadata).toEqual({
      externalDisplayName: 'Item · M365 Basic (M365-BASIC)'
    });
  });

  it('keeps item:200 and account:200 distinct and sends the picked kind-prefixed id', async () => {
    createManyMock.mockImplementation(async (_ctx: unknown, inputs: any[]) =>
      inputs.map((i) => ({ algaEntityId: i.algaEntityId, ok: true }))
    );
    await openBulk();
    // Switch Backup's kind to account, then pick account 200.
    fireEvent.click(el(`${P}-kind-svc-backup`));
    fireEvent.click(await screen.findByRole('option', { name: 'Xero Revenue Account' }));
    fireEvent.click(screen.getAllByText('Select Xero Item or Account...')[0].closest('button')!);
    fireEvent.click(await screen.findByText('Revenue account · Sales (200)'));
    fireEvent.click(saveAll());
    await waitFor(() => expect(createManyMock).toHaveBeenCalledTimes(1));
    const inputs = createManyMock.mock.calls[0][1];
    expect(inputs.find((i: any) => i.algaEntityId === 'svc-backup').externalEntityId).toBe('account:200');
  });

  it('renders per-row errors while successful rows clear after reload', async () => {
    createManyMock.mockImplementation(async (_ctx: unknown, inputs: any[]) =>
      inputs.map((i) =>
        i.algaEntityId === 'svc-std'
          ? { algaEntityId: i.algaEntityId, ok: false, error: 'A mapping for this entity already exists' }
          : { algaEntityId: i.algaEntityId, ok: true }
      )
    );
    await openBulk();
    // The reload after saving returns the successful rows as mapped.
    loadMock.mockResolvedValue(loadResult(['svc-mapped', 'svc-basic', 'svc-host']));
    fireEvent.click(saveAll());

    expect(await screen.findByTestId(`${P}-error-svc-std`)).toHaveTextContent(
      'A mapping for this entity already exists'
    );
    await waitFor(() => expect(screen.queryByText(/Business Basic/)).not.toBeInTheDocument());
    expect(screen.queryByText('Hosting', { selector: 'span' })).not.toBeInTheDocument();
    expect(screen.getByText(/Business Standard/)).toBeInTheDocument();
  });

  it('falls back to sequential create with per-row error capture when createMany is absent', async () => {
    createMock.mockImplementation(async (_ctx: unknown, input: any) => {
      if (input.algaEntityId === 'svc-basic') throw new Error('boom');
      return { id: 'new' };
    });
    render(
      <AccountingMappingModuleView module={buildModule({ createMany: undefined })} context={context} />
    );
    fireEvent.click(await screen.findByText('Bulk map'));
    await screen.findByTestId(`${P}-grid`);
    await act(async () => {
      fireEvent.click(saveAll());
    });
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(3));
    expect(await screen.findByTestId(`${P}-error-svc-basic`)).toHaveTextContent('boom');
    expect(createManyMock).not.toHaveBeenCalled();
  });

  it('Save all only saves rows visible under the current search', async () => {
    createManyMock.mockImplementation(async (_ctx: unknown, inputs: any[]) =>
      inputs.map((i) => ({ algaEntityId: i.algaEntityId, ok: true }))
    );
    await openBulk();
    fireEvent.change(el(`${P}-search`), { target: { value: '365' } });
    // Hosting is selected by default but hidden: not counted, not saved.
    expect(screen.getByTestId(`${P}-count`)).toHaveTextContent('2');
    fireEvent.click(saveAll());
    await waitFor(() => expect(createManyMock).toHaveBeenCalledTimes(1));
    expect(
      createManyMock.mock.calls[0][1].map((i: any) => i.algaEntityId).sort()
    ).toEqual(['svc-basic', 'svc-std']);
  });

  it('hidden edits stay in state and save once the row is visible again', async () => {
    createManyMock.mockImplementation(async (_ctx: unknown, inputs: any[]) =>
      inputs.map((i) => ({ algaEntityId: i.algaEntityId, ok: true }))
    );
    await openBulk();
    fireEvent.click(el(`${P}-ignore-svc-basic`));
    fireEvent.change(el(`${P}-search`), { target: { value: 'hosting' } });
    fireEvent.click(saveAll());
    await waitFor(() => expect(createManyMock).toHaveBeenCalledTimes(1));
    expect(createManyMock.mock.calls[0][1].map((i: any) => i.algaEntityId)).toEqual(['svc-host']);
    fireEvent.change(el(`${P}-search`), { target: { value: '' } });
    // svc-basic is still ignored (edit preserved). The mocked reload still
    // reports host as unmapped, so std and host are the two pending rows.
    expect(el(`${P}-ignore-svc-basic`).checked).toBe(true);
    expect(screen.getByTestId(`${P}-count`)).toHaveTextContent('2');
  });

  it('prefills a fuzzy match with a Possible match badge but leaves it unchecked', async () => {
    const base = loadResult();
    loadMock.mockResolvedValue({
      ...base,
      algaEntities: [
        ...base.algaEntities,
        { id: 'svc-fuzzy', name: 'Managed Backup Service Plan', baseName: 'Managed Backup Service Plan' }
      ],
      externalEntities: [...base.externalEntities, item('MBA', 'Managed Backup Service Plan Annual')]
    });
    createManyMock.mockImplementation(async (_ctx: unknown, inputs: any[]) =>
      inputs.map((i) => ({ algaEntityId: i.algaEntityId, ok: true }))
    );
    await openBulk();
    expect(screen.getByTestId(`${P}-possible-svc-fuzzy`)).toHaveTextContent('Possible match');
    expect(screen.queryByTestId(`${P}-suggested-svc-fuzzy`)).not.toBeInTheDocument();
    expect(el(`${P}-select-svc-fuzzy`).checked).toBe(false);
    // The exact row is checked.
    expect(el(`${P}-select-svc-host`).checked).toBe(true);
    expect(screen.getByText('Item · Managed Backup Service Plan Annual (MBA)')).toBeInTheDocument();

    fireEvent.click(saveAll());
    await waitFor(() => expect(createManyMock).toHaveBeenCalledTimes(1));
    expect(createManyMock.mock.calls[0][1].map((i: any) => i.algaEntityId)).not.toContain('svc-fuzzy');

    // Ticking it opts in explicitly.
    fireEvent.click(el(`${P}-select-svc-fuzzy`));
    expect(el(`${P}-select-svc-fuzzy`).checked).toBe(true);
  });

  it('renders suggested, possible-match and full-text row error affordances together', async () => {
    const base = loadResult();
    const message = 'This target is already mapped to another entity in this organisation. Choose a different target.';
    loadMock.mockResolvedValue({
      ...base,
      algaEntities: [
        ...base.algaEntities,
        { id: 'svc-fuzzy', name: 'Managed Backup Service Plan', baseName: 'Managed Backup Service Plan' }
      ],
      externalEntities: [...base.externalEntities, item('MBA', 'Managed Backup Service Plan Annual')]
    });
    createManyMock.mockImplementation(async (_ctx: unknown, inputs: any[]) =>
      inputs.map((i) => ({ algaEntityId: i.algaEntityId, ok: false, error: message }))
    );
    await openBulk();
    expect(screen.getByTestId(`${P}-suggested-svc-host`)).toBeInTheDocument();
    expect(screen.getByTestId(`${P}-possible-svc-fuzzy`)).toBeInTheDocument();
    fireEvent.click(saveAll());
    const error = await screen.findByTestId(`${P}-error-svc-host`);
    expect(error).toHaveTextContent(message);
    expect(error).toHaveAttribute('title', message);
  });

  describe('targets already held by an existing mapping', () => {
    const twinLoad = (mappedId: string | null = 'svc-pbi-1', extra: any[] = []) => ({
      mappings: mappedId
        ? [
            {
              id: 'm-pbi',
              alga_entity_id: mappedId,
              external_entity_id: 'PBI',
              metadata: { xeroTargetKind: 'item', externalDisplayName: 'Power BI Pro' }
            }
          ]
        : [],
      algaEntities: [
        { id: 'svc-pbi-1', name: 'Power BI Pro', baseName: 'Power BI Pro' },
        { id: 'svc-pbi-2', name: 'Power BI Pro', baseName: 'Power BI Pro' },
        { id: 'svc-host', name: 'Hosting', baseName: 'Hosting' },
        ...extra
      ],
      externalEntities: [item('PBI', 'Power BI Pro'), item('PBIA', 'Power BI Pro Annual'), item('HOST', 'Hosting')]
    });

    it('gives an unmapped twin no suggestion but keeps the taken item pickable', async () => {
      loadMock.mockResolvedValue(twinLoad());
      await openBulk();
      expect(screen.queryByTestId(`${P}-suggested-svc-pbi-2`)).not.toBeInTheDocument();
      expect(screen.queryByTestId(`${P}-possible-svc-pbi-2`)).not.toBeInTheDocument();
      expect(el(`${P}-select-svc-pbi-2`).checked).toBe(false);
      expect(screen.getByTestId(`${P}-count`)).toHaveTextContent('1');
      // Picker is empty for the twin, and the taken item is still selectable.
      expect(screen.getAllByText('Select Xero Item or Account...')).toHaveLength(1);
      fireEvent.click(screen.getByText('Select Xero Item or Account...').closest('button')!);
      expect(await screen.findByText('Item · Power BI Pro (PBI)')).toBeInTheDocument();
    });

    const salesLoad = (heldKind: 'account' | 'item' | null, heldCode = '200') => ({
      mappings: [
        {
          id: 'm-1',
          alga_entity_id: 'svc-sales-1',
          external_entity_id: heldCode,
          metadata: heldKind ? { xeroTargetKind: heldKind } : {}
        }
      ],
      algaEntities: [
        { id: 'svc-sales-1', name: 'Sales', baseName: 'Sales' },
        { id: 'svc-sales-2', name: 'Sales', baseName: 'Sales' }
      ],
      externalEntities: [
        { id: 'account:200', name: 'Revenue account · Sales (200)', kind: 'account', code: '200', baseName: 'Sales' }
      ]
    });

    it('still suggests and pre-ticks a shared account for the twin of a service holding it', async () => {
      loadMock.mockResolvedValue(salesLoad('account'));
      await openBulk();
      expect(screen.getByTestId(`${P}-suggested-svc-sales-2`)).toBeInTheDocument();
      expect(el(`${P}-select-svc-sales-2`).checked).toBe(true);
    });

    it('a held account:200 does not block an item:200 suggestion', async () => {
      loadMock.mockResolvedValue({
        ...salesLoad('account'),
        algaEntities: [
          { id: 'svc-sales-1', name: 'Sales', baseName: 'Sales' },
          { id: 'svc-item', name: 'Item two hundred', baseName: 'Item two hundred' }
        ],
        externalEntities: [item('200', 'Item two hundred')]
      });
      await openBulk();
      expect(screen.getByTestId(`${P}-suggested-svc-item`)).toBeInTheDocument();
    });

    it('a held item still blocks the same item for another service', async () => {
      loadMock.mockResolvedValue({
        ...salesLoad('item', '200'),
        externalEntities: [item('200', 'Sales')]
      });
      await openBulk();
      expect(screen.queryByTestId(`${P}-suggested-svc-sales-2`)).not.toBeInTheDocument();
      expect(el(`${P}-select-svc-sales-2`).checked).toBe(false);
    });

    it('a legacy kind-less mapping holds the matching item', async () => {
      loadMock.mockResolvedValue({ ...salesLoad(null), externalEntities: [item('200', 'Sales')] });
      await openBulk();
      expect(screen.queryByTestId(`${P}-suggested-svc-sales-2`)).not.toBeInTheDocument();
    });

    it('without a target config, a held external id excludes that option', async () => {
      loadMock.mockResolvedValue({
        mappings: [{ id: 'm-1', alga_entity_id: 'svc-sales-1', external_entity_id: 'Q1', metadata: {} }],
        algaEntities: [
          { id: 'svc-sales-1', name: 'Sales', baseName: 'Sales' },
          { id: 'svc-sales-2', name: 'Sales', baseName: 'Sales' }
        ],
        externalEntities: [{ id: 'Q1', name: 'Sales' }]
      });
      render(
        <AccountingMappingModuleView
          module={buildModule({ externalTarget: undefined })}
          context={context}
        />
      );
      fireEvent.click(await screen.findByText('Bulk map'));
      await screen.findByTestId(`${P}-grid`);
      expect(screen.queryByTestId(`${P}-suggested-svc-sales-2`)).not.toBeInTheDocument();
    });

    describe('QuickBooks Online (alga-2026-0002899)', () => {
      const qboLoad = {
        mappings: [{ id: 'm-1', alga_entity_id: 'svc-sales-1', external_entity_id: 'Q1', metadata: {} }],
        algaEntities: [
          { id: 'svc-sales-1', name: 'Sales', baseName: 'Sales' },
          { id: 'svc-sales-2', name: 'Sales', baseName: 'Sales' }
        ],
        externalEntities: [{ id: 'Q1', name: 'Sales' }]
      };
      const openQbo = async (algaEntityType: string) => {
        loadMock.mockResolvedValue(qboLoad);
        render(
          <AccountingMappingModuleView
            module={buildModule({ adapterType: 'quickbooks_online', algaEntityType, externalTarget: undefined } as any)}
            context={context}
          />
        );
        fireEvent.click(await screen.findByText('Bulk map'));
        await screen.findByTestId(`${P}-grid`);
      };

      it('suggests and pre-ticks an item a service already holds for the twin service', async () => {
        await openQbo('service');
        expect(screen.getByTestId(`${P}-suggested-svc-sales-2`)).toBeInTheDocument();
        expect(el(`${P}-select-svc-sales-2`).checked).toBe(true);
      });

      it('still treats a held QBO customer as taken', async () => {
        await openQbo('client');
        expect(screen.queryByTestId(`${P}-suggested-svc-sales-2`)).not.toBeInTheDocument();
        expect(el(`${P}-select-svc-sales-2`).checked).toBe(false);
      });
    });

    it('drops suggestions for targets that were just saved, after the reload', async () => {
      loadMock.mockResolvedValue(twinLoad(null));
      createManyMock.mockImplementation(async (_ctx: unknown, inputs: any[]) =>
        inputs.map((i) => ({ algaEntityId: i.algaEntityId, ok: true }))
      );
      await openBulk();
      // Neither twin is suggested (same-batch guard); the untouched third row is.
      expect(screen.queryByTestId(`${P}-suggested-svc-pbi-2`)).not.toBeInTheDocument();
      expect(screen.getByTestId(`${P}-suggested-svc-host`)).toBeInTheDocument();
      // Reload reports twin 1 mapped to PBI and Hosting's target HOST as held.
      loadMock.mockResolvedValue({
        ...twinLoad('svc-pbi-1'),
        mappings: [
          { id: 'm-1', alga_entity_id: 'svc-pbi-1', external_entity_id: 'PBI', metadata: { xeroTargetKind: 'item' } },
          { id: 'm-2', alga_entity_id: 'svc-other', external_entity_id: 'HOST', metadata: { xeroTargetKind: 'item' } }
        ]
      });
      fireEvent.click(saveAll());
      await waitFor(() => expect(createManyMock).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.queryByTestId(`${P}-suggested-svc-host`)).not.toBeInTheDocument());
      expect(screen.queryByTestId(`${P}-suggested-svc-pbi-2`)).not.toBeInTheDocument();
      expect(el(`${P}-select-svc-host`).checked).toBe(false);
    });
  });
});

describe('AccountingMappingModuleView bulk grid after a failed save request', () => {
  const LOST =
    'The connection was lost or timed out before this row was confirmed. Wait a minute, then save again. Rows already saved will show as mapped.';
  const RELOAD_FAILED = 'Unable to load mapping data. Please try again.';

  beforeAll(() => {
    if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
  });
  beforeEach(() => {
    vi.clearAllMocks();
    loadMock.mockResolvedValue(loadResult());
    createManyMock.mockRejectedValue(new TypeError('Failed to fetch'));
  });
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, '', '/');
  });

  /** The fresh mappings a reload returns: the fixture's own plus `targets`. */
  const reloaded = (targets: Array<[string, string, 'item' | 'account']>) => {
    const base = loadResult();
    return {
      ...base,
      mappings: [
        ...base.mappings,
        ...targets.map(([algaId, code, kind]) => ({
          id: `m-${algaId}`,
          alga_entity_id: algaId,
          external_entity_id: code,
          metadata: { xeroTargetKind: kind }
        }))
      ]
    };
  };

  const showAllRows = async () => {
    fireEvent.click(el(`${P}-filter-status`));
    fireEvent.click(await screen.findByRole('option', { name: 'All' }));
  };

  it('marks the rows the reload confirms as Saved and explains the rest', async () => {
    await openBulk();
    await showAllRows();
    loadMock.mockResolvedValue(reloaded([['svc-basic', 'M365-BASIC', 'item']]));
    fireEvent.click(saveAll());

    await waitFor(() => expect(screen.getByTestId(`${P}-status-svc-basic`)).toHaveTextContent('Saved'));
    expect(screen.getByTestId(`${P}-error-svc-std`)).toHaveTextContent(LOST);
    expect(screen.getByTestId(`${P}-error-svc-host`)).toHaveTextContent(LOST);
    expect(screen.queryByTestId(`${P}-error-svc-basic`)).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('Failed to fetch');
  });

  it('keeps the grid, edits and selection, and offers Reload, when the reload fails too', async () => {
    await openBulk();
    fireEvent.click(el(`${P}-ignore-svc-basic`));
    loadMock.mockRejectedValue(new TypeError('Failed to fetch'));
    fireEvent.click(saveAll());

    expect(await screen.findByRole('alert')).toHaveTextContent(RELOAD_FAILED);
    expect(screen.getByTestId(`${P}-grid`)).toBeInTheDocument();
    expect(screen.getByTestId(`${P}-error-svc-std`)).toHaveTextContent(LOST);
    expect(screen.getByTestId(`${P}-error-svc-host`)).toHaveTextContent(LOST);
    expect(el(`${P}-ignore-svc-basic`).checked).toBe(true);
    expect(el(`${P}-select-svc-std`).checked).toBe(true);
    expect(el(`${P}-select-svc-host`).checked).toBe(true);
    expect(screen.getByTestId(`${P}-count`)).toHaveTextContent('2');
    expect(document.body).not.toHaveTextContent('Failed to fetch');

    loadMock.mockResolvedValue(loadResult());
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(el(`${P}-ignore-svc-basic`).checked).toBe(true);
  });

  it('shows rows as mapped, not failed, once a refresh or a second save finds their mapping', async () => {
    await openBulk();
    await showAllRows();
    loadMock.mockRejectedValue(new TypeError('Failed to fetch'));
    fireEvent.click(saveAll());
    expect(await screen.findByTestId(`${P}-error-svc-basic`)).toHaveTextContent(LOST);

    // The server had saved one row, and another user mapped svc-host elsewhere.
    loadMock.mockResolvedValue(reloaded([['svc-basic', 'M365-BASIC', 'item'], ['svc-host', 'MISC', 'item']]));
    fireEvent.click(await screen.findByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.getByTestId(`${P}-status-svc-basic`)).toHaveTextContent(/^Mapped$/));
    expect(screen.getByTestId(`${P}-error-svc-host`)).toHaveTextContent(LOST);
    expect(screen.getByTestId(`${P}-error-svc-std`)).toHaveTextContent(LOST);

    // The server finished svc-std in the meantime, so the second save is refused.
    createManyMock.mockResolvedValue([
      { algaEntityId: 'svc-std', ok: false, error: 'A mapping already exists for this entity.' }
    ]);
    loadMock.mockResolvedValue(
      reloaded([['svc-basic', 'M365-BASIC', 'item'], ['svc-host', 'MISC', 'item'], ['svc-std', 'M365-STD', 'item']])
    );
    fireEvent.click(saveAll());
    await waitFor(() => expect(createManyMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId(`${P}-status-svc-std`)).toHaveTextContent(/^Mapped$/));
  });

  it('does not report a row now mapped to a different target as Saved', async () => {
    await openBulk();
    await showAllRows();
    loadMock.mockResolvedValue(reloaded([['svc-host', 'MISC', 'item']]));
    fireEvent.click(saveAll());

    expect(await screen.findByTestId(`${P}-error-svc-host`)).toHaveTextContent(LOST);
    expect(screen.getByTestId(`${P}-status-svc-host`)).not.toHaveTextContent('Saved');
  });

  // Next.js throws a plain-text gateway body as the message of an ordinary Error.
  const ENVOY_BODY =
    'upstream connect error or disconnect/reset before headers. retried and the latest reset reason: connection termination';

  it('explains a plain-text gateway body instead of showing it', async () => {
    createManyMock.mockRejectedValue(new Error(ENVOY_BODY));
    await openBulk();
    await showAllRows();
    loadMock.mockResolvedValue(reloaded([['svc-basic', 'M365-BASIC', 'item']]));
    fireEvent.click(saveAll());

    await waitFor(() => expect(screen.getByTestId(`${P}-status-svc-basic`)).toHaveTextContent('Saved'));
    expect(screen.getByTestId(`${P}-error-svc-std`)).toHaveTextContent(LOST);
    expect(screen.getByTestId(`${P}-error-svc-host`)).toHaveTextContent(LOST);
    expect(document.body).not.toHaveTextContent('upstream connect error');
  });

  it('shows no gateway text when the save and the reload both get one', async () => {
    createManyMock.mockRejectedValue(new Error(ENVOY_BODY));
    await openBulk();
    loadMock.mockRejectedValue(new Error('503 Service Unavailable\n'));
    fireEvent.click(saveAll());

    expect(await screen.findByRole('alert')).toHaveTextContent(RELOAD_FAILED);
    expect(screen.getByTestId(`${P}-grid`)).toBeInTheDocument();
    expect(screen.getByTestId(`${P}-error-svc-host`)).toHaveTextContent(LOST);
    expect(document.body).not.toHaveTextContent('upstream connect error');
    expect(document.body).not.toHaveTextContent('Service Unavailable');
  });

  it('keeps a permission error as its own message', async () => {
    const denied = 'Permission denied: You do not have permission to manage accounting mappings.';
    createManyMock.mockRejectedValue(new Error(denied));
    await openBulk();
    fireEvent.click(saveAll());

    expect(await screen.findByTestId(`${P}-error-svc-host`)).toHaveTextContent(denied);
    expect(document.body).not.toHaveTextContent(LOST);
  });

  it('does not confuse item:200 with account:200', async () => {
    const base = loadResult();
    loadMock.mockResolvedValue({
      ...base,
      mappings: [],
      algaEntities: [{ id: 'svc-item', name: 'Item two hundred', baseName: 'Item two hundred' }],
      externalEntities: [item('200', 'Item two hundred')]
    });
    await openBulk();
    await showAllRows();
    // The service is now on account 200, not the item 200 that was sent.
    loadMock.mockResolvedValue({
      ...base,
      mappings: [
        { id: 'm-item', alga_entity_id: 'svc-item', external_entity_id: '200', metadata: { xeroTargetKind: 'account' } }
      ],
      algaEntities: [{ id: 'svc-item', name: 'Item two hundred', baseName: 'Item two hundred' }],
      externalEntities: [item('200', 'Item two hundred')]
    });
    fireEvent.click(saveAll());

    await waitFor(() => expect(createManyMock).toHaveBeenCalledTimes(1));
    expect(createManyMock.mock.calls[0][1].map((i: any) => i.externalEntityId)).toEqual(['item:200']);
    expect(await screen.findByTestId(`${P}-error-svc-item`)).toHaveTextContent(LOST);
  });

  it('recovers rows that lose their connection one by one (modules without createMany)', async () => {
    createMock.mockImplementation(async (_ctx: unknown, input: any) => {
      if (input.algaEntityId === 'svc-basic') return { id: 'new' };
      if (input.algaEntityId === 'svc-std') throw new Error('A mapping already exists for this entity.');
      throw new TypeError('Failed to fetch');
    });
    render(<AccountingMappingModuleView module={buildModule({ createMany: undefined })} context={context} />);
    fireEvent.click(await screen.findByText('Bulk map'));
    await screen.findByTestId(`${P}-grid`);
    await showAllRows();
    // Host committed although its response never arrived.
    loadMock.mockResolvedValue(reloaded([['svc-host', 'HOST', 'item']]));
    fireEvent.click(saveAll());

    await waitFor(() => expect(screen.getByTestId(`${P}-status-svc-host`)).toHaveTextContent('Saved'));
    expect(screen.getByTestId(`${P}-error-svc-std`)).toHaveTextContent('A mapping already exists for this entity.');
    expect(document.body).not.toHaveTextContent('Failed to fetch');
  });
});

describe('AccountingMappingModuleView bulk grid without a provider catalog', () => {
  // QuickBooks CSV/Desktop and Xero CSV have no catalog to pick from, like the
  // single-mapping dialog's free-text fallback.
  const MP = 'qbcsv-service-mappings-bulk';
  const manualModule = () =>
    buildModule({
      id: 'qbcsv-service-mappings',
      adapterType: 'quickbooks_csv',
      externalTarget: undefined,
      manualExternalEntry: true,
      labels: {
        tab: 'Items / Services',
        addButton: 'Add Service Mapping',
        algaColumn: 'Alga Service',
        externalColumn: 'QuickBooks Item',
        dialog: { addTitle: 'Add', editTitle: 'Edit', algaField: 'Alga Service', externalField: 'QuickBooks Item' },
        deleteConfirmation: { title: 'Delete', message: () => 'Delete?' }
      }
    } as Partial<AccountingMappingModule>);

  beforeAll(() => {
    if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
  });
  beforeEach(() => {
    vi.clearAllMocks();
    loadMock.mockResolvedValue({ ...loadResult([]), externalEntities: [] });
  });
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, '', '/');
  });

  async function openManualBulk() {
    render(<AccountingMappingModuleView module={manualModule()} context={{ realmId: null }} />);
    fireEvent.click(await screen.findByText('Bulk map'));
    await screen.findByTestId(`${MP}-grid`);
  }

  it('renders a writable text field per row instead of an empty picker', async () => {
    await openManualBulk();
    const input = el(`${MP}-external-svc-host`);
    expect(input.tagName).toBe('INPUT');
    expect(input).toHaveAttribute('placeholder', 'Enter QuickBooks Item...');
    expect(screen.getByText('Enter the identifier exactly as it appears in your accounting system.')).toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'Web Hosting' } });
    expect(el(`${MP}-external-svc-host`).value).toBe('Web Hosting');
    expect(el(`${MP}-select-svc-host`)).toBeChecked();
    expect(screen.getByTestId(`${MP}-count`)).toHaveTextContent('1 to save');
  });

  it('keeps the field focused while a value is typed into it', async () => {
    await openManualBulk();
    const input = el(`${MP}-external-svc-host`);
    input.focus();

    // The first character gives the cell text it did not have, which used to
    // rebuild the cell and drop the caret after one keystroke.
    fireEvent.change(input, { target: { value: 'W' } });
    expect(el(`${MP}-external-svc-host`)).toBe(input);
    expect(document.activeElement).toBe(input);

    fireEvent.change(input, { target: { value: 'Web Hosting' } });
    expect(el(`${MP}-external-svc-host`).value).toBe('Web Hosting');
    expect(document.activeElement).toBe(input);
  });

  it('greys the field out and drops it from the count when the row is ignored', async () => {
    await openManualBulk();
    fireEvent.change(el(`${MP}-external-svc-host`), { target: { value: 'Web Hosting' } });
    expect(screen.getByTestId(`${MP}-count`)).toHaveTextContent('1 to save');

    fireEvent.click(el(`${MP}-ignore-svc-host`));
    expect(el(`${MP}-external-svc-host`)).toBeDisabled();
    expect(el(`${MP}-external-svc-host`).className).toContain('disabled:opacity-50');
    expect(el(`${MP}-select-svc-host`)).not.toBeChecked();
    expect(screen.getByTestId(`${MP}-count`)).toHaveTextContent('0 to save');
    expect(screen.getByTestId(`${MP}-status-svc-host`)).toHaveTextContent('Ignored');
  });

  it('treats a whitespace-only value as blank', async () => {
    await openManualBulk();
    fireEvent.change(el(`${MP}-external-svc-host`), { target: { value: '   ' } });
    expect(el(`${MP}-select-svc-host`)).not.toBeChecked();
    expect(screen.getByTestId(`${MP}-count`)).toHaveTextContent('0 to save');
    expect(screen.getByTestId(`${MP}-status-svc-host`)).toHaveTextContent('—');
  });

  it('saves the typed values, trimmed, and skips blank or ignored rows', async () => {
    createManyMock.mockImplementation(async (_ctx: unknown, inputs: any[]) =>
      inputs.map((i) => ({ algaEntityId: i.algaEntityId, ok: true }))
    );
    await openManualBulk();
    fireEvent.change(el(`${MP}-external-svc-host`), { target: { value: '  Web Hosting  ' } });
    fireEvent.change(el(`${MP}-external-svc-backup`), { target: { value: 'Managed Backup' } });
    fireEvent.change(el(`${MP}-external-svc-basic`), { target: { value: '   ' } });
    fireEvent.click(el(`${MP}-ignore-svc-backup`));

    await act(async () => {
      fireEvent.click(saveAll());
    });
    await waitFor(() => expect(createManyMock).toHaveBeenCalledTimes(1));
    expect(createManyMock.mock.calls[0][1]).toEqual([
      expect.objectContaining({ algaEntityId: 'svc-host', externalEntityId: 'Web Hosting' })
    ]);
  });
});

describe('bulk grid manual-entry opt-in', () => {
  beforeAll(() => {
    if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
  });
  beforeEach(() => {
    vi.clearAllMocks();
    loadMock.mockResolvedValue({ ...loadResult([]), externalEntities: [] });
  });
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, '', '/');
  });

  it('only file-based modules that opt in type the target', () => {
    expect(isManualEntryModule({ manualExternalEntry: true })).toBe(true);
    expect(isManualEntryModule({})).toBe(false);
    expect(isManualEntryModule({ manualExternalEntry: false })).toBe(false);
    // A multi-catalog target kind always needs a catalog pick.
    expect(isManualEntryModule({ manualExternalEntry: true, externalTarget: {} as never })).toBe(false);
  });

  it('keeps the catalog picker when a catalog-backed module returns an empty catalog', async () => {
    const qboLike = buildModule({ id: 'qbo-live-service-mappings', adapterType: 'quickbooks_online', externalTarget: undefined } as Partial<AccountingMappingModule>);
    render(<AccountingMappingModuleView module={qboLike} context={context} />);
    fireEvent.click(await screen.findByText('Bulk map'));
    await screen.findByTestId('qbo-live-service-mappings-bulk-grid');

    expect(document.querySelector('input#qbo-live-service-mappings-bulk-external-svc-host')).toBeNull();
    expect(screen.queryByText('Enter the identifier exactly as it appears in your accounting system.')).toBeNull();
  });
});

describe('AccountingMappingModuleView bulk grid without a provider catalog', () => {
  // QuickBooks CSV/Desktop and Xero CSV have no catalog to pick from, like the
  // single-mapping dialog's free-text fallback.
  const MP = 'qbcsv-service-mappings-bulk';
  const manualModule = () =>
    buildModule({
      id: 'qbcsv-service-mappings',
      adapterType: 'quickbooks_csv',
      externalTarget: undefined,
      manualExternalEntry: true,
      labels: {
        tab: 'Items / Services',
        addButton: 'Add Service Mapping',
        algaColumn: 'Alga Service',
        externalColumn: 'QuickBooks Item',
        dialog: { addTitle: 'Add', editTitle: 'Edit', algaField: 'Alga Service', externalField: 'QuickBooks Item' },
        deleteConfirmation: { title: 'Delete', message: () => 'Delete?' }
      }
    } as Partial<AccountingMappingModule>);

  beforeAll(() => {
    if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
  });
  beforeEach(() => {
    vi.clearAllMocks();
    loadMock.mockResolvedValue({ ...loadResult([]), externalEntities: [] });
  });
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, '', '/');
  });

  async function openManualBulk() {
    render(<AccountingMappingModuleView module={manualModule()} context={{ realmId: null }} />);
    fireEvent.click(await screen.findByText('Bulk map'));
    await screen.findByTestId(`${MP}-grid`);
  }

  it('renders a writable text field per row instead of an empty picker', async () => {
    await openManualBulk();
    const input = el(`${MP}-external-svc-host`);
    expect(input.tagName).toBe('INPUT');
    expect(input).toHaveAttribute('placeholder', 'Enter QuickBooks Item...');
    expect(screen.getByText('Enter the identifier exactly as it appears in your accounting system.')).toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'Web Hosting' } });
    expect(el(`${MP}-external-svc-host`).value).toBe('Web Hosting');
    expect(el(`${MP}-select-svc-host`)).toBeChecked();
    expect(screen.getByTestId(`${MP}-count`)).toHaveTextContent('1 to save');
  });

  it('saves the typed values, trimmed, and skips blank or ignored rows', async () => {
    createManyMock.mockImplementation(async (_ctx: unknown, inputs: any[]) =>
      inputs.map((i) => ({ algaEntityId: i.algaEntityId, ok: true }))
    );
    await openManualBulk();
    fireEvent.change(el(`${MP}-external-svc-host`), { target: { value: '  Web Hosting  ' } });
    fireEvent.change(el(`${MP}-external-svc-backup`), { target: { value: 'Managed Backup' } });
    fireEvent.change(el(`${MP}-external-svc-basic`), { target: { value: '   ' } });
    fireEvent.click(el(`${MP}-ignore-svc-backup`));

    await act(async () => {
      fireEvent.click(saveAll());
    });
    await waitFor(() => expect(createManyMock).toHaveBeenCalledTimes(1));
    expect(createManyMock.mock.calls[0][1]).toEqual([
      expect.objectContaining({ algaEntityId: 'svc-host', externalEntityId: 'Web Hosting' })
    ]);
  });
});

describe('AccountingMappingModuleView bulk grid with metadata fields (QuickBooks Desktop)', () => {
  const DP = 'quickbooks_desktop-service-mapping-bulk';
  const desktopModule = () =>
    buildModule({
      id: 'quickbooks_desktop-service-mapping',
      adapterType: 'quickbooks_desktop',
      externalTarget: undefined,
      manualExternalEntry: true,
      createMany: undefined,
      labels: {
        tab: 'Items / Services',
        addButton: 'Add mapping',
        algaColumn: 'Items / Services',
        externalColumn: 'Desktop income account name',
        dialog: { addTitle: 'Add', editTitle: 'Edit', algaField: 'Items / Services', externalField: 'Desktop income account name' },
        deleteConfirmation: { title: 'Delete', message: () => 'Delete?' }
      },
      metadata: { fields: [{ key: 'qbdItem', label: 'Desktop item name', required: true }] }
    } as Partial<AccountingMappingModule>);

  beforeAll(() => {
    if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
  });
  beforeEach(() => {
    vi.clearAllMocks();
    const base = loadResult(['svc-mapped']);
    loadMock.mockResolvedValue({
      ...base,
      mappings: base.mappings.map((m) => ({ ...m, external_entity_id: 'Services Income', metadata: { qbdItem: 'Done Item' } })),
      externalEntities: []
    });
    createMock.mockResolvedValue({ id: 'new' });
  });
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, '', '/');
  });

  async function openDesktopBulk() {
    render(<AccountingMappingModuleView module={desktopModule()} context={{ realmId: null }} />);
    fireEvent.click(await screen.findByText('Bulk map'));
    await screen.findByTestId(`${DP}-grid`);
  }

  it('shows writable account and item name columns, and saves a row only when both are filled', async () => {
    await openDesktopBulk();
    expect(screen.getByText('Desktop income account name')).toBeInTheDocument();
    expect(screen.getByText('Desktop item name')).toBeInTheDocument();

    fireEvent.change(el(`${DP}-external-svc-host`), { target: { value: 'Services Income' } });
    expect(screen.getByTestId(`${DP}-status-svc-host`)).toHaveTextContent('Needs Desktop item name');
    expect(screen.getByTestId(`${DP}-count`)).toHaveTextContent('0 to save');

    fireEvent.change(el(`${DP}-field-qbdItem-svc-host`), { target: { value: '  Web Hosting  ' } });
    expect(screen.getByTestId(`${DP}-status-svc-host`)).toHaveTextContent('Pending');
    expect(screen.getByTestId(`${DP}-count`)).toHaveTextContent('1 to save');

    await act(async () => {
      fireEvent.click(saveAll());
    });
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
    expect(createMock.mock.calls[0][1]).toEqual(expect.objectContaining({
      algaEntityId: 'svc-host',
      externalEntityId: 'Services Income',
      metadata: { qbdItem: 'Web Hosting' }
    }));
  });

  it('shows the stored item name on mapped rows', async () => {
    await openDesktopBulk();
    fireEvent.click(document.getElementById(`${DP}-filter-status`)!);
    fireEvent.click(await screen.findByRole('option', { name: 'All' }));
    expect(await screen.findByText('Done Item')).toBeInTheDocument();
  });
});

describe('bulk grid manual-entry opt-in', () => {
  beforeAll(() => {
    if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
  });
  beforeEach(() => {
    vi.clearAllMocks();
    loadMock.mockResolvedValue({ ...loadResult([]), externalEntities: [] });
  });
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, '', '/');
  });

  it('only file-based modules that opt in type the target', () => {
    expect(isManualEntryModule({ manualExternalEntry: true })).toBe(true);
    expect(isManualEntryModule({})).toBe(false);
    expect(isManualEntryModule({ manualExternalEntry: false })).toBe(false);
    // A multi-catalog target kind always needs a catalog pick.
    expect(isManualEntryModule({ manualExternalEntry: true, externalTarget: {} as never })).toBe(false);
  });

  it('keeps the catalog picker when a catalog-backed module returns an empty catalog', async () => {
    const qboLike = buildModule({ id: 'qbo-live-service-mappings', adapterType: 'quickbooks_online', externalTarget: undefined } as Partial<AccountingMappingModule>);
    render(<AccountingMappingModuleView module={qboLike} context={context} />);
    fireEvent.click(await screen.findByText('Bulk map'));
    await screen.findByTestId('qbo-live-service-mappings-bulk-grid');

    expect(document.querySelector('input#qbo-live-service-mappings-bulk-external-svc-host')).toBeNull();
    expect(screen.queryByText('Enter the identifier exactly as it appears in your accounting system.')).toBeNull();
  });
});
