/**
 * The release flag that gates the clickwrap acceptance surface (29.8.73).
 *
 * Kept in a client-safe module so client components, server pages, and server
 * actions can all reference the same key without importing from a `use server`
 * file (which may only export async actions).
 */
export const CLICKWRAP_RELEASE_FLAG = 'release-v1.5-feature';
