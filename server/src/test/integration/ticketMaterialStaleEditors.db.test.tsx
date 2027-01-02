// @vitest-environment jsdom
import React from 'react';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import type { Knex } from 'knex';
import { v4 as uuid } from 'uuid';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../packages/tickets/src/actions/_dbTestUtils';

// Real dialogs -> real update action/validation -> locked Postgres rows. Only
// authentication and UI infrastructure are replaced; persistence is not mocked.
const auth = vi.hoisted(() => ({ tenant: '', user: '', connect: vi.fn() }));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: unknown[]) => unknown) => (...args: unknown[]) => action(
    { user_id: auth.user, user_type: 'internal' }, { tenant: auth.tenant }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/authorization/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/authorization/ticketRecordAuthorization', () => ({
  authorizeTicketRecordAccess: vi.fn(async ({ ticketId }: { ticketId: string }) =>
    db('tickets').where({ tenant, ticket_id: ticketId }).first()),
  TicketRecordAccessDeniedError: class extends Error {},
  TicketRecordNotFoundError: class extends Error {},
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(), createTenantKnex: auth.connect,
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string) => key }), useOptionalI18n: () => ({ locale: 'en' }),
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ id, children, footer }: React.PropsWithChildren<{ id: string; footer: React.ReactNode }>) =>
    <section data-testid={id}>{children}{footer}</section>,
  DialogContent: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, label, value, onValueChange, options, disabled }: {
    id: string; label: string; value: string; onValueChange: (value: string) => void; disabled?: boolean;
    options: { value: string; label: string }[];
  }) => <><label htmlFor={id}>{label}</label><select id={id} value={value} disabled={disabled}
    onChange={(event) => onValueChange(event.target.value)}>
    {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
  </select></>,
}));
vi.mock('@alga-psa/ui/ui-reflection/useAutomationIdAndRegister', () => ({
  useAutomationIdAndRegister: ({ id }: { id: string }) => ({ automationIdProps: { id } }),
}));

import TicketChargeEditDialog from '@alga-psa/tickets/components/ticket/TicketChargeEditDialog';
import { listClientActiveContractsForMaterial, listTicketMaterials, updateTicketMaterial } from '@alga-psa/tickets/actions/materialCatalogActions';

let db: Knex;
const tenant = uuid();
const user = uuid();
const client = uuid();
const ticket = uuid();
const product = uuid();
const contract = uuid();
const otherClient = uuid();
const otherContract = uuid();
const replacementContract = uuid();

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  auth.tenant = tenant;
  auth.user = user;
  auth.connect.mockImplementation(async () => ({ knex: db, tenant }));
  await db('tenants').insert({ tenant, client_name: 'S8 editors', email: `${tenant}@example.com` });
  await db('users').insert({ tenant, user_id: user, username: user, email: `${user}@example.com`, hashed_password: 'x', user_type: 'internal' });
  await db('clients').insert({ tenant, client_id: client, client_name: 'Editor client' });
  const board = uuid();
  const status = uuid();
  const type = uuid();
  await db('boards').insert({ tenant, board_id: board, board_name: 'S8' });
  await db('statuses').insert({ tenant, status_id: status, name: 'Open', status_type: 'ticket', order_number: 1, created_by: user, board_id: board });
  await db('tickets').insert({ tenant, ticket_id: ticket, ticket_number: 'S8-editors', title: 'S8', client_id: client, board_id: board, status_id: status, entered_by: user });
  await db('service_types').insert({ tenant, id: type, name: 'S8' });
  await db('service_catalog').insert({ tenant, service_id: product, service_name: 'S8 product', item_kind: 'product', billing_method: 'per_unit', default_rate: 2500, custom_service_type_id: type });
  await db('contracts').insert({ tenant, contract_id: contract, contract_name: 'S8 agreement', status: 'active' });
  await db('client_contracts').insert({ tenant, client_contract_id: uuid(), client_id: client, contract_id: contract, start_date: '2020-01-01', is_active: true });
  await db('clients').insert({ tenant, client_id: otherClient, client_name: 'Changed ticket client' });
  await db('contracts').insert([
    { tenant, contract_id: otherContract, contract_name: 'Other client agreement', status: 'active' },
    { tenant, contract_id: replacementContract, contract_name: 'Replacement agreement', status: 'active' },
  ]);
  await db('client_contracts').insert([
    { tenant, client_contract_id: uuid(), client_id: otherClient, contract_id: otherContract, start_date: '2020-01-01', is_active: true },
    { tenant, client_contract_id: uuid(), client_id: client, contract_id: replacementContract, start_date: '2020-01-01', is_active: true },
  ]);
}, 300_000);
afterEach(cleanup);
afterAll(async () => { if (db) await db.destroy(); });

