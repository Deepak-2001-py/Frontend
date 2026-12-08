// /correctanswer — port of lambda_python_files/correct_questions_answer.py:
// the post-upload correction workspace.
//   Student: getAnswersForCorrection / submitAnswerCorrections (OCR'd answer text)
//   Teacher: getQuestionsForCorrection / submitQuestionCorrections (parsed question
//            text, fanned out to every student's denormalised copy)
import { storage } from '../aws/s3.js'
import config from '../config/index.js'
import { HttpError, isConditionalCheckFailed, badRequest, conflict, forbidden, notFound, reply } from '../lib/errors.js'
import { requireFeature } from '../lib/permissions.js'
import { isoNaive, pyStr, sortBy, truthy } from '../lib/py.js'
import { getRow, studentRows, updateRow } from '../repositories/grading.repository.js'
import * as wf from '../repositories/workflow.repository.js'
import { canManage, firstOwner, ownerResolver } from './ownership.js'
import { PILOT_OFF, isPilotStudentId } from './workflow/pilot.js'
import { pipelineKey } from './upload.service.js'
import { RANK, gradingRows, qpState, rank } from './workflow/context.js'
import { mergeEdits, totalMarks, writeSchemaFiles } from './workflow/qpSchema.js'

/**
 * Once a paper is graded (a summary row exists) or its submission has reached
 * grading_triggered, the answer text is what was marked: the student can no
 * longer rewrite it (e.g. to change an answer before asking for a re-check).
 */
async function answersLocked(studentId, assignmentId) {
  if (!truthy(assignmentId)) return false
  const sub = await wf.getSubmission(assignmentId, studentId)
  if (sub && rank(sub.status) >= RANK.grading_triggered) return true
  return (await studentRows(studentId, { assignmentId, type: 'summary' })).length > 0
}

const keyStr = (v) => pyStr(truthy(v) ? v : '')
const isMissing = (v) => v === undefined || v === null

// Corrected text is stored exactly as written (LaTeX, Markdown, Unicode), after three normalisations:
// Windows line endings → \n, blank lines at the very start and trailing whitespace removed. Anything
// that isn't clean text is refused per item with a reason, never stored (and never crashes the write:
// Postgres rejects \u0000). Same rules in python-backend/functions/corrections.py.
export const MAX_ANSWER_TEXT = 20_000
export const MAX_QUESTION_TEXT = 2_000
// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

/** → { text } or { error } (the error names the field; the caller adds which item). */
export function cleanCorrection(value, { field, max }) {
  if (typeof value !== 'string') return { error: `${field} must be text` }
  if (BAD_CHARS.test(value)) return { error: `${field} has characters that can't be stored (control characters)` }
  const text = value.replace(/\r\n?/g, '\n').replace(/^(?:[ \t]*\n)+/, '').replace(/\s+$/, '')
  if (text.length > max) return { error: `${field} is longer than ${max} characters` }
  return { text }
}

/** is_latex: missing → false; otherwise it must be a real boolean ("false" would read as true). */
function latexFlag(value) {
  if (isMissing(value)) return { value: false }
  if (typeof value === 'boolean') return { value }
  return { error: 'is_latex must be true or false' }
}

/**
 * Every student with rows for this paper, graded or not (a question fix must reach students who
 * haven't been graded yet), with the first teacher_id on their rows for the legacy ownership check.
 */
async function studentsOnPaper(assignmentId, qpId) {
  const assignment = (await wf.getAssignment(assignmentId)) ?? { assignment_id: assignmentId, qp_id: qpId }
  const byStudent = await gradingRows({ ...assignment, assignment_id: assignmentId, qp_id: qpId })
  return [...byStudent].map(([studentId, entry]) => ({
    student_id: studentId,
    teacher_id: firstOwner([entry.summary, ...entry.details].filter(Boolean)),
  }))
}

