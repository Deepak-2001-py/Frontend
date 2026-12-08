// /auth/* — port of lambda_python_files/authetication.py. Same request and
// response bodies, status codes and messages.
import { randomUUID } from 'node:crypto'
import { storage } from '../aws/s3.js'
import config from '../config/index.js'
import { HttpError, badRequest, reply, unauthorized } from '../lib/errors.js'
import { hashLoginPassword, passwordProblem, verifyLoginPassword } from '../lib/passwords.js'
import { canSignUp, roleLabel, selfSignupRoles } from '../lib/permissions.js'
import { isoNaive } from '../lib/py.js'
import { decodeLoginToken, issueLoginToken, issueSession, maxLifetimeSeconds } from '../lib/tokens.js'
import { pendingResetRequestsFor, resetRequests } from '../repositories/admin.repository.js'
import { getUserByEmail, putUser, setLastLogin, setPassword, setPhotoKey } from '../repositories/users.repository.js'

const PHOTO_URL_TTL = 3600
const PHOTO_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }
const PHOTO_MAX_BYTES = 5 * 1024 * 1024

/** body['field'] with Python's KeyError → 400 "Missing required field: 'field'". */
function field(obj, name) {
  if (!obj || typeof obj !== 'object' || !(name in obj)) throw badRequest(`Missing required field: '${name}'`)
  return obj[name]
}

async function photoViewUrl(user) {
  const key = user.photo_key
  const bucket = config.storage.profilePhotoBucket
  if (!key || !bucket) return null
  return storage().presignGet(bucket, key, PHOTO_URL_TTL)
}

/** The Users item for a valid bearer token, or null. */
async function authenticatedUser(token) {
  if (!token) return null
  const { payload } = await decodeLoginToken(token)
  if (!payload) return null
  const item = await getUserByEmail(payload.email)
  if (!item || item.user_id !== payload.user_id || item.status === 'suspended') return null
  return item
}

/**
 * The Users item for a typed email. Tries it as typed (trimmed) first, so
 * accounts stored with capitals keep working, then lowercased, so
 * "Teacher@School.edu" or a trailing space from autofill still finds the account.
 */
/** "teacher@school.edu" → "t***@school.edu": enough to tell accounts apart in a log, not to read them. */
export function maskEmail(email) {
  const text = String(email ?? '').trim()
  const at = text.lastIndexOf('@')
  if (at < 1) return text ? `${text[0]}***` : ''
  return `${text[0]}***${text.slice(at)}`
}

async function findUserByTypedEmail(email) {
  const typed = String(email ?? '').trim()
  if (!typed) return null
  const exact = await getUserByEmail(typed)
  if (exact) return exact
  const lower = typed.toLowerCase()
  return lower === typed ? null : getUserByEmail(lower)
}

export async function signup(body) {
  // New accounts are stored trimmed and lowercased; login matches either form.
  const email = String(field(body, 'email') ?? '').trim().toLowerCase()
  if (!email) throw badRequest('Email is required.')
  const password = field(body, 'password')
  const name = body.name ?? ''
  const userRole = body.role || 'student'
  // Which roles can sign themselves up is set in config/app.yaml (roles.<role>.signup).
  if (!canSignUp(userRole, 'self')) {
    if (canSignUp(userRole, 'invite')) {
      throw new HttpError(403, `${roleLabel(userRole)} accounts are invite-only. Ask your school administrator for an invite.`)
    }
    throw badRequest(`Role must be one of: ${selfSignupRoles().join(', ')}.`)
  }
  const problem = passwordProblem(String(password))
  if (problem) throw badRequest(problem)
  if (await getUserByEmail(email)) return reply(409, { message: 'User already exists' })

  const userId = randomUUID()
  const timestamp = isoNaive()
  await putUser({
    user_id: userId,
    email,
    name,
    password: await hashLoginPassword(String(password)),
    userRole,
    created_at: timestamp,
    updated_at: timestamp,
  })
  return reply(201, {
    message: 'User created successfully',
    user_id: userId,
    userRole,
    name,
    email,
    token: await issueLoginToken(userId, email, { role: userRole }),
  })
}

