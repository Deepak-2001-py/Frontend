// Parsed question papers on the API side (python-backend/QP_PARSE_PLAN.md §1.3, Group 4).
// Twin of python-backend/gradeant_common/pipeline/qp_schema.py; tests/fixtures/qp_schema/mixed.json
// pins both to the same output.
//
// The stored list (assignments item.questions) is the source of truth. The S3 files the pipeline
// reads are derived from it here and written when the teacher edits or confirms the questions:
//   <root>/teachers/QP_Rubric/<aid>__<qp>/QP_schemas/QP_schemas_answers/<qp>_schema_answer.txt
//   <root>/teachers/{QP_Rubric,QPRubricWithAnswers}/<aid>__<qp>/QP_schemas/QP_schemas_json/<qp>_schema.json
// The grader file gets the real questions only once every mark is known; until then a placeholder
// with no questions, so nothing is graded without marks.
import config from '../../config/index.js'
import { storage } from '../../aws/s3.js'
import { badRequest } from '../../lib/errors.js'

export const MAX_TEXT = 2000
export const MAX_MARKS = 1000
export const MARKS_PENDING = { questions: [], status: 'marks_pending' }

const QNUM = /^[0-9]{1,3}[A-Za-z]?$/
const SUBPART = /^(?:[a-z]{1,2}|[ivx]{1,5})$/
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

export function cleanText(value) {
  if (typeof value !== 'string') throw badRequest('Question text must be a string.')
  const text = value.replace(CONTROL, '').trim()
  if (text.length > MAX_TEXT) throw badRequest(`Question text is longer than ${MAX_TEXT} characters.`)
  return text
}

export function normQuestionNumber(value) {
  if (typeof value === 'boolean') throw badRequest('Bad question number.')
  if (typeof value === 'number' && Number.isInteger(value)) value = String(value)
  if (typeof value !== 'string') throw badRequest('Bad question number.')
  value = value.trim().replace(/[.)]+$/, '').replace(/^[Qq]+/, '').trim()
  if (!QNUM.test(value)) throw badRequest(`Bad question number ${JSON.stringify(value.slice(0, 20))}.`)
  return value
}

export function normSubpart(value) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw badRequest('Bad subpart.')
  value = value.trim().replace(/^\(+|\)+$/g, '').replace(/[.)]+$/, '').trim().toLowerCase()
  if (!value) return null
  if (!SUBPART.test(value)) throw badRequest(`Bad subpart ${JSON.stringify(value.slice(0, 20))}.`)
  return value
}

/** A number in [0, MAX_MARKS], or null (the teacher fills it in before confirming). */
export function normMarks(value) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value === 'boolean') throw badRequest('Bad marks value.')
  const n = typeof value === 'string' ? Number(value.trim()) : value
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > MAX_MARKS) {
    throw badRequest('Marks must be a number between 0 and 1000.')
  }
  return n
}

const isNumber = (v) => typeof v === 'number' && Number.isFinite(v)
export const marksComplete = (flat) => Array.isArray(flat) && flat.length > 0 && flat.every((q) => isNumber(q.max_marks) && q.max_marks > 0)
export const totalMarks = (flat) => (flat ?? []).reduce((n, q) => n + (isNumber(q.max_marks) ? q.max_marks : 0), 0)
export const structureKey = (flat) => JSON.stringify((flat ?? []).map((q) => [String(q.question_number), q.subpart || null]))

/** Questions grouped by number in first-appearance order (subparts keep the paper's order). */
function groups(flat) {
  const out = new Map()
  for (const q of flat) {
    const k = String(q.question_number)
    if (!out.has(k)) out.set(k, [])
    out.get(k).push(q)
  }
  return [...out.values()]
}

function sumMarks(entries) {
  const marks = entries.map((q) => q.max_marks)
  return marks.every(isNumber) ? marks.reduce((a, b) => a + b, 0) : null
}

const nullable = (v) => (v === undefined ? null : v)