export async function getAnswersForCorrection(body, caller) {
  const { student_id: studentId, assignment_id: assignmentId, qp_id: qpId } = body
  if (!truthy(studentId) || !truthy(assignmentId)) throw badRequest('student_id and assignment_id are required')
  if (caller.role === 'student' && studentId !== caller.user_id) throw forbidden('You can only view your own answers.')

  const items = await studentRows(studentId, {
    assignmentId,
    type: 'notSummary',
    ...(truthy(qpId) ? { qpId } : {}),
  })

  // A teacher (not admin) may only browse submissions for assignments they own.
  if (caller.role === 'teacher' && !(await canManage(caller, assignmentId, firstOwner(items)))) {
    throw forbidden("This student's answers belong to a different teacher's class.")
  }

  const answers = items.map((item) => ({
    evaluation_id: item.evaluation_id ?? null,
    question_number: item.question_number ?? null,
    subpart: item.subpart ?? null,
    question: item.question ?? null,
    student_answer: item.student_answer ?? null,
    is_latex: item.is_latex ?? false,
    // The student confirmed they left it unanswered (an empty answer that counts as reviewed).
    blank: item.answer_blank === true,
    max_marks: item.max_marks ?? null,
    status: item.status ?? null,
    corrected_by: item.corrected_by ?? null,
    corrected_at: item.corrected_at ?? null,
  }))
  return {
    student_id: studentId,
    assignment_id: assignmentId,
    qp_id: qpId ?? null,
    answers: sortBy(answers, (a) => [keyStr(a.question_number), keyStr(a.subpart)]),
  }
}

/** Student submits corrected answer text; status='corrected' feeds the grading fan-in gate. */
export async function submitAnswerCorrections(body, caller) {
  if (caller.role !== 'student') throw forbidden('Only the student who owns this submission can correct it.')
  // Only the owning student may correct their own answer.
  return applyAnswerCorrections(body, caller, async (existing, evaluationId) =>
    existing.student_id !== caller.user_id ? `evaluation_id ${evaluationId} belongs to a different student.` : null,
  )
}

/**
 * Pilot mode (backend/PILOT_PLAN.md): the pilot user reviews the answers read from a sheet they uploaded
 * for a pilot student, on their own pilot assignment, while the switch is on. Same rules and replies as
 * the student's own corrections; corrected_by is the teacher.
 */
export async function submitPilotAnswerCorrections(body, caller) {
  if (!['teacher', 'admin'].includes(caller.role)) throw forbidden('Only the pilot assignment’s teacher can review these answers.')
  requireFeature('pilot', PILOT_OFF)
  const pilotItems = new Map() // assignment_id → pilot assignment the caller manages, or null
  return applyAnswerCorrections(body, caller, async (existing, evaluationId) => {
    const aId = existing.assignment_id
    if (!pilotItems.has(aId)) {
      const item = await wf.getAssignment(aId)
      pilotItems.set(aId, item?.pilot === true && (await canManage(caller, aId, item.teacher_id)) ? item : null)
    }
    if (!isPilotStudentId(existing.student_id) || !pilotItems.get(aId)) {
      return `evaluation_id ${evaluationId} is not a pilot answer you can review.`
    }
    return null
  })
}

/**
 * Saves answer corrections row by row. `refuse(existing, evaluationId)` returns why the caller may not
 * change that row (an error line), or null. Replies 200, 207 (some refused) or 404 (none saved).
 */