async function coveredSnapshot(contractId: string | null) {
  const materialId = uuid();
  await db('ticket_materials').insert({ tenant, ticket_material_id: materialId, ticket_id: ticket,
    client_id: client, service_id: product, quantity: 1, description: 'Original', rate: 0,
    currency_code: 'EUR', billing_mode: 'contract_covered', contract_id: contractId });
  const listed = await listTicketMaterials(ticket);
  if (!Array.isArray(listed)) throw new Error('Material listing failed');
  const snapshot = listed.find((row) => row.ticket_material_id === materialId);
  if (!snapshot) throw new Error('Material missing from listing');
  return snapshot;
}

it('preserves attribution while the ticket client changes, then offers only contracts accepted for the material client', async () => {
  const snapshot = await coveredSnapshot(contract);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const closed = vi.fn();
  const edit = (loadContracts: () => ReturnType<typeof listClientActiveContractsForMaterial>) => <TicketChargeEditDialog
    id="client-change" quantity={snapshot.quantity} description={snapshot.description}
    pricing={{ billingMode: snapshot.billing_mode, rate: snapshot.rate, currency: snapshot.currency_code,
      contractId: snapshot.contract_id, contractName: snapshot.contract_name, clientId: snapshot.client_id, loadContracts }}
    onSave={(input) => updateTicketMaterial(snapshot.ticket_material_id, input)} onClose={closed} />;
  const view = render(edit(async () => { await gate; return listClientActiveContractsForMaterial(ticket, snapshot.ticket_material_id); }));
  await db('tickets').where({ tenant, ticket_id: ticket }).update({ client_id: otherClient });
  const editor = within(view.container);
  fireEvent.change(editor.getByLabelText('fixedFeeServices.description'), { target: { value: 'Changed ticket, same attribution' } });
  fireEvent.click(editor.getByRole('button', { name: 'actions.saveChanges' }));
  await waitFor(() => expect(closed).toHaveBeenCalledOnce());
  expect(await db('ticket_materials').where({ tenant, ticket_material_id: snapshot.ticket_material_id }).first())
    .toMatchObject({ description: 'Changed ticket, same attribution', client_id: client, billing_mode: 'contract_covered', rate: '0', contract_id: contract });
  view.unmount();
  const reopened = render(edit(() => listClientActiveContractsForMaterial(ticket, snapshot.ticket_material_id)));
  const controls = within(reopened.container);
  await waitFor(() => expect(controls.getByLabelText('materials.contract')).toBeEnabled());
  expect(controls.getAllByRole('option').map((option) => option.textContent)).toContain('Replacement agreement');
  expect(controls.queryByRole('option', { name: 'Other client agreement' })).toBeNull();
  await act(async () => release());
  expect(controls.queryByRole('option', { name: 'Other client agreement' })).toBeNull();
  const refused = await updateTicketMaterial(snapshot.ticket_material_id, { quantity: 1, description: 'Foreign attachment', contract_id: otherContract });
  expect(refused).toHaveProperty('messageKey', 'features/tickets:errors.material.contractUnavailable');
  fireEvent.change(controls.getByLabelText('materials.contract'), { target: { value: replacementContract } });
  fireEvent.click(controls.getByRole('button', { name: 'actions.saveChanges' }));
  await waitFor(() => expect(closed).toHaveBeenCalledTimes(2));
  expect(await db('ticket_materials').where({ tenant, ticket_material_id: snapshot.ticket_material_id }).first())
    .toMatchObject({ client_id: client, contract_id: replacementContract, billing_mode: 'contract_covered', rate: '0' });
});