export async function login(body) {
  const password = field(body, 'password')
  const userRole = field(body, 'userType')
  const typedEmail = field(body, 'email')
  const user = await findUserByTypedEmail(typedEmail)
  // The reply is "Invalid credentials" (no account probing). The API log says which check failed, in
  // every mode, so live failures can be diagnosed: the email masked outside development, never the password.
  const reject = (reason) => {
    const email = config.mode === 'development' ? String(typedEmail) : maskEmail(typedEmail)
    console.log(JSON.stringify({ level: 'warn', msg: `login rejected: ${reason}`, email, role: userRole }))
    return unauthorized('Invalid credentials')
  }
  if (!user) {
    throw reject(
      config.mode === 'development'
        ? 'no account with this email (the local in-memory DB is reset whenever the API restarts)'
        : 'no account with this email',
    )
  }
  // The password first: only someone who knows it learns which role the account has.
  if (!(await verifyLoginPassword(field(user, 'password'), password))) throw reject('wrong password')
  const accountRole = field(user, 'userRole')
  if (userRole !== accountRole) {
    reject(`role mismatch: account is "${accountRole}", login page sent "${userRole}"`)
    const label = roleLabel(accountRole).toLowerCase()
    const message = `This is ${/^[aeiou]/.test(label) ? 'an' : 'a'} ${label} account.`
    throw new HttpError(401, message, { body: { message, accountRole } })
  }
  // Checked after the password so the message can't be used to probe which accounts exist.
  if (user.status === 'suspended') throw new HttpError(403, 'This account is suspended. Contact your administrator.')

  // "Remember me" (rememberMe: true) picks the longer session.maxLifetimeHours.remember cap.
  const { token, expiresAt, sessionEndsAt } = await issueSession({
    userId: user.user_id,
    email: user.email,
    role: accountRole,
    remember: body?.rememberMe === true,
    pwv: user.password_changed_at,
  })
  await setLastLogin(user.email, isoNaive())
  return {
    message: 'Login successful',
    user_id: user.user_id,
    userRole: user.userRole,
    name: field(user, 'name'),
    email: user.email,
    must_change_password: Boolean(user.must_change_password),
    photoUrl: await photoViewUrl(user),
    token,
    expiresAt,
    sessionEndsAt,
  }
}

/**
 * POST /auth/refresh (backend/SESSION_PLAN.md): a fresh token for the same sign-in. The browser calls
 * it only while the user is active; the server enforces the hard limits. Refused (401 → sign in again)
 * when the token is expired or invalid, the account is gone or suspended, its role or password changed
 * since this sign-in, or the sign-in has reached session.maxLifetimeHours. 404 when session.refresh is off.
 */
export async function refresh(authorization) {
  if (!config.app.session.refresh) throw new HttpError(404, 'Not Found')
  const token = authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length).trim() : ''
  const { payload } = await decodeLoginToken(token)
  const again = (reason, message = 'Please sign in again.') => {
    console.log(JSON.stringify({ level: 'info', msg: `refresh refused: ${reason}` }))
    return unauthorized(message)
  }
  if (!payload) throw again('expired or invalid token')
  const authTime = Number(payload.auth_time ?? payload.iat)
  if (!Number.isFinite(authTime) || authTime <= 0) throw again('token has no sign-in time')
  const user = payload.email ? await getUserByEmail(payload.email) : null
  if (!user || user.user_id !== payload.user_id) throw again('account no longer exists')
  if (user.status === 'suspended') throw again('account suspended', 'This account is suspended. Contact your administrator.')
  if (payload.role && payload.role !== user.userRole) throw again('role changed')
  const changedAt = Number(user.password_changed_at ?? 0)
  // pwv pins the password this sign-in started with. Older tokens have none: refused if the password
  // changed after the second they were signed in.
  const passwordChanged = payload.pwv !== undefined ? Number(payload.pwv) !== changedAt : changedAt > (authTime + 1) * 1000
  if (passwordChanged) throw again('password changed')
  const remember = payload.rem === true
  if (Date.now() / 1000 >= authTime + maxLifetimeSeconds(remember)) {
    throw again('session reached its time limit', 'Your sign-in has reached its time limit. Please sign in again.')
  }
  const { token: next, expiresAt, sessionEndsAt } = await issueSession({
    userId: user.user_id,
    email: user.email,
    role: user.userRole,
    remember,
    authTime,
    sid: payload.sid,
    pwv: changedAt,
  })
  return { token: next, expiresAt, sessionEndsAt }
}