export function toGraderSchema(flat) {
  return {
    questions: groups(flat).map((group) => {
      const first = group[0]
      if (group.length === 1 && !first.subpart) {
        return { question_number: String(first.question_number), description: first.question, max_marks: nullable(first.max_marks) }
      }
      return {
        question_number: String(first.question_number),
        description: '',
        max_marks: sumMarks(group),
        subparts: group.map((q) => ({ subpart: q.subpart, description: q.question, max_marks: nullable(q.max_marks) })),
      }
    }),
  }
}

export function toAnswerSchema(flat) {
  const questions = groups(flat).map((group) => {
    const first = group[0]
    if (group.length === 1 && !first.subpart) return { question_number: String(first.question_number), reply: '' }
    return { question_number: String(first.question_number), subparts: group.map((q) => ({ subpart: q.subpart, reply: '' })) }
  })
  return JSON.stringify({ questions }, null, 2)
}

/**
 * Teacher edits (text and/or marks) → { questions, changed }. The structure never changes here (D5);
 * an unknown (question_number, subpart) is a 400. The input list is not mutated.
 */
export function mergeEdits(stored, corrections, { reviewer = null, now = null } = {}) {
  const index = new Map(stored.map((q, i) => [JSON.stringify([String(q.question_number), q.subpart || null]), i]))
  const out = stored.map((q) => ({ ...q }))
  let changed = 0
  for (const c of corrections ?? []) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) throw badRequest('Each correction must be an object.')
    const qn = normQuestionNumber(c.question_number)
    const sub = normSubpart(c.subpart)
    const i = index.get(JSON.stringify([qn, sub]))
    if (i === undefined) throw badRequest(`Question ${qn}${sub ?? ''} is not on this paper.`)
    const q = out[i]
    if (Object.hasOwn(c, 'corrected_question')) {
      const text = cleanText(c.corrected_question)
      if (!text) throw badRequest("Question text can't be empty.")
      q.question = text
      q.is_latex = Boolean(c.is_latex ?? false)
    }
    if (Object.hasOwn(c, 'corrected_max_marks')) q.max_marks = normMarks(c.corrected_max_marks)
    q.question_reviewed_at = now
    q.question_reviewed_by = reviewer
    changed += 1
  }
  return { questions: out, changed }
}

/** The pipeline's schema keys (python-backend gradeant_common/pipeline/paths.py Layout). */
export function schemaKeys(assignmentId, qpId, root = config.storage.pipelineRoot) {
  const folder = `${assignmentId}__${qpId}`
  const qpBase = `${root}/teachers/QP_Rubric/${folder}`
  const withAnswers = `${root}/teachers/QPRubricWithAnswers/${folder}`
  return {
    answerTxt: `${qpBase}/QP_schemas/QP_schemas_answers/${qpId}_schema_answer.txt`,
    graderJson: [`${qpBase}/QP_schemas/QP_schemas_json/${qpId}_schema.json`, `${withAnswers}/QP_schemas/QP_schemas_json/${qpId}_schema.json`],
  }
}

/**
 * Writes the schema files for the stored questions (D2: the API writes them, before the request
 * returns, so a failure is visible). → { written, complete }. Without a pipeline bucket (the legacy
 * template upload layout) nothing is written.
 */
export async function writeSchemaFiles(assignment, flat) {
  const bucket = config.storage.pipelineBucket
  if (!bucket || config.storage.uploadLayout !== 'pipeline') return { written: false, complete: marksComplete(flat) }
  const keys = schemaKeys(assignment.assignment_id, assignment.qp_id)
  const complete = marksComplete(flat)
  const grader = JSON.stringify(complete ? toGraderSchema(flat) : MARKS_PENDING)
  const store = storage()
  await store.putObject(bucket, keys.answerTxt, toAnswerSchema(flat), 'text/plain; charset=utf-8')
  for (const key of keys.graderJson) await store.putObject(bucket, key, grader, 'application/json')
  return { written: true, complete }
}
