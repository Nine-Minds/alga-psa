// @vitest-environment jsdom
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({
  createSecret: vi.fn(),
  updateSecret: vi.fn(),
  validateSecretName: vi.fn(),
}));

vi.mock('@alga-psa/tenancy/actions/tenant-secret-actions', () => actions);
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const read = (ns: string) =>
    JSON.parse(readFileSync(resolve(__dirname, `../../../../public/locales/en/${ns}.json`), 'utf8'));
  const texts: Record<string, any> = { common: read('common'), 'msp/settings': read('msp/settings') };
  const translators: Record<string, any> = {};
  const translator = (ns: string) => (translators[ns] ??= (key: string, options: any = {}) => {
    const values = typeof options === 'string' ? {} : options;
    const at = (path: string) => path.split('.').reduce<any>((node, part) => node?.[part], texts[ns]);
    const text = at(key)
      ?? at(`${key}_${values.count === 1 ? 'one' : 'other'}`)
      ?? (typeof options === 'string' ? options : values.defaultValue)
      ?? key;
    return String(text).replace(/\{\{(\w+)\}\}/g, (_, name) => String(values[name] ?? ''));
  });
  return {
    useTranslation: (ns?: string | string[]) => ({
      t: translator((Array.isArray(ns) ? ns[0] : ns) ?? 'common'),
      i18n: { language: 'en' },
    }),
  };
});

import SecretDialog from '../../../components/settings/secrets/SecretDialog';

const secret = { id: 'secret-1', name: 'API_KEY', description: 'Payment gateway' } as any;

function open(props: Partial<React.ComponentProps<typeof SecretDialog>> = {}) {
  const onSuccess = vi.fn();
  render(<SecretDialog open onOpenChange={vi.fn()} secret={null} onSuccess={onSuccess} {...props} />);
  return { onSuccess };
}

const save = () => fireEvent.click(document.getElementById('save-secret-button')!);
const type = (label: RegExp, value: string) =>
  fireEvent.change(screen.getByRole('textbox', { name: label }), { target: { value } });

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('SecretDialog', () => {
  it('names every missing field when Save is pressed on an empty form', async () => {
    open();
    expect(document.getElementById('save-secret-button')).toBeEnabled();
    save();

    expect((await screen.findAllByText('Enter a name for the secret.')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('Enter a value for the secret.').length).toBeGreaterThan(0);
    expect(document.getElementById('secret-name')).toHaveAttribute('aria-invalid', 'true');
    expect(actions.createSecret).not.toHaveBeenCalled();
  });

  it('checks the name before it creates, even when Save comes right after the typing', async () => {
    actions.validateSecretName.mockResolvedValue({ valid: false, errors: ['This name is taken.'] });
    open();
    type(/name/i, 'api key');
    fireEvent.change(document.getElementById('secret-value')!, { target: { value: 'hush' } });
    save();

    expect((await screen.findAllByText('This name is taken.')).length).toBeGreaterThan(0);
    const link = document.querySelector('[data-form-error-summary] [data-field-link]');
    expect(link).toHaveTextContent('Name');
    expect(link).toHaveFocus();
    expect(actions.createSecret).not.toHaveBeenCalled();
  });

  it('creates the secret and shows what the server refuses in the form', async () => {
    actions.validateSecretName.mockResolvedValue({ valid: true, errors: [] });
    actions.createSecret.mockResolvedValueOnce({ actionError: 'Secret storage is read-only.' }).mockResolvedValueOnce({});
    const { onSuccess } = open();
    type(/name/i, 'api key');
    fireEvent.change(document.getElementById('secret-value')!, { target: { value: 'hush' } });
    save();

    expect(await screen.findByText('Secret storage is read-only.')).toBeInTheDocument();
    expect(onSuccess).not.toHaveBeenCalled();

    save();
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(actions.createSecret).toHaveBeenLastCalledWith({ name: 'API_KEY', value: 'hush', description: undefined });
  });

  it('says that nothing has changed on an edit without changes', async () => {
    open({ secret });
    save();
    expect(await screen.findByText(/Nothing has changed/)).toBeInTheDocument();
    expect(actions.updateSecret).not.toHaveBeenCalled();
  });

  it('names the button that shows the value', () => {
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Show value' }));
    expect(document.getElementById('secret-value')).toHaveAttribute('type', 'text');
    expect(screen.getByRole('button', { name: 'Hide value' })).toBeInTheDocument();
  });
});
