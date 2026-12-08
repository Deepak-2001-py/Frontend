// Teacher: create assignment → review parsed questions → choose AI or standard
// grading → rubric → verify → start grading (wireframe §13).
import { randomUUID } from 'node:crypto'
import { triggerGrading } from '../../aws/lambda.js'
import { storage } from '../../aws/s3.js'
import { sendQpParse, sendSolutionParse } from '../../aws/sqs.js'
import config from '../../config/index.js'
import { HttpError, badRequest, conflict, isConditionalCheckFailed } from '../../lib/errors.js'
import { num, pyStr, sortBy, trunc, truthy } from '../../lib/py.js'
import * as wf from '../../repositories/workflow.repository.js'
import { enqueueJob } from '../jobs.service.js'
import { pilotActive, requirePilot } from './pilot.js'
import {
  PERSONAS,
  assignmentView,
  derivedStatus,
  enrolledStudents,
  gradingRows,
  loadAssignment,
  marksTotal,
  myAssignments,
  now,
  putSubmissionStatus,
  qpState,
  questions,
  solutionState,
  storedQuestions,
  required,
  requireRole,
  userSettings,
  usersById,
} from './context.js'
import { gradingGate, readiness } from './dueDates.js'
import { marksComplete, totalMarks, writeSchemaFiles } from './qpSchema.js'
import {
  MAX_ANSWER,
  MAX_RUBRIC_BYTES,
  matchAnswers,
  rubricWithAnswers,
  solutionKey,
  writePendingRubric,
  writeRubricFiles,
} from './solutionSchema.js'

const shortId = () => randomUUID().replace(/-/g, '').slice(0, 10)

export async function listAssignments(body, caller) {
  requireRole(caller, 'teacher', 'admin')
  const items = await myAssignments(caller)
  const users = items.length ? await usersById() : new Map()
  const out = []
  for (const item of sortBy(items, (a) => a.created_at ?? '', { reverse: true })) {
    const view = await assignmentView(item)
    const enrolled = enrolledStudents(item, users).length
    if (enrolled) view.enrolled = enrolled
    out.push(view)
  }
  return { assignments: out }
}

export async function getAssignment(body, caller) {
  requireRole(caller, 'teacher', 'admin')
  const [assignmentId] = required(body, 'assignment_id')
  const item = await loadAssignment(assignmentId, caller)
  const view = await assignmentView(item)
  const enrolled = enrolledStudents(item, await usersById()).length
  if (enrolled) view.enrolled = enrolled
  return view
}

export async function createAssignment(body, caller) {
  requireRole(caller, 'teacher', 'admin')
  // Pilot (features.pilot; backend/PILOT_PLAN.md): never shown to students (content_status 'pilot'),
  // the class is only a label (default "Pilot") and there is no due date.
  const pilot = body.pilot === true
  if (pilot) requirePilot()
  const [title] = required(body, 'title')
  const className = pilot ? (truthy(body.class_name) ? body.class_name : 'Pilot') : required(body, 'class_name')[0]
  const assignmentId = `A-${shortId()}`
  const item = {
    assignment_id: assignmentId,
    qp_id: `QP-${shortId()}`,
    title: trunc(pyStr(title), 200),
    class_name: trunc(pyStr(className), 100),
    teacher_id: caller.user_id,
    qp_status: 'qp_uploaded',
    content_status: pilot ? 'pilot' : 'published',
    grades_status: 'not_started',
    created_at: now(),
  }
  if (pilot) item.pilot = true
  else if (truthy(body.due_at)) item.due_at = pyStr(body.due_at)
  await wf.putAssignment(item)
  return { assignment_id: assignmentId, qp_id: item.qp_id }
}

export async function getParsedQuestions(body, caller) {
  requireRole(caller, 'teacher', 'admin')
  const [assignmentId] = required(body, 'assignment_id')
  const item = await loadAssignment(assignmentId, caller)
  const stored = storedQuestions(item)
  const qs = stored ?? (await questions(item))
  return {
    ...qpState(item, qs.length > 0),
    questions: qs,
    paper_total: marksTotal(qs),
    source: stored ? 'qp_parse' : qs.length ? 'grading_rows' : null,
    marks_complete: stored ? marksComplete(item.questions) : qs.length > 0,
    // D5: text and marks can be edited; adding / removing questions isn't offered.
    editable_structure: false,
    reparse_available: reparseAvailable(),
    qp_parsed_at: item.qp_parsed_at ?? null,
  }
}

