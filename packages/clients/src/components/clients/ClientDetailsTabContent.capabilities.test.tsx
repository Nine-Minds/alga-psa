// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: (_key: string, options: any) => options?.defaultValue ?? _key }) }));
vi.mock('@alga-psa/ui/ui-reflection/useAutomationIdAndRegister', () => ({ useAutomationIdAndRegister: () => ({ automationIdProps: {}, updateMetadata: vi.fn() }) }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: (props: any) => <button {...props} /> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: (props: any) => <input {...props} /> }));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getUserAvatarUrlsBatchAction: vi.fn() }));
vi.mock('@alga-psa/ui/components/ContactPicker', () => ({ ContactPicker: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({ DatePicker: () => null }));
vi.mock('@alga-psa/ui/components/FieldWarnings', () => ({ FieldWarnings: () => null }));
vi.mock('@alga-psa/ui/components/Switch', () => ({ Switch: () => null }));
vi.mock('@alga-psa/ui/components/UserPicker', () => ({ default: () => null }));
vi.mock('../contacts/QuickAddContact', () => ({ default: () => null }));
vi.mock('./ClientLanguagePreference', () => ({ ClientLanguagePreference: () => null }));
vi.mock('./ClientLocations', () => ({ default: () => null }));
vi.mock('@radix-ui/themes', () => ({ Flex: ({ children }: any) => <div>{children}</div>, Text: ({ children, as: Tag = 'div', ...props }: any) => <Tag {...props}>{children}</Tag> }));

import { ClientDetailsTabContent, type ClientDetailsTabContentProps } from './ClientDetailsTabContent';

afterEach(cleanup);

function renderContent(overrides: Partial<ClientDetailsTabContentProps> = {}) {
  const onSave = vi.fn();
  const onFieldChange = vi.fn();
  const props = {
    id: 'client-details', editedClient: { client_id: 'client-1', client_name: 'Acme', properties: {} } as any,
    tags: [], internalUsers: [], isLoadingUsers: false, clientActiveContacts: [], setDefaultContactOptions: vi.fn(),
    fieldErrors: {}, hasAttemptedSubmit: false, slaPolicies: [], isLoadingSlaPolicies: false, isInDrawer: false,
    locationsRefreshKey: 0, surveySummary: null, inboundDestinationOptions: [], isInboundDestinationOptionsLoading: false,
    inboundEmailDomains: [], inboundDomainDraft: '', setInboundDomainDraft: vi.fn(), isInboundDomainBusy: false,
    normalizeInboundDomain: (raw: string) => raw, clientNameAliases: [], aliasDraft: '', setAliasDraft: vi.fn(),
    isAliasBusy: false, isSaving: false, onFieldChange, onDefaultContactChange: vi.fn(), onAddInboundDomain: vi.fn(),
    onRemoveInboundDomain: vi.fn(), onToggleInboundDomainAutoCreate: vi.fn(), onAddClientNameAlias: vi.fn(),
    onRemoveClientNameAlias: vi.fn(), onTagsChange: vi.fn(), onManageLocations: vi.fn(), onSave, onAddTicket: vi.fn(),
    renderSurveySummaryCard: () => null, ...overrides,
  } as ClientDetailsTabContentProps;
  render(<ClientDetailsTabContent {...props} />);
  return { onSave, onFieldChange };
}

describe('ClientDetailsTabContent caller capability behavior', () => {
  it('allows regular client details editing and saving without quick-view capabilities', () => {
    const { onSave, onFieldChange } = renderContent();
    const name = document.getElementById('client-name-field-input') as HTMLInputElement;
    expect(name).toBeEnabled();
    fireEvent.change(name, { target: { value: 'Acme Updated' } });
    fireEvent.blur(name);
    expect(onFieldChange).toHaveBeenCalledWith('client_name', 'Acme Updated');
    fireEvent.click(document.getElementById('save-client-changes-btn')!);
    expect(onSave).toHaveBeenCalledOnce();
  });

  it('denies edits and save in a secure drawer when capability is read-only or missing', () => {
    for (const quickViewAccess of [
      { canUpdate: false, canManageLocations: false, canCreateTicket: false, redactedFields: [] },
      undefined,
    ]) {
      cleanup();
      const onSave = vi.fn();
      renderContent({ enforceQuickViewAccess: true, editedClient: { client_id: 'client-1', client_name: 'Acme', properties: {}, quickViewAccess } as any, onSave });
      expect(document.getElementById('client-name-field-input')).toBeDisabled();
      const save = document.getElementById('save-client-changes-btn')!;
      expect(save).toBeDisabled();
      fireEvent.click(save);
      expect(onSave).not.toHaveBeenCalled();
    }
  });

  it('keeps authorized secure drawers editable', () => {
    renderContent({ enforceQuickViewAccess: true, editedClient: { client_id: 'client-1', client_name: 'Acme', properties: {}, quickViewAccess: { canUpdate: true, canManageLocations: true, canCreateTicket: true, redactedFields: [] } } as any });
    expect(document.getElementById('client-name-field-input')).toBeEnabled();
    expect(document.getElementById('save-client-changes-btn')!).toBeEnabled();
  });

  it('keeps redacted fields disabled while submitting permitted changes only', () => {
    const onFieldChange = vi.fn();
    const onSave = vi.fn();
    renderContent({ enforceQuickViewAccess: true, editedClient: { client_id: 'client-1', client_name: 'Acme', properties: { website: 'https://hidden.example' }, quickViewAccess: { canUpdate: true, canManageLocations: true, canCreateTicket: true, redactedFields: ['properties.website'] } } as any, onFieldChange, onSave });
    expect(document.getElementById('website-field-input')).toBeDisabled();
    const name = document.getElementById('client-name-field-input') as HTMLInputElement;
    fireEvent.change(name, { target: { value: 'Permitted change' } });
    fireEvent.blur(name);
    fireEvent.click(document.getElementById('save-client-changes-btn')!);
    expect(onFieldChange).toHaveBeenCalledWith('client_name', 'Permitted change');
    expect(onFieldChange).not.toHaveBeenCalledWith('properties.website', expect.anything());
    expect(onSave).toHaveBeenCalledOnce();
  });
});
