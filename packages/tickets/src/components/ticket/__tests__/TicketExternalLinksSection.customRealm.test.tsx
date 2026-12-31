// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const actionMocks = vi.hoisted(() => ({
  getTicketExternalLinks: vi.fn(async () => []),
  addExternalLink: vi.fn(async () => ({ link_id: 'new-link' })),
  updateExternalLink: vi.fn(async () => ({ link_id: 'l1' })),
  removeExternalLink: vi.fn(async () => ({ link_id: 'l1' })),
  listExternalSystems: vi.fn(async () => [] as any[]),
}));

vi.mock('../../../actions/externalLinks/externalLinkActions', () => actionMocks);

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, fallbackOrOptions?: string | { defaultValue?: string }) => {
      if (key === 'externalLinks.fields.sourceSystem') return 'Quellsystem';
      if (typeof fallbackOrOptions === 'string') {
        return fallbackOrOptions;
      }
      if (fallbackOrOptions && typeof fallbackOrOptions === 'object') {
        return fallbackOrOptions.defaultValue ?? key;
      }
      return key;
    },
  }),
}));

// Drive the dialog's CustomSelect with a native select so the test exercises the
// section's own realm-visibility and preview logic without Radix portal timing.
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, options, value, onValueChange, disabled, placeholder }: any) => (
    <select
      id={id}
      data-testid={id}
      value={value ?? ''}
      disabled={disabled}
      aria-label={id}
      onChange={(event) => onValueChange(event.target.value)}
    >
      <option value="">{placeholder ?? ''}</option>
      {(options ?? [])
        .filter((option: any) => !option.disabled)
        .map((option: any) => (
          <option key={option.value} value={option.value}>
            {typeof option.label === 'string' ? option.label : option.value}
          </option>
        ))}
    </select>
  ),
}));

import { TicketExternalLinksSection } from '../TicketExternalLinksSection';
import { EMPTY_EXTERNAL_LINK_FIELDS, ExternalLinkFields } from '../ExternalLinkFields';
import { BUILT_IN_EXTERNAL_SYSTEMS } from '@alga-psa/types';

const CUSTOM_TEMPLATE = 'https://vendor.example/{realm}/cases/{external_id}';

describe('TicketExternalLinksSection custom-system realm', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actionMocks.listExternalSystems.mockResolvedValue([
      {
        key: 'custom:vendor',
        label: 'Vendor',
        icon: 'Link',
        urlTemplate: CUSTOM_TEMPLATE,
        realmLabel: undefined,
        originCategory: 'other',
        isCustom: true,
        url_template: CUSTOM_TEMPLATE,
      },
    ]);
  });

  it('T135: a custom {realm} template shows a fallback realm field, previews, and creates', async () => {
    const user = userEvent.setup();
    render(<TicketExternalLinksSection id="section" ticketId="t1" initialLinks={[]} />);

    await user.click(document.getElementById('section-add-button')!);

    const systemSelect = await screen.findByTestId('section-system');
    await waitFor(() => expect(screen.getByRole('option', { name: 'Vendor' })).toBeTruthy());
    await user.selectOptions(systemSelect, 'custom:vendor');

    // The definition declares no realmLabel, but the template needs {realm},
    // so the translated fallback field appears.
    await waitFor(() => expect(screen.getByText('Realm')).toBeInTheDocument());
    const realmInput = screen.getByLabelText('Realm');

    await user.type(realmInput, 'acme');
    await user.type(document.getElementById('section-external-id') as HTMLInputElement, '123');

    await waitFor(() =>
      expect(screen.getByText('https://vendor.example/acme/cases/123')).toBeInTheDocument(),
    );

    await user.click(document.getElementById('section-dialog-save')!);

    await waitFor(() => expect(actionMocks.addExternalLink).toHaveBeenCalledTimes(1));
    expect(actionMocks.addExternalLink).toHaveBeenCalledWith(
      expect.objectContaining({
        ticket_id: 't1',
        entity_type: 'ticket',
        system: 'custom:vendor',
        external_id: '123',
        realm: 'acme',
      }),
    );
  });
});

it('localizes the Previous PSA realm label through its registry key', () => {
  const system = BUILT_IN_EXTERNAL_SYSTEMS.find(system => system.key === 'psa_import')!;
  render(<ExternalLinkFields id="previous" systems={[{ ...system, isCustom: false, url_template: null }]}
    value={{ system: 'psa_import', externalId: '10421', realm: '', url: '', title: '' }} onChange={() => {}} />);
  expect(screen.getByLabelText('Quellsystem')).toBeTruthy();
  expect(screen.queryByText('Source system')).toBeNull();
});

describe('site filled from the URL', () => {
  const systems = BUILT_IN_EXTERNAL_SYSTEMS.map((system) => ({ ...system, isCustom: false, url_template: null }));

  function Form({ initial = {}, lockIdentity = false }: { initial?: Partial<typeof EMPTY_EXTERNAL_LINK_FIELDS>; lockIdentity?: boolean }) {
    const [value, setValue] = React.useState({ ...EMPTY_EXTERNAL_LINK_FIELDS, system: 'github', ...initial });
    return <ExternalLinkFields id="form" systems={systems} value={value} lockIdentity={lockIdentity}
      onChange={(patch) => setValue((prev) => ({ ...prev, ...patch }))} />;
  }
  const field = (name: string) => document.getElementById(`form-${name}`) as HTMLInputElement;
  const replace = async (name: string, text: string) => {
    await userEvent.clear(field(name));
    await userEvent.type(field(name), text);
  };
  const url = (repo: string, id = '42') => `https://github.com/acme/${repo}/issues/${id}`;

  it.each([['external-id', 'url'], ['url', 'external-id']])('fills it when %s is entered before %s', async (first, second) => {
    const text: Record<string, string> = { 'external-id': '42', url: url('one') };
    render(<Form />);
    await userEvent.type(field(first), text[first]);
    expect(field('realm').value).toBe('');
    await userEvent.type(field(second), text[second]);
    expect(field('realm').value).toBe('acme/one');
  });

  it('keeps a filled site in step with the URL instead of leaving the previous one', async () => {
    render(<Form initial={{ externalId: '42' }} />);
    await userEvent.type(field('url'), url('one'));
    await replace('url', url('two'));
    expect(field('realm').value).toBe('acme/two');
    await replace('url', url('two', '43'));
    expect(field('realm').value).toBe('');
  });

  it('keeps a filled site when the URL is cleared, since the template can render it', async () => {
    render(<Form initial={{ externalId: '42' }} />);
    await userEvent.type(field('url'), url('one'));
    await userEvent.clear(field('url'));
    expect(field('realm').value).toBe('acme/one');
  });

  it('keeps a typed site', async () => {
    render(<Form initial={{ externalId: '42' }} />);
    await userEvent.type(field('realm'), 'acme/typed');
    await userEvent.type(field('url'), url('one'));
    expect(field('realm').value).toBe('acme/typed');

    // An edited fill counts as typed.
    await replace('realm', 'acme/one');
    await replace('url', url('two'));
    expect(field('realm').value).toBe('acme/one');
  });

  it('leaves an existing link alone', async () => {
    render(<Form initial={{ externalId: '42' }} lockIdentity />);
    await userEvent.type(field('url'), url('one'));
    expect(field('realm').value).toBe('');
  });
});
