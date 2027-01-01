'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { generateUUID } from '@alga-psa/core';
import type { ConversationComposerModeProps } from '@alga-psa/tickets/components/ticket/conversation/composerTypes';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getAskAiComposerSources, submitAskAiComposerQuestion } from '../../lib/conversationAi/actions';
import type { AskAiSourceOption } from '../../lib/conversationAi/ask';

type Request = Parameters<typeof submitAskAiComposerQuestion>[2];
type Status = 'running' | 'unconfirmed' | 'refused' | 'conflict' | 'failed' | 'discarded' | 'succeeded';

export default function AskAiComposerMode(props: ConversationComposerModeProps) {
  return <DestinationMode key={JSON.stringify([props.ticketId, props.conversationId])} {...props} />;
}

function DestinationMode({
  id, ticketId, conversationId, audienceLabel, active, setActive, onMessagesChanged,
}: ConversationComposerModeProps) {
  const { t } = useTranslation(['features/tickets', 'common']);
  const { formatDate, formatNumber } = useFormatters();
  const [sources, setSources] = useState<AskAiSourceOption[] | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [question, setQuestion] = useState('');
  const [status, setStatus] = useState<Status | null>(null);
  const [pending, setPending] = useState(false);
  const [retry, setRetry] = useState(false);
  const request = useRef<Request | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(false);
  const refresh = useRef(onMessagesChanged);
  const input = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useLayoutEffect(() => { refresh.current = onMessagesChanged; }, [onMessagesChanged]);
  useLayoutEffect(() => { if (active) input.current?.focus(); }, [active]);

  useEffect(() => {
    let current = true;
    getAskAiComposerSources(ticketId, conversationId).then((options) => {
      if (!current || !options) return;
      setSources(options);
      setSelected(options.map((source) => source.conversationId));
    }).catch(() => { /* Availability could not be established. */ });
    return () => { current = false; };
  }, [ticketId, conversationId]);

  const text = question.trim();
  const tooLong = new TextEncoder().encode(text).length > 4096;
  const canSubmit = Boolean(text) && !tooLong && selected.length > 0 && !pending;
  async function submit() {
    if (!canSubmit || inFlight.current) return;
    const attempt = request.current ?? { operationId: generateUUID(), question: text, sourceConversationIds: selected };
    request.current = attempt;
    inFlight.current = true;
    setPending(true);
    setStatus(null);
    try {
      const result = await submitAskAiComposerQuestion(ticketId, conversationId, attempt);
      if (!mounted.current) return;
      if (result.status === 'unavailable') {
        setSources(null);
        setActive(false);
        return;
      }
      setStatus(result.status);
      setRetry(result.status === 'running');
      if (result.status !== 'running') request.current = null;
      if (result.status === 'succeeded') {
        setQuestion('');
        refresh.current();
      }
    } catch {
      if (mounted.current) {
        setRetry(true);
        setStatus('unconfirmed');
      }
    } finally {
      inFlight.current = false;
      if (mounted.current) setPending(false);
    }
  }

  if (!sources) return null;
  if (!active) {
    return (
      <Button id={`${id}-ask-ai-mode`} type="button" variant="outline" onClick={() => setActive(true)}>
        {t('navigator.askAi.mode')}
      </Button>
    );
  }
  const audienceLabels = {
    organization_private: t('navigator.privateAudience'),
    shared_it: t('navigator.sharedAudience'),
  };
  const baseLabels = sources.map(({ name, audience }) => `${name.replace(/\s+/g, ' ').trim()} · ${audienceLabels[audience]}`);
  const counts = countLabels(baseLabels);
  const labels = baseLabels.map((label, index) => {
    if (counts.get(label) === 1) return label;
    const date = formatDate(sources[index].createdAt, { dateStyle: 'medium', timeStyle: 'short' });
    return `${label} · ${t('navigator.askAi.sourceCreated', { date })}`;
  });
  const datedCounts = countLabels(labels);
  // Discovery orders equal names by conversation ID, so the fallback stays stable
  // across renders and reloads even when two creation times are identical.
  const occurrences = new Map<string, number>();
  const displayLabels = labels.map((label) => {
    if (datedCounts.get(label) === 1) return label;
    const occurrence = (occurrences.get(label) ?? 0) + 1;
    occurrences.set(label, occurrence);
    return `${label} · ${t('navigator.askAi.sourceOccurrence', { number: formatNumber(occurrence) })}`;
  });
  return (
    <form
      id={`${id}-ask-ai-form`}
      aria-label={t('navigator.askAi.mode')}
      className="min-w-0 space-y-title border-t border-border pt-tile-y"
      onSubmit={(event) => { event.preventDefault(); void submit(); }}
      onKeyDownCapture={(event) => {
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          event.stopPropagation();
          void submit();
        }
      }}
    >
      <p className="text-sm text-muted-foreground">{t('navigator.askAi.audience', { audience: audienceLabel })}</p>
      <fieldset className="space-y-line" disabled={pending || retry}>
        <legend className="mb-label text-sm font-medium">{t('navigator.askAi.sources')}</legend>
        {sources.length === 0 && <p className="text-sm text-muted-foreground">{t('navigator.askAi.noSources')}</p>}
        {sources.map(({ conversationId: sourceId }, index) => (
          <Checkbox
            key={sourceId}
            id={`${id}-ask-ai-source-${index}`}
            label={<span className="break-words text-sm">{displayLabels[index]}</span>}
            checked={selected.includes(sourceId)}
            onChange={(event) => {
              const checked = event.currentTarget.checked;
              setSelected((previous) => checked ? [...previous, sourceId] : previous.filter((value) => value !== sourceId));
            }}
          />
        ))}
      </fieldset>
      <TextArea id={`${id}-ask-ai-question`} label={t('navigator.askAi.question')} ref={input}
        value={question} onChange={(event) => setQuestion(event.target.value)} disabled={pending || retry} rows={3}
        maxLength={4096} required />
      {tooLong && (
        <Alert variant="destructive">
          <AlertDescription>{t('navigator.askAi.tooLong')}</AlertDescription>
        </Alert>
      )}
      <p role="status" className="text-sm text-muted-foreground">
        {pending ? t('navigator.askAi.pending') : status && t(`navigator.askAi.${status}`)}
      </p>
      <div className="flex flex-wrap gap-toolbar">
        <Button id={`${id}-ask-ai-submit`} type="submit" disabled={!canSubmit}>
          {t(retry ? 'navigator.askAi.check' : 'navigator.askAi.mode')}
        </Button>
        <Button id={`${id}-post-mode`} type="button" variant="ghost" onClick={() => setActive(false)}>
          {t('actions.back', { ns: 'common' })}
        </Button>
      </div>
    </form>
  );
}

function countLabels(labels: string[]) {
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return counts;
}
