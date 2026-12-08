// Two token formats, both inherited from the Python Lambdas:
//  - HS256 JWTs issued by /auth/login (payload: user_id, email, iat, exp, plus the sign-in
//    session claims below; tokens without them, from before, still work)
//  - the admin console's own HMAC session tokens, issued by completeFirstLogin:
//    base64url(json(claims)) + "." + hex(hmac_sha256(that base64 string))
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import jwt from 'jsonwebtoken'
import { getJwtSecret, getSessionTokenSecret } from '../aws/secrets.js'
import config from '../config/index.js'
import { unauthorized } from './errors.js'

const nowSeconds = () => Math.floor(Date.now() / 1000)

export async function issueLoginToken(userId, email, session = {}) {
  return (await issueSession({ userId, email, ...session })).token
}

/** Seconds one sign-in may last (app.yaml session.maxLifetimeHours), by "remember me". */
export const maxLifetimeSeconds = (remember) =>
  config.app.session.maxLifetimeHours[remember ? 'remember' : 'default'] * 3600

/**
 * A login token for one sign-in session (backend/SESSION_PLAN.md):
 *   sid        random id of this sign-in, kept through refreshes (room for "sign out everywhere")
 *   auth_time  when the user typed their password; refreshes keep it, so the session has a hard end
 *   rem        "remember me" was ticked (picks maxLifetimeHours.remember / .default)
 *   role       the role signed in with; a refresh after a role change is refused
 *   pwv        the account's password_changed_at when this sign-in started (0 = never changed);
 *              a refresh after the password changes is refused
 * exp is TOKEN_EXPIRY_SECONDS from now, but with session.refresh on never past auth_time + the cap.
 * → { token, expiresAt, sessionEndsAt } (epoch seconds; sessionEndsAt = when refreshes stop).
 */
export async function issueSession({ userId, email, role, remember = false, authTime, sid, pwv = 0 }) {
  const iat = nowSeconds()
  const start = authTime ?? iat
  const sliding = config.app.session.refresh
  const cap = start + maxLifetimeSeconds(remember)
  const exp = sliding ? Math.min(iat + config.auth.tokenExpirySeconds, cap) : iat + config.auth.tokenExpirySeconds
  const payload = { user_id: userId, email, exp, iat, sid: sid ?? randomUUID(), auth_time: start, rem: Boolean(remember), pwv: Number(pwv) || 0 }
  if (role) payload.role = role
  const token = jwt.sign(payload, await getJwtSecret(), { algorithm: 'HS256' })
  return { token, expiresAt: exp, sessionEndsAt: sliding ? cap : exp }
}

/** Payload of a valid login JWT, or a reason it's invalid: 'expired' | 'invalid'. */
export async function decodeLoginToken(token) {
  try {
    return { payload: jwt.verify(token, await getJwtSecret(), { algorithms: ['HS256'] }) }
  } catch (err) {
    return { error: err?.name === 'TokenExpiredError' ? 'expired' : 'invalid' }
  }
}

const b64url = (buf) => Buffer.from(buf).toString('base64url')
const fromB64url = (s) => {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('bad base64')
  return Buffer.from(s, 'base64url')
}
const safeEqual = (a, b) => {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/**
 * lambda_admin.py's _verify_login_jwt: verifies the login JWT by hand with the
 * admin console's error messages (and, like it, treats a missing exp as expired).
 */
export async function verifyLoginJwtForAdmin(token) {
  const secret = await getJwtSecret()
  if (!secret) throw unauthorized('Server misconfigured: JWT_SECRET is not set.')
  let header, payload
  const [headerB64, payloadB64, signatureB64] = token.split('.')
  try {
    header = JSON.parse(fromB64url(headerB64).toString('utf8'))
    payload = JSON.parse(fromB64url(payloadB64).toString('utf8'))
  } catch {
    throw unauthorized('Malformed session token.')
  }
  if (header?.alg !== 'HS256') throw unauthorized('Invalid session token.')
  const expected = b64url(createHmac('sha256', secret).update(`${headerB64}.${payloadB64}`).digest())
  if (!safeEqual(expected, signatureB64)) throw unauthorized('Invalid session token.')
  if (!((payload?.exp ?? 0) >= Date.now() / 1000)) throw unauthorized('Session expired.')
  return payload
}

export async function makeSessionToken(claims, ttlSeconds) {
  const payloadB64 = b64url(JSON.stringify({ ...claims, exp: nowSeconds() + ttlSeconds }))
  const signature = createHmac('sha256', await sessionSecret()).update(payloadB64).digest('hex')
  return `${payloadB64}.${signature}`
}

export async function verifySessionToken(token) {
  const dot = token.indexOf('.')
  if (dot < 0) throw unauthorized('Malformed session token.')
  const payloadB64 = token.slice(0, dot)
  const signature = token.slice(dot + 1)
  const expected = createHmac('sha256', await sessionSecret()).update(payloadB64).digest('hex')
  if (!safeEqual(expected, signature)) throw unauthorized('Invalid session token.')
  let claims
  try {
    claims = JSON.parse(fromB64url(payloadB64).toString('utf8'))
  } catch {
    throw unauthorized('Malformed session token.')
  }
  if (!((claims?.exp ?? 0) >= Date.now() / 1000)) throw unauthorized('Session expired.')
  return claims
}

async function sessionSecret() {
  const secret = await getSessionTokenSecret()
  if (secret) return secret
  // lambda_admin.py fell back to an insecure default; only allow that outside production.
  if (config.isProduction) throw unauthorized('Server misconfigured: SESSION_TOKEN_SECRET is not set.')
  return 'dev-only-insecure-secret-CHANGE-ME'
}
