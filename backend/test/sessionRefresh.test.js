// Sign-in sessions (backend/SESSION_PLAN.md): login claims, POST /auth/refresh and its hard limits,
// and change-password carrying the caller's own sign-in on.
import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, test } from 'node:test'
import { config, post, putUsers, startServer, stopServer, table, tokenFor } from './helpers.js'

const { default: jwt } = await import('jsonwebtoken')
const { hashLoginPassword } = await import('../src/lib/passwords.js')

const PASSWORD = 'Password123!'
const NEW_PASSWORD = 'Another456!x'
const now = () => Math.floor(Date.now() / 1000)
const claims = (token) => jwt.decode(token)
const sign = (payload) => jwt.sign(payload, config.auth.jwtSecret, { algorithm: 'HS256' })
const refresh = (token) => post('/auth/refresh', {}, { token })
const login = (email, extra = {}) => post('/auth/login', { email, password: PASSWORD, userType: extra.userType ?? 'student', ...extra })

let saved
let password
before(async () => {
  await startServer()
  saved = structuredClone(config.app.session)
  password = await hashLoginPassword(PASSWORD)
})
after(async () => {
  config.app.session = saved
  await stopServer()
})
beforeEach(async () => {
  config.app.session = { idleMinutes: { student: 30, teacher: 60, admin: 30 }, warnSeconds: 60, maxLifetimeHours: { remember: 168, default: 12 }, refresh: true }
  await putUsers([
    { email: 's@x.edu', user_id: 'S1', name: 'Sam', userRole: 'student', password },
    { email: 't@x.edu', user_id: 'T1', name: 'Tia', userRole: 'teacher', password },
  ])
})

const users = () => table(config.tables.users)

describe('login', () => {
  test('carries the session claims and tells the browser when the token and the sign-in end', async () => {
    const [status, body] = await login('s@x.edu')
    assert.equal(status, 200)
    const c = claims(body.token)
    assert.equal(c.rem, false)
    assert.equal(c.role, 'student')
    assert.equal(c.pwv, 0)
    assert.match(c.sid, /^[0-9a-f-]{36}$/)
    assert.equal(c.auth_time, c.iat)
    assert.equal(body.expiresAt, c.exp)
    assert.equal(body.sessionEndsAt, c.auth_time + 12 * 3600)
    // 24-hour token, capped at the 12-hour sign-in without "remember me"
    assert.equal(c.exp, c.auth_time + 12 * 3600)
  })

  test('"remember me" gets the 7-day cap; only rememberMe: true counts', async () => {
    const [, remembered] = await login('s@x.edu', { rememberMe: true })
    assert.equal(claims(remembered.token).rem, true)
    assert.equal(remembered.sessionEndsAt - claims(remembered.token).auth_time, 168 * 3600)
    assert.equal(claims(remembered.token).exp - claims(remembered.token).iat, config.auth.tokenExpirySeconds)
    const [, notReally] = await login('s@x.edu', { rememberMe: 'yes' })
    assert.equal(claims(notReally.token).rem, false)
  })

  test('with refresh off tokens are exactly as before: 24 hours, no cap', async () => {
    config.app.session.refresh = false
    const [, body] = await login('s@x.edu')
    const c = claims(body.token)
    assert.equal(c.exp - c.iat, config.auth.tokenExpirySeconds)
    assert.equal(body.sessionEndsAt, body.expiresAt)
  })
})