async function applyAnswerCorrections(body, caller, refuse) {
  const { corrections } = body
  if (!Array.isArray(corrections) || !corrections.length) throw badRequest('corrections (non-empty array) is required')

  const updated = []
  const errors = []
  const now = isoNaive()
  const locked = new Map() // student + assignment → answersLocked
  for (const correction of corrections) {
    const c = correction && typeof correction === 'object' ? correction : {}
    const evaluationId = c.evaluation_id
    const questionNumber = c.question_number

    if (!truthy(evaluationId)) {
      errors.push('Missing evaluation_id in correction')
      continue
    }
    if (isMissing(questionNumber)) {
      errors.push(`Missing question_number for evaluation_id ${evaluationId}`)
      continue
    }
    // blank: true = the student confirms they left this question unanswered (saved as an empty answer).
    if (!isMissing(c.blank) && typeof c.blank !== 'boolean') {
      errors.push(`blank must be true or false for evaluation_id ${evaluationId}`)
      continue
    }
    const blank = c.blank === true
    let answer = ''
    if (!isMissing(c.corrected_answer)) {
      const cleaned = cleanCorrection(c.corrected_answer, { field: 'corrected_answer', max: MAX_ANSWER_TEXT })
      if (cleaned.error) {
        errors.push(`${cleaned.error} (evaluation_id ${evaluationId})`)
        continue
      }
      answer = cleaned.text
    }
    if (blank && answer) {
      errors.push(`blank is only for an empty answer (evaluation_id ${evaluationId})`)
      continue
    }
    if (!blank && !answer) {
      errors.push(`corrected_answer is required for evaluation_id ${evaluationId}`)
      continue
    }
    const latex = latexFlag(c.is_latex)
    if (latex.error) {
      errors.push(`${latex.error} (evaluation_id ${evaluationId})`)
      continue
    }
    const isLatex = blank ? false : latex.value
    try {
      const existing = await getRow(evaluationId)
      if (!existing) {
        errors.push(`No record found with evaluation_id ${evaluationId}`)
        continue
      }
      const refused = await refuse(existing, evaluationId)
      if (refused) {
        errors.push(refused)
        continue
      }
      const aId = existing.assignment_id
      const lockKey = `${existing.student_id}|${aId}`
      if (!locked.has(lockKey)) locked.set(lockKey, await answersLocked(existing.student_id, aId))
      if (locked.get(lockKey)) {
        errors.push(`evaluation_id ${evaluationId} has already been graded and can no longer be changed.`)
        continue
      }
      let expression =
        'SET student_answer = :sa, is_latex = :il, answer_blank = :bl, #st = :status, corrected_by = :cb, corrected_at = :ca, updated_at = :ua'
      const values = {
        ':sa': answer,
        ':il': isLatex,
        ':bl': blank,
        ':status': 'corrected',
        ':cb': caller.user_id,
        ':ca': now,
        ':ua': now,
        ':qn': questionNumber,
      }
      if (typeof existing.student_answer === 'string') {
        // Keep the text as read from the paper (once, never overwritten), so grading can tell a small
        // OCR fix from a rewritten answer (the grader flags big changes for teacher review).
        // Same as python-backend/functions/corrections.py.
        expression += ', ocr_answer = if_not_exists(ocr_answer, :ocr)'
        values[':ocr'] = existing.student_answer
      }
      await updateRow(evaluationId, {
        UpdateExpression: expression,
        ConditionExpression: '#qn = :qn',
        ExpressionAttributeNames: { '#st': 'status', '#qn': 'question_number' },
        ExpressionAttributeValues: values,
      })
      updated.push({ evaluation_id: evaluationId, question_number: questionNumber, updated: true, is_latex: isLatex, blank })
    } catch (err) {
      if (isConditionalCheckFailed(err)) errors.push(`No matching question_number ${pyStr(questionNumber)} for evaluation_id ${evaluationId}`)
      else errors.push(`Failed to correct evaluation_id ${evaluationId}: ${err?.message}`)
    }
  }

  const response = {
    message: errors.length ? 'Correction completed with some errors' : 'Correction completed',
    updated_items: updated,
    total_updated: updated.length,
    success: errors.length === 0,
  }
  if (errors.length) response.errors = errors
  if (!updated.length) {
    response.message = 'No answers were corrected'
    return reply(404, response)
  }
  return reply(errors.length ? 207 : 200, response)
}


/**
 * The assignment, when its question paper was parsed on upload and the caller may manage it; else null
 * (migrated papers: their questions live only on the students' rows).
 */
