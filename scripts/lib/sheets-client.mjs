// Sheets REST calls for the test-metrics retention jobs.
//
// A retention run reads a whole tab in chunks, well past the per-user read
// quota of about 60 requests a minute, so a 429 waits and tries again instead
// of failing the weekly run (browser retention lost a week to this in December
// 2026). A 429 means the request was refused, so even a write is safe to send
// again; a 5xx write may have landed and is never repeated.
const RETRYABLE_READ_STATUSES = new Set([429, 500, 502, 503, 504]);

export function createSheetsClient({ sheetId, token, request = fetch, retries = 6,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const call = async (pathAndQuery, method = 'GET', body) => {
    for (let attempt = 0; ; attempt++) {
      const response = await request(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}${pathAndQuery}`, {
        method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined });
      const json = await response.json().catch(() => ({}));
      if (response.ok) return json;
      const retryable = method === 'GET' ? RETRYABLE_READ_STATUSES.has(response.status) : response.status === 429;
      if (!retryable || attempt >= retries) {
        throw Object.assign(new Error(`Sheets ${method} failed with ${response.status}`), { status: response.status });
      }
      const retryAfter = Number(response.headers?.get?.('retry-after'));
      await sleep(retryAfter > 0 ? retryAfter * 1000 : Math.min(60_000, 5_000 * 2 ** attempt));
    }
  };
  return {
    call,
    readRange: range => call(`/values/${encodeURIComponent(range)}?majorDimension=ROWS&valueRenderOption=UNFORMATTED_VALUE`),
    tabs: async () => ((await call('?fields=spreadsheetId,sheets.properties')).sheets ?? []).map(sheet => sheet.properties),
  };
}

// Column letters for a 1-based column number: 1 -> A, 27 -> AA.
export function columnLetter(number) {
  let letters = '';
  for (let rest = number; rest > 0; rest = Math.floor((rest - 1) / 26)) {
    letters = String.fromCharCode(65 + ((rest - 1) % 26)) + letters;
  }
  return letters;
}