it.each(['pending', 'thrown', 'message', 'permission'])('persists quantity and description with saved empty coverage during %s lookup', async (outcome) => {
  const snapshot = await coveredSnapshot(null);
  const loadContracts = async () => {
    if (outcome === 'pending') return new Promise<never>(() => {});
    if (outcome === 'thrown') throw new Error('Offline');
    return outcome === 'message' ? { actionError: 'Offline' } : { permissionError: 'Denied' };
  };
  const closed = vi.fn();
  const view = render(<TicketChargeEditDialog id="empty-covered" quantity={snapshot.quantity} description={snapshot.description}
    pricing={{ billingMode: snapshot.billing_mode, rate: snapshot.rate, currency: snapshot.currency_code,
      contractId: snapshot.contract_id, clientId: snapshot.client_id, loadContracts }}
    onSave={(input) => updateTicketMaterial(snapshot.ticket_material_id, input)} onClose={closed} />);
  const controls = within(view.container);
  if (outcome !== 'pending') await controls.findByText('materials.contractsLoadError');
  fireEvent.change(controls.getByLabelText('fixedFeeServices.description'), { target: { value: 'Empty coverage retained' } });
  fireEvent.change(controls.getByLabelText('fixedFeeServices.quantity'), { target: { value: '2' } });
  fireEvent.click(controls.getByRole('button', { name: 'actions.saveChanges' }));
  await waitFor(() => expect(closed).toHaveBeenCalledOnce());
  expect(await db('ticket_materials').where({ tenant, ticket_material_id: snapshot.ticket_material_id }).first())
    .toMatchObject({ description: 'Empty coverage retained', quantity: 2, billing_mode: 'contract_covered', rate: '0', contract_id: null });
});

it.each([
  { initial: 'billable', mode: 'billable', rate: 4250, clear: false },
  { initial: 'billable', mode: 'non_billable', rate: 0, clear: false },
  { initial: 'billable', mode: 'contract_covered', rate: 0, clear: false },
  { initial: 'contract_covered', mode: 'billable', rate: 0, clear: false },
  { initial: 'contract_covered', mode: 'contract_covered', rate: 0, clear: true },
  { initial: 'contract_covered', mode: 'contract_covered', rate: 0, clear: false },
] as const)(
  'preserves newer $mode billing after $initial (rate=$rate, clear=$clear) through a stale description save', async ({ initial, mode, rate, clear }) => {
    const material = uuid();
    await db('ticket_materials').insert({ tenant, ticket_material_id: material, ticket_id: ticket,
      client_id: client, service_id: product, quantity: 1, description: 'Old description',
      rate: initial === 'billable' ? 2500 : 0, currency_code: 'EUR', billing_mode: initial,
      contract_id: initial === 'contract_covered' ? contract : null });
    // Use the same action result the card receives, including PostgreSQL's
    // bigint representation. Do not normalize the rate in the fixture.
    const listed = await listTicketMaterials(ticket);
    if (!Array.isArray(listed)) throw new Error('Material listing failed');
    const snapshot = listed.find((row) => row.ticket_material_id === material);
    if (!snapshot) throw new Error('New material missing from listing');
    const oldClosed = vi.fn();
    const newClosed = vi.fn();
    const loadContracts = () => listClientActiveContractsForMaterial(ticket, snapshot.ticket_material_id);
    const view = render(<>
      {['old', 'new'].map((id) => <TicketChargeEditDialog key={id} id={id} quantity={1} description={snapshot.description}
        pricing={{ billingMode: snapshot.billing_mode, rate: snapshot.rate, currency: snapshot.currency_code, contractId: snapshot.contract_id, contractName: snapshot.contract_name, loadContracts }}
        onSave={(input) => updateTicketMaterial(material, input)} onClose={id === 'old' ? oldClosed : newClosed} />)}
    </>);
    const newer = within(view.getByTestId('new'));
    const older = within(view.getByTestId('old'));
    if (mode !== initial) fireEvent.change(newer.getByLabelText('materials.billingMode'), { target: { value: mode } });
    if (mode === 'billable') fireEvent.change(newer.getByLabelText('materials.rate'), { target: { value: String(rate / 100) } });
    if (mode === 'contract_covered') {
      await waitFor(() => expect((newer.getByLabelText('materials.contract') as HTMLSelectElement).disabled).toBe(false));
      fireEvent.change(newer.getByLabelText('materials.contract'), { target: { value: clear ? '__none__' : replacementContract } });
    }
    fireEvent.click(newer.getByRole('button', { name: 'actions.saveChanges' }));
    await waitFor(() => expect(newClosed).toHaveBeenCalledOnce());
    const billing = { billing_mode: mode, rate: String(rate), contract_id: mode === 'contract_covered' && !clear ? replacementContract : null };
    expect(await db('ticket_materials').where({ tenant, ticket_material_id: material }).first()).toMatchObject(billing);
    fireEvent.change(older.getByLabelText('fixedFeeServices.description'), { target: { value: 'Description from stale editor' } });
    fireEvent.click(older.getByRole('button', { name: 'actions.saveChanges' }));
    await waitFor(() => expect(oldClosed).toHaveBeenCalledOnce());
    expect(await db('ticket_materials').where({ tenant, ticket_material_id: material }).first()).toMatchObject({
      ...billing, description: 'Description from stale editor', quantity: 1,
    });
  },
);
