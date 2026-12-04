// @vitest-environment jsdom
import React from 'react';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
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
vi.mock('@alga-psa/authorization/ticketRecordAuthorization', () => ({
  authorizeTicketRecordAccess: vi.fn(async () => undefined), TicketRecordAccessDeniedError: class extends Error {},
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
import { listTicketMaterials, updateTicketMaterial } from '@alga-psa/tickets/actions/materialCatalogActions';

let db: Knex;
const tenant = uuid();
const user = uuid();
const client = uuid();
const ticket = uuid();
const product = uuid();
const contract = uuid();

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
}, 300_000);
afterEach(cleanup);
afterAll(async () => { if (db) await db.destroy(); });

it.each([
  { initial: 'billable', mode: 'billable', rate: 4250, clear: false },
  { initial: 'billable', mode: 'non_billable', rate: 0, clear: false },
  { initial: 'billable', mode: 'contract_covered', rate: 0, clear: false },
  { initial: 'contract_covered', mode: 'billable', rate: 0, clear: false },
  { initial: 'contract_covered', mode: 'contract_covered', rate: 0, clear: true },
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
    const loadContracts = async () => [{ contract_id: contract, contract_name: 'S8 agreement' }];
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
      fireEvent.change(newer.getByLabelText('materials.contract'), { target: { value: clear ? '__none__' : contract } });
    }
    fireEvent.click(newer.getByRole('button', { name: 'chargeEdit.save' }));
    await waitFor(() => expect(newClosed).toHaveBeenCalledOnce());
    const billing = { billing_mode: mode, rate: String(rate), contract_id: mode === 'contract_covered' && !clear ? contract : null };
    expect(await db('ticket_materials').where({ tenant, ticket_material_id: material }).first()).toMatchObject(billing);
    fireEvent.change(older.getByLabelText('fixedFeeServices.description'), { target: { value: 'Description from stale editor' } });
    fireEvent.click(older.getByRole('button', { name: 'chargeEdit.save' }));
    await waitFor(() => expect(oldClosed).toHaveBeenCalledOnce());
    expect(await db('ticket_materials').where({ tenant, ticket_material_id: material }).first()).toMatchObject({
      ...billing, description: 'Description from stale editor', quantity: 1,
    });
  },
);
