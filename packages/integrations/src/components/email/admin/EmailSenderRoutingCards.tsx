'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { SettingsField, SettingsRow, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Input } from '@alga-psa/ui/components/Input';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Dialog, DialogContent, DialogDescription } from '@alga-psa/ui/components/Dialog';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { isSenderActionFailure, type OutboundMailClass } from '@alga-psa/types';
import {
  clearEmailSenderRoute,
  listEmailSenders,
  setEmailSenderRoute,
} from '../../../actions/email-actions/emailSenderActions';

type Sender = { sender_id: string; email_address: string; display_name: string | null; verification_status: string; microsoft_provider_id?: string | null };
type Route = { route_id?: string; route_type: 'default' | 'mail_class' | 'board'; mail_class: OutboundMailClass | null; board_id: string | null; board_name?: string | null; sender_id: string | null; display_name: string | null };
type Translate = (key: string, defaultValue: string) => string;

type SenderState = { senders: Sender[]; routes: Route[]; loadError: string | null; reload: () => Promise<void> };
const SenderStateContext = createContext<SenderState>({ senders: [], routes: [], loadError: null, reload: async () => {} });

export function EmailSenderCardsProvider({ children }: { children: ReactNode }) {
  const [senders, setSenders] = useState<Sender[]>([]);
  const [routes, setRoutes] = useState<Route[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      const result = await listEmailSenders();
      setSenders(result.senders as Sender[]);
      setRoutes(result.routes as Route[]);
      setLoadError(null);
    } catch (reason) {
      setLoadError(reason instanceof Error ? reason.message : String(reason));
      throw reason;
    }
  }, []);
  useEffect(() => { void reload().catch(() => {}); }, [reload]);
  return <SenderStateContext.Provider value={{ senders, routes, loadError, reload }}>{children}</SenderStateContext.Provider>;
}

const MAIL_CLASSES: OutboundMailClass[] = ['ticket', 'project', 'billing', 'sales', 'scheduling', 'survey', 'account', 'general'];