export async function logout(authorization) {
  if (!authorization || !authorization.startsWith('Bearer ')) throw unauthorized('Invalid authorization header')
  const token = authorization.split(' ')[1]
  const { payload } = await decodeLoginToken(token ?? '')
  if (!payload) throw unauthorized('Invalid or expired token')
  return { message: 'Logout successful' }
}

/**
 * Teachers/students can't reset their own password — this files a request for
 * an admin. Always answers the same way so it can't reveal which emails exist.
 */
export async function forgotPassword(body) {
  const generic = { message: 'If that account exists, your password reset request has been sent to the administrator.' }
  const email = String(body.email ?? '').trim()
  if (!email) throw badRequest('Email is required.')
  try {
    const user = await getUserByEmail(email)
    // Admins reset their own password from their profile page.
    if (!user || !['student', 'teacher'].includes(user.userRole)) return generic
    if ((await pendingResetRequestsFor(user.user_id)).length) return generic
    await resetRequests.put({
      request_id: randomUUID(),
      user_id: user.user_id,
      user_name: user.name ?? '',
      user_email: user.email,
      role: user.userRole,
      requested_at: Math.floor(Date.now() / 1000),
      status: 'pending',
      source: 'login',
    })
    return generic
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'forgot password failed', error: err?.message }))
    throw new HttpError(500, 'Could not submit your request. Please try again.')
  }
}

/** Authenticated change; also clears the must-change flag set by an admin-issued temp password. */
export async function changePassword(token, body) {
  const user = await authenticatedUser(token)
  if (!user) throw unauthorized('Invalid or expired token')
  const current = body.currentPassword || ''
  const next = body.newPassword || ''
  if (!(await verifyLoginPassword(user.password, current))) throw badRequest('Current password is incorrect.')
  const problem = passwordProblem(next)
  if (problem) throw badRequest(problem)
  if (next === current) throw badRequest('Choose a password different from your current one.')
  const changedAt = Date.now()
  await setPassword(user.email, await hashLoginPassword(next), isoNaive(), changedAt)
  // Other sign-ins of this account can no longer be refreshed; this one carries on with a new token.
  const { payload } = await decodeLoginToken(token)
  const session = await issueSession({
    userId: user.user_id,
    email: user.email,
    role: user.userRole,
    remember: payload?.rem === true,
    pwv: changedAt,
  })
  return { message: 'Password updated.', ...session }
}

/** Fresh copy of the account fields the profile page shows. */
export async function me(token) {
  const user = await authenticatedUser(token)
  if (!user) throw unauthorized('Invalid or expired token')
  return {
    user_id: user.user_id,
    name: user.name ?? '',
    email: user.email,
    userRole: user.userRole ?? '',
    status: user.status ?? 'active',
    must_change_password: Boolean(user.must_change_password),
    photoUrl: await photoViewUrl(user),
  }
}

/** Two steps: action=upload-url returns a presigned PUT, then action=confirm records it. */
export async function profilePhoto(token, body) {
  const user = await authenticatedUser(token)
  if (!user) throw unauthorized('Invalid or expired token')
  const bucket = config.storage.profilePhotoBucket
  if (!bucket) throw new HttpError(503, 'Profile photos are not configured.')

  const isPhotoType = Object.hasOwn(PHOTO_TYPES, String(body.contentType))
  const key = `profile-photos/${user.user_id}.${isPhotoType ? PHOTO_TYPES[body.contentType] : ''}`
  const store = storage()

  if (body.action === 'upload-url') {
    if (!isPhotoType) throw badRequest('Use a JPG, PNG or WebP image.')
    const size = body.size
    if (typeof size !== 'number' || !(size > 0) || size > PHOTO_MAX_BYTES) throw badRequest('Photo must be under 5 MB.')
    // The size is part of the signature: S3 refuses an upload of any other length.
    return { uploadUrl: await store.presignPut(bucket, key, body.contentType, 300, Math.floor(size)), key }
  }

  if (body.action === 'confirm') {
    // Only accept the key we issued for this user, and only once the object exists.
    if (!isPhotoType || body.key !== key) throw badRequest('Invalid photo key.')
    const head = await store.head(bucket, key)
    if (head.contentLength > PHOTO_MAX_BYTES) {
      await store.delete(bucket, key)
      throw badRequest('Photo must be under 5 MB.')
    }
    await setPhotoKey(user.email, key)
    return { photoUrl: await photoViewUrl({ photo_key: key }) }
  }

  throw badRequest('Unknown action.')
}
