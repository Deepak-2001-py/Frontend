import { FEATURES } from '../config'
import { apiCache } from './apiCache'

export type UserRole = 'student' | 'teacher' | 'admin'

export interface Session {
  token: string
  userId: string
  userType: UserRole
  userName: string
  loginTime: string
  userData: Record<string, unknown>
}

// Same keys the static site used, so a user logged in on the old pages
// stays logged in on the React app and vice versa during the migration.
const KEYS = ['authToken', 'userId', 'userType', 'userName', 'userData', 'loginTime', 'sessionEndsAt', 'lastActivity', 'tokenSavedAt'] as const

function read(key: string): string | null {
  return sessionStorage.getItem(key) ?? localStorage.getItem(key)
}

export function loadSession(): Session | null {
  const token = read('authToken')
  if (!token) return null
  let userData: Record<string, unknown> = {}
  try {
    userData = JSON.parse(read('userData') ?? '{}')
  } catch {
    /* keep empty */
  }
  return {
    token,
    userId: read('userId') ?? '',
    userType: (read('userType') as UserRole) || 'student',
    userName: read('userName') ?? 'User',
    loginTime: read('loginTime') ?? '',
    userData,
  }
}

/**
 * Persists a fresh login. `remember` uses localStorage, otherwise this tab only. `sessionEndsAt`
 * (epoch seconds, from the login reply) is when this sign-in can no longer be renewed.
 */
export function saveSession(s: Omit<Session, 'loginTime'>, remember: boolean, sessionEndsAt?: number): Session {
  clearSession()
  const storage = remember ? localStorage : sessionStorage
  const session: Session = { ...s, loginTime: new Date().toISOString() }
  if (sessionEndsAt) storage.setItem('sessionEndsAt', String(sessionEndsAt))
  storage.setItem('lastActivity', String(Date.now()))
  storage.setItem('tokenSavedAt', String(Date.now()))
  storage.setItem('authToken', session.token)
  storage.setItem('userId', session.userId)
  storage.setItem('userType', session.userType)
  storage.setItem('userName', session.userName)
  storage.setItem('loginTime', session.loginTime)
  storage.setItem('userData', JSON.stringify(session.userData))
  return session
}

/** Merges fields into the stored login data, in whichever storage holds the session. */
export function patchUserData(patch: Record<string, unknown>): Session | null {
  const current = loadSession()
  if (!current) return null
  const storage = sessionStorage.getItem('authToken') !== null ? sessionStorage : localStorage
  const userData = { ...current.userData, ...patch }
  storage.setItem('userData', JSON.stringify(userData))
  return { ...current, userData }
}

export function clearSession(): void {
  KEYS.forEach((k) => {
    localStorage.removeItem(k)
    sessionStorage.removeItem(k)
  })
  // Never reuse responses cached for a previous user on a shared machine.
  apiCache.clearAll()
}

export function getToken(): string | null {
  return read('authToken')
}

/** The storage that holds the current sign-in: localStorage ("remember me", shared by tabs) or this tab's. */
export function sessionArea(): Storage | null {
  if (sessionStorage.getItem('authToken') !== null) return sessionStorage
  if (localStorage.getItem('authToken') !== null) return localStorage
  return null
}

/** A value stored next to the sign-in (lastActivity, sessionEndsAt...), in the same storage. */
export function readSessionValue(key: (typeof KEYS)[number]): string | null {
  return sessionArea()?.getItem(key) ?? null
}

export function writeSessionValue(key: (typeof KEYS)[number], value: string): void {
  sessionArea()?.setItem(key, value)
}

/** Swaps in a renewed token (POST /auth/refresh or a password change), in the same storage. */
export function replaceToken(token: string, sessionEndsAt?: number): void {
  const area = sessionArea()
  if (!area) return
  area.setItem('authToken', token)
  area.setItem('tokenSavedAt', String(Date.now()))
  if (sessionEndsAt) area.setItem('sessionEndsAt', String(sessionEndsAt))
}

export interface TokenClaims {
  exp?: number
  iat?: number
  auth_time?: number
  rem?: boolean
}

/**
 * The login token's own timing claims, read without checking the signature (only the server can do
 * that); used to decide when to renew it. Null for anything that isn't a readable JWT.
 */
export function tokenClaims(token: string | null): TokenClaims | null {
  const part = token?.split('.')[1]
  if (!part) return null
  try {
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '='))
    const claims = JSON.parse(json)
    return claims && typeof claims === 'object' ? (claims as TokenClaims) : null
  } catch {
    return null
  }
}

export function dashboardPath(role: UserRole | null | undefined): string {
  if (role === 'admin') return '/admin/dashboard'
  // Pilot mode (features.pilot): the Pilot page is the teacher's home (backend/PILOT_PLAN.md).
  if (role === 'teacher') return FEATURES.pilot ? '/teacher/pilot' : '/teacher/dashboard'
  if (role === 'student') return '/student/dashboard'
  return '/'
}

/** Where a temp password gets replaced: admins change it on their profile page. */
export function changePasswordPath(role: UserRole): string {
  return role === 'admin' ? '/admin/profile' : `/${role}/change-password`
}

const ROLE_AREAS = ['/student', '/teacher', '/admin']

/**
 * A ?returnTo= target that is safe to follow after login: a same-origin path
 * (not //host or /\host) that isn't another role's area. Anything else falls
 * back to the user's dashboard.
 */
export function safeReturnTo(returnTo: string | null | undefined, role: UserRole): string {
  if (!returnTo || !returnTo.startsWith('/') || returnTo.startsWith('//') || returnTo.startsWith('/\\')) return dashboardPath(role)
  const area = ROLE_AREAS.find((a) => returnTo === a || returnTo.startsWith(`${a}/`))
  if (area && area !== `/${role}`) return dashboardPath(role)
  return returnTo
}