const reparseAvailable = () => config.drivers.qpParse === 'sqs' && Boolean(config.qpParse.queueUrl)

// States the paper can still be (re)read in (python-backend/QP_PARSE_PLAN.md §1.4).
const PARSEABLE = ['qp_uploaded', 'qp_parsing', 'qp_parsed', 'qp_parse_failed']

/** Marks the paper as being read and clears an old error, only from one of the `from` states. */
async function startParse(item, from) {
  const values = { ':qp': item.qp_id, ':s': 'qp_parsing', ':t': now() }
  from.forEach((status, i) => {
    values[`:f${i}`] = status
  })
  try {
    await wf.updateAssignment(item.assignment_id, {
      UpdateExpression: 'SET qp_status = :s, qp_parse_requested_at = :t REMOVE qp_parse_error',
      ConditionExpression: `qp_id = :qp AND qp_status IN (${from.map((_, i) => `:f${i}`).join(', ')})`,
      ExpressionAttributeValues: values,
    })
    return true
  } catch (err) {
    if (isConditionalCheckFailed(err)) return false
    throw err
  }
}

/**
 * The web app calls this right after the question paper's PUT succeeds, so the screen shows
 * "reading…" at once. The worker (S3 event) stays the authority on the result. It never moves a
 * parsed paper back to parsing: the worker may already have finished.
 */
export async function markQpUploaded(body, caller) {
  requireRole(caller, 'teacher', 'admin')
  const [assignmentId] = required(body, 'assignment_id')
  const item = await loadAssignment(assignmentId, caller)
  const started = await startParse(item, ['qp_uploaded', 'qp_parse_failed'])
  return { ok: true, qp_status: started ? 'qp_parsing' : (item.qp_status ?? 'qp_uploaded') }
}

/** "Try again": the jsonifier reads the already-uploaded PDF again (D3: an SQS message). */
export async function reparseQuestionPaper(body, caller) {
  requireRole(caller, 'teacher', 'admin')
  const [assignmentId] = required(body, 'assignment_id')
  const item = await loadAssignment(assignmentId, caller)
  if (config.drivers.qpParse !== 'sqs' || !config.qpParse.queueUrl) throw new HttpError(503, "Re-reading isn't set up on this server; upload the PDF again.")
  const locked = 'The questions are locked: the rubric or grading has already started.'
  if (!PARSEABLE.includes(item.qp_status ?? 'qp_uploaded')) throw conflict(locked)
  if (config.storage.uploadLayout === 'pipeline' && config.storage.pipelineBucket) {
    const root = config.storage.pipelineRoot
    const pdf = `${root}/teachers/QP_Rubric/${item.assignment_id}__${item.qp_id}/QP_pdfs/${item.qp_id}.pdf`
    try {
      await storage().head(config.storage.pipelineBucket, pdf)
    } catch {
      throw conflict('Upload the question paper first.')
    }
  }
  // Status first: a parsed paper would otherwise be skipped as a repeat delivery of the same PDF.
  if (!(await startParse(item, PARSEABLE))) throw conflict(locked)
  await sendQpParse(item.assignment_id, item.qp_id)
  return { ok: true, qp_status: 'qp_parsing' }
}

function missingForConfirm(stored) {
  const label = (q) => `Q${q.question_number}${q.subpart ?? ''}`
  const noText = stored.filter((q) => !truthy(q.question) || !pyStr(q.question).trim()).map(label)
  const noMarks = stored.filter((q) => !(typeof q.max_marks === 'number' && q.max_marks > 0)).map(label)
  const parts = []
  if (noText.length) parts.push(`add the text of ${noText.join(', ')}`)
  if (noMarks.length) parts.push(`add marks for ${noMarks.join(', ')}`)
  return parts.length ? `Before confirming, ${parts.join(' and ')}.` : null
}