async function storedPaper(assignmentId, qpId, caller) {
  const item = await wf.getAssignment(assignmentId)
  if (!item || item.qp_id !== qpId || !Array.isArray(item.questions) || !item.questions.length) return null
  if (!(await canManage(caller, assignmentId, item.teacher_id))) throw forbidden('This assignment belongs to a different teacher.')
  return item
}

/**
 * Applies text / marks edits to the stored questions (optimistic: questions_version must not have
 * moved; one retry on a lost race), then rewrites the grader's files (D2). → { changed, schema }
 */
async function updateStoredQuestions(paper, corrections, caller) {
  let item = paper
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (qpState(item).qp_status === 'qp_parsing') throw conflict('The question paper is being read again; wait for it to finish.')
    const at = isoNaive()
    const { questions, changed } = mergeEdits(item.questions, corrections, { reviewer: caller.user_id, now: at })
    const version = item.questions_version
    const values = { ':q': questions, ':v1': Number(version ?? 0) + 1, ':t': at, ':u': caller.user_id, ':n': questions.length, ':m': totalMarks(questions) }
    let condition = 'attribute_not_exists(questions_version)'
    if (version !== undefined && version !== null) {
      condition = 'questions_version = :v0'
      values[':v0'] = version
    }
    try {
      await wf.updateAssignment(item.assignment_id, {
        UpdateExpression:
          'SET questions = :q, questions_version = :v1, questions_edited_at = :t, questions_edited_by = :u, question_count = :n, total_marks = :m',
        ConditionExpression: condition,
        ExpressionAttributeValues: values,
      })
    } catch (err) {
      if (!isConditionalCheckFailed(err) || attempt === 1) throw err
      item = await wf.getAssignment(item.assignment_id)
      continue
    }
    let schema
    try {
      schema = await writeSchemaFiles(item, questions)
    } catch {
      // The edit is saved; Confirm writes the files again before anything is graded.
      throw new HttpError(502, "Saved, but the grading files couldn't be updated. Confirm the questions to retry.")
    }
    if (schema.written) {
      await wf.updateAssignment(item.assignment_id, {
        UpdateExpression: 'SET qp_schema_complete = :c, qp_schema_written_at = :t',
        ExpressionAttributeValues: { ':c': schema.complete, ':t': at },
      })
    }
    return { changed, schema }
  }
  throw conflict('The questions changed while saving; reload and try again.')
}

/** One canonical copy of each question's parsed text, so the teacher reviews it once. */
export async function getQuestionsForCorrection(body, caller) {
  if (!['teacher', 'admin'].includes(caller.role)) throw forbidden('Only a teacher or admin can review question text.')
  const { qp_id: qpId, assignment_id: assignmentId } = body
  if (!truthy(qpId) || !truthy(assignmentId)) throw badRequest('qp_id and assignment_id are required')

  // A paper parsed on upload: its stored questions (the source of truth), no student rows needed.
  const paper = await storedPaper(assignmentId, qpId, caller)
  if (paper) {
    const questions = paper.questions.map((q) => ({
      question_number: q.question_number ?? null,
      subpart: q.subpart ?? null,
      question: q.question ?? null,
      is_latex: q.is_latex ?? false,
      max_marks: q.max_marks ?? null,
      ocr_confidence: q.ocr_confidence ?? null,
      question_reviewed: truthy(q.question_reviewed_at),
      question_reviewed_by: q.question_reviewed_by ?? null,
      question_reviewed_at: q.question_reviewed_at ?? null,
    }))
    return { qp_id: qpId, assignment_id: assignmentId, questions }
  }

  let roster = await studentsOnPaper(assignmentId, qpId)
  if (caller.role === 'teacher') {
    const resolve = ownerResolver()
    const allowed = await Promise.all(roster.map((g) => canManage(caller, assignmentId, g.teacher_id, resolve)))
    roster = roster.filter((_, i) => allowed[i])
  }
  if (!roster.length) return { qp_id: qpId, assignment_id: assignmentId, questions: [] }

  const byKey = new Map()
  for (const student of roster) {
    if (!truthy(student.student_id)) continue
    const details = await studentRows(student.student_id, { assignmentId, qpId, type: 'notSummary' })
    for (const item of details) {
      const key = JSON.stringify([pyStr(item.question_number), item.subpart || ''])
      if (!byKey.has(key)) {
        byKey.set(key, {
          question_number: item.question_number ?? null,
          subpart: item.subpart ?? null,
          question: item.question ?? null,
          is_latex: item.question_is_latex ?? false,
          max_marks: item.max_marks ?? null,
          question_reviewed: truthy(item.question_reviewed_at),
          question_reviewed_by: item.question_reviewed_by ?? null,
          question_reviewed_at: item.question_reviewed_at ?? null,
        })
      }
    }
    // One representative student's rows are enough: question text is identical across the class.
    if (byKey.size) break
  }
  const questions = sortBy([...byKey.values()], (q) => [keyStr(q.question_number), keyStr(q.subpart)])
  return { qp_id: qpId, assignment_id: assignmentId, questions }
}

