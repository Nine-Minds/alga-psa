const DEV_HOCUSPOCUS_JWT_SECRET = 'dev-hocuspocus-jwt-secret'

let hasWarnedAboutDevSecret = false

export function getHocuspocusJwtSecret() {
  const configuredSecret = process.env.HOCUSPOCUS_JWT_SECRET?.trim()

  if (process.env.NODE_ENV === 'production' && (!configuredSecret || configuredSecret === DEV_HOCUSPOCUS_JWT_SECRET)) {
    throw new Error('A private HOCUSPOCUS_JWT_SECRET is required')
  }

  if (configuredSecret) {
    return configuredSecret
  }

  if (!hasWarnedAboutDevSecret) {
    console.warn('[Hocuspocus JWT] HOCUSPOCUS_JWT_SECRET is not configured; using a fixed development secret.')
    hasWarnedAboutDevSecret = true
  }

  return DEV_HOCUSPOCUS_JWT_SECRET
}
