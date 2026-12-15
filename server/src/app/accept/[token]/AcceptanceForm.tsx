'use client';

import { useState } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { Card } from '@alga-psa/ui/components/Card';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import type { PublicAcceptanceView } from '@/lib/acceptance/publicAcceptance';

type Labels = Record<
  | 'title' | 'intro' | 'heldBy' | 'items' | 'tag' | 'agreement' | 'version' | 'signerName' | 'accept' | 'decline'
  | 'declineComment' | 'confirmDecline' | 'cancel' | 'nameRequired' | 'commentRequired' | 'error'
  | 'acceptedTitle' | 'acceptedBody' | 'declinedTitle' | 'declinedBody' | 'changed',
  string
>;

export default function AcceptanceForm({ token, view, labels }: { token: string; view: PublicAcceptanceView; labels: Labels }) {
  const [mode, setMode] = useState<'review' | 'declining'>('review');
  const [name, setName] = useState('');
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<'accepted' | 'declined' | null>(null);

  const submit = async (action: 'accept' | 'decline') => {
    if (action === 'accept' && !name.trim()) return setError(labels.nameRequired);
    if (action === 'decline' && !comment.trim()) return setError(labels.commentRequired);
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/accept/${encodeURIComponent(token)}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, signerName: name, comment, agreementHash: view.agreementHash }),
      });
      const payload = await response.json().catch(() => null);
      if (response.ok && (payload?.status === 'accepted' || payload?.status === 'declined')) {
        setDone(payload.status);
      } else if (payload?.status === 'changed') {
        setError(labels.changed);
      } else if (response.status === 404 || response.status === 409 || response.status === 410 || response.status === 429) {
        // The link is no longer usable: reload so the page shows the matching outcome state.
        window.location.reload();
      } else {
        setError(labels.error);
      }
    } catch {
      setError(labels.error);
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <div className="mx-auto flex min-h-screen max-w-xl items-center px-4 py-12">
        <Card className="w-full space-y-3 p-8 text-center" id="public-acceptance-done">
          <h1 className="text-xl font-semibold">{done === 'accepted' ? labels.acceptedTitle : labels.declinedTitle}</h1>
          <p className="text-sm text-muted-foreground">{done === 'accepted' ? labels.acceptedBody : labels.declinedBody}</p>
        </Card>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-2xl space-y-6 px-4 py-10">
      <header className="space-y-1">
        {view.tenantName ? <p className="text-sm text-muted-foreground">{view.tenantName}</p> : null}
        <h1 className="text-2xl font-semibold">{labels.title}</h1>
        <p className="text-sm text-muted-foreground">{labels.intro}</p>
      </header>

      <Card className="space-y-4 p-6" id="public-acceptance-card">
        <p className="text-sm">
          <span className="text-muted-foreground">{labels.heldBy}: </span>
          <span className="font-medium" id="public-acceptance-holder">{view.holderName}</span>
        </p>

        <section aria-labelledby="public-acceptance-items-heading">
          <h2 id="public-acceptance-items-heading" className="mb-2 text-sm font-semibold">{labels.items}</h2>
          <ul className="divide-y rounded border" id="public-acceptance-items">
            {view.items.map((item, index) => (
              <li key={index} className="flex justify-between px-3 py-2 text-sm">
                <span>{item.name}</span>
                {item.tag ? <span className="text-muted-foreground">{labels.tag}: {item.tag}</span> : null}
              </li>
            ))}
          </ul>
        </section>

        <section aria-labelledby="public-acceptance-agreement-heading">
          <h2 id="public-acceptance-agreement-heading" className="mb-2 text-sm font-semibold">
            {labels.agreement} <span className="font-normal text-muted-foreground">({labels.version} {view.agreementVersion})</span>
          </h2>
          <div className="max-h-72 overflow-y-auto whitespace-pre-wrap rounded border bg-muted/30 p-3 text-sm" id="public-acceptance-agreement">
            {view.agreementText}
          </div>
        </section>

        {mode === 'review' ? (
          <div className="space-y-3">
            <Input
              id="public-acceptance-signer-name"
              label={labels.signerName}
              value={name}
              maxLength={200}
              autoComplete="name"
              onChange={(event) => setName(event.target.value)}
            />
            {error ? <p role="alert" className="text-sm text-destructive" id="public-acceptance-error">{error}</p> : null}
            <div className="flex gap-2">
              <Button id="public-acceptance-accept" onClick={() => submit('accept')} disabled={busy}>{labels.accept}</Button>
              <Button id="public-acceptance-decline" variant="outline" onClick={() => { setError(null); setMode('declining'); }} disabled={busy}>
                {labels.decline}
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <TextArea
              id="public-acceptance-decline-comment"
              label={labels.declineComment}
              value={comment}
              maxLength={2000}
              onChange={(event) => setComment(event.target.value)}
            />
            {error ? <p role="alert" className="text-sm text-destructive" id="public-acceptance-error">{error}</p> : null}
            <div className="flex gap-2">
              <Button id="public-acceptance-confirm-decline" variant="destructive" onClick={() => submit('decline')} disabled={busy}>
                {labels.confirmDecline}
              </Button>
              <Button id="public-acceptance-cancel-decline" variant="outline" onClick={() => { setError(null); setMode('review'); }} disabled={busy}>
                {labels.cancel}
              </Button>
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}