/** Teacher corrects question text; each correction fans out to every student's copy. */
export async function submitQuestionCorrections(body, caller) {
  if (!['teacher', 'admin'].includes(caller.role)) throw forbidden('Only a teacher or admin can correct question text.')
  const { qp_id: qpId, assignment_id: assignmentId, corrections } = body
  if (!truthy(qpId) || !truthy(assignmentId)) throw badRequest('qp_id and assignment_id are required')
  if (!Array.isArray(corrections) || !corrections.length) throw badRequest('corrections (non-empty array) is required')

  // Every correction is checked first; the SAME cleaned text then goes to the stored paper and to
  // every student's copy. A refused correction changes nothing anywhere.
  const errors = []
  const checked = []
  for (const correction of corrections) {
    const c = correction && typeof correction === 'object' ? correction : {}
    const label = pyStr(c.question_number)
    if (isMissing(c.question_number)) {
      errors.push('Missing question_number in correction')
      continue
    }
    let text = null
    if (!isMissing(c.corrected_question)) {
      const cleaned = cleanCorrection(c.corrected_question, { field: 'corrected_question', max: MAX_QUESTION_TEXT })
      if (cleaned.error) {
        errors.push(`${cleaned.error} (question_number ${label})`)
        continue
      }
      text = cleaned.text || null
    }
    const latex = latexFlag(c.is_latex)
    if (latex.error) {
      errors.push(`${latex.error} (question_number ${label})`)
      continue
    }
    const out = { ...c, is_latex: latex.value }
    if (text) out.corrected_question = text
    else delete out.corrected_question
    checked.push(out)
  }

  // Parsed on upload: the stored copy first (text and marks, D5), then any students' rows below.
  const paper = await storedPaper(assignmentId, qpId, caller)
  const stored = paper && checked.length ? await updateStoredQuestions(paper, checked, caller) : null

  const roster = await studentsOnPaper(assignmentId, qpId)
  const resolve = ownerResolver()
  const now = isoNaive()
  const updatedQuestions = []

  for (const c of checked) {
    const questionNumber = c.question_number
    const subpart = c.subpart ?? null
    const text = c.corrected_question
    const isLatex = c.is_latex
    // Marks edits exist only for stored papers (validated by mergeEdits above).
    const marks = stored && Object.hasOwn(c, 'corrected_max_marks') ? c.corrected_max_marks : undefined
    const hasText = Boolean(text)
    if (!hasText && marks === undefined) {
      errors.push(`corrected_question is required for question_number ${pyStr(questionNumber)}`)
      continue
    }

    let recordsUpdated = 0
    for (const student of roster) {
      const studentId = student.student_id
      if (!truthy(studentId)) continue
      // Rows of an assignment the caller doesn't own are skipped, not overwritten.
      if (!(await canManage(caller, assignmentId, student.teacher_id, resolve))) continue
      try {
        const details = await studentRows(studentId, { assignmentId, qpId, questionNumber, type: 'notSummary' })
        for (const item of details) {
          if (truthy(subpart) && item.subpart !== subpart) continue
          const sets = ['question_reviewed_by = :rb', 'question_reviewed_at = :ra', 'updated_at = :ua']
          const values = { ':rb': caller.user_id, ':ra': now, ':ua': now, ':qn': questionNumber }
          if (hasText) {
            sets.unshift('question = :q', 'question_is_latex = :il')
            values[':q'] = text
            values[':il'] = isLatex
          }
          if (marks !== undefined && marks !== null && marks !== '') {
            sets.push('max_marks = :mm')
            values[':mm'] = Number(marks)
          }
          await updateRow(item.evaluation_id, {
            UpdateExpression: `SET ${sets.join(', ')}`,
            ConditionExpression: '#qn = :qn',
            ExpressionAttributeNames: { '#qn': 'question_number' },
            ExpressionAttributeValues: values,
          })
          recordsUpdated += 1
        }
      } catch (err) {
        errors.push(`Failed to update student ${studentId}, question ${pyStr(questionNumber)}: ${err?.message}`)
      }
    }
    updatedQuestions.push({ question_number: questionNumber, subpart, records_updated: recordsUpdated })
  }

  const total = updatedQuestions.reduce((n, q) => n + q.records_updated, 0)
  const response = {
    message: errors.length ? 'Question correction completed with some errors' : 'Question correction completed',
    updated_questions: updatedQuestions,
    total_records_updated: total,
    success: errors.length === 0,
  }
  if (stored) {
    response.stored_updated = stored.changed
    response.schema_written = stored.schema.written
  }
  if (errors.length) response.errors = errors
  if (total === 0 && !stored?.changed) {
    response.message = 'No question records were updated'
    return reply(404, response)
  }
  return reply(errors.length ? 207 : 200, response)
}

