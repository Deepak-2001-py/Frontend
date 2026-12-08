import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import AlertStack from '../../components/AlertStack'
import GradingReadinessPanel from '../../components/GradingReadinessPanel'
import WorkflowPage from '../../components/WorkflowPage'
import { FEATURES } from '../../config'
import FileDrop from '../../components/ui/FileDrop'
import { Card, LoadError, Notice, PageHeader, Pill, ProgressBar, Spinner, StatusPill, StepProgress } from '../../components/ui'
import { useAlerts } from '../../hooks/useAlerts'
import { useAsync } from '../../hooks/useAsync'
import { apiCache } from '../../lib/apiCache'
import { correctionRequest } from '../../lib/correction'
import { toNumber } from '../../lib/grading'
import { renameSolutionFile, uploadFiles } from '../../lib/upload'
import { AnswersStep, GradeStep, SheetsStep } from './pilot/PilotSteps'
import {
  approveRubric,
  confirmQuestions,
  createAssignment,
  getAssignment,
  getParsedQuestions,
  getRubric,
  listAssignments,
  listClassCodes,
  markQpUploaded,
  markSolutionUploaded,
  reparseQuestionPaper,
  reparseSolution,
  setGradingMethod,
  type Assignment,
  type GradingMethod,
  type ParsedQuestion,
  type Persona,
  type QpParseError,
  type RubricItem,
  type SolutionParseError,
} from '../../lib/workflow'

/**
 * §13 Create Assignment: upload question → review parsed questions → choose
 * method → (standard: upload solution → review answers | AI: tune rubric) →
 * final verification → start grading (§15).
 *
 * The assignment id lives in the URL (/teacher/assignments/:id/setup?step=)
 * so a teacher can leave and resume; step 0 is /teacher/assignments/new.
 */

type StepKey = 'question' | 'review' | 'method' | 'solution' | 'rubric' | 'verify' | 'sheets' | 'answers' | 'grade'

const STEPS: Record<GradingMethod, { key: StepKey; label: string }[]> = {
  standard: [
    { key: 'question', label: 'Question' },
    { key: 'review', label: 'Review Qs' },
    { key: 'method', label: 'Method' },
    { key: 'solution', label: 'Solution' },
    { key: 'rubric', label: 'Review' },
    { key: 'verify', label: 'Verify' },
  ],
  ai: [
    { key: 'question', label: 'Question' },
    { key: 'review', label: 'Review Qs' },
    { key: 'method', label: 'Method' },
    { key: 'rubric', label: 'Rubric' },
    { key: 'verify', label: 'Verify' },
  ],
}

/**
 * Pilot mode (features.pilot; backend/PILOT_PLAN.md): the same set-up steps, "Verify" becomes "Create",
 * then the pilot user uploads answer sheets, reviews the read answers and grades.
 */
const pilotSteps = (method: GradingMethod): { key: StepKey; label: string }[] => [
  ...STEPS[method].map((s) => (s.key === 'verify' ? { ...s, label: 'Create' } : s)),
  { key: 'sheets', label: 'Sheets' },
  { key: 'answers', label: 'Answers' },
  { key: 'grade', label: 'Grade' },
]

const LOW_CONFIDENCE = 0.9
const qLabel = (q: { question_number: string | number; subpart?: string | null }) => `Q${q.question_number}${q.subpart ?? ''}`

export default function CreateAssignment({ pilot = false }: { pilot?: boolean }) {
  const { id } = useParams()
  const [params, setParams] = useSearchParams()
  const navigate = useNavigate()
  const { alerts, show, dismiss } = useAlerts(6000)

  const assignment = useAsync<Assignment | null>((force) => (id ? getAssignment(id, force) : Promise.resolve(null)), [id])
  const a = assignment.data ?? null
  const [chosenMethod, setMethod] = useState<GradingMethod | null>(null)
  const method: GradingMethod = chosenMethod ?? a?.method ?? 'standard'

  const steps = pilot ? pilotSteps(method) : STEPS[method]
  const setupPath = (aId: string) => (pilot ? `/teacher/pilot/${encodeURIComponent(aId)}` : `/teacher/assignments/${encodeURIComponent(aId)}/setup`)
  const requested = params.get('step') as StepKey | null
  const stepKey: StepKey = id ? (requested && steps.some((s) => s.key === requested) ? requested : 'review') : 'question'
  const stepIndex = steps.findIndex((s) => s.key === stepKey)
  const go = (key: StepKey) => setParams({ step: key })

  const header = (
    <>
      <PageHeader
        back={pilot ? '/teacher/pilot' : '/teacher/assignments'}
        eyebrow={pilot ? 'Pilot' : 'New assignment'}
        title={a?.title ?? 'Create assignment'}
        subtitle={a ? [a.class_name, a.qp_id && `QP ${a.qp_id}`].filter(Boolean).join(' · ') : 'Name it, pick the class and upload the question paper.'}
        actions={a?.qp_status && <StatusPill status={a.qp_status} />}
      />
      <StepProgress steps={steps.map((s) => s.label)} current={stepIndex} />
      <AlertStack alerts={alerts} onDismiss={dismiss} />
    </>
  )

  if (id && assignment.loading && !a) {
    return (
      <WorkflowPage title="Create Assignment">
        {header}
        <Spinner label="Loading assignment…" />
      </WorkflowPage>
    )
  }
  if (id && assignment.error) {
    return (
      <WorkflowPage title="Create Assignment">
        {header}
        <LoadError error={assignment.error} onRetry={() => assignment.reload()} />
      </WorkflowPage>
    )
  }

  return (
    <WorkflowPage title="Create Assignment">
      {header}
      {stepKey === 'question' && (
        <QuestionStep
          pilot={pilot}
          onError={(m) => show(m, 'danger')}
          onCreated={(newId) => navigate(`${setupPath(newId)}?step=review`)}
        />
      )}
      {a && stepKey === 'review' && (
        <ReviewStep assignment={a} onError={(m) => show(m, 'danger')} onDone={() => go('method')} onStatusChange={assignment.reload} />
      )}
      {a && stepKey === 'method' && (
        <MethodStep
          assignment={a}
          method={method}
          onBack={() => go('review')}
          onError={(m) => show(m, 'danger')}
          onDone={(m) => {
            setMethod(m)
            assignment.reload()
            setParams({ step: m === 'standard' ? 'solution' : 'rubric' })
          }}
        />
      )}
      {a && stepKey === 'solution' && (
        <SolutionStep assignment={a} onBack={() => go('method')} onError={(m) => show(m, 'danger')} onDone={() => go('rubric')} />
      )}
      {a && stepKey === 'rubric' && (
        <RubricStep
          assignment={a}
          method={method}
          onBack={() => go(method === 'standard' ? 'solution' : 'method')}
          onError={(m) => show(m, 'danger')}
          onDone={() => {
            assignment.reload()
            go('verify')
          }}
        />
      )}
      {a && stepKey === 'verify' && (
        <VerifyStep
          assignment={a}
          method={method}
          pilot={pilot}
          go={go}
          onError={(m) => show(m, 'danger')}
          onStarted={(started) => navigate(`/teacher/assignments/${encodeURIComponent(a.assignment_id)}/grading`, { state: { started } })}
        />
      )}
      {a && pilot && stepKey === 'sheets' && (
        <SheetsStep assignment={a} onError={(m) => show(m, 'danger')} onReview={(sid) => setParams({ step: 'answers', student: sid })} onNext={() => go('answers')} />
      )}
      {a && pilot && stepKey === 'answers' && (
        <AnswersStep
          assignment={a}
          studentId={params.get('student')}
          onPick={(sid) => setParams({ step: 'answers', student: sid })}
          onBack={() => go('sheets')}
          onNext={() => go('grade')}
        />
      )}
      {a && pilot && stepKey === 'grade' && (
        <GradeStep
          assignment={a}
          onBack={() => go('answers')}
          onError={(m) => show(m, 'danger')}
          onStarted={(started) => navigate(`/teacher/assignments/${encodeURIComponent(a.assignment_id)}/grading`, { state: { started } })}
        />
      )}
    </WorkflowPage>
  )
}

