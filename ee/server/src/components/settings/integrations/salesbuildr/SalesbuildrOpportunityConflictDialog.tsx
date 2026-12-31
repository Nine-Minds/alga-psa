'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import type { OpportunityConflictView } from '@alga-psa/ee-salesbuildr/lib/admin';
import type { SalesbuildrConflictChoice, SalesbuildrOpportunityItem, SalesbuildrOpportunitySide } from '@alga-psa/ee-salesbuildr/lib/contracts';
import { fromMinorUnits } from '@alga-psa/core/formatters';
import type { OpportunityLossReason } from '@alga-psa/types';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getSalesbuildrOpportunityConflict, resolveSalesbuildrOpportunityConflict } from '../../../../lib/actions/integrations/salesbuildrActions';

const LOSS_REASONS: OpportunityLossReason[] = ['no_response', 'no_budget', 'chose_competitor', 'timing', 'price', 'not_a_fit', 'other'];

interface Props {
  linkId: string;
  name: string;
  describeError: (result: { error: string; detail?: string }) => string;
  formatTime: (value: string) => string;
  onClose: () => void;
  onResolved: () => Promise<void>;
}

/** Both sides of one opportunity next to each other; the admin picks, per item, which side to keep. */
export function SalesbuildrOpportunityConflictDialog({ linkId, name, describeError, formatTime, onClose, onResolved }: Props): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  const { t: tOpportunity } = useTranslation('msp/opportunities');
  const { formatCurrency } = useFormatters();
  const [view, setView] = useState<OpportunityConflictView | null>(null);
  const [choices, setChoices] = useState<Partial<Record<SalesbuildrOpportunityItem, SalesbuildrConflictChoice>>>({});
  const [lossReason, setLossReason] = useState('');
  const [lossNotes, setLossNotes] = useState('');
  const [movedOn, setMovedOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const explain = useCallback((result: { error: string; detail?: string }) => (
    result.error === 'not_found' ? t('integrations.salesbuildr.conflict.gone') : describeError(result)
  ), [describeError, t]);

  const load = useCallback(async () => {
    setChoices({});
    try {
      const result = await getSalesbuildrOpportunityConflict({ linkId });
      if (result.success === false) {
        setView(null);
        setError(explain(result));
        return;
      }
      setView(result.data);
      setLossNotes(result.data.remote.lossNotes ?? '');
    } catch {
      setError(t('integrations.salesbuildr.errors.internal'));
    }
  }, [linkId, explain, t]);

  useEffect(() => { void load(); }, [load]);

  const open = view?.items.filter((entry) => entry.needsChoice) ?? [];
  const losing = choices.progress === 'salesbuildr' && view?.remote.status === 'lost';
  const complete = open.length > 0 && open.every((entry) => choices[entry.item]) && (!losing || Boolean(lossReason));

  async function apply() {
    if (!view || !complete || busy || open.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const result = await resolveSalesbuildrOpportunityConflict({
        linkId,
        choices,
        seen: Object.fromEntries(open.map((entry) => [entry.item, entry.seen])),
        ...(losing ? { loss: { loss_reason: lossReason as OpportunityLossReason, loss_notes: lossNotes.trim() || null } } : {}),
      });
      if (result.success === false) {
        if (result.error === 'configuration_changed') {
          setMovedOn(true);
          await load();
        } else setError(explain(result));
        return;
      }
      await onResolved();
    } catch {
      setError(t('integrations.salesbuildr.errors.internal'));
    } finally {
      setBusy(false);
    }
  }

  const describeSide = (item: SalesbuildrOpportunityItem, side: SalesbuildrOpportunitySide, ours: boolean): string => {
    if (item === 'value') {
      const money = (minor: number) => formatCurrency(fromMinorUnits(minor, 'en-US', side.currency), side.currency);
      return t('integrations.salesbuildr.conflict.amounts', { monthly: money(side.monthly), onetime: money(side.onetime) });
    }
    if (side.status !== 'open') return tOpportunity(`opportunities.status.${side.status}`);
    if (!side.stage) return t('integrations.salesbuildr.conflict.noStage');
    return ours ? tOpportunity(`opportunities.stage.${side.stage}`) : side.stage;
  };

  const optionsFor = ({ item, block, refusals }: OpportunityConflictView['items'][number]) => (['alga', 'salesbuildr', 'leave'] as const).map((choice) => {
    const refusal = choice === 'leave' ? null : refusals[choice];
    const again = (choice === 'salesbuildr' && block?.code === 'close_gate') || (choice === 'alga' && block?.code === 'remote_refused');
    return {
      value: choice,
      label: t(`integrations.salesbuildr.conflict.${again ? 'again' : 'keep'}.${choice}`),
      disabled: refusal !== null,
      ...(refusal ? { description: <span id={`salesbuildr-conflict-${item}-${choice}-reason`}>{t(`integrations.salesbuildr.conflict.codes.${refusal}`)}</span> } : {}),
    };
  });

  return (
    <Dialog
      id="salesbuildr-conflict-dialog"
      isOpen
      onClose={onClose}
      title={t('integrations.salesbuildr.conflict.title', { name })}
      footer={(
        <FormActions
          id="salesbuildr-opportunity-conflict-dialog"
          form="salesbuildr-opportunity-conflict-dialog-form"
          mode="create"
          cancelId="salesbuildr-conflict-cancel"
          saveId="salesbuildr-conflict-apply"
          saveLabel={t('integrations.salesbuildr.conflict.apply')}
          onCancel={onClose}
          isSaving={busy}
          saveDisabled={open.length === 0}
        />
      )}
    >
      <DialogContent>
        <Form id="salesbuildr-opportunity-conflict-dialog-form" onSubmit={() => void apply()}>
          {error && <Alert variant="destructive" id="salesbuildr-conflict-error"><AlertDescription>{error}</AlertDescription></Alert>}
          {!view && !error && <p className="py-empty text-center text-sm text-muted-foreground">{t('integrations.salesbuildr.conflict.loading')}</p>}
          {view && (
            <>
              <div className="space-y-fact text-sm">
                <p>
                  <Link href={`/msp/opportunities/${view.opportunityId}`} target="_blank" className="text-primary-500 hover:underline">{view.opportunityNumber} · {view.title}</Link>
                  {view.clientName && <span className="ml-2 text-muted-foreground">{view.clientName}</span>}
                </p>
                <p id="salesbuildr-conflict-as-of" className="text-muted-foreground">
                  {t('integrations.salesbuildr.conflict.asOf', { time: formatTime(view.remoteFetchedAt) })}
                </p>
              </div>
              {(movedOn || view.changedAgain) && (
                <Alert variant="info" id="salesbuildr-conflict-changed-again">
                  <AlertDescription>{t('integrations.salesbuildr.conflict.codes.changed_again')}</AlertDescription>
                </Alert>
              )}
              {view.items.map((entry) => {
                const { item, needsChoice, block } = entry;
                const label = t(`integrations.salesbuildr.conflict.items.${item}`);
                return (
                  <SettingsSection key={item} id={`salesbuildr-conflict-row-${item}`} title={label} description={t(`integrations.salesbuildr.conflict.itemDescriptions.${item}`)} className={needsChoice ? undefined : 'text-muted-foreground'}>
                    <div className="grid gap-block text-sm md:grid-cols-2">
                      <div><div className="text-xs text-muted-foreground">AlgaPSA</div>{describeSide(item, view.alga, true)}</div>
                      <div><div className="text-xs text-muted-foreground">Salesbuildr</div>{describeSide(item, view.remote, false)}</div>
                    </div>
                    {block && !Object.values(entry.refusals).includes(block.code) && (
                      <p id={`salesbuildr-conflict-${item}-block`} className="text-sm text-destructive">
                        {t(`integrations.salesbuildr.conflict.codes.${block.code}`)}{block.refusal ? ` ${t(`integrations.salesbuildr.closeRefusals.${block.refusal.code}`, { count: block.refusal.count })}` : ''}
                      </p>
                    )}
                    {needsChoice ? (
                      <FormField label={label} required error={choices[item] ? null : t('common:form.missing.selectOption')}>
                        <RadioGroup
                          id={`salesbuildr-conflict-${item}`}
                          name={`salesbuildr-conflict-${item}`}
                          value={choices[item]}
                          disabled={busy}
                          onChange={(value) => setChoices((current) => ({ ...current, [item]: value as SalesbuildrConflictChoice }))}
                          options={optionsFor(entry)}
                        />
                      </FormField>
                    ) : <p className="text-xs">{t('integrations.salesbuildr.conflict.nothingToDecide')}</p>}
                    {item === 'progress' && losing && (
                      <div className="space-y-field">
                        <FormField label={tOpportunity('opportunities.loseDialog.reason')} required error={String((lossReason) ?? '').trim() ? null : t('common:form.missing.enterValue')}>
                          <CustomSelect
                          id="salesbuildr-conflict-loss-reason"
                          value={lossReason}
                          onValueChange={setLossReason}
                          options={LOSS_REASONS.map((reason) => ({ value: reason, label: tOpportunity(`opportunities.lossReason.${reason}`) }))}
                          placeholder={t('integrations.salesbuildr.conflict.lossReasonPlaceholder')}
                        />
                        </FormField>
                        <FormField label={tOpportunity('opportunities.loseDialog.notes')}>
                          <TextArea
                          id="salesbuildr-conflict-loss-notes"
                          value={lossNotes}
                          onChange={(event: React.ChangeEvent<HTMLTextAreaElement>) => setLossNotes(event.target.value)}
                        />
                        </FormField>
                      </div>
                    )}
                  </SettingsSection>
                );
              })}
              <p className="text-xs text-muted-foreground">{t('integrations.salesbuildr.conflict.applyHelp')}</p>
            </>
          )}
        </Form>
      </DialogContent>
    </Dialog>
  );
}
