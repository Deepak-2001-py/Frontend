// Teacher: create assignment → review parsed questions → choose AI or standard
// grading → rubric → verify → start grading (wireframe §13).
import { randomUUID } from 'node:crypto'
import { triggerGrading } from '../../aws/lambda.js'
import { storage } from '../../aws/s3.js'
import { sendQpParse } from '../../aws/sqs.js'
import config from '../../config/index.js'
import { HttpError, badRequest, conflict, isConditionalCheckFailed } from '../../lib/errors.js'
import { num, pyStr, sortBy, trunc, truthy } from '../../lib/py.js'
import * as wf from '../../repositories/workflow.repository.js'
import { enqueueJob } from '../jobs.service.js'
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
  storedQuestions,
  required,
  requireRole,
  userSettings,
  usersById,
} from './context.js'
import { marksComplete, totalMarks, writeSchemaFiles } from './qpSchema.js'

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
  const [title, className] = required(body, 'title', 'class_name')
  const assignmentId = `A-${shortId()}`
  const item = {
    assignment_id: assignmentId,
    qp_id: `QP-${shortId()}`,
    title: trunc(pyStr(title), 200),
    class_name: trunc(pyStr(className), 100),
    teacher_id: caller.user_id,
    qp_status: 'qp_uploaded',
    content_status: 'published',
    grades_status: 'not_started',
    created_at: now(),
  }
  if (truthy(body.due_at)) item.due_at = pyStr(body.due_at)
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
    reparse_available: config.drivers.qpParse === 'sqs' && Boolean(config.qpParse.queueUrl),
    qp_parsed_at: item.qp_parsed_at ?? null,
  }
}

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
    expression += ', qp_status = :s REMOVE rubric'
    values[':s'] = status
  }
  await wf.updateAssignment(assignmentId, {
    UpdateExpression: expression,
    ExpressionAttributeNames: { '#m': 'method' },
    ExpressionAttributeValues: values,
  })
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

export async function getRubric(body, caller) {
  requireRole(caller, 'teacher', 'admin')
  const [assignmentId] = required(body, 'assignment_id')
  const item = await loadAssignment(assignmentId, caller)
  const status = item.qp_status ?? null
  if (truthy(item.rubric)) return { qp_status: status, rubric: item.rubric }
  if (status === 'rubric_generating') return { qp_status: status, rubric: [] }
  return { qp_status: status, rubric: defaultRubric(await questions(item)) }
}

export async function approveRubric(body, caller) {
  requireRole(caller, 'teacher', 'admin')
  const [assignmentId, rubric] = required(body, 'assignment_id', 'rubric')
  await loadAssignment(assignmentId, caller)
  if (!Array.isArray(rubric) || !rubric.length) throw badRequest('rubric must be a non-empty list.')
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
    return item
  })
  await wf.updateAssignment(assignmentId, {
    UpdateExpression: 'SET rubric = :r, qp_status = :s, rubric_reviewed_at = :t, rubric_reviewed_by = :u',
    ExpressionAttributeValues: { ':r': clean, ':s': 'rubric_reviewed', ':t': now(), ':u': caller.user_id },
  })
  return { qp_status: 'rubric_reviewed' }
}

/** Teacher side of the fan-in gate: every corrected submission is graded now. */
export async function startGrading(body, caller) {
  requireRole(caller, 'teacher', 'admin')
  const [assignmentId] = required(body, 'assignment_id')
  const item = await loadAssignment(assignmentId, caller)
  if (item.qp_status !== 'rubric_reviewed') throw conflict('Approve the rubric before grading starts.')
  const byStudent = await gradingRows(item)
  let triggered = 0
  for (const [studentId, entry] of byStudent) {
    if (derivedStatus(entry) !== 'corrected') continue
    await putSubmissionStatus(assignmentId, studentId, 'grading_triggered')
    await triggerGrading({
      assignment_id: item.assignment_id,
      qp_id: item.qp_id,
      student_id: studentId,
      method: item.method ?? null,
      persona: item.persona ?? 'balanced',
      partial_credit: item.partial_credit ?? true,
      rubric: item.rubric ?? [],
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
  return { ok: true, triggered }
}