// ---- Step 1: set up + upload the question paper ----

function QuestionStep({ pilot, onCreated, onError }: { pilot: boolean; onCreated: (id: string) => void; onError: (m: string) => void }) {
  const [title, setTitle] = useState('')
  const [className, setClassName] = useState('')
  const [due, setDue] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<number | null>(null)
  const mine = useAsync((force) => listAssignments(force), [])
  const knownClasses = [...new Set((mine.data ?? []).map((a) => a.class_name).filter((c): c is string => !!c))].sort()

  async function submit() {
    if (!title.trim() || (!pilot && !className.trim())) return onError(pilot ? 'Give the assignment a title.' : 'Give the assignment a title and a class.')
    if (files.length === 0) return onError('Add the question paper PDF.')
    setBusy(true)
    try {
      const created = await createAssignment(
        pilot
          ? { title: title.trim(), class_name: className.trim() || undefined, pilot: true }
          : { title: title.trim(), class_name: className.trim(), due_at: due || undefined },
      )
      setProgress(0)
      // Same tagging the grading Lambda already expects from the old upload page.
      await uploadFiles({ uploadType: 'teacher', assignmentId: created.assignment_id, courseId: created.qp_id }, files, setProgress)
      // Shows "reading…" at once. Not fatal: the server marks it itself when the upload arrives.
      await markQpUploaded(created.assignment_id).catch(() => undefined)
      apiCache.clearPrefix('workflow:')
      onCreated(created.assignment_id)
    } catch (err) {
      onError(`Couldn't create the assignment: ${(err as Error).message}`)
      setProgress(null)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card title="Set up the assignment">
      <div className="ga-grid-3">
        <div className="ga-field">
          <label htmlFor="ca-title">Title</label>
          <input id="ca-title" className="ga-input" placeholder="e.g. Thermodynamics HW" value={title} onChange={(e) => setTitle(e.target.value)} />
        </div>
        <div className="ga-field">
          <label htmlFor="ca-class">{pilot ? 'Class (optional label)' : 'Class'}</label>
          <input
            id="ca-class"
            className="ga-input"
            placeholder={pilot ? 'e.g. Pilot' : 'e.g. PHY-204'}
            list="ca-class-list"
            value={className}
            onChange={(e) => setClassName(e.target.value)}
          />
          <datalist id="ca-class-list">
            {knownClasses.map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
          {!pilot && FEATURES.classCodes && knownClasses.length > 0 && !knownClasses.includes(className.trim()) && className.trim() && (
            <span className="ga-muted" style={{ fontSize: 13 }}>
              New class: students will need its own code.
            </span>
          )}
        </div>
        {!pilot && (
          <div className="ga-field">
            <label htmlFor="ca-due">Due date</label>
            <input id="ca-due" type="date" className="ga-input" value={due} onChange={(e) => setDue(e.target.value)} />
          </div>
        )}
      </div>
      <FileDrop label="Drag & drop the question paper" files={files} onChange={setFiles} onReject={onError} />
      {progress !== null && (
        <div style={{ marginTop: 16 }}>
          <ProgressBar percent={progress} />
          <p className="ga-muted">Uploading… {progress}%</p>
        </div>
      )}
      <Notice tone="info">Only the question paper is needed here — you'll review the parsed questions next.</Notice>
      <div className="ga-row" style={{ justifyContent: 'flex-end' }}>
        <button type="button" className="ga-btn ga-btn-primary" disabled={busy} onClick={submit}>
          {busy ? 'Uploading…' : 'Review parsed questions →'}
        </button>
      </div>
    </Card>
  )
}

// ---- Step 2: review what was read from the question paper (text + marks) ----

/** Friendly copy per worker error code (python-backend functions/jsonifier.py QP_ERRORS). */
const PARSE_ERROR_COPY: Record<string, string> = {
  unreadable: "We couldn't find the questions in this PDF. Try again, or upload a clearer copy (a typed PDF works best).",
  too_large: 'This PDF is too large to read. Upload a smaller file (under 20 MB).',
  structure_locked:
    "The new paper's questions don't match the one students have already answered, so the earlier questions were kept.",
  timeout: 'Reading the question paper took too long. Try again.',
  internal: 'Something went wrong while reading the question paper. Try again.',
}
const parseErrorCopy = (e?: QpParseError | null) => (e && PARSE_ERROR_COPY[e.code]) || e?.message || PARSE_ERROR_COPY.internal

/** Poll fast at first (most papers take well under a minute), then back off. */
const pollDelay = (elapsedMs: number) => (elapsedMs < 30_000 ? 3_000 : 10_000)

const hasMarks = (m: unknown) => typeof m === 'number' && Number.isFinite(m) && m > 0
/** An identical re-upload is skipped by the server (same file), so stop waiting for a new result. */
const WAIT_LIMIT_MS = 120_000
/** A paper still only "uploaded" after this long: the reader isn't running — offer the manual options. */
const UPLOADED_LIMIT_MS = 180_000
/** Wall clock for the waiting screen (re-read on every poll render, like the due-date helpers elsewhere). */
const clock = () => Date.now()

function ReviewStep({
  assignment,
  onDone,
  onError,
  onStatusChange,
}: {
  assignment: Assignment
  onDone: () => void
  onError: (m: string) => void
  /** The paper's status moved on (e.g. reading → parsed): the page header refreshes its copy. */
  onStatusChange?: () => void
}) {
  const query = { qp_id: assignment.qp_id, assignment_id: assignment.assignment_id }
  const paper = useAsync((force) => getParsedQuestions(assignment.assignment_id, force), [assignment.assignment_id])
  const [edits, setEdits] = useState<Record<number, { text?: string; marks?: string }>>({})
  const [saving, setSaving] = useState<number | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const [askReparse, setAskReparse] = useState(false)
  // Set when this screen starts a new read (re-upload / try again): until the server reports a parse that
  // finished after it, the old result on screen is not the answer.
  const [waitingSince, setWaitingSince] = useState<number | null>(null)
  // When this screen started waiting for a read (opened, or Try again / a new upload).
  const [since, setSince] = useState(() => Date.now())
  // Saved this session — the server may not echo question_reviewed back immediately.
  const [confirmed, setConfirmed] = useState<Set<number>>(new Set())

  const data = paper.data
  const list = data?.questions ?? []
  const status = data?.qp_status
  const now = clock()
  const parsedAfterWait =
    waitingSince === null ||
    now - waitingSince > WAIT_LIMIT_MS ||
    (data?.qp_parsed_at ? Date.parse(data.qp_parsed_at) >= waitingSince - 5_000 : false)
  const failed = status === 'qp_parse_failed'
  const notStarted = list.length === 0 && (status === 'qp_uploaded' || status === 'upload_requested')
  const stuckUploaded = notStarted && waitingSince === null && now - since > UPLOADED_LIMIT_MS
  const reading = !failed && !stuckUploaded && (status === 'qp_parsing' || notStarted || !parsedAfterWait)
  const storedPaper = data?.source === 'qp_parse'

  // Poll while the paper is being read; stop when it is parsed, failed, or the screen closes.
  useEffect(() => {
    if (status && status !== assignment.qp_status) onStatusChange?.()
  }, [status, assignment.qp_status, onStatusChange])

  useEffect(() => {
    if (!reading || paper.loading) return
    const t = window.setTimeout(() => paper.reload(true), pollDelay(Date.now() - since))
    return () => clearTimeout(t)
  }, [reading, since, paper])

  const lowConfidence = (q: ParsedQuestion) =>
    typeof q.ocr_confidence === 'number' && q.ocr_confidence < LOW_CONFIDENCE && !q.question_reviewed && !confirmed.has(list.indexOf(q))
  const missingMarks = (q: ParsedQuestion) => storedPaper && !hasMarks(q.max_marks)
  const marksTotal = list.reduce((s, q) => s + toNumber(q.max_marks), 0)
  const needsAttention = list.filter((q) => lowConfidence(q) || missingMarks(q)).length
  const visible = showAll ? list : list.filter((q, i) => i < 4 || lowConfidence(q) || missingMarks(q))

  const refresh = () => {
    apiCache.clearPrefix('questionCorrection:')
    apiCache.clearPrefix('workflow:')
    paper.reload(true)
  }

  async function save(i: number) {
    const q = list[i]
    const e = edits[i] ?? {}
    const correction: Record<string, unknown> = { question_number: q.question_number, subpart: q.subpart ?? undefined }
    const text = (e.text ?? q.question ?? '').trim()
    if (!text) return onError("Question text can't be empty.")
    if (e.text !== undefined || !storedPaper || lowConfidence(q)) {
      correction.corrected_question = text
      correction.is_latex = false
    }
    if (e.marks !== undefined) {
      const marks = Number(e.marks)
      if (!e.marks.trim() || !Number.isFinite(marks) || marks <= 0 || marks > 1000) {
        return onError(`Enter the marks for ${qLabel(q)} as a number above 0.`)
      }
      correction.corrected_max_marks = marks
    }
    setSaving(i)
    try {
      await correctionRequest({ operation: 'submitQuestionCorrections', ...query, corrections: [correction] })
      setConfirmed((c) => new Set(c).add(i))
      setEdits((ed) => {
        const next = { ...ed }
        delete next[i]
        return next
      })
      refresh()
    } catch (err) {
      onError(`Couldn't save ${qLabel(q)}: ${(err as Error).message}`)
    } finally {
      setSaving(null)
    }
  }

  async function confirm() {
    setConfirming(true)
    try {
      await confirmQuestions(assignment.assignment_id)
      onDone()
    } catch (err) {
      onError(`Couldn't confirm questions: ${(err as Error).message}`)
    } finally {
      setConfirming(false)
    }
  }

  async function tryAgain() {
    setRetrying(true)
    setAskReparse(false)
    try {
      await reparseQuestionPaper(assignment.assignment_id)
      setWaitingSince(Date.now())
      setSince(Date.now())
      setEdits({})
      refresh()
    } catch (err) {
      onError(`Couldn't read the paper again: ${(err as Error).message}`)
    } finally {
      setRetrying(false)
    }
  }

  if (paper.loading && !data) return <Spinner label="Loading the question paper…" />
  if (paper.error && !data) return <LoadError error={paper.error} onRetry={() => paper.reload(true)} />

  if (reading) {
    const seconds = Math.round((now - since) / 1000)
    return (
      <Card title="Reading the question paper">
        <Spinner label="GradeAnt is reading the questions and marks from your PDF…" />
        <p className="ga-muted">This usually takes under a minute.{seconds >= 10 ? ` (${seconds}s so far)` : ''} You can leave this page — it carries on.</p>
      </Card>
    )
  }

  if (failed) {
    return (
      <Card title="We couldn't read this question paper">
        <Notice tone="danger">{parseErrorCopy(data?.qp_parse_error)}</Notice>
        {data?.reparse_available && (
          <div className="ga-row" style={{ marginTop: 12 }}>
            <button type="button" className="ga-btn ga-btn-primary" disabled={retrying} onClick={tryAgain}>
              {retrying ? 'Starting…' : 'Try again'}
            </button>
          </div>
        )}
        <ReplacePaper
          assignment={assignment}
          onError={onError}
          onUploaded={() => {
            setWaitingSince(Date.now())
            setSince(Date.now())
            setEdits({})
            refresh()
          }}
        />
        {list.length > 0 && (
          <p className="ga-muted" style={{ marginTop: 12 }}>
            The {list.length} questions read earlier are kept until a new read succeeds.
          </p>
        )}
      </Card>
    )
  }

  if (list.length === 0) {
    return (
      <Card>
        <Notice tone="brand">No questions were found yet.</Notice>
        <button type="button" className="ga-btn ga-btn-secondary" onClick={() => paper.reload(true)}>
          Check again
        </button>
        <ReplacePaper assignment={assignment} onError={onError} onUploaded={() => {
            setWaitingSince(Date.now())
            setSince(Date.now())
            refresh()
          }} />
      </Card>
    )
  }

  const missing = list.filter(missingMarks).length

  return (
    <Card
      title="Check what was read from the paper"
      actions={needsAttention > 0 ? <Pill tone="warning">{needsAttention} {needsAttention === 1 ? 'needs' : 'need'} attention</Pill> : <Pill tone="success">All clear</Pill>}
    >
      <p className="ga-muted">The rubric and solution matching are built from these questions — fix any text or marks now.</p>
      <div className="ga-list">
        {visible.map((q) => {
          const i = list.indexOf(q)
          const attention = lowConfidence(q)
          const noMarks = missingMarks(q)
          const e = edits[i] ?? {}
          const dirty = e.text !== undefined || e.marks !== undefined
          return (
            <div key={`${qLabel(q)}-${i}`} className={`ga-item${attention || noMarks ? ' is-attention' : ''}`}>
              <div style={{ flex: 1, minWidth: 220 }}>
                <div className="ga-row">
                  <span className="ga-item-title">{qLabel(q)}</span>
                  {noMarks ? <Pill tone="warning">Needs marks</Pill> : hasMarks(q.max_marks) && <Pill>{toNumber(q.max_marks)} pts</Pill>}
                  {typeof q.ocr_confidence === 'number' && (
                    <Pill tone={attention ? 'warning' : 'neutral'}>Read {Math.round(q.ocr_confidence * 100)}%</Pill>
                  )}
                  {q.question_reviewed && <Pill tone="success">Reviewed</Pill>}
                </div>
                <textarea
                  className="ga-textarea"
                  style={{ marginTop: 8 }}
                  value={e.text ?? q.question ?? ''}
                  onChange={(ev) => setEdits((ed) => ({ ...ed, [i]: { ...ed[i], text: ev.target.value } }))}
                  aria-label={`${qLabel(q)} text`}
                />
                {attention && <div className="ga-item-meta">Low reading confidence — confirm or re-type before continuing.</div>}
                {noMarks && <div className="ga-item-meta">The paper doesn't show marks for this question — enter them.</div>}
              </div>
              {storedPaper && (
                <div className="ga-field" style={{ width: 90, marginBottom: 0 }}>
                  <label htmlFor={`qmarks-${i}`}>Marks</label>
                  <input
                    id={`qmarks-${i}`}
                    type="number"
                    min={0}
                    step="any"
                    inputMode="decimal"
                    className="ga-input"
                    value={e.marks ?? (hasMarks(q.max_marks) ? String(q.max_marks) : '')}
                    onChange={(ev) => setEdits((ed) => ({ ...ed, [i]: { ...ed[i], marks: ev.target.value } }))}
                  />
                </div>
              )}
              <button
                type="button"
                className="ga-btn ga-btn-secondary ga-btn-sm"
                disabled={saving === i || (!attention && !dirty)}
                onClick={() => save(i)}
              >
                {saving === i ? 'Saving…' : attention && !dirty ? 'Confirm text' : dirty ? 'Save fix' : 'Save'}
              </button>
            </div>
          )
        })}
      </div>
      {!showAll && visible.length < list.length && (
        <button type="button" className="ga-btn ga-btn-ghost" onClick={() => setShowAll(true)}>
          + {list.length - visible.length} more questions · expand
        </button>
      )}
      <Notice tone="neutral">
        Σ Marks total <strong>{marksTotal}</strong> across {list.length} questions
        {missing > 0 ? ` · ${missing} still ${missing === 1 ? 'needs' : 'need'} marks` : ''}. Confirming locks the question set — rubric and solution matching use
        these exact questions.
      </Notice>
      <div className="ga-row-between">
        {storedPaper && data?.reparse_available ? (
          askReparse ? (
            <div className="ga-row">
              <span className="ga-muted">This replaces the questions and your edits.</span>
              <button type="button" className="ga-btn ga-btn-secondary ga-btn-sm" disabled={retrying} onClick={tryAgain}>
                Read again
              </button>
              <button type="button" className="ga-btn ga-btn-ghost ga-btn-sm" onClick={() => setAskReparse(false)}>
                Cancel
              </button>
            </div>
          ) : (
            <button type="button" className="ga-btn ga-btn-ghost" onClick={() => setAskReparse(true)}>
              Read the paper again
            </button>
          )
        ) : (
          <span />
        )}
        <button type="button" className="ga-btn ga-btn-primary" disabled={confirming || needsAttention > 0} onClick={confirm}>
          {confirming ? 'Confirming…' : 'Confirm questions · choose method →'}
        </button>
      </div>
    </Card>
  )
}

/** Upload a different question paper PDF for the same assignment (same key: the server parses it again). */
function ReplacePaper({ assignment, onUploaded, onError }: { assignment: Assignment; onUploaded: () => void; onError: (m: string) => void }) {
  const [open, setOpen] = useState(false)
  const [files, setFiles] = useState<File[]>([])
  const [progress, setProgress] = useState<number | null>(null)

  async function upload() {
    if (files.length === 0) return onError('Add the question paper PDF.')
    setProgress(0)
    try {
      await uploadFiles({ uploadType: 'teacher', assignmentId: assignment.assignment_id, courseId: assignment.qp_id }, files, setProgress)
      await markQpUploaded(assignment.assignment_id).catch(() => undefined)
      setFiles([])
      setOpen(false)
      onUploaded()
    } catch (err) {
      onError(`Upload failed: ${(err as Error).message}`)
    } finally {
      setProgress(null)
    }
  }

  if (!open) {
    return (
      <button type="button" className="ga-btn ga-btn-secondary" style={{ marginTop: 12 }} onClick={() => setOpen(true)}>
        Upload a different PDF
      </button>
    )
  }
  return (
    <div style={{ marginTop: 16 }}>
      <FileDrop label="Drag & drop the question paper" files={files} onChange={setFiles} onReject={onError} />
      {progress !== null && (
        <div style={{ marginTop: 12 }}>
          <ProgressBar percent={progress} />
          <p className="ga-muted">Uploading… {progress}%</p>
        </div>
      )}
      <div className="ga-row" style={{ justifyContent: 'flex-end', marginTop: 12 }}>
        <button type="button" className="ga-btn ga-btn-ghost" onClick={() => setOpen(false)} disabled={progress !== null}>
          Cancel
        </button>
        <button type="button" className="ga-btn ga-btn-primary" onClick={upload} disabled={progress !== null}>
          Upload and read
        </button>
      </div>
    </div>
  )
}

// ---- Step 3: AI grading or standard solution ----

function MethodStep({
  assignment,
  method,
  onBack,
  onDone,
  onError,
}: {
  assignment: Assignment
  method: GradingMethod
  onBack: () => void
  onDone: (m: GradingMethod) => void
  onError: (m: string) => void
}) {
  const [choice, setChoice] = useState<GradingMethod>(method)
  const [busy, setBusy] = useState(false)

  async function next() {
    setBusy(true)
    try {
      await setGradingMethod(assignment.assignment_id, choice)
      onDone(choice)
    } catch (err) {
      onError(`Couldn't save the grading method: ${(err as Error).message}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card title="How should GradeAnt grade this?">
      <p className="ga-muted">Pick one. You can switch methods later before publishing.</p>
      <div className="ga-grid-2">
        <button type="button" className={`ga-option${choice === 'ai' ? ' is-selected' : ''}`} onClick={() => setChoice('ai')}>
          <Pill tone="brand">✦ Fastest</Pill>
          <h3>AI grading</h3>
          <p className="ga-muted">GradeFlow™ builds the rubric from the question paper and grades every answer automatically.</p>
          <ul>
            <li>No answer key needed</li>
            <li>Grades in seconds, not hours</li>
            <li>You still review &amp; edit scores</li>
          </ul>
        </button>
        <button type="button" className={`ga-option${choice === 'standard' ? ' is-selected' : ''}`} onClick={() => setChoice('standard')}>
          <Pill tone="success">📄 Most control</Pill>
          <h3>Standard solution</h3>
          <p className="ga-muted">Upload your own model answer key. You review &amp; edit each answer before it grades.</p>
          <ul>
            <li>Graded against your exact key</li>
            <li>Edit marks and criteria per answer</li>
            <li>Manual verification per answer</li>
          </ul>
        </button>
      </div>
      <div className="ga-row-between" style={{ marginTop: 20 }}>
        <button type="button" className="ga-btn ga-btn-secondary" onClick={onBack}>
          Back
        </button>
        <button type="button" className="ga-btn ga-btn-primary" disabled={busy} onClick={next}>
          {choice === 'ai' ? 'Use AI grading →' : 'Upload standard solution →'}
        </button>
      </div>
    </Card>
  )
}

// ---- Step 4 (standard): upload the model answer key ----

function SolutionStep({
  assignment,
  onBack,
  onDone,
  onError,
}: {
  assignment: Assignment
  onBack: () => void
  onDone: () => void
  onError: (m: string) => void
}) {
  const [files, setFiles] = useState<File[]>([])
  const [progress, setProgress] = useState<number | null>(null)

  async function upload() {
    if (files.length === 0) return onError('Add the answer key PDF.')
    setProgress(0)
    try {
      const renamed = files.map((f) => renameSolutionFile(f, assignment.assignment_id, assignment.qp_id))
      await uploadFiles(
        { uploadType: 'answer', assignmentId: assignment.assignment_id, courseId: assignment.qp_id, qpId: assignment.qp_id },
        renamed,
        setProgress,
      )
      // Show "reading" at once; the reader itself is started by the upload, so a failure here is harmless.
      await markSolutionUploaded(assignment.assignment_id).catch(() => undefined)
      apiCache.clearPrefix('workflow:')
      onDone()
    } catch (err) {
      onError(`Upload failed: ${(err as Error).message}`)
      setProgress(null)
    }
  }

  return (
    <Card title="Upload the answer key">
      <p className="ga-muted">
        We'll read your key and match each answer to a question on the paper. You review and can edit every answer before grading.
      </p>
      {assignment.solution_status === 'solution_parsed' && (
        <Notice tone="info">A key is already uploaded. Upload a new PDF only if you want to replace it.</Notice>
      )}
      <FileDrop label="Drag & drop the answer key" hint="PDF · model answers or a marking scheme" files={files} onChange={setFiles} onReject={onError} />
      {progress !== null && (
        <div style={{ marginTop: 16 }}>
          <ProgressBar percent={progress} />
          <p className="ga-muted">Uploading… {progress}%</p>
        </div>
      )}
      <div className="ga-row-between" style={{ marginTop: 20 }}>
        <button type="button" className="ga-btn ga-btn-secondary" onClick={onBack}>
          Back
        </button>
        <div style={{ display: 'flex', gap: 8 }}>
          {assignment.solution_status && progress === null && files.length === 0 && (
            <button type="button" className="ga-btn ga-btn-secondary" onClick={onDone}>
              Keep the current key
            </button>
          )}
          <button type="button" className="ga-btn ga-btn-primary" disabled={progress !== null} onClick={upload}>
            Upload &amp; review answers →
          </button>
        </div>
      </div>
    </Card>
  )
}

// ---- Step 4/5: review the rubric (AI draft, or answers matched from the key) ----

const SOLUTION_ERROR_COPY: Record<string, string> = {
  unreadable: "We couldn't read the answers in this PDF. Try again, or upload a clearer copy (a typed PDF works best).",
  no_answers: "We didn't find any answers in this PDF. Check it's the answer key, not the question paper.",
  too_long: 'This answer key is too long to read in one go. Type the model answers in below instead.',
  too_large: 'This PDF is too large to read. Upload a smaller file (under 20 MB).',
  no_match: "None of the key's answers match a question on this paper. Check it's the key for this question paper.",
  timeout: 'Reading the answer key took too long. Try again.',
  internal: 'Something went wrong while reading the answer key. Try again.',
}
const solutionErrorCopy = (e?: SolutionParseError | null) =>
  (e && SOLUTION_ERROR_COPY[e.code]) || e?.message || SOLUTION_ERROR_COPY.internal

const MATCH_PILL: Partial<Record<NonNullable<RubricItem['match']>, { label: string; tone: 'warning' | 'danger' }>> = {
  missing: { label: 'Not found in key', tone: 'danger' },
  whole_question: { label: 'Whole-question answer · check', tone: 'warning' },
  joined_subparts: { label: 'Parts joined · check', tone: 'warning' },
}

/** m:ss for the reading timer. */
const elapsed = (ms: number) => `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`

function RubricStep({
  assignment,
  method,
  onBack,
  onDone,
  onError,
}: {
  assignment: Assignment
  method: GradingMethod
  onBack: () => void
  onDone: () => void
  onError: (m: string) => void
}) {
  const rubric = useAsync((force) => getRubric(assignment.assignment_id, force), [assignment.assignment_id])
  const [items, setItems] = useState<RubricItem[] | null>(null)
  // Defaults come from the teacher's Settings (applied by the API when the method was chosen).
  const [persona, setPersona] = useState<Persona>((assignment.persona as Persona | undefined) ?? 'balanced')
  const [partial, setPartial] = useState(assignment.partial_credit ?? true)
  const [busy, setBusy] = useState(false)
  const [retrying, setRetrying] = useState(false)
  // Approving with questions that have no model answer asks once (decision O3).
  const [confirmMissing, setConfirmMissing] = useState(false)
  // When this screen started waiting for the key (opened, or Try again).
  const [since, setSince] = useState(() => Date.now())

  const standard = method === 'standard'
  const key = rubric.data?.solution
  const keyStatus = standard ? (key?.status ?? null) : null
  const reading = keyStatus === 'solution_parsing'
  const keyFailed = keyStatus === 'solution_parse_failed'
  const rows = items ?? rubric.data?.rubric ?? []
  // Only the AI draft is "generating"; an empty standard rubric is a paper with no questions yet.
  const generating = !standard && rubric.data?.qp_status === 'rubric_generating'
  const total = rows.reduce((s, r) => s + toNumber(r.max_marks), 0)
  const noAnswer = standard ? rows.filter((r) => !(r.standard_answer ?? '').trim()) : []

  // Poll while GradeFlow drafts the rubric or reads the key; fast at first, then back off.
  useEffect(() => {
    if (!(generating || reading) || rubric.loading) return
    const t = window.setTimeout(() => rubric.reload(true), pollDelay(Date.now() - since))
    return () => clearTimeout(t)
  }, [generating, reading, since, rubric])

  const update = (i: number, patch: Partial<RubricItem>) => {
    setConfirmMissing(false)
    setItems(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)))
  }

  async function tryAgain() {
    setRetrying(true)
    try {
      await reparseSolution(assignment.assignment_id)
      setSince(Date.now())
      setItems(null)
      rubric.reload(true)
    } catch (err) {
      onError(`Couldn't read the key again: ${(err as Error).message}`)
    } finally {
      setRetrying(false)
    }
  }

  async function approve() {
    if (noAnswer.length && !confirmMissing) {
      setConfirmMissing(true)
      return
    }
    setBusy(true)
    try {
      if (method === 'ai') await setGradingMethod(assignment.assignment_id, 'ai', { persona, partial_credit: partial })
      // match / answer_confidence are display-only: send the rubric fields.
      await approveRubric(
        assignment.assignment_id,
        rows.map(({ match: _m, answer_confidence: _c, ...r }) => r),
      )
      onDone()
    } catch (err) {
      onError(`Couldn't approve the rubric: ${(err as Error).message}`)
    } finally {
      setBusy(false)
    }
  }

  if (rubric.error) return <LoadError error={rubric.error} onRetry={() => rubric.reload()} />

  const report = key?.report
  return (
    <Card
      title={standard ? 'Review & edit model answers' : 'Tune the AI grader'}
      actions={<Pill>{rows.length} questions · {total} marks</Pill>}
    >
      {!standard && <p className="ga-muted">GradeFlow™ drafted a rubric from your reviewed questions. Adjust it or keep the defaults.</p>}

      {standard && rubric.data && !reading && keyStatus === null && (
        <Notice
          tone="warning"
          action={
            <button type="button" className="ga-btn ga-btn-secondary ga-btn-sm" onClick={onBack}>
              Upload key
            </button>
          }
        >
          No answer key uploaded yet. Upload one to fill in the model answers, or type them in below.
        </Notice>
      )}
      {standard && keyFailed && (
        <Notice
          tone="danger"
          action={
            <div style={{ display: 'flex', gap: 8 }}>
              {key?.reparse_available && (
                <button type="button" className="ga-btn ga-btn-secondary ga-btn-sm" disabled={retrying} onClick={tryAgain}>
                  {retrying ? 'Starting…' : 'Try again'}
                </button>
              )}
              <button type="button" className="ga-btn ga-btn-secondary ga-btn-sm" onClick={onBack}>
                Upload a different PDF
              </button>
            </div>
          }
        >
          {solutionErrorCopy(key?.error)} You can also type the model answers in below.
        </Notice>
      )}
      {standard && keyStatus === 'solution_parsed' && report && (
        <p className="ga-muted">
          Matched {report.matched} of {report.total} questions to an answer in your key.
          {report.extra.length > 0 &&
            ` ${report.extra.length} answer${report.extra.length === 1 ? '' : 's'} in the key didn't match a question (${report.extra.join(', ')}).`}{' '}
          Check each answer, especially the flagged ones, before approving.
        </p>
      )}
      {standard && key?.newer_than_approval && rubric.data?.suggested && (
        <Notice
          tone="info"
          action={
            <button type="button" className="ga-btn ga-btn-secondary ga-btn-sm" onClick={() => setItems(rubric.data?.suggested ?? null)}>
              Use the new key's answers
            </button>
          }
        >
          A new answer key was read after you approved. Grading still uses the approved answers until you approve again.
        </Notice>
      )}

      {generating ? (
        <Spinner label="GradeFlow™ is drafting the rubric…" />
      ) : reading ? (
        <Spinner label={`Reading your answer key… usually under a minute (${elapsed(clock() - since)})`} />
      ) : (
        <div className="ga-list">
          {rows.map((r, i) => {
            const pill = standard && keyStatus === 'solution_parsed' && r.match ? MATCH_PILL[r.match] : undefined
            const lowConfidence = standard && typeof r.answer_confidence === 'number' && r.answer_confidence < LOW_CONFIDENCE
            return (
              <div key={`${qLabel(r)}-${i}`} className="ga-item" style={{ alignItems: 'flex-start' }}>
                <div style={{ flex: 1, minWidth: 220 }}>
                  <div className="ga-item-title" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                    <span>
                      {qLabel(r)}
                      {r.title ? ` · ${r.title}` : ''}
                    </span>
                    {pill && <Pill tone={pill.tone}>{pill.label}</Pill>}
                    {lowConfidence && <Pill tone="warning">Low confidence</Pill>}
                  </div>
                  {standard && (
                    <div className="ga-item-meta" style={{ marginTop: 8 }}>
                      Model answer
                    </div>
                  )}
                  {standard && (
                    <textarea
                      className="ga-textarea"
                      style={{ marginTop: 4 }}
                      value={r.standard_answer ?? ''}
                      placeholder="The answer the grader compares against"
                      onChange={(e) => update(i, { standard_answer: e.target.value })}
                      aria-label={`${qLabel(r)} model answer`}
                    />
                  )}
                  {standard && (
                    <div className="ga-item-meta" style={{ marginTop: 8 }}>
                      Marking notes (optional)
                    </div>
                  )}
                  <textarea
                    className="ga-textarea"
                    style={{ marginTop: standard ? 4 : 8, minHeight: standard ? 56 : undefined }}
                    value={r.criteria ?? ''}
                    placeholder={standard ? 'How marks are awarded, e.g. 1 mark for the method' : 'What earns the marks'}
                    onChange={(e) => update(i, { criteria: e.target.value })}
                    aria-label={`${qLabel(r)} ${standard ? 'marking notes' : 'criteria'}`}
                  />
                </div>
                <div className="ga-field" style={{ width: 90, marginBottom: 0 }}>
                  <label htmlFor={`marks-${i}`}>Marks</label>
                  <input
                    id={`marks-${i}`}
                    type="number"
                    min={0}
                    className="ga-input"
                    value={r.max_marks}
                    onChange={(e) => update(i, { max_marks: toNumber(e.target.value) })}
                  />
                </div>
              </div>
            )
          })}
        </div>
      )}
      {method === 'ai' && (
        <div className="ga-grid-2" style={{ marginTop: 20 }}>
          <div className="ga-field">
            <label>Grading persona</label>
            <div className="ga-tabs">
              {(['balanced', 'strict', 'lenient'] as Persona[]).map((p) => (
                <button key={p} type="button" className={`ga-tab${persona === p ? ' is-active' : ''}`} onClick={() => setPersona(p)}>
                  {p[0].toUpperCase() + p.slice(1)}
                </button>
              ))}
            </div>
          </div>
          <label className="ga-check">
            <input type="checkbox" checked={partial} onChange={(e) => setPartial(e.target.checked)} />
            <span>
              <strong>Partial credit</strong> — award method marks
            </span>
          </label>
        </div>
      )}
      {confirmMissing && noAnswer.length > 0 && (
        <div style={{ marginTop: 16 }}>
          <Notice tone="warning">
            {noAnswer.map(qLabel).join(', ')} {noAnswer.length === 1 ? 'has' : 'have'} no model answer.{' '}
            {noAnswer.length === 1 ? 'It' : 'They'} will be graded from the question and marking notes only, like AI grading.
            Approve anyway, or add the answers first.
          </Notice>
        </div>
      )}
      <div className="ga-row-between" style={{ marginTop: 20 }}>
        <button type="button" className="ga-btn ga-btn-secondary" onClick={onBack}>
          Back
        </button>
        <button
          type="button"
          className="ga-btn ga-btn-primary"
          disabled={busy || generating || reading || rows.length === 0}
          onClick={approve}
        >
          {busy ? 'Saving…' : confirmMissing && noAnswer.length ? 'Approve anyway →' : 'Approve · final verification →'}
        </button>
      </div>
    </Card>
  )
}

// ---- Step 6: final verification (both methods converge) ----

function VerifyStep({
  assignment,
  method,
  pilot,
  go,
  onStarted,
  onError,
}: {
  assignment: Assignment
  method: GradingMethod
  pilot: boolean
  go: (k: StepKey) => void
  onStarted: (started: { triggered: number; waiting: number }) => void
  onError: (m: string) => void
}) {
  const rubric = useAsync((force) => getRubric(assignment.assignment_id, force), [assignment.assignment_id])
  const codes = useAsync((force) => (FEATURES.classCodes && !pilot ? listClassCodes(force) : Promise.resolve([])), [pilot])
  const classCode = (codes.data ?? []).find((c) => c.class_name === assignment.class_name)
  const rubricTotal = (rubric.data?.rubric ?? []).reduce((s, r) => s + toNumber(r.max_marks), 0)
  const status = assignment.qp_status

  const items = useMemo(() => {
    const parsed = status !== undefined && status !== 'upload_requested' && status !== 'qp_uploaded'
    const list: { ok: boolean; title: string; detail: string; step: StepKey }[] = [
      { ok: parsed, title: 'Question paper attached', detail: `${assignment.question_count ?? '–'} questions detected`, step: 'question' },
      { ok: parsed, title: 'Parsed questions reviewed', detail: 'Question text and marks confirmed', step: 'review' },
      { ok: !!assignment.method, title: 'Grading method chosen', detail: method === 'ai' ? 'AI grading · GradeFlow™ rubric' : 'Standard solution · graded against your key', step: 'method' },
    ]
    if (method === 'standard') {
      const key = rubric.data?.solution
      const rows = rubric.data?.rubric ?? []
      const typedIn = rows.length > 0 && rows.every((r) => (r.standard_answer ?? '').trim())
      const read = key?.status === 'solution_parsed'
      list.push({
        ok: read || typedIn,
        title: 'Answer key read',
        detail: read
          ? key?.report
            ? `${key.report.matched} of ${key.report.total} questions matched`
            : 'Read'
          : typedIn
            ? 'Model answers typed in'
            : key?.status === 'solution_parsing'
              ? 'Still reading…'
              : key?.status === 'solution_parse_failed'
                ? "Couldn't be read"
                : 'No key uploaded',
        step: 'solution',
      })
    }
    list.push(
      {
        ok: status === 'rubric_reviewed',
        title: method === 'ai' ? 'Rubric approved' : 'All model answers reviewed',
        detail: status === 'rubric_reviewed' ? 'Approved' : 'Not approved yet',
        step: 'rubric',
      },
    )
    if (assignment.total_marks !== undefined) {
      list.push({
        ok: rubricTotal === assignment.total_marks,
        title: `Marks total = ${assignment.total_marks}`,
        detail: rubricTotal === assignment.total_marks ? 'Matches the paper' : `Currently ${rubricTotal} — adjust the rubric marks`,
        step: 'rubric',
      })
    }
    return list
  }, [assignment, method, status, rubricTotal, rubric.data])

  const done = items.filter((i) => i.ok).length
  const ready = done === items.length



  return (
    <div className="ga-grid-2" style={{ gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr)' }}>
      <Card title="Verify each item">
        <p className="ga-muted">Everything below must check out before grading can start.</p>
        <ul className="ga-checklist">
          {items.map((i) => (
            <li key={i.title} className={i.ok ? 'is-ok' : 'is-warn'}>
              <span className="ga-check-dot">{i.ok ? '✓' : '!'}</span>
              <div style={{ flex: 1 }}>
                <div className="ga-item-title">{i.title}</div>
                <div className="ga-item-meta">{i.detail}</div>
              </div>
              <button type="button" className="ga-btn ga-btn-ghost ga-btn-sm" onClick={() => go(i.step)}>
                {i.ok ? 'View' : 'Fix'}
              </button>
            </li>
          ))}
        </ul>
      </Card>
      <Card title={pilot ? 'Create the assignment' : 'Ready to grade?'}>
        {classCode && (
          <div style={{ marginBottom: 12 }}>
            <Notice tone="info">
              Students in <strong>{classCode.class_name}</strong> join with code <strong style={{ letterSpacing: 1 }}>{classCode.code}</strong>. Share it
              with the class; it's also on your Assignments page.
            </Notice>
          </div>
        )}
        <p className="ga-muted">{ready ? 'All items confirmed.' : `Resolve ${items.length - done} open item(s) to enable.`}</p>
        <ProgressBar percent={(done / items.length) * 100} tone={ready ? 'success' : 'brand'} />
        <p className="ga-muted">
          {done} of {items.length} items confirmed
        </p>
        {pilot ? (
          <>
            <button type="button" className="ga-btn ga-btn-primary" style={{ width: '100%' }} disabled={!ready} onClick={() => go('sheets')}>
              Create assignment → upload answer sheets
            </button>
            <p className="ga-muted" style={{ marginTop: 12 }}>
              Pilot: no due date and no students to wait for. Upload each student’s handwritten sheet next.
            </p>
          </>
        ) : (
          <>
            <GradingReadinessPanel
              assignmentId={assignment.assignment_id}
              setupReady={ready}
              startLabel="Confirm & start grading"
              onStarted={onStarted}
              onError={onError}
            />
            <p className="ga-muted" style={{ marginTop: 12 }}>
              Only papers whose answers the student has fully reviewed are graded. Late papers can be graded later from the
              Grading run page.
            </p>
          </>
        )}
      </Card>
    </div>
  )
}
