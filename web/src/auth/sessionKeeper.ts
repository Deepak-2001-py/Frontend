// Keeps a sign-in alive while the user is active and ends it when they're not (backend/SESSION_PLAN.md):
//
//  - Activity = typing, clicking, touching, scrolling (not mouse movement alone, so someone walking
//    past a shared computer doesn't keep it signed in). Stored as lastActivity next to the token.
//  - Idle: after app.yaml session.idleMinutes for the role, the user is signed out; warnSeconds before
//    that a warning offers "Stay signed in". Checked every few seconds against the wall clock, so a
//    laptop waking from sleep past the deadline signs out at once.
//  - Refresh: while active, the token is swapped for a fresh one (POST /auth/refresh) once half its life
//    has gone; never while idle, never past the sign-in's hard end (sessionEndsAt). A 404 means the
//    server has no refresh (older API, or session.refresh off): the tab stops trying.
//  - Hard end: 5 minutes before a sign-in can't be renewed any more, a notice says so.
//  - Tabs: a "remember me" sign-in is shared by every tab (localStorage), so tabs tell each other
//    about activity, "stay", and sign-outs (BroadcastChannel, with the storage event as a fallback).
//    A this-tab-only sign-in (sessionStorage) is on its own.
import { API, API_BASE_URL, SESSION } from '../config'
import { endSession } from '../lib/api'
import { getToken, readSessionValue, replaceToken, sessionArea, tokenClaims, writeSessionValue } from '../lib/session'
import type { UserRole } from '../lib/session'

export interface KeeperState {
  /** Seconds until the idle sign-out, while the warning shows. */
  warnSecondsLeft: number | null
  /** Minutes until the sign-in can't be renewed any more, while that notice shows. */
  endsInMinutes: number | null
}

type Message =
  | { type: 'activity'; userId: string; at: number }
  | { type: 'stay'; userId: string; at: number }
  | { type: 'logout'; userId: string; reason: 'idle' | 'elsewhere' }

const TICK_MS = 5_000
const ACTIVITY_WRITE_MS = 15_000
const END_NOTICE_MS = 5 * 60_000
const REFRESH_EARLY_MS = 15 * 60_000
const REFRESH_RETRY_MS = 60_000
const ACTIVITY_EVENTS = ['keydown', 'pointerdown', 'input', 'wheel', 'touchstart', 'scroll'] as const
const CHANNEL = 'gradeant-session'

/** Refresh answered 404 in this tab: the server has none, stop asking. */
let refreshUnavailable = false

