'use client';

import React from 'react';
import type { SalesbuildrIntakeSettings as IntakeSettings } from '@alga-psa/ee-salesbuildr/lib/contracts';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Label } from '@alga-psa/ui/components/Label';
import { Switch } from '@alga-psa/ui/components/Switch';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { SalesbuildrStatus } from '../../../../lib/actions/integrations/salesbuildrActions';
import { SalesbuildrFeatureUserNote } from './SalesbuildrFeatureUserNote';

interface Props {
  intake: IntakeSettings;
  status: SalesbuildrStatus;
  /** Without the two-way sync there are no links to opportunities. */
  opportunitiesSynced: boolean;
  onChange: (patch: Partial<IntakeSettings>) => void;
}

/** What an order from Salesbuildr turns into. */
export function SalesbuildrIntakeSettings({ intake, status, opportunitiesSynced, onChange }: Props): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  const options = (rows: Array<{ id: string; name: string }>) => rows.map(({ id, name }) => ({ value: id, label: name }));
  return (
    <div className="space-y-field">
      <div className="flex items-start gap-toolbar">
        <Switch id="salesbuildr-intake-enabled" checked={intake.enabled} onCheckedChange={(enabled) => onChange({ enabled })} />
        <div>
          <Label htmlFor="salesbuildr-intake-enabled">{t('integrations.salesbuildr.settings.intake.enabled')}</Label>
          <p className="text-xs text-muted-foreground">{t('integrations.salesbuildr.settings.intake.enabledHelp')}</p>
        </div>
      </div>
      {intake.enabled && (
        <div className="max-w-xl space-y-field pl-indent">
          <SalesbuildrFeatureUserNote id="salesbuildr-intake-user" user={status.users.intake} />
          <CustomSelect
            id="salesbuildr-intake-products"
            label={t('integrations.salesbuildr.settings.intake.products')}
            value={intake.oneTimeProducts}
            onValueChange={(value) => onChange({ oneTimeProducts: value as IntakeSettings['oneTimeProducts'] })}
            options={[
              { value: 'sales_order', label: t('integrations.salesbuildr.settings.intake.productsSalesOrder') },
              { value: 'ticket_materials', label: t('integrations.salesbuildr.settings.intake.productsTicket') },
              { value: 'none', label: t('integrations.salesbuildr.settings.intake.keepOnQuote') },
            ]}
          />
          {intake.oneTimeProducts === 'ticket_materials' && (
            <CustomSelect
              id="salesbuildr-intake-board"
              label={t('integrations.salesbuildr.settings.intake.board')}
              required
              value={intake.ticketBoardId ?? ''}
              onValueChange={(value) => onChange({ ticketBoardId: value || null })}
              options={options(status.choices.boards)}
              placeholder={t('integrations.salesbuildr.settings.intake.boardPlaceholder')}
            />
          )}
          <CustomSelect
            id="salesbuildr-intake-recurring"
            label={t('integrations.salesbuildr.settings.intake.recurring')}
            value={intake.recurringLines}
            onValueChange={(value) => onChange({ recurringLines: value as IntakeSettings['recurringLines'] })}
            options={[
              { value: 'draft_contract', label: t('integrations.salesbuildr.settings.intake.recurringContract') },
              { value: 'none', label: t('integrations.salesbuildr.settings.intake.keepOnQuote') },
            ]}
          />
          <div>
            <Checkbox
              id="salesbuildr-intake-win"
              label={t('integrations.salesbuildr.settings.intake.win')}
              checked={intake.winOpportunity}
              onChange={(event) => onChange({ winOpportunity: event.target.checked })}
            />
            {!opportunitiesSynced && (
              <p id="salesbuildr-intake-win-help" className="text-xs text-muted-foreground">{t('integrations.salesbuildr.settings.intake.winHelp')}</p>
            )}
          </div>
          <div>
            <Checkbox
              id="salesbuildr-intake-create-products"
              label={t('integrations.salesbuildr.settings.intake.createProducts')}
              checked={intake.createMissingProducts}
              onChange={(event) => onChange({ createMissingProducts: event.target.checked })}
            />
            <p className="text-xs text-muted-foreground">{t('integrations.salesbuildr.settings.intake.createProductsHelp')}</p>
          </div>
          {intake.createMissingProducts && (
            <CustomSelect
              id="salesbuildr-intake-service-type"
              label={t('integrations.salesbuildr.settings.intake.serviceType')}
              required
              value={intake.productServiceTypeId ?? ''}
              onValueChange={(value) => onChange({ productServiceTypeId: value || null })}
              options={options(status.choices.serviceTypes)}
              placeholder={t('integrations.salesbuildr.settings.intake.serviceTypePlaceholder')}
            />
          )}
        </div>
      )}
    </div>
  );
}
