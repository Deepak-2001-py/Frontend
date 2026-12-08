// Pilot mode's last three steps (features.pilot; backend/PILOT_PLAN.md), after the question paper, review,
// method and rubric steps of CreateAssignment: upload the students' answer sheets, review the answers
// read from each, and grade. Everything else (reading, grading, results) is the normal pipeline.
import { useEffect, useState } from 'react'
import GradingReadinessPanel from '../../../components/GradingReadinessPanel'
import FileDrop from '../../../components/ui/FileDrop'
import { Card, EmptyState, Notice, ProgressBar, StatusPill } from '../../../components/ui'
import PageScope from '../../../components/PageScope'
import { useAsync } from '../../../hooks/useAsync'
import { apiCache } from '../../../lib/apiCache'
import { uploadFiles } from '../../../lib/upload'
import { addPilotStudent, listSubmissions, type Assignment, type Submission } from '../../../lib/workflow'
import { AnswerReview } from '../../student/StudentAnswerCorrection'

/** Statuses after which a sheet's answers can be reviewed. */
const READ = new Set(['ocr_done', 'corrected', 'grading_triggered', 'ai_graded', 'queued_for_review', 'teacher_reviewed', 'published', 'published_revised'])
const isRead = (s: Submission) => READ.has(s.status)
const POLL_MS = 5000

/** The pilot students of this assignment (polled while a sheet is still being read). */
function usePilotSheets(assignmentId: string) {
  const subs = useAsync((force) => listSubmissions(assignmentId, force), [assignmentId])
  const sheets = subs.data?.submissions ?? []
  const pending = sheets.some((s) => !isRead(s))
  useEffect(() => {
    if (!pending) return
    const timer = window.setInterval(() => subs.reload(), POLL_MS)
    return () => window.clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, assignmentId])
  return { sheets, subs }
}