export function EmailSenderAddressesCard({
  transport,
  verifiedDomains = [],
  microsoftMailboxes = [],
}: {
  transport: 'smtp' | 'resend' | 'microsoft';
  verifiedDomains?: string[];
  microsoftMailboxes?: Array<{ providerId: string; mailbox: string; providerName: string }>;
}) {
  const { t: translate } = useTranslation('msp/admin');
  const t: Translate = (key, fallback) => translate(key, { defaultValue: fallback });
  const { senders, loadError, reload } = useContext(SenderStateContext);
  const [emailInvalid, setEmailInvalid] = useState(false);
  const [emailAddress, setEmailAddress] = useState('');
  const [localPart, setLocalPart] = useState('');
  const [domain, setDomain] = useState(verifiedDomains[0] ?? '');
  const [displayName, setDisplayName] = useState('');
  const [microsoftProviderId, setMicrosoftProviderId] = useState(microsoftMailboxes[0]?.providerId ?? '');
  const [editingSenderId, setEditingSenderId] = useState<string | null>(null);
  const [editAddress, setEditAddress] = useState('');
  const [editDisplayName, setEditDisplayName] = useState('');
  const [busy, setBusy] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);

  const addSender = async () => {
    if (busy) return false;
    setBusy(true);
    setDialogError(null);
    try {
      const address = transport === 'resend' ? `${localPart.trim()}@${domain}` : emailAddress;
      const result = await (await import('../../../actions/email-actions/emailSenderActions')).createEmailSender({
        emailAddress: address,
        displayName,
        microsoftProviderId: transport === 'microsoft' ? microsoftProviderId : null,
      });
      if (isSenderActionFailure(result)) {
        setDialogError(result.error);
        return false;
      }
      setEmailAddress('');
      setLocalPart('');
      setDisplayName('');
      await reload();
      return true;
    } catch (reason) {
      const code = (reason as any)?.code ?? (reason as any)?.cause?.code;
      const message = reason instanceof Error ? reason.message : String(reason);
      const duplicate = code === '23505' || /unique constraint|duplicate key|already exists/i.test(message);
      setDialogError(duplicate ? t('email.senderIdentities.errors.duplicateAddress', 'This sender address already exists.') : t('email.senderIdentities.errors.saveFailed', 'Could not add sender. Check the address and try again.'));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const verify = async (senderId: string) => {
    setBusy(true);
    setError(null);
    try {
      const { verifyEmailSender } = await import('../../../actions/email-actions/emailSenderActions');
      const result = await verifyEmailSender(senderId);
      if (isSenderActionFailure(result)) { setError(result.error); return; }
      await reload();
    } catch (reason) {
      const code = (reason as any)?.code ?? (reason as any)?.cause?.code;
      const message = reason instanceof Error ? reason.message : String(reason);
      setError(code === '23505' || /unique constraint|duplicate key|already exists/i.test(message)
        ? t('email.senderIdentities.errors.duplicateRoute', 'That sender route already exists.')
        : t('email.senderIdentities.errors.saveRoutingFailed', 'Could not save sender routing. Please try again.'));
      await reload();
    } finally {
      setBusy(false);
    }
  };

  const remove = async (senderId: string) => {
    setBusy(true);
    setError(null);
    try {
      const { deleteEmailSender } = await import('../../../actions/email-actions/emailSenderActions');
      const result = await deleteEmailSender(senderId);
      if (isSenderActionFailure(result)) { setError(result.error); return; }
      await reload();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  const saveEdit = async (senderId: string) => {
    setBusy(true);
    setError(null);
    try {
      const { updateEmailSender } = await import('../../../actions/email-actions/emailSenderActions');
      const result = await updateEmailSender({ senderId, emailAddress: editAddress, displayName: editDisplayName });
      if (isSenderActionFailure(result)) { setError(result.error); return; }
      setEditingSenderId(null);
      await reload();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSection
      title={t('email.senderIdentities.addresses.title', 'Sender addresses')}
      description={t('email.senderIdentities.addresses.description', 'Create named addresses to use across your outbound email.')}
    >
      {senders.length > 0 && <div className="divide-y divide-border rounded-md border border-border">
        {senders.map((sender) => <div key={sender.sender_id} className="flex flex-wrap items-center justify-between gap-toolbar p-tile">
          <div className="min-w-0 flex-1">
            {editingSenderId === sender.sender_id ? <div className="grid grid-cols-1 gap-toolbar md:grid-cols-2">
              <Input aria-label={t('email.senderIdentities.fields.address', 'Email address')} value={editAddress} onChange={event => setEditAddress(event.target.value)} />
              <Input aria-label={t('email.senderIdentities.fields.displayName', 'Display name')} value={editDisplayName} onChange={event => setEditDisplayName(event.target.value)} />
            </div> : <>
            <div className="font-medium text-foreground">{sender.display_name || sender.email_address}</div>
            <div className="text-sm text-muted-foreground">{sender.email_address}</div>
            </>}
          </div>
          <div className="flex flex-wrap items-center gap-toolbar">
            <Badge variant={sender.verification_status === 'verified' ? 'success' : sender.verification_status === 'failed' ? 'error' : 'secondary'}>{t(`email.senderIdentities.status.${sender.verification_status}`, sender.verification_status)}</Badge>
            {editingSenderId === sender.sender_id ? <><Button id={`email-sender-cancel-${sender.sender_id}`} variant="ghost" size="sm" onClick={() => setEditingSenderId(null)}>{t('common.actions.cancel', 'Cancel')}</Button><Button id={`email-sender-save-${sender.sender_id}`} variant="outline" size="sm" disabled={busy} onClick={() => void saveEdit(sender.sender_id)}>{t('common:actions.save', 'Save')}</Button></> : <Button id={`email-sender-edit-${sender.sender_id}`} variant="outline" size="sm" disabled={busy} onClick={() => { setEditingSenderId(sender.sender_id); setEditAddress(sender.email_address); setEditDisplayName(sender.display_name ?? ''); }}>{t('common.actions.edit', 'Edit')}</Button>}
            {sender.verification_status !== 'verified' && <Button id={`email-sender-verify-${sender.sender_id}`} variant="outline" size="sm" disabled={busy} onClick={() => void verify(sender.sender_id)}>{t('email.senderIdentities.actions.verify', 'Verify')}</Button>}
            <Button id={`email-sender-delete-${sender.sender_id}`} variant="outline" size="sm" disabled={busy} onClick={() => void remove(sender.sender_id)}>{t('email.senderIdentities.actions.delete', 'Delete')}</Button>
          </div>
        </div>)}
      </div>}
      <SettingsRow>
        <CreateButton id="email-sender-add-open" onClick={() => setAddOpen(true)} label={t('email.senderIdentities.actions.add', 'Add sender')} />
      </SettingsRow>
      <Dialog id="email-sender-add-dialog" isOpen={addOpen} onClose={() => setAddOpen(false)} title={t('email.senderIdentities.actions.add', 'Add sender')} footer={<FormActions
              id="email-sender-routing-cards"
              form="email-sender-routing-cards-form"
              mode="create"
              cancelId="email-sender-add-cancel"
              saveId="email-sender-add"
              onCancel={() => setAddOpen(false)}
              isSaving={busy}
              />}>
      <DialogContent>
        <Form id="email-sender-routing-cards-form" error={dialogError} onSubmit={() => { void addSender().then(success => { if (success) setAddOpen(false); }); }}>
      <DialogDescription>{t('email.senderIdentities.addresses.description', 'Create named addresses to use across your outbound email.')}</DialogDescription>
      <div className="grid gap-field rounded-md border border-border p-tile md:grid-cols-2">
        {transport === 'resend' ? <>
          <FormField label={t('email.senderIdentities.fields.localPart', 'Address name')} required error={localPart.trim() ? null : t('common:form.missing.enterValue', 'Enter a value.')}>
            <Input id="email-sender-local-part" value={localPart} onChange={(event) => setLocalPart(event.target.value)} placeholder="support" />
          </FormField>
          <FormField label={t('email.senderIdentities.fields.domain', 'Verified domain')} required error={domain ? null : t('common:form.missing.selectOption', 'Select an option.')}>
            <CustomSelect id="email-sender-domain" value={domain} onValueChange={setDomain} options={verifiedDomains.map(item => ({ value: item, label: item }))} />
          </FormField>
        </> : <>
          <FormField label={t('email.senderIdentities.fields.address', 'Email address')} required error={!emailAddress.trim() ? t('common:form.missing.enterValue', 'Enter a value.') : emailInvalid ? t('common:messages.invalidEmail', 'Invalid email address') : null}>
            <Input id="email-sender-address" type="email" value={emailAddress} onChange={(event) => {
              setEmailAddress(event.target.value);
              setEmailInvalid(event.target.validity.typeMismatch);
            }} placeholder="support@example.com" />
          </FormField>
          {transport === 'microsoft' && <FormField label={t('email.senderIdentities.fields.sendThrough', 'Send through')} required error={microsoftProviderId ? null : t('common:form.missing.selectOption', 'Select an option.')}>
                                          <CustomSelect id="email-sender-mailbox" value={microsoftProviderId} onValueChange={setMicrosoftProviderId} options={microsoftMailboxes.map(item => ({ value: item.providerId, label: item.mailbox }))} />
                                        </FormField>}
        </>}
        <FormField label={t('email.senderIdentities.fields.displayName', 'Display name')}>
          <Input id="email-sender-display-name" value={displayName} onChange={(event) => setDisplayName(event.target.value)} placeholder={t('email.senderIdentities.fields.displayNamePlaceholder', 'Support team')} />
        </FormField>
        {transport === 'smtp' && <p className="text-xs text-muted-foreground md:col-span-2">{t('email.senderIdentities.smtpHelp', 'Your SMTP relay must allow this address.')}</p>}
        {transport === 'microsoft' && <p className="text-xs text-muted-foreground md:col-span-2">{t('email.senderIdentities.microsoftHelp', 'The connected mailbox needs Exchange Send As permission for this address.')}</p>}
      </div>
        </Form>
      </DialogContent>
      </Dialog>
      {(error || loadError) && !addOpen && <p role="alert" className="text-sm text-destructive">{error || loadError}</p>}
    </SettingsSection>
  );
}

export function EmailSenderRoutingCard({ transport = 'resend' }: { transport?: 'smtp' | 'resend' | 'microsoft' }) {
  const { t: translate } = useTranslation('msp/admin');
  const t: Translate = (key, fallback) => translate(key, { defaultValue: fallback });
  const { senders, routes, loadError, reload } = useContext(SenderStateContext);
  const [busyRoute, setBusyRoute] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const save = async (routeType: Route['route_type'], key: string, senderId: string, displayName: string, confirmUnverifiedSmtpSender: boolean) => {
    setBusyRoute(key);
    setError(null);
    try {
      const args = routeType === 'default'
        ? { routeType, senderId: senderId === '__default__' ? null : senderId || null, displayName }
        : { routeType, mailClass: key as OutboundMailClass, senderId: senderId === '__default__' ? null : senderId || null, displayName };
      const result = (senderId === '__default__' || !senderId) && !displayName.trim()
        ? await clearEmailSenderRoute(args as any)
        : await setEmailSenderRoute({ ...args, confirmUnverifiedSmtpSender } as any);
      if (isSenderActionFailure(result)) { setError(result.error); return; }
      await reload();
    } catch (reason) {
      const code = (reason as any)?.code ?? (reason as any)?.cause?.code;
      setError(code === '23505'
        ? t('email.senderIdentities.errors.duplicateRoute', 'That sender route already exists.')
        : t('msp/admin:email.senderIdentities.errors.saveFailed', 'Could not add sender. Check the address and try again.'));
    } finally {
      setBusyRoute(null);
    }
  };

  const renderRow = (routeType: Route['route_type'], key: string) => {
    const route = routes.find(item => item.route_type === routeType && (routeType === 'default' || item.mail_class === key));
    const rowKey = routeType === 'default' ? 'default' : key;
    const value = route?.sender_id ?? '__default__';
    const options = routeType === 'default'
      ? [{ value: '__default__', label: t('email.senderIdentities.routing.noneProviderFrom', 'None (use provider From)') }, ...senders.map(sender => ({ value: sender.sender_id, label: sender.email_address }))]
      : [{ value: '__default__', label: t('email.senderIdentities.routing.useDefault', 'Use default') }, ...senders.map(sender => ({ value: sender.sender_id, label: sender.email_address }))];
        return <RouteRow key={rowKey} id={`email-sender-route-${rowKey}`} title={t(`email.senderIdentities.routing.${rowKey}`, rowKey === 'default' ? 'Default (all other mail)' : rowKey)} routeType={routeType} routeKey={rowKey} route={route} value={value} options={options} senders={senders} transport={transport} busy={busyRoute === rowKey} t={t} onSave={(senderId, name, confirm) => void save(routeType, rowKey, senderId, name, confirm)} />;
  };

  return <SettingsSection
    title={t('email.senderIdentities.routing.title', 'Sender routing')}
    description={t('email.senderIdentities.routing.description', 'Choose which sender each mail class uses.')}
  >
      <div className="@container divide-y divide-border rounded-md border border-border">
        {renderRow('default', 'default')}
        {MAIL_CLASSES.map(mailClass => renderRow('mail_class', mailClass))}
      </div>
      <div className="space-y-label rounded-md border border-border p-tile">
        <p className="text-sm text-muted-foreground">{t('email.senderIdentities.routing.boardSummary', 'Board-specific ticket senders are managed in each board’s settings.')}</p>
        {routes.filter(route => route.route_type === 'board').map(route => {
          const sender = senders.find(item => item.sender_id === route.sender_id);
          return <p key={route.route_id ?? route.board_id} className="text-sm text-foreground">{route.board_name || t('email.senderIdentities.routing.unknownBoard', 'Unknown board')}: {sender?.email_address ?? t('msp/admin:email.senderIdentities.routing.useDefault', 'Use default')}{route.display_name ? ` · ${route.display_name}` : ''}</p>;
        })}
      </div>
      {(error || loadError) && <p role="alert" className="text-sm text-destructive">{error || loadError}</p>}
  </SettingsSection>;
}

function RouteRow({ id, title, routeType, routeKey, route, value, options, senders, transport, busy, t, onSave }: {
  id: string; title: string; routeType: Route['route_type']; routeKey: string; route?: Route; value: string;
  options: Array<{ value: string; label: string }>; senders: Sender[]; transport: 'smtp' | 'resend' | 'microsoft'; busy: boolean; t: Translate; onSave: (senderId: string, displayName: string, confirm: boolean) => void;
}) {
  const [senderId, setSenderId] = useState(value);
  const [displayName, setDisplayName] = useState(route?.display_name ?? '');
  const [confirmUnverifiedSmtpSender, setConfirmUnverifiedSmtpSender] = useState(false);
  useEffect(() => { setSenderId(value); setDisplayName(route?.display_name ?? ''); }, [value, route?.display_name]);
  const label = title;
  return <div className="grid grid-cols-1 gap-toolbar p-tile @[640px]:grid-cols-[minmax(8rem,1fr)_minmax(12rem,1.3fr)_minmax(10rem,1fr)_auto] @[640px]:items-end">
    <div className="text-sm font-medium @[640px]:flex @[640px]:min-h-control @[640px]:items-center">{label}</div>
    <SettingsField label={t('email.senderIdentities.routing.sender', 'Sender')} htmlFor={`${id}-sender`}><CustomSelect id={`${id}-sender`} value={senderId} onValueChange={setSenderId} options={options} /></SettingsField>
    <SettingsField label={t('email.senderIdentities.routing.displayName', 'Display name')} htmlFor={`${id}-display-name`}><Input id={`${id}-display-name`} value={displayName} onChange={(event) => setDisplayName(event.target.value)} /></SettingsField>
    {transport === 'smtp' && senderId !== '__default__' && senders.find(sender => sender.sender_id === senderId)?.verification_status !== 'verified' && <label className="flex gap-toolbar text-xs text-muted-foreground @[640px]:col-span-3"><Checkbox id={`${id}-confirm-smtp-sender`} checked={confirmUnverifiedSmtpSender} onChange={event => setConfirmUnverifiedSmtpSender(event.target.checked)} />{t('email.senderIdentities.routing.confirmSmtp', 'I confirm the SMTP relay accepts this sender address.')}</label>}
    <Button id={`${id}-save`} variant="outline" disabled={busy || (transport === 'smtp' && senderId !== '__default__' && senders.find(sender => sender.sender_id === senderId)?.verification_status !== 'verified' && !confirmUnverifiedSmtpSender)} onClick={() => onSave(senderId, displayName, confirmUnverifiedSmtpSender)}>{t('common:actions.save', 'Save')}</Button>
    {routeKey === 'ticket' && <p className="text-xs text-muted-foreground @[640px]:col-span-4">{t('email.senderIdentities.routing.inboundReplyWarning', 'Inbound replies still go to the configured inbound mailbox; changing this From address does not change reply routing.')}</p>}
  </div>;
}