export async function confirmQuestions(body, caller) {
  requireRole(caller, 'teacher', 'admin')
  const [assignmentId] = required(body, 'assignment_id')
  const item = await loadAssignment(assignmentId, caller)
  if (qpState(item).qp_status === 'qp_parsing') throw conflict('The question paper is still being read.')
  const stored = Array.isArray(item.questions) && item.questions.length ? item.questions : null
  const qs = await questions(item)
  if (!qs.length) throw conflict('No parsed questions yet — they appear once the first answers are processed.')
  let expression = 'SET questions_confirmed_at = :t, question_count = :n, total_marks = :m, qp_status = if_not_exists(qp_status, :s)'
  const values = { ':t': now(), ':n': qs.length, ':m': marksTotal(qs), ':s': 'qp_parsed' }
  if (stored) {
    const missing = missingForConfirm(stored)
    if (missing) throw conflict(missing)
    // D2: the grader's files are written here, before confirming, so a failure is visible.
    let written
    try {
      written = await writeSchemaFiles(item, stored)
    } catch {
      throw new HttpError(502, "The grading files couldn't be written. Please try again.")
    }
    if (written.written) {
      expression += ', qp_schema_complete = :c, qp_schema_written_at = :t'
      values[':c'] = written.complete
    }
    values[':m'] = totalMarks(stored)
  }
  await wf.updateAssignment(assignmentId, { UpdateExpression: expression, ExpressionAttributeValues: values })
  return { ok: true }
}

export async function setGradingMethod(body, caller) {
  requireRole(caller, 'teacher', 'admin')
  const [assignmentId, method] = required(body, 'assignment_id', 'method')
  if (method !== 'ai' && method !== 'standard') throw badRequest("method must be 'ai' or 'standard'.")
  const item = await loadAssignment(assignmentId, caller)
  const paper = qpState(item, Boolean(storedQuestions(item)))
  if (paper.qp_status === 'qp_parsing') throw conflict('The question paper is still being read.')
  if (paper.qp_status === 'qp_parse_failed' && !storedQuestions(item)) throw conflict("The question paper couldn't be read yet.")
  const defaults = userSettings(caller.user)
  const persona = [body.persona, item.persona, defaults.default_persona].find(truthy) ?? defaults.default_persona
  if (!PERSONAS.includes(persona)) throw badRequest(`persona must be one of ${PERSONAS.join(', ')}.`)
  const partial = Object.hasOwn(body, 'partial_credit')
    ? truthy(body.partial_credit)
    : Object.hasOwn(item, 'partial_credit')
      ? truthy(item.partial_credit)
      : defaults.partial_credit

  const changedMethod = item.method !== method
  let status = item.qp_status ?? 'qp_parsed'
  let expression = 'SET #m = :m, persona = :p, partial_credit = :pc'
  const values = { ':m': method, ':p': persona, ':pc': partial }
  if (changedMethod) {
    // A new method means a new rubric: AI drafts one in the background,
    // standard starts from the questions for the teacher to fill in.
    status = method === 'ai' ? 'rubric_generating' : 'rubric_generated'
    expression += ', qp_status = :s REMOVE rubric, rubric_file_written'
    values[':s'] = status
  }
  await wf.updateAssignment(assignmentId, {
    UpdateExpression: expression,
    ExpressionAttributeNames: { '#m': 'method' },
    ExpressionAttributeValues: values,
  })
  if (changedMethod && storedQuestions(item)) {
    // The old approval must never be graded: the grader ignores a "pending" file. Best effort: the
    // DB no longer says rubric_reviewed, so Start grading is refused until the teacher approves again.
    try {
      await writePendingRubric(item)
    } catch (err) {
      console.error(JSON.stringify({ level: 'error', msg: 'pending rubric file not written', assignmentId, error: err?.name }))
    }
  }
  if (changedMethod && method === 'ai') await enqueueJob({ type: 'draftRubric', assignment_id: assignmentId })
  return { qp_status: status }
}

export function defaultRubric(qs) {
  return qs.map((q) => ({
    question_number: q.question_number,
    subpart: q.subpart ?? null,
    title: trunc(q.question || '', 80),
    max_marks: num(q.max_marks),
    criteria: '',
  }))
}

