// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

// T012: severity/dismissible rule, audience pickers by type, per-locale repeater, delete confirmation.
// The real DataTable, Dialog, Switch, RadioGroup and ConfirmationDialog render; only server actions,
// i18n and the three picker/select widgets that need a browser-grade popover are stubbed.

const CLIENT_ID = '11111111-1111-4111-8111-111111111111';
const TAG_ID = '22222222-2222-4222-8222-222222222222';
const NOTICE_ID = '33333333-3333-4333-8333-333333333333';

const viewer = vi.hoisted(() => ({ language: 'en' }));

const actions = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  preview: vi.fn(),
  findTags: vi.fn(),
}));

vi.mock('@alga-psa/client-portal/actions/client-portal-actions/clientPortalNoticeActions', () => ({
  listClientPortalNotices: actions.list,
  getClientPortalNotice: actions.get,
  createClientPortalNotice: actions.create,
  updateClientPortalNotice: actions.update,
  deleteClientPortalNotice: actions.remove,
  previewClientPortalNoticeAudience: actions.preview,
}));
vi.mock('@alga-psa/clients/actions/clientPickerActions', () => ({ searchClientsForPicker: vi.fn() }));
vi.mock('@alga-psa/tags/actions/tagActions', () => ({ findAllTagsByType: actions.findTags }));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

// The live bar persists dismissals through a server action; the preview never reaches it.
vi.mock('@alga-psa/ui/components/AsyncClientPicker', () => ({
  AsyncClientPicker: ({ id }: { id: string }) => <div id={id} data-testid="client-picker" />,
}));
vi.mock('@alga-psa/ui/components/tags/TagFilter', () => ({
  TagFilter: ({ id }: { id: string }) => <div id={id} data-testid="tag-picker" />,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, options, value, onValueChange, label }: {
    id: string; label?: string; value?: string | null; onValueChange: (v: string) => void;
    options: Array<{ value: string; label: string }>;
  }) => (
    <select id={id} aria-label={label ?? id} value={value ?? ''} onChange={(e) => onValueChange(e.target.value)}>
      {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/DateTimeField', () => ({
  DateTimeField: ({ id }: { id: string }) => <input id={id} data-testid={id} readOnly />,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  // Resolve against the real English locale file so the tests also prove the keys exist.
  const { readFileSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  const en = JSON.parse(readFileSync(resolve(process.cwd(), 'public/locales/en/msp/settings.json'), 'utf8'));
  const lookup = (key: string): string | undefined => {
    const found = key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], en);
    return typeof found === 'string' ? found : undefined;
  };
  const translate = (key: string, options?: unknown) => {
    const o = (typeof options === 'string' ? { defaultValue: options } : options ?? {}) as Record<string, unknown>;
    let text = lookup(key) ?? String(o.defaultValue ?? key);
    for (const [k, v] of Object.entries(o)) text = text.replace(`{{${k}}}`, String(v));
    return text;
  };
  return {
    useTranslation: () => ({ t: translate, i18n: { language: viewer.language } }),
    useFormatters: () => ({ formatDate: (d: Date | string) => new Date(d).toISOString().slice(0, 10) }),
    useI18n: () => ({ locale: 'en', t: translate, i18n: { language: 'en' } }),
    useOptionalI18n: () => ({ locale: 'en', t: translate, i18n: { language: 'en' } }),
  };
});

import ClientPortalNoticesSettings from './ClientPortalNoticesSettings';

const listItem = (over: Record<string, unknown> = {}) => ({
  notice_id: NOTICE_ID,
  severity: 'info',
  content: { default: { message: 'Planned maintenance on Saturday' } },
  link_url: null,
  starts_at: null,
  ends_at: null,
  dismissible: true,
  audience_type: 'clients',
  created_at: new Date('2027-01-01T00:00:00Z'),
  updated_at: new Date('2027-01-01T00:00:00Z'),
  status: 'live',
  audience_client_names: ['Acme Corp'],
  audience_tag_names: [],
  ...over,
});

