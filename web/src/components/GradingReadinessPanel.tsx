import { useState } from 'react'
import { useAsync } from '../hooks/useAsync'
import { getGradingReadiness, setDueDate, startGrading } from '../lib/workflow'
import { Notice, Pill } from './ui'

/**
 * Start grading, guarded (decided 2026-12-08): grading opens only after the due date (the day after it,
 * on the school's clock), needs a due date, and only grades papers whose answers are all reviewed.
 * Shows the due date (changeable), how many papers are ready / still reviewing / not submitted, and asks
 * before grading while some students haven't finished. Used on the Verify step and the Grading run page.
 */
export default function GradingReadinessPanel({
  assignmentId,
  setupReady = true,
  startLabel = 'Grade ready papers',
  onStarted,
  onError,
}: {
  assignmentId: string
  /** The setup checklist is complete (Verify step); the Grading run page passes true. */
  setupReady?: boolean
  startLabel?: string
  onStarted: (started: { triggered: number; waiting: number }) => void
  onError: (message: string) => void
}) {
  const info = useAsync(() => getGradingReadiness(assignmentId), [assignmentId])
  const [editing, setEditing] = useState(false)
  const [day, setDay] = useState('')
  const [saving, setSaving] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const r = info.data

  const long = (d: string | null) =>
    d ? new Date(`${d}T00:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : ''
  const timeNote = r?.utc_offset === '+05:30' ? 'India time' : `UTC${r?.utc_offset ?? ''}`

  async function saveDue() {
    if (!day) return
    setSaving(true)
    try {
      await setDueDate(assignmentId, day)
      setEditing(false)
      setConfirming(false)
      info.reload()
    } catch (err) {
      onError(`Couldn't change the due date: ${(err as Error).message}`)
    } finally {
      setSaving(false)
    }
  }

  async function start() {
    setBusy(true)
    try {
      const res = await startGrading(assignmentId)
      setConfirming(false)
      onStarted({ triggered: res?.triggered ?? 0, waiting: res?.waiting ?? 0 })
      info.reload()
    } catch (err) {
      onError(`Couldn't start grading: ${(err as Error).message}`)
      info.reload()
    } finally {
      setBusy(false)
    }
  }

  if (info.error) return <Notice tone="danger">Couldn't check grading readiness: {info.error.message}</Notice>
  if (!r) return <p className="ga-muted">Checking who's ready…</p>

  // Pilot (backend/PILOT_PLAN.md): no due date, and sheets read but not reviewed are graded as read.
  const pilot = r.pilot === true
  const unfinished = pilot ? 0 : r.waiting + r.not_submitted
  const startCount = pilot ? r.ready + r.waiting : r.ready
  const canStart = setupReady && r.can_start
  const dueLine =
    r.state === 'none' ? (
      <>No due date yet. Set one: grading opens the day after it.</>
    ) : r.state === 'open' ? (
      <>
        Due <strong>{long(r.due_on)}</strong>. Grading opens <strong>{long(r.opens_on)}</strong> ({timeNote}).
      </>
    ) : (
      <>
        Due date <strong>{long(r.due_on)}</strong> has passed. Grading is open.
      </>
    )

  return (
    <div className="ga-readiness">
      {!pilot && (
      <div className="ga-readiness-due">
        <span className="material-icons" aria-hidden="true">
          event
        </span>
        <div style={{ flex: 1 }}>
          {dueLine}
          {!editing && (
            <button
              type="button"
              className="ga-btn ga-btn-ghost ga-btn-sm"
              onClick={() => {
                setDay(r.due_on ?? r.today)
                setEditing(true)
              }}
            >
              {r.state === 'none' ? 'Set due date' : 'Change'}
            </button>
          )}
        </div>
      </div>
      )}
      {editing && !pilot && (
        <div className="ga-row" style={{ flexWrap: 'wrap', alignItems: 'flex-end', gap: 8, margin: '8px 0' }}>
          <div className="ga-field" style={{ marginBottom: 0 }}>
            <label htmlFor={`due-${assignmentId}`}>Due date</label>
            <input id={`due-${assignmentId}`} type="date" className="ga-input" value={day} onChange={(e) => setDay(e.target.value)} />
          </div>
          <button type="button" className="ga-btn ga-btn-primary ga-btn-sm" disabled={!day || saving} onClick={() => void saveDue()}>
            {saving ? 'Saving…' : 'Save'}
          </button>
          <button type="button" className="ga-btn ga-btn-ghost ga-btn-sm" onClick={() => setEditing(false)}>
            Cancel
          </button>
          <span className="ga-muted" style={{ width: '100%', fontSize: 12 }}>
            Moving it earlier opens grading sooner. Every change is recorded.
          </span>
        </div>
      )}

      {pilot ? (
        <div className="ga-readiness-counts" aria-label="Answer sheets">
          <Pill tone="success">{r.ready} reviewed</Pill>
          <Pill tone="warning">{r.waiting} read, not reviewed (graded as read)</Pill>
          {r.graded > 0 && <Pill tone="info">{r.graded} graded</Pill>}
        </div>
      ) : (
        <div className="ga-readiness-counts" aria-label="Papers">
          <Pill tone="success">{r.ready} ready</Pill>
          <Pill tone="warning">{r.waiting} still reviewing</Pill>
          <Pill tone="neutral">{r.not_submitted} not submitted</Pill>
          {r.graded > 0 && <Pill tone="info">{r.graded} graded</Pill>}
        </div>
      )}

      {confirming ? (
        <div className="ga-readiness-confirm" role="alertdialog" aria-label="Confirm grading">
          <p>
            Grade the <strong>{r.ready}</strong> ready paper{r.ready === 1 ? '' : 's'} now? {unfinished} student
            {unfinished === 1 ? " hasn't" : "s haven't"} finished yet; grade theirs later from the Grading run page.
          </p>
          <div className="ga-row" style={{ gap: 8 }}>
            <button type="button" className="ga-btn ga-btn-primary" disabled={busy} onClick={() => void start()}>
              {busy ? 'Starting…' : `Grade ${r.ready} now`}
            </button>
            <button type="button" className="ga-btn ga-btn-ghost" disabled={busy} onClick={() => setConfirming(false)}>
              Not yet
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          className="ga-btn ga-btn-primary"
          style={{ width: '100%' }}
          disabled={!canStart || busy}
          onClick={() => (unfinished > 0 ? setConfirming(true) : void start())}
        >
          {busy ? 'Starting…' : startCount > 0 ? `${startLabel} (${startCount})` : startLabel}
        </button>
      )}
      {!canStart && r.blocked_reason && <p className="ga-muted ga-readiness-why">{r.blocked_reason.replace(/ Nothing was started\.$/, '')}</p>}
    </div>
  )
}