export function createSessionKeeper(opts: { userId: string; role: UserRole; onChange: (s: KeeperState) => void }) {
  const { userId, role, onChange } = opts
  const idleMs = (SESSION.idleMinutes[role] ?? 0) * 60_000
  const warnMs = SESSION.warnSeconds * 1000
  // "Remember me" sign-ins live in localStorage and are shared by every tab; fixed for this sign-in.
  const shared = sessionArea() === localStorage
  let lastActivity = Number(readSessionValue('lastActivity')) || Date.now()
  let lastWrite = 0
  let lastRefreshTry = 0
  let refreshing = false
  let endNoticeDismissedFor = 0
  let state: KeeperState = { warnSecondsLeft: null, endsInMinutes: null }
  let stopped = false
  let tickTimer = 0
  let countdownTimer = 0
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL) : null

  const emit = (next: KeeperState) => {
    if (next.warnSecondsLeft === state.warnSecondsLeft && next.endsInMinutes === state.endsInMinutes) return
    state = next
    onChange(state)
  }

  const send = (message: Message) => {
    if (shared) channel?.postMessage(message)
  }

  /** The latest activity of any tab sharing this sign-in. */
  const latestActivity = () => Math.max(lastActivity, Number(readSessionValue('lastActivity')) || 0)

  const noteActivity = (at = Date.now(), broadcast = true) => {
    lastActivity = Math.max(lastActivity, at)
    if (at - lastWrite >= ACTIVITY_WRITE_MS) {
      lastWrite = at
      writeSessionValue('lastActivity', String(lastActivity))
      if (broadcast) send({ type: 'activity', userId, at: lastActivity })
    }
  }

  const onActivity = () => {
    // While the warning shows, only its buttons count: a stray key shouldn't silently cancel it.
    if (state.warnSecondsLeft !== null) return
    noteActivity()
  }

  const signOut = (reason: 'idle' | 'elsewhere' | 'manual', tell = true) => {
    if (stopped) return
    const token = getToken()
    if (tell) send({ type: 'logout', userId, reason: reason === 'idle' ? 'idle' : 'elsewhere' })
    stop()
    // Best effort: the server keeps no session today, but this is where a revoke will go.
    if (token && reason !== 'elsewhere') {
      void fetch(apiUrl(API.auth.logout), { method: 'POST', keepalive: true, headers: { Authorization: `Bearer ${token}` } }).catch(() => {})
    }
    endSession(reason)
  }

  /** "Stay signed in", in this tab or another. */
  const stay = (at = Date.now(), broadcast = true) => {
    lastActivity = at
    lastWrite = at
    writeSessionValue('lastActivity', String(at))
    if (broadcast) send({ type: 'stay', userId, at })
    emit({ ...state, warnSecondsLeft: null })
    stopCountdown()
    void maybeRefresh()
  }

  const startCountdown = () => {
    if (countdownTimer) return
    countdownTimer = window.setInterval(check, 1000)
  }
  const stopCountdown = () => {
    window.clearInterval(countdownTimer)
    countdownTimer = 0
  }

  /** When this sign-in stops being renewable (epoch ms), or null when unknown. */
  const hardEnd = (): number | null => {
    const claims = tokenClaims(getToken())
    const exp = claims?.exp ? claims.exp * 1000 : null
    if (!SESSION.refresh || refreshUnavailable) return exp
    const stored = Number(readSessionValue('sessionEndsAt')) * 1000
    if (stored) return stored
    const start = claims?.auth_time ?? claims?.iat
    return start ? (start + SESSION.maxLifetimeHours[claims?.rem ? 'remember' : 'default'] * 3600) * 1000 : exp
  }

  async function maybeRefresh() {
    if (!SESSION.refresh || refreshUnavailable || refreshing || stopped) return
    const token = getToken()
    const claims = tokenClaims(token)
    if (!token || !claims?.exp) return
    const now = Date.now()
    const exp = claims.exp * 1000
    const end = hardEnd()
    if (end !== null && exp >= end) return // nothing longer to get
    const issued = Number(readSessionValue('tokenSavedAt')) || (claims.iat ? claims.iat * 1000 : now)
    const due = now >= issued + (exp - issued) / 2 || exp - now < REFRESH_EARLY_MS
    if (!due || latestActivity() <= issued || now - lastRefreshTry < REFRESH_RETRY_MS) return
    lastRefreshTry = now
    refreshing = true
    try {
      // One tab refreshes a shared sign-in at a time; the others see the new token in storage.
      const run = () => refreshNow(token)
      if (shared && navigator.locks?.request) await navigator.locks.request('ga-refresh', run)
      else await run()
    } finally {
      refreshing = false
    }
  }

  async function refreshNow(tokenBefore: string) {
    if (getToken() !== tokenBefore) return // another tab just did it
    let response: Response
    try {
      response = await fetch(apiUrl(API.auth.refresh), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenBefore}` },
        body: '{}',
      })
    } catch {
      return // offline: try again on a later tick
    }
    if (response.status === 404) {
      refreshUnavailable = true
      return
    }
    if (response.status === 401) {
      // Ended on the server (time limit, password changed, account suspended...).
      stop()
      endSession('expired')
      return
    }
    if (!response.ok) return
    const data = (await response.json().catch(() => null)) as { token?: string; sessionEndsAt?: number } | null
    if (data?.token && getToken() === tokenBefore) replaceToken(data.token, data.sessionEndsAt)
  }

  function check() {
    if (stopped) return
    if (!getToken()) return // signed out elsewhere: the storage listener handles it
    const now = Date.now()
    let warnSecondsLeft: number | null = null
    if (idleMs > 0) {
      const deadline = latestActivity() + idleMs
      if (now >= deadline) {
        signOut('idle')
        return
      }
      if (now >= deadline - warnMs) {
        warnSecondsLeft = Math.max(1, Math.ceil((deadline - now) / 1000))
        startCountdown()
      } else {
        stopCountdown()
      }
    }
    let endsInMinutes: number | null = null
    const end = hardEnd()
    if (end !== null) {
      if (now >= end) {
        stop()
        endSession('expired')
        return
      }
      if (end - now <= END_NOTICE_MS && endNoticeDismissedFor !== end) endsInMinutes = Math.max(1, Math.ceil((end - now) / 60_000))
    }
    emit({ warnSecondsLeft, endsInMinutes })
    if (warnSecondsLeft === null) void maybeRefresh()
  }

  const onMessage = (message: Message) => {
    if (!message || message.userId !== userId || !shared) return
    if (message.type === 'activity') noteActivity(message.at, false)
    else if (message.type === 'stay') stay(message.at, false)
    else if (message.type === 'logout') signOut(message.reason === 'idle' ? 'idle' : 'elsewhere', false)
  }
  const onChannel = (e: MessageEvent<Message>) => onMessage(e.data)

  /** Fallback without BroadcastChannel, and the sign-in being replaced or removed in another tab. */
  const onStorage = (e: StorageEvent) => {
    if (e.storageArea !== localStorage || !shared) return
    if (e.key === 'userId' && e.newValue && e.newValue !== userId) {
      // Someone else signed in from another tab of this browser: don't act as them here.
      stop()
      window.location.assign('/')
    } else if ((e.key === 'authToken' && e.newValue === null) || e.key === null) {
      signOut('elsewhere', false)
    } else if (e.key === 'lastActivity' && e.newValue) {
      lastActivity = Math.max(lastActivity, Number(e.newValue) || 0)
      if (state.warnSecondsLeft !== null && Number(e.newValue) > Date.now() - 2000) stay(Number(e.newValue), false)
    }
  }

  const onVisible = () => {
    if (document.visibilityState === 'visible') check()
  }

  function stop() {
    if (stopped) return
    stopped = true
    window.clearInterval(tickTimer)
    stopCountdown()
    for (const name of ACTIVITY_EVENTS) window.removeEventListener(name, onActivity, true)
    window.removeEventListener('storage', onStorage)
    document.removeEventListener('visibilitychange', onVisible)
    channel?.removeEventListener('message', onChannel)
    channel?.close()
  }

  for (const name of ACTIVITY_EVENTS) window.addEventListener(name, onActivity, { capture: true, passive: true })
  window.addEventListener('storage', onStorage)
  document.addEventListener('visibilitychange', onVisible)
  channel?.addEventListener('message', onChannel)
  tickTimer = window.setInterval(check, TICK_MS)
  check()

  return {
    stop,
    stay: () => stay(),
    signOutNow: () => signOut('manual'),
    dismissEndNotice: () => {
      endNoticeDismissedFor = hardEnd() ?? 0
      emit({ ...state, endsInMinutes: null })
    },
  }
}

export type SessionKeeper = ReturnType<typeof createSessionKeeper>

const apiUrl = (path: string): string => (/^https?:\/\//.test(path) ? path : `${API_BASE_URL}${path}`)
