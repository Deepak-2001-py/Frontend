import { useEffect, useState, type FormEvent } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useAuth } from '../../auth/AuthContext'
import AlertStack from '../../components/AlertStack'
import AppShell from '../../components/AppShell'
import { DraftRestoreBanner, EditorCard, useCorrectionDrafts, type Draft } from '../../components/correction/CorrectionEditor'
import { draftKey } from '../../lib/draftStore'
import QuestionScroller from '../../components/correction/QuestionScroller'
import PageScope from '../../components/PageScope'
import { useAlerts } from '../../hooks/useAlerts'
import { apiCache } from '../../lib/apiCache'
import { correctionRequest, openAnswerSheet, requireSaved } from '../../lib/correction'
import '../../styles/themes/aesthetic.css'
import '../../styles/pages/student-answer-correction.css'
import { looksLikeMath } from '../../lib/mathText'

interface Answer {
  evaluation_id: string
  question_number: string | number
  subpart?: string
  question?: string
  student_answer?: string
  is_latex?: boolean
  /** Saved as "I left this blank". */
  blank?: boolean
  max_marks?: number | string
  status?: string
}

const LAST_QUERY_KEY = 'lastQuery:answerCorrection'
const getText = (a: Answer) => a.student_answer ?? ''
/** The text differs from what was loaded or last saved. */
const isEdited = (a: Answer, d: Draft | undefined) => !!d && d.text !== getText(a)

const getLatex = (a: Answer) => !!a.is_latex || looksLikeMath(a.student_answer ?? '')
const getBlank = (a: Answer) => a.blank === true
const answerId = (a: Answer) => `${a.evaluation_id}|${a.question_number}|${a.subpart ?? ''}`

/** Saves one answer with the student's own operation, or the pilot user's (backend/PILOT_PLAN.md). */
const saveAnswerWith = (operation: 'submitAnswerCorrections' | 'submitPilotAnswerCorrections') => async (a: Answer, d: Draft, { blank }: { blank: boolean }): Promise<string> => {
  const correction = blank
    ? { evaluation_id: a.evaluation_id, question_number: a.question_number, corrected_answer: '', blank: true }
    : { evaluation_id: a.evaluation_id, question_number: a.question_number, corrected_answer: d.text, is_latex: d.latex }
  // A partly refused reply (207) is a failure for this answer: show the server's reason, not "Saved".
  requireSaved(await correctionRequest<{ success?: boolean; errors?: string[] }>({ operation, corrections: [correction] }))
  apiCache.clearPrefix('answerCorrection:')
  return blank ? 'Saved as left blank.' : 'Saved.'
}

const saveOwnAnswer = saveAnswerWith('submitAnswerCorrections')
const savePilotAnswer = saveAnswerWith('submitPilotAnswerCorrections')

/** A pilot user's sheet to review (backend/PILOT_PLAN.md): a pilot student on their pilot assignment. */
export interface PilotSheet {
  studentId: string
  label: string
  assignmentId: string
  qpId: string
}

/**
 * Review & correct OCR'd answers before grading runs. Reached directly, or
 * from the upload page after a student upload (?assignment_id=&qp_id=). No
 * OCR rows yet means "still processing", which is expected right after upload.
 */
export default function StudentAnswerCorrection() {
  return (
    <PageScope name="student-answer-correction" theme="aesthetic" title="Review Your Answers">
      <AppShell footer={false}>
        <main className="main-content">
          <div className="container">
            <section className="tab-content active" role="tabpanel">
              <AnswerReview />
            </section>
          </div>
        </main>
      </AppShell>
    </PageScope>
  )
}

/**
 * The review panel. A student reviews their own answers (IDs typed or from the upload redirect); with
 * `pilot`, the pilot user reviews one pilot student's sheet (IDs fixed, saved with the pilot operation).
 * Render it inside PageScope name="student-answer-correction" theme="aesthetic" for its styles.
 */
