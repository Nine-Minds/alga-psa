'use client';

import React, { useEffect, useState } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { isValidEmail } from '@alga-psa/validation';
import { listBlockedRecipients, setRecipientBlocked } from '../../../actions/email-actions/emailBlocklistActions';

export function EmailBlocklist({ id = 'email-blocklist', addresses }: { id?: string; addresses?: string[] }) {
  const { t } = useTranslation('msp/email-providers');
  const [blocked, setBlocked] = useState<string[] | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [input, setInput] = useState('');
  const address = input.trim().toLowerCase();
  const contactAddresses = addresses && [...new Set(addresses.map(a => a.trim().toLowerCase()).filter(Boolean))];

  useEffect(() => {
    let active = true;
    setBlocked(null);
    setError(false);
    listBlockedRecipients(addresses)
      .then(rows => { if (active) setBlocked(rows); })
      .catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [addresses]);

  async function change(email: string, block: boolean) {
    setBusy(true);
    setError(false);
    try {
      await setRecipientBlocked(email, block);
      setBlocked(rows => rows && (block ? [...rows, email].sort() : rows.filter(row => row !== email)));
      setInput('');
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  const warning = error && <p role="alert" className="text-sm text-destructive">{t('blocklist.error')}</p>;
  if (!blocked) return warning || null;

  const description = <>{t('blocklist.description')} {t('blocklist.automatic')}</>;
  const title = t('blocklist.title');
  const rows = contactAddresses ?? blocked;
  const list = (
    <>
      {warning}
      <ul className="max-h-64 divide-y overflow-y-auto">
        {rows.map((email, index) => {
          const isBlocked = blocked.includes(email);
          const label = isBlocked ? t('blocklist.unblock') : t('blocklist.block');
          return (
            <li key={email} className="flex items-center justify-between gap-3 py-2">
              <span className="break-all text-sm">{email}</span>
              <Button id={`${id}-toggle-${index}`} type="button" size="sm" variant="outline"
                aria-label={`${label} ${email}`} disabled={busy} onClick={() => change(email, !isBlocked)}>
                {label}
              </Button>
            </li>
          );
        })}
      </ul>
    </>
  );

  if (contactAddresses) {
    return (
      <>
        <Button id={`${id}-open`} type="button" variant="ghost" size="sm" onClick={() => setOpen(true)}>
          {t('blocklist.manage')}{blocked.length > 0 && ` (${blocked.length})`}
        </Button>
        <Dialog id={`${id}-dialog`} isOpen={open} title={title} onClose={() => setOpen(false)}>
          <DialogContent>
            <p className="text-sm text-muted-foreground">{description}</p>
            {list}
          </DialogContent>
        </Dialog>
      </>
    );
  }

  const valid = address.length <= 254 && isValidEmail(address);
  const duplicate = blocked.includes(address);
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <form className="flex items-center gap-2" onSubmit={event => {
          event.preventDefault();
          if (valid && !duplicate && !busy) void change(address, true);
        }}>
          <Input id={`${id}-address`} type="email" aria-label={t('blocklist.address')}
            placeholder="no-reply@example.com" maxLength={254} disabled={busy}
            value={input} onChange={event => setInput(event.target.value)} />
          <Button id={`${id}-add`} type="submit" disabled={!valid || duplicate || busy}>{t('blocklist.block')}</Button>
        </form>
        {duplicate && <p role="status" className="text-sm">{t('blocklist.duplicate')}</p>}
        {!rows.length && <p className="text-sm text-muted-foreground">{t('blocklist.empty')}</p>}
        {list}
      </CardContent>
    </Card>
  );
}