/** The answer key's state for the rubric screen (SOLUTION_PARSE_PLAN.md §1.5). */
function solutionView(item, qs) {
  const { solution_status: status, solution_parse_error: error } = solutionState(item)
  const answers = Array.isArray(item.model_answers) ? item.model_answers : null
  const parsedAt = item.solution_parsed_at ?? null
  const reviewedAt = item.rubric_reviewed_at ?? null
  return {
    status,
    error,
    parsed_at: parsedAt,
    report: answers && qs.length ? matchAnswers(qs, answers).report : null,
    newer_than_approval: Boolean(answers && parsedAt && reviewedAt && item.qp_status === 'rubric_reviewed' && parsedAt > reviewedAt),
    reparse_available: reparseAvailable(),
  }
}

export async function getRubric(body, caller) {
  requireRole(caller, 'teacher', 'admin')
  const [assignmentId] = required(body, 'assignment_id')
  const item = await loadAssignment(assignmentId, caller)
  const status = item.qp_status ?? null
  const qs = await questions(item)
  const solution = solutionView(item, qs)
  const answers = item.method === 'standard' && Array.isArray(item.model_answers) ? item.model_answers : null
  if (truthy(item.rubric)) {
    const out = { qp_status: status, rubric: item.rubric, solution }
    // A key read after the approval: offered, never applied on its own (the approved snapshot keeps grading).
    if (answers && solution.newer_than_approval) out.suggested = rubricWithAnswers(item.rubric, qs, answers)
    return out
  }
  if (status === 'rubric_generating') return { qp_status: status, rubric: [], solution }
  const base = defaultRubric(qs)
  return { qp_status: status, rubric: answers ? rubricWithAnswers(base, qs, answers) : base, solution }
}

export async function approveRubric(body, caller) {
  requireRole(caller, 'teacher', 'admin')
  const [assignmentId, rubric] = required(body, 'assignment_id', 'rubric')
  const assignment = await loadAssignment(assignmentId, caller)
  if (!Array.isArray(rubric) || !rubric.length) throw badRequest('rubric must be a non-empty list.')
  const withAnswers = assignment.method === 'standard' // decision O6: model answers only for the standard method
  const clean = rubric.map((r) => {
    if (!r || typeof r !== 'object' || Array.isArray(r) || r.question_number === undefined || r.question_number === null || r.question_number === '') {
      throw badRequest('Every rubric item needs a question_number.')
    }
    const marks = num(r.max_marks, -1)
    if (!(marks >= 0)) throw badRequest(`Invalid max_marks for Q${pyStr(r.question_number)}.`)
    // (subpart is dropped when empty, as workflow.py's _to_dynamo did.)
    const item = {
      question_number: r.question_number,
      title: trunc(pyStr(truthy(r.title) ? r.title : ''), 200),
      max_marks: marks,
      criteria: trunc(pyStr(truthy(r.criteria) ? r.criteria : ''), 4000),
    }
    if (truthy(r.subpart)) item.subpart = r.subpart
    if (withAnswers && truthy(r.standard_answer)) item.standard_answer = trunc(pyStr(r.standard_answer), MAX_ANSWER)
    return item
  })
  if (Buffer.byteLength(JSON.stringify(clean)) > MAX_RUBRIC_BYTES) throw badRequest('The rubric is too long to store.')
  const version = num(assignment.rubric_version, 0) + 1
  // The grader's file first (like confirmQuestions): a failure is visible and nothing is approved.
  let written
  try {
    written = await writeRubricFiles(assignment, storedQuestions(assignment), clean, { version, method: withAnswers ? 'standard' : 'ai' })
  } catch {
    throw new HttpError(502, "The grading files couldn't be written. Please try again.")
  }
  await wf.updateAssignment(assignmentId, {
    UpdateExpression:
      'SET rubric = :r, qp_status = :s, rubric_reviewed_at = :t, rubric_reviewed_by = :u, rubric_version = :v, rubric_file_written = :w',
    ExpressionAttributeValues: { ':r': clean, ':s': 'rubric_reviewed', ':t': now(), ':u': caller.user_id, ':v': version, ':w': written },
  })
  return { qp_status: 'rubric_reviewed' }
}

/**
 * The web app calls this right after the answer key's PUT, so the rubric screen shows "reading…" at
 * once. The worker stays the authority; a parsed key is never moved back (the worker may be done).
 */
