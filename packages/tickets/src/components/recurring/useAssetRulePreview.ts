'use client';

import { useEffect, useState } from 'react';
import { previewRecurringAssetRule } from '../../actions/recurringTicketActions';
import { recurringAssetRuleSchema, type RecurringAssetRule } from '../../lib/recurring/definitionInput';
import type { RecurringAssetRulePreview } from '../../lib/recurring/types';
import { unwrapRecurring } from './recurringUi';

/**
 * What a draft asset rule matches right now — for one client, or (with a null client) across every
 * client of the tenant. Debounced, because the editor asks again on every keystroke in the builder,
 * and refused outright when the draft does not validate, so a half-typed number is not sent.
 */
export function useAssetRulePreview(
  clientId: string | null,
  rule: RecurringAssetRule | null
): { preview: RecurringAssetRulePreview | null; error: string | null; loading: boolean } {
  const [preview, setPreview] = useState<RecurringAssetRulePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // The rule is a new object on every render of the form it lives in; its content is what matters.
  const ruleKey = rule === null ? null : JSON.stringify(rule);

  useEffect(() => {
    if (ruleKey === null) {
      setPreview(null);
      setError(null);
      setLoading(false);
      return;
    }
    const parsed = recurringAssetRuleSchema.safeParse(JSON.parse(ruleKey));
    if (!parsed.success) {
      setPreview(null);
      setError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const result = unwrapRecurring(await previewRecurringAssetRule(clientId, parsed.data));
          if (cancelled) return;
          setPreview(result);
          setError(null);
        } catch (caught) {
          if (cancelled) return;
          setPreview(null);
          setError(caught instanceof Error ? caught.message : String(caught));
        } finally {
          if (!cancelled) setLoading(false);
        }
      })();
    }, 400);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [clientId, ruleKey]);

  return { preview, error, loading };
}
