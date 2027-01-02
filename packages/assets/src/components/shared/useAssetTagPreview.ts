import { useEffect, useState } from 'react';
import { previewAssetNumber } from '../../actions/assetNumberingActions';
import { isAssetActionError } from '../../actions/assetActionErrors';

export type AssetTagPreview =
  | { status: 'no-client' | 'loading' | 'denied' | 'failed' }
  | { status: 'ready'; tag: string };

type Translate = (key: string, options: { defaultValue: string }) => string;

/** The next automatic tag for a client. `revision` asks again after a number is taken. */
export function useAssetTagPreview(clientId: string | null | undefined, enabled: boolean, revision = 0): AssetTagPreview {
  const request = enabled && clientId ? `${clientId}:${revision}` : null;
  const [answer, setAnswer] = useState<{ request: string; preview: AssetTagPreview } | null>(null);

  useEffect(() => {
    if (!request || !clientId) { setAnswer(null); return; }
    let active = true;
    const settle = (preview: AssetTagPreview) => { if (active) setAnswer({ request, preview }); };
    void (async () => {
      try {
        const result = await previewAssetNumber(clientId);
        // The only error the action returns is a refusal; anything else is thrown.
        settle(isAssetActionError(result) ? { status: 'denied' } : { status: 'ready', tag: result.tag });
      } catch {
        settle({ status: 'failed' });
      }
    })();
    return () => { active = false; };
  }, [request, clientId]);

  if (!request) return { status: 'no-client' };
  // An answer for another client is never shown while the new one loads.
  return answer?.request === request ? answer.preview : { status: 'loading' };
}

/** Why there is no tag to show, once a client is chosen. */
export function assetTagPreviewMessage(status: 'loading' | 'denied' | 'failed', t: Translate): string {
  if (status === 'loading') return t('assetTagPreview.loading', { defaultValue: 'Loading the next tag…' });
  if (status === 'denied') {
    return t('assetTagPreview.notAllowed', { defaultValue: 'You do not have permission to create assets for this client.' });
  }
  return t('assetTagPreview.failed', { defaultValue: 'The next tag could not be loaded.' });
}
