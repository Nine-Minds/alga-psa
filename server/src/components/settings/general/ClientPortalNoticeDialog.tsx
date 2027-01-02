'use client';

import React, { useEffect, useMemo, useState } from 'react';
import {
  NOTICE_SEVERITIES,
  validateNoticeInput,
  type NoticeValidationError,
} from '@alga-psa/client-portal/lib/clientPortalNotices';
import type { NoticeDetail } from '@alga-psa/client-portal/lib/clientPortalNoticesDb';
import {
  createClientPortalNotice,
  getClientPortalNotice,
  updateClientPortalNotice,
} from '@alga-psa/client-portal/actions/client-portal-actions/clientPortalNoticeActions';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { DateTimeField } from '@alga-psa/ui/components/DateTimeField';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { FieldError } from '@alga-psa/ui/components/FieldParts';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { Switch } from '@alga-psa/ui/components/Switch';
import { isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import ClientPortalNoticeAudienceSelector from './ClientPortalNoticeAudienceSelector';
import ClientPortalNoticeContentRepeater from './ClientPortalNoticeContentRepeater';
import ClientPortalNoticePreview from './ClientPortalNoticePreview';
import {
  emptyNoticeForm,
  noticeFormFromDetail,
  noticeInputFromForm,
  withSeverity,
  type NoticeFormState,
} from './clientPortalNoticeForm';

interface ClientPortalNoticeDialogProps {
  isOpen: boolean;
  /** Null creates a notice; an id loads that notice through getClientPortalNotice. */
  noticeId: string | null;
  onClose: () => void;
  /** Called after a successful save so the host can refresh its list. */
  onSaved: () => void;
}

type LoadState = 'idle' | 'loading' | 'ready' | 'failed';

/** The validation path of every field the dialog renders inline. Anything else goes in the banner. */
const isInlinePath = (path: string) =>
  path === 'link_url' ||
  path === 'starts_at' ||
  path === 'ends_at' ||
  path === 'severity' ||
  path === 'audience_client_ids' ||
  path === 'audience_tag_ids' ||
  /^content\.[^.]+(\.(message|linkLabel))?$/.test(path);

export function ClientPortalNoticeDialog({ isOpen, noticeId, onClose, onSaved }: ClientPortalNoticeDialogProps) {
  const { t } = useTranslation('msp/settings');
  const [form, setForm] = useState<NoticeFormState>(emptyNoticeForm);
  const [detail, setDetail] = useState<NoticeDetail | null>(null);
  const [load, setLoad] = useState<LoadState>('idle');
  const [saving, setSaving] = useState(false);
  const [errors, setErrors] = useState<NoticeValidationError[]>([]);
  const [banner, setBanner] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const isEdit = noticeId !== null;

  const validationText = (code: string) =>
    t(`clientPortalNotices.errors.validation.${code}`, { defaultValue: 'This value is not valid.' });
  const permissionText = () =>
    t('clientPortalNotices.errors.permissionDenied', {
      defaultValue: 'You do not have permission to manage client portal notices.',
    });

  // Open: reset, then load the notice when editing.
  useEffect(() => {
    if (!isOpen) return;
    setErrors([]);
    setBanner(null);
    setLoadError(null);
    setDetail(null);
    if (noticeId === null) {
      setForm(emptyNoticeForm());
      setLoad('ready');
      return;
    }
    let cancelled = false;
    setLoad('loading');
    getClientPortalNotice(noticeId)
      .then((result) => {
        if (cancelled) return;
        if (isActionPermissionError(result)) {
          setLoadError(permissionText());
          setLoad('failed');
        } else if ('success' in result && result.success) {
          setDetail(result.notice);
          setForm(noticeFormFromDetail(result.notice));
          setLoad('ready');
        } else {
          setLoadError(t('clientPortalNotices.errors.notFound', { defaultValue: 'This notice no longer exists.' }));
          setLoad('failed');
        }
      })
      .catch(() => {
        if (cancelled) return;
        setLoadError(t('clientPortalNotices.errors.loadFailed', { defaultValue: 'Could not load this notice.' }));
        setLoad('failed');
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, noticeId]);

  const errorFor = (path: string): string | undefined => {
    const match = errors.find((error) => error.path === path);
    return match ? validationText(match.code) : undefined;
  };
  const unplaced = errors.filter((error) => !isInlinePath(error.path));

  const patch = (next: Partial<NoticeFormState>) => setForm((prev) => ({ ...prev, ...next }));

  const knownClients = useMemo(
    () => (detail?.audience_clients ?? []).map((c) => ({ client_id: c.id, client_name: c.name })),
    [detail],
  );

  const handleSave = async () => {
    setBanner(null);
    const input = noticeInputFromForm(form);
    // A translation row with no message would be dropped silently: ask for the text instead.
    const blankTranslations: NoticeValidationError[] = form.entries
      .filter((entry) => entry.locale !== 'default' && entry.message.trim() === '')
      .map((entry) => ({ path: `content.${entry.locale}.message`, code: 'required' as const }));
    const local = validateNoticeInput(input);
    const found = [...blankTranslations, ...local.errors];
    if (found.length > 0) {
      setErrors(found);
      return;
    }
    setErrors([]);
    setSaving(true);
    try {
      const result = isEdit ? await updateClientPortalNotice(noticeId as string, input) : await createClientPortalNotice(input);
      if (isActionPermissionError(result)) {
        setBanner(permissionText());
      } else if (result.success === true) {
        onSaved();
        onClose();
      } else if (result.code === 'validation') {
        setErrors(result.errors);
      } else if (result.code === 'invalid_targets') {
        setBanner(
          t('clientPortalNotices.errors.invalidTargets', {
            defaultValue: 'Some selected clients or tags no longer exist. Review the audience and try again.',
          }),
        );
      } else if (result.code === 'not_found') {
        setBanner(t('clientPortalNotices.errors.notFound', { defaultValue: 'This notice no longer exists.' }));
      } else {
        setBanner(t('clientPortalNotices.errors.invalidAudienceType', { defaultValue: 'Choose a valid audience.' }));
      }
    } catch {
      setBanner(t('clientPortalNotices.errors.saveFailed', { defaultValue: 'Could not save the notice. Try again.' }));
    } finally {
      setSaving(false);
    }
  };

  const isCritical = form.severity === 'critical';
  const severityOptions = NOTICE_SEVERITIES.map((severity) => ({
    value: severity,
    label: t(`clientPortalNotices.severity.${severity}`, {
      defaultValue: severity === 'info' ? 'Info' : severity === 'warning' ? 'Warning' : 'Critical',
    }),
  }));

  return (
    <Dialog
      id="client-portal-notice-dialog"
      isOpen={isOpen}
      onClose={onClose}
      title={
        isEdit
          ? t('clientPortalNotices.dialog.editTitle', { defaultValue: 'Edit notice' })
          : t('clientPortalNotices.dialog.addTitle', { defaultValue: 'Add notice' })
      }
      footer={
        <FormActions
          id="client-portal-notice"
          mode={isEdit ? 'edit' : 'create'}
          isSaving={saving}
          saveDisabled={load !== 'ready'}
          onCancel={onClose}
          onSave={() => void handleSave()}
        />
      }
    >
      <DialogContent>
        {load === 'loading' && (
          <p className="text-sm text-muted-foreground" id="client-portal-notice-dialog-loading">
            {t('clientPortalNotices.dialog.loading', { defaultValue: 'Loading notice...' })}
          </p>
        )}
        {load === 'failed' && (
          <Alert variant="destructive" id="client-portal-notice-dialog-load-error">
            <AlertDescription>{loadError}</AlertDescription>
          </Alert>
        )}
        {load === 'ready' && (
          <div className="space-y-block">
            {banner && (
              <Alert variant="destructive" id="client-portal-notice-dialog-error">
                <AlertDescription>{banner}</AlertDescription>
              </Alert>
            )}
            {unplaced.length > 0 && (
              <Alert variant="destructive" id="client-portal-notice-dialog-validation">
                <AlertDescription>
                  {unplaced.map((error, index) => (
                    <p key={`${error.path}-${index}`}>{validationText(error.code)}</p>
                  ))}
                </AlertDescription>
              </Alert>
            )}

            <CustomSelect
              id="client-portal-notice-severity"
              label={t('clientPortalNotices.fields.severity', { defaultValue: 'Severity' })}
              options={severityOptions}
              value={form.severity}
              onValueChange={(value) => setForm((prev) => withSeverity(prev, value as NoticeFormState['severity']))}
              modal={false}
            />
            {errorFor('severity') && <FieldError messages={[errorFor('severity') as string]} />}

            <ClientPortalNoticeContentRepeater
              entries={form.entries}
              onChange={(entries) => patch({ entries })}
              errorFor={errorFor}
              hasLinkUrl={form.linkUrl.trim() !== ''}
            />

            <div>
              <Input
                id="client-portal-notice-link-url"
                label={t('clientPortalNotices.fields.linkUrl', { defaultValue: 'Link URL (optional)' })}
                type="text"
                inputMode="url"
                value={form.linkUrl}
                placeholder="https://"
                onChange={(event) => patch({ linkUrl: event.target.value })}
                containerClassName="mb-0"
              />
              <p className="mt-help text-xs text-muted-foreground" id="client-portal-notice-link-url-help">
                {t('clientPortalNotices.fields.linkUrlHelp', {
                  defaultValue: 'An https:// address or a path on this site such as /client-portal/billing.',
                })}
              </p>
              {errorFor('link_url') && (
                <FieldError messages={[errorFor('link_url') as string]} />
              )}
            </div>

            <div className="grid gap-field sm:grid-cols-2">
              <div>
                <Label htmlFor="client-portal-notice-starts-at">
                  {t('clientPortalNotices.fields.startsAt', { defaultValue: 'Starts' })}
                </Label>
                <DateTimeField
                  id="client-portal-notice-starts-at"
                  variant="datetime"
                  value={form.startsAt}
                  onChange={(value) => patch({ startsAt: value instanceof Date ? value : undefined })}
                  placeholder={t('clientPortalNotices.fields.startsAtPlaceholder', { defaultValue: 'Immediately' })}
                  clearable
                />
                {errorFor('starts_at') && (
                  <FieldError messages={[errorFor('starts_at') as string]} />
                )}
              </div>
              <div>
                <Label htmlFor="client-portal-notice-ends-at">
                  {t('clientPortalNotices.fields.endsAt', { defaultValue: 'Ends' })}
                </Label>
                <DateTimeField
                  id="client-portal-notice-ends-at"
                  variant="datetime"
                  value={form.endsAt}
                  onChange={(value) => patch({ endsAt: value instanceof Date ? value : undefined })}
                  placeholder={t('clientPortalNotices.fields.endsAtPlaceholder', { defaultValue: 'No end date' })}
                  clearable
                />
                {errorFor('ends_at') && (
                  <FieldError messages={[errorFor('ends_at') as string]} />
                )}
              </div>
            </div>

            <div className="flex items-center gap-toolbar">
              <Switch
                id="client-portal-notice-dismissible"
                checked={isCritical ? false : form.dismissible}
                disabled={isCritical}
                onCheckedChange={(checked) => patch({ dismissible: checked })}
              />
              <div className="min-w-0">
                <Label htmlFor="client-portal-notice-dismissible" className="block !leading-5">
                  {t('clientPortalNotices.fields.dismissible', { defaultValue: 'Clients can dismiss this notice' })}
                </Label>
                <p className="text-sm text-muted-foreground" id="client-portal-notice-dismissible-help">
                  {isCritical
                    ? t('clientPortalNotices.fields.dismissibleCriticalHelp', {
                        defaultValue: 'Critical notices cannot be dismissed.',
                      })
                    : t('clientPortalNotices.fields.dismissibleHelp', {
                        defaultValue: 'Dismissing hides it for that user until its message, link or audience changes.',
                      })}
                </p>
              </div>
            </div>

            <ClientPortalNoticeAudienceSelector
              audienceType={form.audienceType}
              clientIds={form.clientIds}
              tagIds={form.tagIds}
              onAudienceTypeChange={(audienceType) => patch({ audienceType })}
              onClientIdsChange={(clientIds) => patch({ clientIds })}
              onTagIdsChange={(tagIds) => patch({ tagIds })}
              knownClients={knownClients}
              knownTags={detail?.audience_tags}
              errorFor={errorFor}
            />

            <div className="space-y-field">
              <p className="text-sm font-medium" id="client-portal-notice-preview-heading">
                {t('clientPortalNotices.preview.heading', { defaultValue: 'Preview' })}
              </p>
              <ClientPortalNoticePreview form={form} />
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export default ClientPortalNoticeDialog;