export function SheetsStep({
  assignment,
  onReview,
  onNext,
  onError,
}: {
  assignment: Assignment
  onReview: (studentId: string) => void
  onNext: () => void
  onError: (m: string) => void
}) {
  const { sheets, subs } = usePilotSheets(assignment.assignment_id)
  const [label, setLabel] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<number | null>(null)

  async function add() {
    if (files.length === 0) return onError('Add the student’s answer sheet PDF.')
    setBusy(true)
    try {
      const made = await addPilotStudent(assignment.assignment_id, label.trim() || undefined)
      setProgress(0)
      await uploadFiles({ uploadType: 'student', assignmentId: assignment.assignment_id, qpId: assignment.qp_id, studentId: made.student_id }, files, setProgress)
      apiCache.clearPrefix('workflow:')
      setFiles([])
      setLabel('')
      subs.reload()
    } catch (err) {
      onError(`Couldn’t upload the sheet: ${(err as Error).message}`)
    } finally {
      setBusy(false)
      setProgress(null)
    }
  }

  const readCount = sheets.filter(isRead).length
  return (
    <div className="ga-grid-2" style={{ gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)' }}>
      <Card title="Add a student’s answer sheet">
        <div className="ga-field">
          <label htmlFor="pilot-label">Student name (optional)</label>
          <input id="pilot-label" className="ga-input" placeholder={`e.g. Student ${sheets.length + 1}`} maxLength={80} value={label} onChange={(e) => setLabel(e.target.value)} />
        </div>
        <FileDrop label="Drag & drop the handwritten answer sheet" files={files} onChange={setFiles} onReject={onError} />
        {progress !== null && (
          <div style={{ marginTop: 16 }}>
            <ProgressBar percent={progress} />
            <p className="ga-muted">Uploading… {progress}%</p>
          </div>
        )}
        <div className="ga-row" style={{ justifyContent: 'flex-end', marginTop: 12 }}>
          <button type="button" className="ga-btn ga-btn-primary" disabled={busy} onClick={() => void add()}>
            {busy ? 'Uploading…' : 'Upload sheet'}
          </button>
        </div>
        <Notice tone="info">One PDF per student, all pages. Add as many students as you like (up to 30).</Notice>
      </Card>
      <Card title={`Answer sheets · ${sheets.length}`}>
        {sheets.length === 0 ? (
          <EmptyState title="No sheets yet">Upload a student’s handwritten answers to try grading.</EmptyState>
        ) : (
          <ul className="ga-list">
            {sheets.map((s) => (
              <li key={s.student_id} className="ga-row" style={{ justifyContent: 'space-between', gap: 12, padding: '10px 0' }}>
                <div>
                  <div className="ga-item-title">{s.student_name || 'Student'}</div>
                  <div className="ga-item-meta">{isRead(s) ? 'Read and ready to review' : 'Being read… this takes a minute or two'}</div>
                </div>
                <div className="ga-row" style={{ gap: 8 }}>
                  {isRead(s) && <StatusPill status={s.status} />}
                  <button type="button" className="ga-btn ga-btn-secondary ga-btn-sm" disabled={!isRead(s)} onClick={() => onReview(s.student_id)}>
                    Review answers
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
        <div className="ga-row" style={{ justifyContent: 'flex-end', marginTop: 12 }}>
          <button type="button" className="ga-btn ga-btn-primary" disabled={readCount === 0} onClick={onNext}>
            Review answers →
          </button>
        </div>
      </Card>
    </div>
  )
}

export function AnswersStep({
  assignment,
  studentId,
  onPick,
  onBack,
  onNext,
}: {
  assignment: Assignment
  studentId: string | null
  onPick: (studentId: string) => void
  onBack: () => void
  onNext: () => void
}) {
  const { sheets } = usePilotSheets(assignment.assignment_id)
  const readSheets = sheets.filter(isRead)
  const current = readSheets.find((s) => s.student_id === studentId) ?? readSheets[0]

  return (
    <>
      <Card
        title="Review the answers read from each sheet"
        actions={
          <div className="ga-row" style={{ gap: 8 }}>
            <button type="button" className="ga-btn ga-btn-ghost" onClick={onBack}>
              ← Sheets
            </button>
            <button type="button" className="ga-btn ga-btn-primary" onClick={onNext}>
              Grade →
            </button>
          </div>
        }
      >
        {readSheets.length === 0 ? (
          <p className="ga-muted">No sheet has been read yet. Go back to Sheets and wait a minute.</p>
        ) : (
          <div className="ga-row" role="tablist" aria-label="Students" style={{ flexWrap: 'wrap', gap: 8 }}>
            {readSheets.map((s) => (
              <button
                key={s.student_id}
                type="button"
                role="tab"
                aria-selected={s.student_id === current?.student_id}
                className={`ga-btn ga-btn-sm ${s.student_id === current?.student_id ? 'ga-btn-primary' : 'ga-btn-secondary'}`}
                onClick={() => onPick(s.student_id)}
              >
                {s.student_name || 'Student'}
              </button>
            ))}
          </div>
        )}
        <p className="ga-muted" style={{ marginTop: 8 }}>
          Fix anything misread and press Save. Answers you don’t save are graded as they were read.
        </p>
      </Card>
      {current && (
        <PageScope name="student-answer-correction" theme="aesthetic">
          <AnswerReview
            pilot={{ studentId: current.student_id, label: current.student_name || 'Student', assignmentId: assignment.assignment_id, qpId: assignment.qp_id }}
          />
        </PageScope>
      )}
    </>
  )
}

export function GradeStep({
  assignment,
  onBack,
  onStarted,
  onError,
}: {
  assignment: Assignment
  onBack: () => void
  onStarted: (started: { triggered: number; waiting: number }) => void
  onError: (m: string) => void
}) {
  return (
    <Card
      title="Grade the sheets"
      actions={
        <button type="button" className="ga-btn ga-btn-ghost" onClick={onBack}>
          ← Review answers
        </button>
      }
    >
      <p className="ga-muted">
        GradeFlow grades every read sheet now: no due date to wait for. Results, flagged answers and manual corrections
        open on the next page. Pilot results are never sent to students.
      </p>
      <GradingReadinessPanel assignmentId={assignment.assignment_id} startLabel="Grade now" onStarted={onStarted} onError={onError} />
    </Card>
  )
}