describe('POST /auth/refresh', () => {
  test('a valid token gets a new one for the same sign-in', async () => {
    const [, body] = await login('s@x.edu', { rememberMe: true })
    const before = claims(body.token)
    const [status, next] = await refresh(body.token)
    assert.equal(status, 200)
    const after = claims(next.token)
    for (const key of ['sid', 'auth_time', 'rem', 'role', 'pwv', 'user_id', 'email']) assert.deepEqual(after[key], before[key], key)
    assert.equal(next.expiresAt, after.exp)
    assert.equal(next.sessionEndsAt, before.auth_time + 168 * 3600)
    // the new token works on the API
    const [meStatus] = await post('/auth/me', {}, { token: next.token })
    assert.equal(meStatus, 200)
  })

  test('never goes past the sign-in\'s cap', async () => {
    const authTime = now() - 11 * 3600 - 1800 // 11.5 h into a 12-hour sign-in
    const token = sign({ user_id: 'S1', email: 's@x.edu', iat: now(), exp: now() + 600, auth_time: authTime, rem: false, sid: 'x', role: 'student', pwv: 0 })
    const [status, body] = await refresh(token)
    assert.equal(status, 200)
    assert.equal(claims(body.token).exp, authTime + 12 * 3600)
    assert.equal(body.sessionEndsAt, authTime + 12 * 3600)
  })

  test('refused once the sign-in has reached its limit', async () => {
    const token = sign({ user_id: 'S1', email: 's@x.edu', iat: now(), exp: now() + 600, auth_time: now() - 12 * 3600, rem: false, sid: 'x', pwv: 0 })
    const [status, body] = await refresh(token)
    assert.equal(status, 401)
    assert.match(body.message, /reached its time limit/)
  })

  test('refused for expired, invalid or missing tokens', async () => {
    assert.equal((await refresh(tokenFor({ email: 's@x.edu', user_id: 'S1' }, { expiresIn: -10 })))[0], 401)
    assert.equal((await refresh(tokenFor({ email: 's@x.edu', user_id: 'S1' }, { secret: 'not-the-secret' })))[0], 401)
    assert.equal((await refresh(undefined))[0], 401)
    assert.equal((await post('/auth/refresh', {}, { headers: { Authorization: 'Basic abc' } }))[0], 401)
  })

  test('older tokens: iat stands in for the sign-in time; neither → sign in again', async () => {
    const iat = now() - 60
    const [status, body] = await refresh(sign({ user_id: 'S1', email: 's@x.edu', iat, exp: now() + 600 }))
    assert.equal(status, 200)
    assert.equal(claims(body.token).auth_time, iat)
    assert.equal(claims(body.token).rem, false)
    const noTimes = jwt.sign({ user_id: 'S1', email: 's@x.edu', exp: now() + 600 }, config.auth.jwtSecret, { algorithm: 'HS256', noTimestamp: true })
    const [noIat] = await refresh(noTimes)
    assert.equal(noIat, 401)
  })

  test('refused for a deleted, replaced or suspended account', async () => {
    const [, body] = await login('s@x.edu')
    await users().update({ Key: { email: 's@x.edu' }, UpdateExpression: 'set #s = :s', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':s': 'suspended' } })
    const [suspended, reply] = await refresh(body.token)
    assert.equal(suspended, 401)
    assert.match(reply.message, /suspended/)
    await putUsers([{ email: 's@x.edu', user_id: 'S2', name: 'Someone else', userRole: 'student', password }])
    assert.equal((await refresh(body.token))[0], 401)
    await users().delete({ email: 's@x.edu' })
    assert.equal((await refresh(body.token))[0], 401)
  })

  test('refused after the role changed', async () => {
    const [, body] = await login('s@x.edu')
    await users().update({ Key: { email: 's@x.edu' }, UpdateExpression: 'set userRole = :r', ExpressionAttributeValues: { ':r': 'teacher' } })
    assert.equal((await refresh(body.token))[0], 401)
  })

  test('refused after the password changed elsewhere (also for older tokens without pwv)', async () => {
    const [, body] = await login('s@x.edu')
    const old = sign({ user_id: 'S1', email: 's@x.edu', iat: now() - 60, exp: now() + 600 })
    await users().update({ Key: { email: 's@x.edu' }, UpdateExpression: 'set password_changed_at = :t', ExpressionAttributeValues: { ':t': Date.now() } })
    assert.equal((await refresh(body.token))[0], 401)
    assert.equal((await refresh(old))[0], 401)
  })

  test('404 when session.refresh is off (the browser then stops trying)', async () => {
    const [, body] = await login('s@x.edu')
    config.app.session.refresh = false
    assert.equal((await refresh(body.token))[0], 404)
  })
})

describe('change password', () => {
  test('this sign-in carries on with a new token; other sign-ins can no longer refresh', async () => {
    const [, mine] = await login('s@x.edu', { rememberMe: true })
    const [, other] = await login('s@x.edu')
    const [status, body] = await post('/auth/change-password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, { token: mine.token })
    assert.equal(status, 200)
    assert.equal(body.message, 'Password updated.')
    const c = claims(body.token)
    assert.equal(c.rem, true)
    assert.ok(c.pwv > 0)
    assert.equal((await refresh(body.token))[0], 200)
    assert.equal((await refresh(other.token))[0], 401)
    // Until it expires, the other token still works on the API (logging out everywhere is for later).
    assert.equal((await post('/auth/me', {}, { token: other.token }))[0], 200)
    const stored = await users().get({ email: 's@x.edu' })
    assert.equal(stored.password_changed_at, c.pwv)
  })

  test('an admin temp password also ends refreshes of existing sign-ins', async () => {
    const { setTempPassword } = await import('../src/repositories/users.repository.js')
    const [, body] = await login('s@x.edu')
    await new Promise((r) => setTimeout(r, 5))
    await setTempPassword('s@x.edu', 'S1', password)
    assert.equal((await refresh(body.token))[0], 401)
  })
})