const detail = (over: Record<string, unknown> = {}) => {
  const { audience_client_names, audience_tag_names, ...rest } = listItem() as Record<string, unknown>;
  void audience_client_names; void audience_tag_names;
  return { ...rest, audience_clients: [{ id: CLIENT_ID, name: 'Acme Corp' }], audience_tags: [], ...over };
};

async function openAddDialog() {
  const user = userEvent.setup();
  render(<ClientPortalNoticesSettings />);
  await user.click(await screen.findByRole('button', { name: /Add notice/ }));
  await screen.findByRole('dialog');
  return user;
}

describe('ClientPortalNoticesSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    viewer.language = 'en';
    actions.list.mockResolvedValue([]);
    actions.preview.mockResolvedValue([]);
    actions.findTags.mockResolvedValue([
      { tag_id: TAG_ID, tag_text: 'VIP', tagged_id: '', tagged_type: 'client' },
    ]);
    actions.remove.mockResolvedValue({ success: true });
  });
  afterEach(cleanup);

  describe('table (F027)', () => {
    it('shows names and statuses, never ids', async () => {
      actions.list.mockResolvedValue([
        listItem(),
        listItem({
          notice_id: '44444444-4444-4444-8444-444444444444',
          audience_type: 'tags', audience_client_names: [], audience_tag_names: ['VIP'],
          status: 'scheduled', severity: 'critical',
          content: { default: { message: 'Scheduled outage' } },
        }),
      ]);
      render(<ClientPortalNoticesSettings />);
      expect(await screen.findByText('Planned maintenance on Saturday')).toBeInTheDocument();
      expect(screen.getByText('Acme Corp')).toBeInTheDocument();
      expect(screen.getByText('Tagged: VIP')).toBeInTheDocument();
      expect(screen.getByText('Live')).toBeInTheDocument();
      expect(screen.getByText('Scheduled')).toBeInTheDocument();
      expect(screen.getAllByText(/Immediately/).length).toBeGreaterThan(0);
      expect(document.body.textContent).not.toContain(CLIENT_ID);
      expect(document.body.textContent).not.toContain(NOTICE_ID);
    });

    it('shows an empty state and a permission refusal without throwing', async () => {
      render(<ClientPortalNoticesSettings />);
      expect(await screen.findByText(/No notices yet/)).toBeInTheDocument();
      cleanup();
      actions.list.mockResolvedValue({ permissionError: 'denied' });
      render(<ClientPortalNoticesSettings />);
      expect(await screen.findByText(/do not have permission to view/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Add notice/ })).not.toBeInTheDocument();
    });
  });

  describe('severity and dismissible (F031)', () => {
    it('disables and clears the switch for critical and does not re-enable it silently', async () => {
      const user = await openAddDialog();
      const dismissible = document.getElementById('client-portal-notice-dismissible') as HTMLElement;
      expect(dismissible).toHaveAttribute('aria-checked', 'true');
      expect(dismissible).not.toBeDisabled();

      fireEvent.change(document.getElementById('client-portal-notice-severity')!, { target: { value: 'critical' } });
      expect(dismissible).toBeDisabled();
      expect(dismissible).toHaveAttribute('aria-checked', 'false');

      fireEvent.change(document.getElementById('client-portal-notice-severity')!, { target: { value: 'warning' } });
      expect(dismissible).not.toBeDisabled();
      expect(dismissible).toHaveAttribute('aria-checked', 'false');
      await user.click(dismissible);
      expect(dismissible).toHaveAttribute('aria-checked', 'true');
    });

    it('submits critical notices as not dismissible', async () => {
      actions.create.mockResolvedValue({ success: true, noticeId: NOTICE_ID });
      const user = await openAddDialog();
      fireEvent.change(document.getElementById('client-portal-notice-severity')!, { target: { value: 'critical' } });
      await user.type(document.getElementById('client-portal-notice-entry-default-message')!, 'Outage');
      await user.click(document.getElementById('client-portal-notice-save')!);
      await waitFor(() => expect(actions.create).toHaveBeenCalledTimes(1));
      expect(actions.create.mock.calls[0][0]).toMatchObject({ severity: 'critical', dismissible: false });
    });
  });

  describe('audience pickers (F029)', () => {
    it('shows the client picker only for specific clients and the tag picker only for tags', async () => {
      await openAddDialog();
      expect(screen.queryByTestId('client-picker')).not.toBeInTheDocument();
      expect(screen.queryByTestId('tag-picker')).not.toBeInTheDocument();

      fireEvent.click(screen.getByLabelText('Specific clients'));
      expect(await screen.findByTestId('client-picker')).toHaveAttribute('id', 'client-portal-notice-client-picker');
      expect(screen.queryByTestId('tag-picker')).not.toBeInTheDocument();

      fireEvent.click(screen.getByLabelText('Clients with tags'));
      expect(await screen.findByTestId('tag-picker')).toHaveAttribute('id', 'client-portal-notice-tag-picker');
      expect(screen.queryByTestId('client-picker')).not.toBeInTheDocument();

      fireEvent.click(screen.getByLabelText('All clients'));
      expect(screen.queryByTestId('client-picker')).not.toBeInTheDocument();
      expect(screen.queryByTestId('tag-picker')).not.toBeInTheDocument();
    });

    it('asks for a target before saving an audience with none', async () => {
      const user = await openAddDialog();
      await user.type(document.getElementById('client-portal-notice-entry-default-message')!, 'Hello');
      fireEvent.click(screen.getByLabelText('Specific clients'));
      await user.click(document.getElementById('client-portal-notice-save')!);
      expect(await screen.findByText(/Choose at least one target/)).toBeInTheDocument();
      expect(actions.create).not.toHaveBeenCalled();
    });
  });

  describe('per-locale repeater (F030)', () => {
    it('keeps default first and unremovable, adds and removes translations, and blocks duplicates', async () => {
      const user = await openAddDialog();
      const repeater = document.getElementById('client-portal-notice-content-repeater')!;
      const rows = () => Array.from(repeater.children).filter((c) => c.id.startsWith('client-portal-notice-entry-'));
      expect(rows().map((r) => r.id)).toEqual(['client-portal-notice-entry-default']);
      expect(document.getElementById('client-portal-notice-entry-default-remove-button')).toBeNull();

      await user.click(document.getElementById('client-portal-notice-add-translation-button')!);
      expect(rows().map((r) => r.id)).toEqual(['client-portal-notice-entry-default', 'client-portal-notice-entry-en']);

      // Move the new row to French, then add another: French is taken, so it is not offered again.
      fireEvent.change(document.getElementById('client-portal-notice-entry-en-locale')!, { target: { value: 'fr' } });
      await user.click(document.getElementById('client-portal-notice-add-translation-button')!);
      expect(rows().map((r) => r.id)).toEqual([
        'client-portal-notice-entry-default',
        'client-portal-notice-entry-fr',
        'client-portal-notice-entry-en',
      ]);
      const secondOptions = Array.from(
        (document.getElementById('client-portal-notice-entry-en-locale') as HTMLSelectElement).options,
      ).map((o) => o.value);
      expect(secondOptions).toContain('en');
      expect(secondOptions).not.toContain('fr');
      const firstOptions = Array.from(
        (document.getElementById('client-portal-notice-entry-fr-locale') as HTMLSelectElement).options,
      ).map((o) => o.value);
      expect(firstOptions).toContain('fr');
      expect(firstOptions).not.toContain('en');

      await user.click(document.getElementById('client-portal-notice-entry-fr-remove-button')!);
      expect(rows().map((r) => r.id)).toEqual(['client-portal-notice-entry-default', 'client-portal-notice-entry-en']);
      expect(within(repeater).queryAllByRole('button', { name: 'Remove translation' })).toHaveLength(1);
    });

    it('stops offering translations once every supported language is used', async () => {
      const user = await openAddDialog();
      const add = document.getElementById('client-portal-notice-add-translation-button') as HTMLButtonElement;
      for (let i = 0; i < 20 && !add.disabled; i++) await user.click(add);
      expect(add).toBeDisabled();
      // Default + one row per visible locale (en fr es de nl it pl pt sv af).
      expect(document.querySelectorAll('[id^="client-portal-notice-entry-"][id$="-locale"]').length).toBe(10);
    });

    it('sends translations in the content map and drops nothing silently', async () => {
      actions.create.mockResolvedValue({ success: true, noticeId: NOTICE_ID });
      const user = await openAddDialog();
      await user.type(document.getElementById('client-portal-notice-entry-default-message')!, 'Hello');
      await user.click(document.getElementById('client-portal-notice-add-translation-button')!);
      await user.click(document.getElementById('client-portal-notice-save')!);
      // Blank translation row is flagged rather than dropped.
      expect(await screen.findByText('This field is required.')).toBeInTheDocument();
      expect(actions.create).not.toHaveBeenCalled();

      await user.type(document.getElementById('client-portal-notice-entry-en-message')!, 'Hi');
      await user.click(document.getElementById('client-portal-notice-save')!);
      await waitFor(() => expect(actions.create).toHaveBeenCalledTimes(1));
      expect(actions.create.mock.calls[0][0].content).toEqual({
        default: { message: 'Hello' },
        en: { message: 'Hi' },
      });
    });
  });

  describe('preview (F032)', () => {
    it('renders the unsaved form through the portal bar and follows the chosen locale', async () => {
      const user = await openAddDialog();
      await user.type(document.getElementById('client-portal-notice-entry-default-message')!, 'Default text');
      await user.click(document.getElementById('client-portal-notice-add-translation-button')!);
      fireEvent.change(document.getElementById('client-portal-notice-entry-en-locale')!, { target: { value: 'fr' } });
      await user.type(document.getElementById('client-portal-notice-entry-fr-message')!, 'Texte français');

      const frame = document.getElementById('client-portal-notice-preview-frame')!;
      expect(within(frame).getByText('Default text')).toBeInTheDocument();
      fireEvent.change(document.getElementById('client-portal-notice-preview-locale')!, { target: { value: 'fr' } });
      expect(within(frame).getByText('Texte français')).toBeInTheDocument();
      fireEvent.change(document.getElementById('client-portal-notice-preview-locale')!, { target: { value: 'de' } });
      expect(within(frame).getByText('Default text')).toBeInTheDocument();
    });
  });

  describe('preview default choice', () => {
    it('shows the default text for Default even when the viewer speaks a translated locale', async () => {
      viewer.language = 'fr';
      const user = await openAddDialog();
      await user.type(document.getElementById('client-portal-notice-entry-default-message')!, 'Default text');
      await user.click(document.getElementById('client-portal-notice-add-translation-button')!);
      fireEvent.change(document.getElementById('client-portal-notice-entry-en-locale')!, { target: { value: 'fr' } });
      await user.type(document.getElementById('client-portal-notice-entry-fr-message')!, 'Texte français');

      const frame = document.getElementById('client-portal-notice-preview-frame')!;
      fireEvent.change(document.getElementById('client-portal-notice-preview-locale')!, { target: { value: 'default' } });
      expect(within(frame).getByText('Default text')).toBeInTheDocument();
      expect(within(frame).queryByText('Texte français')).not.toBeInTheDocument();
      fireEvent.change(document.getElementById('client-portal-notice-preview-locale')!, { target: { value: 'fr' } });
      expect(within(frame).getByText('Texte français')).toBeInTheDocument();
    });
  });

  describe('edit', () => {
    it('loads through getClientPortalNotice and updates the same notice', async () => {
      actions.list.mockResolvedValue([listItem()]);
      actions.get.mockResolvedValue({ success: true, notice: detail({ severity: 'critical', dismissible: true }) });
      actions.update.mockResolvedValue({ success: true, noticeId: NOTICE_ID });
      const user = userEvent.setup();
      render(<ClientPortalNoticesSettings />);
      await user.click(await screen.findByRole('button', { name: 'Actions' }));
      await user.click(await screen.findByRole('menuitem', { name: 'Edit' }));
      await waitFor(() => expect(actions.get).toHaveBeenCalledWith(NOTICE_ID));
      const dismissible = await waitFor(() => {
        const el = document.getElementById('client-portal-notice-dismissible');
        if (!el) throw new Error('not loaded');
        return el;
      });
      // A stored critical notice with the flag set still opens forced off.
      expect(dismissible).toBeDisabled();
      expect(dismissible).toHaveAttribute('aria-checked', 'false');
      await user.click(document.getElementById('client-portal-notice-save')!);
      await waitFor(() => expect(actions.update).toHaveBeenCalledTimes(1));
      expect(actions.update.mock.calls[0][0]).toBe(NOTICE_ID);
      expect(actions.update.mock.calls[0][1]).toMatchObject({ audience_type: 'clients', audience_client_ids: [CLIENT_ID] });
    });

    it('shows server validation and invalid target results as translated text', async () => {
      actions.create.mockResolvedValueOnce({ success: false, code: 'validation', errors: [{ path: 'link_url', code: 'invalid_url' }] });
      actions.create.mockResolvedValueOnce({ success: false, code: 'invalid_targets', missingTargetIds: [CLIENT_ID] });
      actions.create.mockResolvedValueOnce({ permissionError: 'denied' });
      const user = await openAddDialog();
      await user.type(document.getElementById('client-portal-notice-entry-default-message')!, 'Hello');
      await user.click(document.getElementById('client-portal-notice-save')!);
      expect(await screen.findByText(/Enter an https:\/\/ address/)).toBeInTheDocument();
      await user.click(document.getElementById('client-portal-notice-save')!);
      expect(await screen.findByText(/no longer exist\. Review the audience/)).toBeInTheDocument();
      await user.click(document.getElementById('client-portal-notice-save')!);
      expect(await screen.findByText(/do not have permission to manage/)).toBeInTheDocument();
      expect(document.body.textContent).not.toContain(CLIENT_ID);
    });

    it('blocks an invalid link locally with validateNoticeInput', async () => {
      const user = await openAddDialog();
      await user.type(document.getElementById('client-portal-notice-entry-default-message')!, 'Hello');
      await user.type(document.getElementById('client-portal-notice-link-url')!, 'javascript:alert(1)');
      await user.click(document.getElementById('client-portal-notice-save')!);
      expect(await screen.findByText(/Enter an https:\/\/ address/)).toBeInTheDocument();
      expect(actions.create).not.toHaveBeenCalled();
    });
  });

  describe('delete (F033)', () => {
    it('requires confirmation, then deletes the chosen notice and refreshes the list', async () => {
      actions.list.mockResolvedValueOnce([listItem()]).mockResolvedValue([]);
      const user = userEvent.setup();
      render(<ClientPortalNoticesSettings />);
      await user.click(await screen.findByRole('button', { name: 'Actions' }));
      await user.click(await screen.findByRole('menuitem', { name: 'Delete' }));

      expect(await screen.findByText('Delete notice')).toBeInTheDocument();
      expect(actions.remove).not.toHaveBeenCalled();

      await user.click(document.getElementById('client-portal-notice-delete-dialog-confirm')!);
      await waitFor(() => expect(actions.remove).toHaveBeenCalledWith(NOTICE_ID));
      await waitFor(() => expect(actions.list).toHaveBeenCalledTimes(2));
      expect(await screen.findByText(/No notices yet/)).toBeInTheDocument();
    });

    it('does not delete when the confirmation is cancelled', async () => {
      actions.list.mockResolvedValue([listItem()]);
      const user = userEvent.setup();
      render(<ClientPortalNoticesSettings />);
      await user.click(await screen.findByRole('button', { name: 'Actions' }));
      await user.click(await screen.findByRole('menuitem', { name: 'Delete' }));
      await screen.findByText('Delete notice');
      await user.click(document.getElementById('client-portal-notice-delete-dialog-close')!);
      expect(actions.remove).not.toHaveBeenCalled();
    });
  });
});