export function AnswerReview({ pilot }: { pilot?: PilotSheet }) {
  const { session } = useAuth()
  const [params] = useSearchParams()
  const { alerts, show, dismiss } = useAlerts(6000)

  const [assignmentId, setAssignmentId] = useState('')
  const [qpId, setQpId] = useState('')
  const [loaded, setLoaded] = useState<{ assignmentId: string; qpId: string } | null>(null)
  const [loading, setLoading] = useState(false)
  const [processing, setProcessing] = useState(false)
  const [savingAll, setSavingAll] = useState(false)
  const { items: answers, drafts, setItems, updateDraft, saveOne, restorable, restoreDrafts, discardDrafts } = useCorrectionDrafts<Answer>({
    getText,
    getLatex,
    getBlank,
    save: pilot ? savePilotAnswer : saveOwnAnswer,
    emptyMessage: "Answer can't be empty.",
    savingMessage: 'Saving…',
    // Unsaved edits are kept on this computer for this student and paper (lib/draftStore.ts).
    draftKey: session?.userId && loaded ? draftKey(session.userId, pilot ? `pilot-answers:${pilot.studentId}` : 'answers', loaded.assignmentId, loaded.qpId) : null,
    itemId: answerId,
  })
  const markCorrected = (a: Answer, d: Draft): Answer => ({ ...a, student_answer: d.text, is_latex: d.latex, blank: d.blank, status: 'corrected' })

  async function runLoad(aId: string, qp: string, force = false) {
    const studentId = pilot ? pilot.studentId : session?.userId
    setLoaded({ assignmentId: aId, qpId: qp })
    setProcessing(false)
    setItems([])
    if (!studentId) {
      show('Could not find your student ID — please log in again.', 'danger')
      return
    }

    setLoading(true)
    try {
      const data = await apiCache.withCache(`answerCorrection:${studentId}:${aId}:${qp}`, force, () =>
        correctionRequest<{ answers?: Answer[] }>({
          operation: 'getAnswersForCorrection',
          student_id: studentId,
          assignment_id: aId,
          qp_id: qp || undefined,
        }),
      )
      if (!pilot) apiCache.set(LAST_QUERY_KEY, { assignmentId: aId, qpId: qp })
      const list = Array.isArray(data?.answers) ? data.answers : []
      if (list.length === 0) setProcessing(true)
      else setItems(list)
    } catch (err) {
      show(`Failed to load your answers: ${(err as Error).message}`, 'danger')
    } finally {
      setLoading(false)
    }
  }

  // Pilot: the sheet is fixed; load it (again when another sheet is picked).
  useEffect(() => {
    if (pilot) void runLoad(pilot.assignmentId, pilot.qpId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pilot?.studentId, pilot?.assignmentId, pilot?.qpId])

  // Prefill from the upload redirect, else restore the last lookup.
  useEffect(() => {
    if (pilot) return
    const aId = params.get('assignment_id')?.trim()
    const qp = params.get('qp_id')?.trim() ?? ''
    const last = apiCache.get<{ assignmentId?: string; qpId?: string }>(LAST_QUERY_KEY)
    const initial = aId
      ? { assignmentId: aId, qpId: qp }
      : last?.assignmentId
        ? { assignmentId: last.assignmentId, qpId: last.qpId ?? '' }
        : null
    if (initial) {
      setAssignmentId(initial.assignmentId)
      setQpId(initial.qpId)
      void runLoad(initial.assignmentId, initial.qpId)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function handleSubmit(e: FormEvent) {
    e.preventDefault()
    if (!assignmentId.trim()) {
      show('Please enter an Assignment ID.', 'danger')
      return
    }
    void runLoad(assignmentId.trim(), qpId.trim())
  }

  async function saveAll() {
    setSavingAll(true)
    try {
      let ok = 0
      const blanks: string[] = []
      for (let i = 0; i < answers.length; i++) {
        // An empty answer is never saved by "Save all": the student confirms it with "I left this blank".
        if (!drafts[i].text.trim() && !(answers[i].status === 'corrected' && drafts[i].blank)) {
          blanks.push(`Q${answers[i].question_number}${answers[i].subpart ?? ''}`)
          continue
        }
        if (answers[i].status === 'corrected' && drafts[i].blank) {
          ok++
          continue
        }
        if (await saveOne(i, markCorrected)) ok++
      }
      const blankNote = blanks.length
        ? ` ${blanks.join(', ')} ${blanks.length === 1 ? 'has' : 'have'} no answer: type it, or press "I left this blank" on ${blanks.length === 1 ? 'it' : 'each'}.`
        : ''
      show(`Saved ${ok} of ${answers.length} answer(s).${blankNote}`, ok === answers.length ? 'success' : 'warning')
    } finally {
      setSavingAll(false)
    }
  }

  const reload = () => loaded && runLoad(loaded.assignmentId, loaded.qpId, true)

  /** The PDF the student uploaded, to check answers (and blanks) against the paper. */
  async function viewSheet() {
    if (!loaded) return
    try {
      await openAnswerSheet(loaded.assignmentId, pilot?.studentId)
    } catch (err) {
      show(`Couldn't open your answer sheet: ${(err as Error).message}`, 'danger')
    }
  }
  const savedCount = answers.filter((a) => a.status === 'corrected').length

  return (
              <div className="card">
                <div className="card-header">
                  <span className="header-icon-badge">
                    <i className="fas fa-pen-ruler" />
                  </span>
                  <h2>{pilot ? `Review ${pilot.label}’s answers` : <>Review &amp; Correct Your Answers</>}</h2>
                  <p>
                    {pilot ? 'This sheet is being read by GradeAnt' : "Your upload is being read by GradeAnt"}'s OCR. Check each answer below and fix anything it misread
                    before grading runs &mdash; use LaTeX (e.g. <code>x^2 + 1</code>, <code>{'\\frac{1}{2}'}</code>) for
                    math, or plain text otherwise.
                  </p>
                </div>
                <div className="card-body">
                  {!pilot && (
                  <form className="form" onSubmit={handleSubmit}>
                    <div className="form-row">
                      <div className="form-group">
                        <label htmlFor="assignment-id">Assignment ID</label>
                        <input
                          type="text"
                          id="assignment-id"
                          className="form-control"
                          placeholder="e.g. assignment456"
                          required
                          value={assignmentId}
                          onChange={(e) => setAssignmentId(e.target.value)}
                        />
                      </div>
                      <div className="form-group">
                        <label htmlFor="qp-id">Question Paper ID</label>
                        <input
                          type="text"
                          id="qp-id"
                          className="form-control"
                          placeholder="e.g. physics_101"
                          value={qpId}
                          onChange={(e) => setQpId(e.target.value)}
                        />
                      </div>
                    </div>
                    <div className="form-actions">
                      <button type="submit" className="btn btn-primary" disabled={loading}>
                        <i className="fas fa-magnifying-glass" /> Load my answers
                      </button>
                    </div>
                  </form>
                  )}

                  {loading && (
                    <div className="loader-container" style={{ display: 'block' }}>
                      <div className="loader" />
                      <p className="scan-progress">Loading {pilot ? 'the' : 'your'} answers&hellip;</p>
                    </div>
                  )}

                  <AlertStack alerts={alerts} onDismiss={dismiss} />

                  {restorable && (
                    <DraftRestoreBanner count={restorable.items.length} savedAt={restorable.savedAt} onRestore={restoreDrafts} onDiscard={discardDrafts} />
                  )}

                  {processing && (
                    <div className="processing-state" style={{ display: 'block' }}>
                      <i className="fas fa-hourglass-half" />
                      <h4>Still processing your upload</h4>
                      <p>
                        GradeAnt hasn't finished reading this submission yet. This usually takes a minute or two after
                        upload.
                      </p>
                      <button type="button" className="btn btn-secondary" onClick={reload}>
                        <i className="fas fa-rotate" /> Check again
                      </button>
                    </div>
                  )}

                  {answers.length > 0 && (
                    <div className="result-container" style={{ display: 'block' }}>
                      <div className="correction-toolbar">
                        <h4>{pilot ? `${pilot.label}’s answers` : 'Your answers'}</h4>
                        <span className="correction-count">
                          {answers.length} question{answers.length === 1 ? '' : 's'}
                        </span>
                        <button type="button" className="btn btn-secondary" onClick={() => void viewSheet()}>
                          <i className="fas fa-file-pdf" /> {pilot ? 'View the answer sheet' : 'View my answer sheet'}
                        </button>
                      </div>

                      <QuestionScroller
                        labels={answers.map((a) => `Q${a.question_number}${a.subpart ?? ''}`)}
                        states={answers.map((a, i) => (isEdited(a, drafts[i]) ? 'edited' : a.status === 'corrected' ? 'saved' : 'todo'))}
                        renderItem={(i) => {
                          const a = answers[i]
                          return (
                            <EditorCard
                              stacked
                              label={`Q${a.question_number}${a.subpart ?? ''}`}
                              done={a.status === 'corrected'}
                              edited={isEdited(a, drafts[i])}
                              doneLabel="Corrected"
                              maxMarks={a.max_marks}
                              question={a.question || 'Question text not available yet'}
                              editorLabel={pilot ? 'Answer' : 'Your answer'}
                              saveLabel="Save this answer"
                              draft={drafts[i]}
                              onChange={(patch) => updateDraft(i, patch)}
                              onSave={() => void saveOne(i, markCorrected)}
                              onConfirmBlank={() => void saveOne(i, markCorrected, { blank: true })}
                              onViewSheet={() => void viewSheet()}
                            />
                          )
                        }}
                      />

                      <div className="finalize-panel">
                        <div className="finalize-summary">
                          <div className="finalize-title">Submit corrections</div>
                          <div className={`finalize-count${savedCount === answers.length ? ' all-done' : ''}`}>
                            {savedCount} / {answers.length} saved
                          </div>
                        </div>
                        <p className="finalize-note">
                          Save each answer you edit, or use "Save all" once you're done reviewing every question.
                        </p>
                        <div className="form-actions">
                          <button type="button" className="btn btn-secondary" onClick={reload}>
                            <i className="fas fa-rotate" /> Reload
                          </button>
                          <button type="button" className="btn btn-primary" disabled={savingAll} onClick={saveAll}>
                            {savingAll ? (
                              'Saving all…'
                            ) : (
                              <>
                                <i className="fas fa-check-double" /> Save all corrections
                              </>
                            )}
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>
  )
}
