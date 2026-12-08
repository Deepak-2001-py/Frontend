// The idle-sign-out warning and the "your sign-in ends soon" notice, for whoever is signed in.
// The timing logic lives in sessionKeeper.ts; settings come from app.yaml `session`.
import { useEffect, useRef, useState } from 'react'
import { hasUnsavedWork } from '../lib/sessionEvents'
import '../styles/ui.css'
import '../styles/session.css'
import { useAuth } from './AuthContext'
import { createSessionKeeper, type KeeperState, type SessionKeeper } from './sessionKeeper'

export default function SessionGuard() {
  const { session } = useAuth()
  const [state, setState] = useState<KeeperState>({ warnSecondsLeft: null, endsInMinutes: null })
  const keeper = useRef<SessionKeeper | null>(null)
  const stayButton = useRef<HTMLButtonElement>(null)
  const userId = session?.userId
  const role = session?.userType

  useEffect(() => {
    if (!userId || !role) return
    const k = createSessionKeeper({ userId, role, onChange: setState })
    keeper.current = k
    return () => {
      k.stop()
      keeper.current = null
      setState({ warnSecondsLeft: null, endsInMinutes: null })
    }
  }, [userId, role])

  const warning = state.warnSecondsLeft !== null
  useEffect(() => {
    if (warning) stayButton.current?.focus()
  }, [warning])

  if (!session) return null

  return (
    <>
      {warning && (
        <div className="ga-session-backdrop">
          <div
            className="ga-session-dialog"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="ga-session-title"
            aria-describedby="ga-session-text"
            onKeyDown={(e) => {
              if (e.key === 'Escape') keeper.current?.stay()
            }}
          >
            <span className="material-icons ga-session-icon" aria-hidden="true">
              schedule
            </span>
            <h2 id="ga-session-title">Are you still there?</h2>
            <p id="ga-session-text">
              You'll be signed out in <strong aria-live="polite">{formatSeconds(state.warnSecondsLeft ?? 0)}</strong> because
              there's been no activity for a while.
              {hasUnsavedWork() && ' Your unsaved corrections will be kept on this computer for when you sign back in.'}
            </p>
            <div className="ga-session-actions">
              <button ref={stayButton} type="button" className="ga-btn ga-btn-primary" onClick={() => keeper.current?.stay()}>
                Stay signed in
              </button>
              <button type="button" className="ga-btn ga-btn-ghost" onClick={() => keeper.current?.signOutNow()}>
                Sign out now
              </button>
            </div>
          </div>
        </div>
      )}
      {!warning && state.endsInMinutes !== null && (
        <div className="ga-session-notice" role="status">
          <span className="material-icons" aria-hidden="true">
            info
          </span>
          <p>
            Your sign-in ends in {state.endsInMinutes} minute{state.endsInMinutes === 1 ? '' : 's'}. Save your work, then sign in
            again to keep going.
          </p>
          <button type="button" className="ga-btn ga-btn-ghost ga-btn-sm" onClick={() => keeper.current?.dismissEndNotice()}>
            OK
          </button>
        </div>
      )}
    </>
  )
}

function formatSeconds(total: number): string {
  if (total < 60) return `${total} second${total === 1 ? '' : 's'}`
  const m = Math.floor(total / 60)
  const s = total % 60
  return s ? `${m}:${String(s).padStart(2, '0')} minutes` : `${m} minute${m === 1 ? '' : 's'}`
}
