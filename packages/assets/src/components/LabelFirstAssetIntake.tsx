'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import { useState } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { LabelPrintDialog } from '@alga-psa/ui/components/labels/LabelPrintDialog';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { createMinimalAssetForLabelIntake } from '../actions/assetNumberingActions';
import { AssetTagScanLookup } from './AssetTagScanLookup';

export default function LabelFirstAssetIntake({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const { t } = useTranslation('msp/assets');
  const [mode, setMode] = useState<'print' | 'resume'>('print');
  const [printing, setPrinting] = useState(false);
  const [clientId, setClientId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [assetId, setAssetId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const close = () => { setMode('print'); onClose(); };

  const createAndPrint = async () => {
    if (saving) return;
    if (!clientId) { setError(t('labelFirstIntake.clientRequired', { defaultValue: 'Choose a client to continue.' })); return; }
    setSaving(true); setError(null);
    try {
      const asset = await createMinimalAssetForLabelIntake(clientId, name);
      setAssetId(asset.asset_id);
      close();
      setPrinting(true);
      setName('');
      setClientId(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('labelFirstIntake.createFailed', { defaultValue: 'Could not create the intake record.' }));
    } finally { setSaving(false); }
  };

  return <>
    <Dialog
      id="label-first-asset-intake-dialog"
      isOpen={isOpen}
      onClose={close}
      title={t('labelFirstIntake.start', { defaultValue: 'Label-first intake' })}
      footer={mode === 'print' && (
        <FormActions
          id="label-first-intake-actions"
          form="label-first-intake-form"
          mode="create"
          cancelId="label-first-intake-cancel"
          saveId="label-first-intake-create-print"
          onCancel={close}
          isSaving={saving}
          saveLabel={t('labelFirstIntake.createPrint', { defaultValue: 'Create and print pair' })}
        />
      )}
    >
      <DialogContent>
        <div className="mb-head flex gap-toolbar" role="group">
          <Button id="label-first-intake-mode-print" variant={mode === 'print' ? 'default' : 'outline'} aria-pressed={mode === 'print'} onClick={() => setMode('print')}>
            {t('labelFirstIntake.modePrint', { defaultValue: 'Print new labels' })}
          </Button>
          <Button id="label-first-intake-mode-resume" variant={mode === 'resume' ? 'default' : 'outline'} aria-pressed={mode === 'resume'} onClick={() => setMode('resume')}>
            {t('labelFirstIntake.modeResume', { defaultValue: 'Resume from label' })}
          </Button>
        </div>
        {mode === 'resume' ? <AssetTagScanLookup onOpened={close} /> : <Form id="label-first-intake-form" onSubmit={createAndPrint} error={error}>
          <p className="text-sm text-[rgb(var(--color-text-600))]">{t('labelFirstIntake.help', { defaultValue: 'Create a minimal durable asset record, then print two copies of its tag. Scan either copy later to finish this same record.' })}</p>
          <FormField
            label={t('labelFirstIntake.client', { defaultValue: 'Client' })}
            required
            error={!clientId ? t('common:form.missing.selectClient') : null}
          >
            <ClientPicker id="label-first-intake-client" selectedClientId={clientId} onSelect={setClientId} filterState="active" onFilterStateChange={() => undefined} clientTypeFilter="all" onClientTypeFilterChange={() => undefined} />
          </FormField>
          <FormField label={t('labelFirstIntake.name', { defaultValue: 'Short description (optional)' })}>
            <Input id="label-first-intake-name" value={name} onChange={(event) => setName(event.target.value)} />
          </FormField>
        </Form>}
      </DialogContent>
    </Dialog>
    {assetId && <LabelPrintDialog isOpen={printing} onClose={() => setPrinting(false)} labelClass="asset-identity" ids={[assetId]} idPrefix="label-first-intake-print" />}
  </>;
}