// ---- The uploaded answer sheet, to check answers (and blanks) against the paper -----------------

export const SHEET_LINK_TTL = 300

/**
 * A short-lived private link to a student's uploaded answer PDF. A student gets only their own; a
 * teacher only for an assignment they manage; admins any. The link expires in SHEET_LINK_TTL seconds.
 */
export async function getSheetLink(body, caller) {
  const { assignment_id: assignmentId } = body
  if (!truthy(assignmentId)) throw badRequest('assignment_id is required')
  let studentId = body.student_id
  if (caller.role === 'student') {
    if (truthy(studentId) && studentId !== caller.user_id) throw forbidden('You can only view your own answer sheet.')
    studentId = caller.user_id
  } else if (!['teacher', 'admin'].includes(caller.role)) {
    throw forbidden('Not allowed.')
  }
  if (!truthy(studentId)) throw badRequest('student_id is required')
  const item = await wf.getAssignment(assignmentId)
  if (!item) throw notFound('Assignment not found.')
  if (caller.role !== 'student' && !(await canManage(caller, assignmentId, item.teacher_id))) {
    throw forbidden("This answer sheet belongs to a different teacher's class.")
  }
  const bucket = config.storage.pipelineBucket
  if (!bucket) throw new HttpError(503, 'Answer sheets are not available on this server.')
  const key = pipelineKey('student', { root: config.storage.pipelineRoot, assignmentId, qpId: item.qp_id, studentId: pyStr(studentId) })
  try {
    await storage().head(bucket, key)
  } catch {
    throw notFound('No uploaded answer sheet was found for this assignment.')
  }
  return { url: await storage().presignGet(bucket, key, SHEET_LINK_TTL), expires_in: SHEET_LINK_TTL }
}

export const operations = {
  getSheetLink,
  getAnswersForCorrection,
  submitAnswerCorrections,
  submitPilotAnswerCorrections,
  getQuestionsForCorrection,
  submitQuestionCorrections,
}
