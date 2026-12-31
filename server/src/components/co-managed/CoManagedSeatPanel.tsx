'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Label } from '@alga-psa/ui/components/Label';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ColumnDefinition } from '@alga-psa/types';
import type { CoManagedSeatArrangementPanel, CoManagedSeatTechnicianRow } from '@alga-psa/co-managed';
import {
  changeCoManagedSeatAllocationAction, inviteCoManagedSeatTechnicianAction, resendCoManagedSeatInvitationAction,
  revokeCoManagedSeatInvitationAction, revokeCoManagedSeatTechnicianAction,
} from '@/lib/actions/coManagedSeatActions';
import CoManagedSeatAccess from './CoManagedSeatAccess';
import CoManagedSeatContactField from './CoManagedSeatContactField';
import { coManagedSeatMessage } from './coManagedSeatMessage';

/**
 * A client's seat arrangement: seats used and allocated, the allocation, technicians and their
 * invitations, board scope, shared projects and handoff defaults. Editing needs `canManage`
 * (admitted and permitted); otherwise it is read-only.
 *
 * A pending invitation can be resent or withdrawn. An accepted technician's seat can be revoked: the
 * seat goes back to the arrangement and the technician's account is deactivated and signed out.
 */
export default function CoManagedSeatPanel({ panel, canManage, poolAvailable = 0, idPrefix, onChanged }: {
  panel: CoManagedSeatArrangementPanel;
  canManage: boolean;
  /** Free seats in the sponsor's pool. A full paid arrangement takes one from here when it invites. */
  poolAvailable?: number;
  idPrefix: string;
  onChanged: () => Promise<void> | void;
}) {
  const { t } = useTranslation('msp/licensing');
  const [seats, setSeats] = useState<number | undefined>(panel.seats);
  // An invitation can grow the allocation from the pool; keep the editor on the size the server holds.
  useEffect(() => { setSeats(panel.seats); }, [panel.seats]);
  const [contactId, setContactId] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [withdrawing, setWithdrawing] = useState<CoManagedSeatTechnicianRow | null>(null);
  const [revoking, setRevoking] = useState<CoManagedSeatTechnicianRow | null>(null);

  const run = async (work: () => Promise<{ rejected: true; errorCode: string } | { ok: string }>) => {
    setBusy(true); setMessage(null);
    try {
      const result = await work();
      if ('rejected' in result) { setMessage({ tone: 'error', text: coManagedSeatMessage(result.errorCode, t) }); return; }
      setMessage({ tone: 'ok', text: result.ok });
      await onChanged();
    } catch { setMessage({ tone: 'error', text: coManagedSeatMessage(null, t) }); }
    finally { setBusy(false); }
  };

  const arrangementFull = panel.usedSeats >= panel.seats;
  const drawsFromPool = arrangementFull && panel.fundingSource === 'paid' && poolAvailable > 0;
  const canInvite = !arrangementFull || drawsFromPool;

  const delivery = (delivered: boolean) => delivered
    ? t('coManaged.seat.technicians.sent', { defaultValue: 'Invitation sent.' })
    : t('coManaged.seat.technicians.notSent', { defaultValue: 'The seat is held, but the email did not send. Resend it.' });

  const columns: ColumnDefinition<CoManagedSeatTechnicianRow>[] = [
    { title: t('coManaged.seat.technicians.name', { defaultValue: 'Name' }), dataIndex: 'name', kind: 'name', sortable: false,
      render: (_value, row) => row.contactId
        ? <Link id={`${idPrefix}-contact-${row.assignmentId}`} href={`/msp/contacts/${row.contactId}`} className="text-primary hover:underline">{row.name}</Link>
        : row.name },
    { title: t('coManaged.seat.technicians.email', { defaultValue: 'Email' }), dataIndex: 'email', kind: 'text', keep: 2, sortable: false },
    { title: t('coManaged.seat.technicians.status', { defaultValue: 'Status' }), dataIndex: 'state', kind: 'status', keep: 1, sortable: false,
      render: (_value, row) => row.state === 'active'
        ? t('coManaged.seat.technicians.active', { defaultValue: 'Active' })
        : row.expired ? t('coManaged.seat.technicians.expired', { defaultValue: 'Invitation expired' })
          : t('coManaged.seat.technicians.invited', { defaultValue: 'Invited' }) },
    ...(canManage ? [{ title: t('coManaged.overview.actions', { defaultValue: 'Actions' }), dataIndex: 'assignmentId', kind: 'actions', id: 'actions', sortable: false,
      // Two buttons side by side: without a floor the table squeezed them to "esen" and "ithdra".
      // Wide enough for them in every language.
      minWidth: '290px',
      render: (_value: unknown, row: CoManagedSeatTechnicianRow) => row.state === 'invited' ? (
        <div className="flex gap-toolbar whitespace-nowrap">
          <Button id={`${idPrefix}-resend-${row.assignmentId}`} size="sm" variant="outline" disabled={busy}
            onClick={() => void run(async () => {
              const result = await resendCoManagedSeatInvitationAction({ assignmentId: row.assignmentId });
              return 'rejected' in result ? result : { ok: delivery(result.delivered) };
            })}>{t('coManaged.seat.technicians.resend', { defaultValue: 'Resend' })}</Button>
          <Button id={`${idPrefix}-withdraw-${row.assignmentId}`} size="sm" variant="outline" disabled={busy}
            onClick={() => setWithdrawing(row)}>{t('coManaged.seat.technicians.withdraw', { defaultValue: 'Withdraw' })}</Button>
        </div>
      ) : (
        <div className="flex gap-toolbar whitespace-nowrap">
          <Button id={`${idPrefix}-revoke-${row.assignmentId}`} size="sm" variant="outline" disabled={busy}
            onClick={() => setRevoking(row)}>{t('coManaged.seat.technicians.revoke', { defaultValue: 'Revoke seat' })}</Button>
        </div>
      ) } satisfies ColumnDefinition<CoManagedSeatTechnicianRow>] : []),
  ];

  return (
    <div id={`${idPrefix}-seat-panel`} className="space-y-block">
      <Card>
        <CardHeader><CardTitle>{t('coManaged.seat.panel.title', { defaultValue: 'Seat arrangement' })}</CardTitle></CardHeader>
        <CardContent className="space-y-block">
          {message && <Alert variant={message.tone === 'error' ? 'destructive' : 'default'}><AlertDescription id={`${idPrefix}-seat-message`} role="status">{message.text}</AlertDescription></Alert>}
          <p id={`${idPrefix}-seat-usage`} className="text-sm">
            {t('coManaged.seat.panel.usage', { defaultValue: '{{used}} of {{count}} seats used', used: panel.usedSeats, count: panel.seats })}
          </p>
          {canManage && (
            <form className="flex flex-wrap items-end gap-toolbar" onSubmit={(event) => {
              event.preventDefault();
              if (seats === undefined) return;
              void run(async () => {
                const result = await changeCoManagedSeatAllocationAction({ arrangementId: panel.arrangementId, seats, expectedSeats: panel.seats });
                return 'rejected' in result ? result : { ok: t('coManaged.seat.saved', { defaultValue: 'Saved.' }) };
              });
            }}>
              <div className="space-y-label">
                <Label htmlFor={`${idPrefix}-seat-allocation`}>{t('coManaged.seat.panel.allocation', { defaultValue: 'Seats allocated' })}</Label>
                <NumericInput id={`${idPrefix}-seat-allocation`} maxDecimals={0} min={1} value={seats} disabled={busy}
                  onChange={setSeats} />
              </div>
              <Button id={`${idPrefix}-seat-resize`} type="submit" disabled={busy || seats === undefined || seats < 1 || seats === panel.seats}>
                {t('coManaged.seat.panel.changeSeats', { defaultValue: 'Change seats' })}
              </Button>
            </form>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>{t('coManaged.seat.technicians.title', { defaultValue: 'Technicians' })}</CardTitle></CardHeader>
        <CardContent className="space-y-field">
          {panel.technicians.length === 0
            ? <p className="text-sm text-muted-foreground">{t('coManaged.seat.technicians.none', { defaultValue: 'No technicians yet.' })}</p>
            : <DataTable id={`${idPrefix}-technicians`} data={panel.technicians} columns={columns} pagination={false} />}
          {canManage && (
            <form id={`${idPrefix}-invite`} className="grid gap-block sm:grid-cols-[1fr_auto] sm:items-end" onSubmit={(event) => {
              event.preventDefault();
              void run(async () => {
                const result = await inviteCoManagedSeatTechnicianAction({ arrangementId: panel.arrangementId, contactId });
                if ('rejected' in result) return result;
                setContactId('');
                return { ok: delivery(result.delivered) };
              });
            }}>
              <CoManagedSeatContactField clientId={panel.clientId} idPrefix={idPrefix} value={contactId} onChange={setContactId}
                disabled={busy} version={panel.technicians.length} />
              <Button id={`${idPrefix}-invite-submit`} type="submit" disabled={busy || contactId === '' || !canInvite}>
                {t('coManaged.seat.technicians.invite', { defaultValue: 'Invite technician' })}
              </Button>
              {arrangementFull && (
                <p id={`${idPrefix}-invite-capacity`} className="text-sm text-[rgb(var(--color-text-500))] sm:col-span-2">
                  {drawsFromPool
                    ? t('coManaged.seat.technicians.drawsFromPool', {
                      defaultValue: 'All {{count}} of this client\'s seats are in use. Inviting adds one of the {{available}} free seats in your pool to this client.',
                      count: panel.seats, available: poolAvailable })
                    : panel.fundingSource === 'seat_trial'
                      ? t('coManaged.seat.technicians.trialFull', { defaultValue: 'The seat trial covers one technician. Convert to a paid seat to invite more.' })
                      : t('coManaged.seat.technicians.poolFull', { defaultValue: 'Every seat is in use and your pool has none free. Buy more co-managed seats to invite another technician.' })}
                </p>
              )}
            </form>
          )}
        </CardContent>
      </Card>

      {canManage
        ? <Card><CardHeader><CardTitle>{t('coManaged.seat.access.title', { defaultValue: 'Access and handoff' })}</CardTitle></CardHeader>
          <CardContent><CoManagedSeatAccess panel={panel} idPrefix={idPrefix} onChanged={onChanged} /></CardContent></Card>
        : null}

      <ConfirmationDialog id={`${idPrefix}-withdraw-dialog`} isOpen={withdrawing !== null} onClose={() => setWithdrawing(null)}
        title={t('coManaged.seat.technicians.withdrawTitle', { defaultValue: 'Withdraw invitation' })}
        message={t('coManaged.seat.technicians.withdrawMessage', { defaultValue: 'Withdraw the invitation for {{email}}? The seat goes back to this arrangement.', email: withdrawing?.email ?? '' })}
        confirmLabel={t('coManaged.seat.technicians.withdraw', { defaultValue: 'Withdraw' })}
        onConfirm={async () => {
          const target = withdrawing;
          setWithdrawing(null);
          if (target) await run(async () => {
            const result = await revokeCoManagedSeatInvitationAction({ assignmentId: target.assignmentId });
            return 'rejected' in result ? result : { ok: t('coManaged.seat.technicians.withdrawn', { defaultValue: 'Invitation withdrawn.' }) };
          });
        }} />

      <ConfirmationDialog id={`${idPrefix}-revoke-dialog`} isOpen={revoking !== null} onClose={() => setRevoking(null)}
        title={t('coManaged.seat.technicians.revokeTitle', { defaultValue: 'Revoke seat' })}
        message={t('coManaged.seat.technicians.revokeMessage', { defaultValue: 'Revoke the seat held by {{email}}? They are signed out, their account is deactivated, and the seat goes back to this arrangement.', email: revoking?.email ?? '' })}
        confirmLabel={t('coManaged.seat.technicians.revoke', { defaultValue: 'Revoke seat' })}
        onConfirm={async () => {
          const target = revoking;
          setRevoking(null);
          if (target) await run(async () => {
            const result = await revokeCoManagedSeatTechnicianAction({ arrangementId: panel.arrangementId, assignmentId: target.assignmentId });
            return 'rejected' in result ? result : { ok: t('coManaged.seat.technicians.revoked', { defaultValue: 'Seat revoked.' }) };
          });
        }} />
    </div>
  );
}
