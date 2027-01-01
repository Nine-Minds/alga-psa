'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { useCallback, useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import type { ColumnDefinition } from '@alga-psa/types';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { Alert } from '@alga-psa/ui/components/Alert';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Dialog, DialogFooter } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { getMyEquipment, decideMyCheckoutAcceptance } from '@alga-psa/client-portal/actions';
import type {
  PortalEquipmentItem,
  PortalEquipmentResult,
  PortalPendingAcceptance,
} from '../../lib/portalEquipment';
import { useTranslation, useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { ListPage, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { useSetClientPortalHeader } from '../layout/ClientPortalPageContext';

const isReturnedActionError = (value: unknown): value is { readonly actionError: string } | { readonly permissionError: string } =>
  isActionMessageError(value) || isActionPermissionError(value);

type Row = PortalEquipmentItem & { held_by: string; held_by_you: boolean };
type TranslateFn = ReturnType<typeof useTranslation>['t'];

function acceptanceVariant(state: PortalEquipmentItem['acceptance_state']) {
  switch (state) {
    case 'accepted':
      return 'success' as const;
    case 'declined':
      return 'error' as const;
    case 'pending':
      return 'warning' as const;
    default:
      return 'default-muted' as const;
  }
}

/** My equipment (S39, FR-H H1/H2): what the signed-in contact holds, and the acceptances waiting on them. */
export function ClientEquipmentPage() {
  const { t } = useTranslation('client-portal');
  const { formatDate } = useFormatters();
  useSetClientPortalHeader({ title: t('equipment.pageTitle', 'My equipment') }, [t]);

  const [data, setData] = useState<PortalEquipmentResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const requestIdRef = useRef(0);

  const [deciding, setDeciding] = useState<{ item: PortalPendingAcceptance; decision: 'accepted' | 'declined' } | null>(null);
  const [signerName, setSignerName] = useState('');
  const [comment, setComment] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const id = ++requestIdRef.current;
    setLoading(true);
    try {
      const result = await getMyEquipment();
      if (requestIdRef.current !== id) return;
      if (isReturnedActionError(result)) {
        setData(null);
        setError(getErrorMessage(result));
      } else {
        setData(result);
        setError(null);
      }
    } catch (err) {
      console.error('Failed to load equipment', err);
      if (requestIdRef.current === id) setError(t('equipment.loadFailed', "We couldn't load your equipment. Try again in a moment."));
    } finally {
      if (requestIdRef.current === id) setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const openDialog = (item: PortalPendingAcceptance, decision: 'accepted' | 'declined') => {
    setDeciding({ item, decision });
    setSignerName(item.suggested_signer_name ?? '');
    setComment('');
    setDialogError(null);
  };

  const closeDialog = () => {
    if (!submitting) setDeciding(null);
  };

  const submit = async () => {
    if (!deciding || submitting || (deciding.decision === 'accepted' && !signerName.trim())) return;
    setSubmitting(true);
    setDialogError(null);
    try {
      const result = await decideMyCheckoutAcceptance(deciding.item.checkout_id, deciding.decision, {
        signerName: deciding.decision === 'accepted' ? signerName : undefined,
        comment: comment.trim() || undefined,
        agreementHash: deciding.item.agreement_hash,
      });
      if (isReturnedActionError(result)) {
        setDialogError(getErrorMessage(result));
        return;
      }
      toast.success(
        deciding.decision === 'accepted'
          ? t('equipment.toast.accepted', 'Thanks, you have accepted this equipment.')
          : t('equipment.toast.declined', 'You have declined this equipment. Your provider has been told.'),
      );
      setDeciding(null);
      await load();
    } catch (err) {
      console.error('Failed to record decision', err);
      setDialogError(t('equipment.errors.decisionFailed', "We couldn't save your response. Try again."));
    } finally {
      setSubmitting(false);
    }
  };

  const dueText = (value: string | null) =>
    value ? formatDate(new Date(value), { dateStyle: 'medium' }) : t('equipment.noDueDate', 'No due date');

  const flatten = (pick: (g: PortalEquipmentResult['groups'][number]) => PortalEquipmentItem[]): Row[] =>
    (data?.groups ?? []).flatMap((group) =>
      pick(group).map((item) => ({
        ...item,
        held_by: group.holder_kind === 'me' ? t('equipment.heldBy.you', 'You') : group.holder_name,
        held_by_you: group.holder_kind === 'me',
      })),
    );

  const columnsFor = (showQuantity: boolean): ColumnDefinition<Row>[] => [
    {
      title: t('equipment.columns.name', 'Name'),
      dataIndex: 'name',
      kind: 'name',
      render: (_value: string, row: Row) => (
        <div>
          <div className="flex flex-wrap items-center gap-toolbar font-medium">
            {row.name}
            {row.is_loaner && <Badge variant="info">{t('equipment.loaner', 'Loaner')}</Badge>}
          </div>
          {row.detail && <div className="text-xs text-[rgb(var(--color-text-500))]">{row.detail}</div>}
          {row.held_via_name && (
            <div className="text-xs text-[rgb(var(--color-text-500))]">
              {t('equipment.heldBy.via', 'Through {{name}}', { name: row.held_via_name })}
            </div>
          )}
        </div>
      ),
    },
    ...(showQuantity
      ? [{
          title: t('equipment.columns.quantity', 'Quantity'),
          dataIndex: 'quantity',
          kind: 'number',
          keep: 4,
          render: (value: number | null) => value ?? '',
        } as ColumnDefinition<Row>]
      : []),
    { title: t('equipment.columns.heldBy', 'Held by'), dataIndex: 'held_by', kind: 'person', keep: 3 },
    {
      title: t('equipment.columns.dueDate', 'Due back'),
      dataIndex: 'expected_checkin_at',
      kind: 'status',
      keep: 1,
      render: (_value: string | null, row: Row) => (
        <span className="flex flex-wrap items-center gap-toolbar">
          {dueText(row.expected_checkin_at)}
          {row.is_overdue && <Badge variant="error">{t('equipment.overdue', 'Overdue')}</Badge>}
        </span>
      ),
    },
    {
      title: t('equipment.columns.acceptance', 'Acceptance'),
      dataIndex: 'acceptance_state',
      kind: 'status',
      keep: 2,
      render: (value: PortalEquipmentItem['acceptance_state'], row: Row) => (
        <Badge variant={acceptanceVariant(value)}>{acceptanceStateLabel(t, value, row.held_by_you)}</Badge>
      ),
    },
  ];

  const sections: Array<{ key: string; title: string; rows: Row[]; showQuantity: boolean }> = [
    { key: 'assets', title: t('equipment.sections.assets', 'Assets'), rows: flatten((g) => g.assets), showQuantity: false },
    { key: 'license-seats', title: t('equipment.sections.licenseSeats', 'License seats'), rows: flatten((g) => g.license_seats), showQuantity: false },
    { key: 'accessories', title: t('equipment.sections.accessories', 'Accessories'), rows: flatten((g) => g.accessories), showQuantity: true },
  ].filter((section) => section.rows.length > 0);

  const heading = <ListPageHeading title={t('nav.myEquipment', { defaultValue: 'My equipment' })} />;

  if (loading && !data) {
    return (
      <ListPage edge="shell">
        {heading}
        <div className="space-y-block" role="status" aria-label={t('equipment.loading', 'Loading your equipment…')}>
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-48 w-full" />
        </div>
      </ListPage>
    );
  }

  if (error) {
    return (
      <ListPage edge="shell">
        {heading}
        <Alert variant="destructive" id="client-portal-equipment-error">
          <div className="flex flex-wrap items-center justify-between gap-block">
            <span>{error}</span>
            <Button id="client-portal-equipment-retry" variant="outline" size="sm" onClick={() => void load()}>
              {t('equipment.retry', 'Try again')}
            </Button>
          </div>
        </Alert>
      </ListPage>
    );
  }

  const pending = data?.pending ?? [];

  return (
    <ListPage edge="shell" data-testid="client-portal-equipment">
      {heading}
      <div className="space-y-block">
        {pending.length > 0 && (
          <Card id="client-portal-equipment-pending">
            <CardHeader>
              <CardTitle>{t('equipment.pending.title', 'Waiting for your response')}</CardTitle>
              <p className="text-sm text-[rgb(var(--color-text-500))]">
                {t('equipment.pending.subtitle', 'Review and accept the equipment checked out to you.')}
              </p>
            </CardHeader>
            <CardContent className="divide-y divide-[rgb(var(--color-border-200))]">
              {pending.map((item) => (
                <div key={item.checkout_id} className="flex flex-wrap items-center justify-between gap-block py-head first:pt-0 last:pb-0">
                  <div>
                    <div className="font-medium">
                      {item.item_name}
                      {item.quantity != null && item.quantity > 1 ? ` × ${item.quantity}` : ''}
                    </div>
                    <div className="flex flex-wrap items-center gap-toolbar text-sm text-[rgb(var(--color-text-500))]">
                      {t('equipment.pending.dueBy', 'Due back {{date}}', { date: dueText(item.expected_checkin_at) })}
                      {item.is_overdue && <Badge variant="error">{t('equipment.overdue', 'Overdue')}</Badge>}
                    </div>
                  </div>
                  <div className="flex gap-toolbar">
                    <Button id={`client-portal-equipment-decline-${item.checkout_id}`} variant="outline" onClick={() => openDialog(item, 'declined')}>
                      {t('equipment.pending.decline', 'Decline')}
                    </Button>
                    <Button id={`client-portal-equipment-accept-${item.checkout_id}`} onClick={() => openDialog(item, 'accepted')}>
                      {t('equipment.pending.accept', 'Accept')}
                    </Button>
                  </div>
                </div>
              ))}
            </CardContent>
          </Card>
        )}

        {sections.length === 0 && pending.length === 0 && (
          <Card id="client-portal-equipment-empty">
            <div className="p-card text-center">
              <div className="font-medium">{t('equipment.empty.title', 'No equipment yet')}</div>
              <p className="text-sm text-[rgb(var(--color-text-500))]">
                {t('equipment.empty.body', 'Equipment, license seats and accessories checked out to you will appear here.')}
              </p>
            </div>
          </Card>
        )}

        {sections.map((section) => (
          <Card key={section.key} id={`client-portal-equipment-${section.key}`}>
            <CardHeader>
              <CardTitle>{section.title}</CardTitle>
            </CardHeader>
            <CardContent>
              <DataTable
                id={`client-portal-equipment-${section.key}-table`}
                data={section.rows}
                columns={columnsFor(section.showQuantity)}
                pagination={false}
              />
            </CardContent>
          </Card>
        ))}
      </div>

      <Dialog
        id="client-portal-equipment-decision"
        isOpen={deciding !== null}
        onClose={closeDialog}
        title={
          deciding
            ? deciding.decision === 'accepted'
              ? t('equipment.dialog.acceptTitle', 'Accept {{item}}', { item: deciding.item.item_name })
              : t('equipment.dialog.declineTitle', 'Decline {{item}}', { item: deciding.item.item_name })
            : undefined
        }
      >
        {deciding && (
          <Form onSubmit={submit} error={dialogError}>
            <div>
              <div className="mb-label text-sm font-medium">{t('equipment.dialog.agreementLabel', 'Agreement')}</div>
              <div
                className="max-h-56 overflow-y-auto whitespace-pre-wrap rounded border border-[rgb(var(--color-border-200))] p-tile text-sm"
                data-testid="client-portal-equipment-agreement"
              >
                {deciding.item.agreement_text}
              </div>
            </div>
            {deciding.decision === 'accepted' ? (
              <FormField required error={signerName.trim() ? null : t('common:form.missing.enterName')} label={t('equipment.dialog.signerLabel', 'Type your full name to sign')}>
                <Input
                id="client-portal-equipment-signer"
                placeholder={t('equipment.dialog.signerPlaceholder', 'Your full name')}
                value={signerName}
                onChange={(e) => setSignerName(e.target.value)}
                maxLength={200}
              />
              </FormField>
            ) : (
              <FormField label={t('equipment.dialog.commentLabel', 'Comment')}>
                <TextArea
                id="client-portal-equipment-comment"
                placeholder={t('equipment.dialog.commentPlaceholder', 'Tell your provider why you are declining (optional)')}
                value={comment}
                onChange={(e) => setComment(e.target.value)}
                maxLength={2000}
              />
              </FormField>
            )}
            <DialogFooter>
              <Button type="button" id="client-portal-equipment-cancel" variant="outline" onClick={closeDialog} disabled={submitting}>
                {t('equipment.dialog.cancel', 'Cancel')}
              </Button>
              <Button
                id="client-portal-equipment-confirm"
                type="submit"
                disabled={submitting}
              >
                {submitting
                  ? t('common:actions.saving')
                  : deciding.decision === 'accepted'
                    ? t('equipment.dialog.confirmAccept', 'Accept equipment')
                    : t('equipment.dialog.confirmDecline', 'Decline equipment')}
              </Button>
            </DialogFooter>
          </Form>
        )}
      </Dialog>
    </ListPage>
  );
}

function acceptanceStateLabel(t: TranslateFn, state: PortalEquipmentItem['acceptance_state'], heldByYou: boolean): string {
  switch (state) {
    case 'pending':
      // Only the holder decides; on a report's or colleague's item the decision is theirs, not the viewer's.
      return heldByYou
        ? t('equipment.acceptanceStates.pending', 'Waiting for you')
        : t('equipment.acceptanceStates.pendingOther', 'Awaiting acceptance');
    case 'accepted':
      return t('equipment.acceptanceStates.accepted', 'Accepted');
    case 'declined':
      return t('equipment.acceptanceStates.declined', 'Declined');
    default:
      return t('equipment.acceptanceStates.not_required', 'Not required');
  }
}
