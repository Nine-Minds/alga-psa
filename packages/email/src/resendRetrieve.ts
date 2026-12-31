import axios from 'axios';

export type ResendRetrieveResult =
  | { kind: 'found'; messageId: string | null }
  | { kind: 'not_found' }
  | { kind: 'rate_limited'; retryAfterMs?: number }
  | { kind: 'error'; message: string };

export type ResendRetrieve = (emailId: string) => Promise<ResendRetrieveResult>;

export function createResendRetrieve(apiKey: string, baseUrl = 'https://api.resend.com'): ResendRetrieve {
  const client = axios.create({
    baseURL: baseUrl,
    headers: { Authorization: `Bearer ${apiKey}` },
    timeout: 30000,
    validateStatus: () => true,
  });
  return async (emailId) => {
    try {
      const res = await client.get<{ message_id?: string | null }>(`/emails/${encodeURIComponent(emailId)}`);
      if (res.status === 404) return { kind: 'not_found' };
      if (res.status === 429) {
        const header = Number(res.headers?.['retry-after']);
        return { kind: 'rate_limited', retryAfterMs: Number.isFinite(header) && header > 0 ? header * 1000 : undefined };
      }
      if (res.status >= 200 && res.status < 300) {
        const id = res.data?.message_id;
        return { kind: 'found', messageId: typeof id === 'string' && id.trim() ? id : null };
      }
      return { kind: 'error', message: `HTTP ${res.status}` };
    } catch (error) {
      return { kind: 'error', message: error instanceof Error ? error.message : String(error) };
    }
  };
}
