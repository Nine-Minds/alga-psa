import { cache } from 'react';
import { registerAuthRenderScope } from '@alga-psa/auth/lib/authRenderScope';

/**
 * One auth memoization slot per server render. React's `cache` returns the same
 * holder for every call within one render request and a fresh one for the next
 * request, so RootLayout, MspLayout, the page, metadata, and streamed shell/tile
 * server actions share a single session + revocation + user-with-roles lookup.
 * Registered from the server-component layer via root layout side-effect import.
 */
registerAuthRenderScope(cache(() => ({})));