export async function markSolutionUploaded(body, caller) {
  requireRole(caller, 'teacher', 'admin')
  const [assignmentId] = required(body, 'assignment_id')
  const item = await loadAssignment(assignmentId, caller)
  try {
    await wf.updateAssignment(assignmentId, {
      UpdateExpression: 'SET solution_status = :s, solution_parse_requested_at = :t REMOVE solution_parse_error',
      // (<> is true when the field is missing, in DynamoDB and in the Postgres translator alike.)
      ConditionExpression: 'qp_id = :qp AND solution_status <> :parsed',
      ExpressionAttributeValues: { ':s': 'solution_parsing', ':t': now(), ':qp': item.qp_id, ':parsed': 'solution_parsed' },
    })
    return { ok: true, solution_status: 'solution_parsing' }
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err
    return { ok: true, solution_status: item.solution_status ?? null }
  }
}

/** "Try again" for the answer key: the jsonifier reads the uploaded key again (an SQS message). */
export async function reparseSolution(body, caller) {
  requireRole(caller, 'teacher', 'admin')
  const [assignmentId] = required(body, 'assignment_id')
  const item = await loadAssignment(assignmentId, caller)
  if (!reparseAvailable()) throw new HttpError(503, "Re-reading isn't set up on this server; upload the answer key again.")
  if (config.storage.uploadLayout === 'pipeline' && config.storage.pipelineBucket) {
    try {
      await storage().head(config.storage.pipelineBucket, solutionKey(item.assignment_id, item.qp_id))
    } catch {
      throw conflict('Upload the answer key first.')
    }
  }
  // Status first: a parsed key would otherwise be skipped as a repeat delivery of the same PDF.
  await wf.updateAssignment(assignmentId, {
    UpdateExpression: 'SET solution_status = :s, solution_parse_requested_at = :t REMOVE solution_parse_error',
    ConditionExpression: 'qp_id = :qp',
    ExpressionAttributeValues: { ':s': 'solution_parsing', ':t': now(), ':qp': item.qp_id },
  })
  await sendSolutionParse(item.assignment_id, item.qp_id)
  return { ok: true, solution_status: 'solution_parsing' }
}

/** Teacher side of the fan-in gate: every corrected submission is graded now. */
export async function startGrading(body, caller) {
  requireRole(caller, 'teacher', 'admin')
  const [assignmentId] = required(body, 'assignment_id')
  const item = await loadAssignment(assignmentId, caller)
  if (item.qp_status !== 'rubric_reviewed') throw conflict('Approve the rubric before grading starts.')
  // Only after the due date, and only when a paper is ready: otherwise nothing changes (dueDates.js).
  gradingGate(item, await readiness(item))
  const byStudent = await gradingRows(item)
  let triggered = 0
  // Students whose answers are read but not all reviewed yet: not graded now, but counted, so the
  // teacher is told instead of them being skipped silently.
  let waiting = 0
  // Pilot (backend/PILOT_PLAN.md): the pilot user pressing Grade is the review; sheets read but not
  // saved are graded as read.
  const pilot = pilotActive(item)
  for (const [studentId, entry] of byStudent) {
    const status = derivedStatus(entry)
    if (status === 'ocr_done' && !pilot) waiting += 1
    if (status !== 'corrected' && !(pilot && status === 'ocr_done')) continue
    await putSubmissionStatus(assignmentId, studentId, 'grading_triggered')
    await triggerGrading({
      assignment_id: item.assignment_id,
      qp_id: item.qp_id,
      student_id: studentId,
      method: item.method ?? null,
      persona: item.persona ?? 'balanced',
      partial_credit: item.partial_credit ?? true,
      // Model answers stay out of the message (they reach the grader through the approved rubric file).
      rubric: (item.rubric ?? []).map(({ standard_answer: _, ...r }) => r),
      // Only when approveRubric wrote that file: the grader then waits for a file at least this new.
      ...(item.rubric_file_written === true ? { rubric_version: item.rubric_version } : {}),
    })
    triggered += 1
  }
  let expression = 'SET grading_started_at = :t'
  const values = { ':t': now() }
  // Re-grading after publish keeps the assignment "published"; students keep
  // their grades until the teacher publishes again (→ published_revised).
  if (item.grades_status !== 'published') {
    expression += ', grades_status = :g'
    values[':g'] = triggered ? 'teacher_reviewing' : 'ai_graded'
  }
  await wf.updateAssignment(assignmentId, { UpdateExpression: expression, ExpressionAttributeValues: values })
  return { ok: true, triggered, waiting }
}
