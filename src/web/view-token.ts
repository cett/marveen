import { createHmac, timingSafeEqual } from 'node:crypto'
import { loadOrCreateDashboardToken } from './dashboard-auth.js'
import { readEnvFile } from '../env.js'
import { logger } from '../logger.js'

// View tokens are short-lived HMAC-SHA256 tickets that let a browser open an
// artifact without a Bearer header. The scope encodes the artifact ID and
// expiry so the HMAC simultaneously authenticates the ID and the TTL.
const TOKEN_TTL_SEC = 5 * 60 // 5 minutes

// Prefer a dedicated ARTIFACT_HMAC_SECRET so that rotating the dashboard Bearer
// token does not invalidate outstanding view tokens (and vice-versa).
// Rotation: set ARTIFACT_HMAC_SECRET to a new value (openssl rand -hex 32) and
// restart the dashboard -- any in-flight 5-minute view tokens are invalidated,
// which is acceptable given the short TTL.
// Source order: the process environment, then the .env file; the first one that is set decides. A value shorter than
// MIN_SECRET_LENGTH (an empty one too) is not a key: the dashboard token is used instead, with a warning.
const MIN_SECRET_LENGTH = 32
let sourceLogged = false

function getHmacSecret(): string {
  const fromEnv = process.env['ARTIFACT_HMAC_SECRET']
  const fromFile = fromEnv === undefined ? readEnvFile(['ARTIFACT_HMAC_SECRET'])['ARTIFACT_HMAC_SECRET'] : undefined
  const value = fromEnv ?? fromFile
  if (value === undefined) return loadOrCreateDashboardToken()
  const source = fromEnv !== undefined ? 'process environment' : '.env file'
  if (value.length < MIN_SECRET_LENGTH) {
    logger.warn({ source, minLength: MIN_SECRET_LENGTH }, 'ARTIFACT_HMAC_SECRET is empty or shorter than the minimum length: the dashboard token is used instead')
    return loadOrCreateDashboardToken()
  }
  if (!sourceLogged) {
    sourceLogged = true
    logger.info({ source }, 'artifact view-token key taken from ARTIFACT_HMAC_SECRET (the value is not logged)')
  }
  return value
}

function hmacForScope(scope: string): string {
  return createHmac('sha256', getHmacSecret()).update(scope).digest('hex')
}

export function signViewToken(artifactId: string, nowSec: number): { token: string; exp: number } {
  const exp = nowSec + TOKEN_TTL_SEC
  return { token: hmacForScope(`view:${artifactId}:${exp}`), exp }
}

export function verifyViewToken(artifactId: string, token: string, exp: number, nowSec: number): boolean {
  if (nowSec > exp) return false
  const expected = hmacForScope(`view:${artifactId}:${exp}`)
  // Constant-time comparison to prevent timing-based forgery.
  const a = Buffer.from(token)
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}
