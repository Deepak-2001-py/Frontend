// Answer keys on the API side (python-backend/SOLUTION_PARSE_PLAN.md §1.3, §1.5, Group 5).
// Twin of python-backend/gradeant_common/pipeline/solution_schema.py (match_answers, rubric_with_answers,
// to_rubric_json); python-backend/tests/fixtures/solution/match.json pins both to the same output.
//
// The jsonifier stores the key's answers on the assignment (item.model_answers, in the key's own
// numbering). They are matched to the paper's questions here, when read, by (question_number, subpart),
// never by position. The approved rubric is written for the grader by approveRubric:
//   <root>/teachers/{QP_Rubric,QPRubricWithAnswers}/<aid>__<qp>/rubric_jsons/<qp>_rubric.json
// with "source": "approved" (the grader ignores any other file).
import config from '../../config/index.js'
import { storage } from '../../aws/s3.js'

export const MAX_ANSWER = 4000
const MAX_NOTES = 1000
const MAX_LABELS = 20
export const MAX_RUBRIC_BYTES = 200_000
export const PENDING_RUBRIC = { source: 'pending', questions: [] }

const TRAILING_LETTER = /^(\d{1,3})([a-z])$/
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

/** Plain text, capped (solution_schema._plain). */
const plain = (value, cap) => (typeof value === 'string' ? value.replace(CONTROL, '').trim().slice(0, cap) : '')

/** Lookup key: '3b' with no subpart and ('3', 'b') are the same unit. */
export function canon(questionNumber, subpart) {
  const qn = String(questionNumber)
  const sub = subpart || null
  if (sub === null) {
    const m = TRAILING_LETTER.exec(qn)
    if (m) return JSON.stringify([m[1], m[2]])
  }
  return JSON.stringify([qn, sub])
}

const label = (qn, sub) => `Q${qn}${sub || ''}`

/**
 * Paper questions + stored answers → { rows, report }. rows: one per question, in the paper's order,
 * {question_number, subpart, answer, marking_notes, confidence, match} with match 'exact',
 * 'whole_question', 'joined_subparts' or 'missing'. report: {matched, total, missing, extra}.
 */
export function matchAnswers(questions, answers) {
  const byKey = new Map()
  for (const a of answers ?? []) byKey.set(canon(a.question_number, a.subpart), a)
  const byNumber = new Map()
  for (const [key, a] of byKey) {
    const [qn, sub] = JSON.parse(key)
    if (!byNumber.has(qn)) byNumber.set(qn, [])
    byNumber.get(qn).push([sub, a])
  }
  const used = new Set()
  const rows = []
  const missing = []
  for (const q of questions ?? []) {
    const qn = String(q.question_number)
    const sub = q.subpart || null
    const key = canon(qn, sub)
    const [kn, ks] = JSON.parse(key)
    let hit = byKey.get(key)
    let how = 'exact'
    if (hit) used.add(key)
    else if (ks && byKey.has(JSON.stringify([kn, null]))) {
      hit = byKey.get(JSON.stringify([kn, null]))
      how = 'whole_question'
      used.add(JSON.stringify([kn, null]))
    } else if (ks === null && (byNumber.get(kn) ?? []).some(([s]) => s)) {
      const parts = byNumber.get(kn).filter(([s]) => s)
      for (const [s] of parts) used.add(JSON.stringify([kn, s]))
      const confs = parts.map(([, a]) => a.confidence).filter((c) => typeof c === 'number')
      hit = {
        answer: plain(parts.map(([s, a]) => `(${s}) ${a.answer}`).join('\n'), MAX_ANSWER),
        marking_notes: plain(parts.filter(([, a]) => a.marking_notes).map(([s, a]) => `(${s}) ${a.marking_notes}`).join('\n'), MAX_NOTES),
        confidence: confs.length ? Math.min(...confs) : null,
      }
      how = 'joined_subparts'
    }
    if (!hit) {
      how = 'missing'
      missing.push(label(qn, sub))
    }
    rows.push({
      question_number: qn,
      subpart: sub,
      answer: hit ? hit.answer : '',
      marking_notes: hit ? (hit.marking_notes ?? '') : '',
      confidence: hit ? (hit.confidence ?? null) : null,
      match: how,
    })
  }
  const extra = [...byKey.keys()].filter((k) => !used.has(k)).map((k) => label(...JSON.parse(k)))
  return {
    rows,
    report: { matched: rows.length - missing.length, total: rows.length, missing: missing.slice(0, MAX_LABELS), extra: extra.slice(0, MAX_LABELS) },
  }
}

/** The standard method's starting rubric: default items + each question's matched answer; marking
 * notes pre-fill empty criteria (decision O4). */
export function rubricWithAnswers(rubricItems, questions, modelAnswers) {
  const { rows } = matchAnswers(questions, modelAnswers)
  const byKey = new Map(rows.map((r) => [canon(r.question_number, r.subpart), r]))
  return rubricItems.map((item) => {
    const row = byKey.get(canon(item.question_number, item.subpart))
    const merged = { ...item }
    // A question the key doesn't answer keeps what the teacher already has (e.g. an approved answer).
    merged.standard_answer = (row && row.answer) || String(item.standard_answer || '')
    merged.match = row ? row.match : 'missing'
    merged.answer_confidence = row ? row.confidence : null
    if (row && !merged.criteria && row.marking_notes) merged.criteria = row.marking_notes
    return merged
  })
}

function groups(flat) {
  const out = new Map()
  for (const q of flat) {
    const k = String(q.question_number)
    if (!out.has(k)) out.set(k, [])
    out.get(k).push(q)
  }
  return [...out.values()]
}

/** Approved rubric → the grader's rubric file: same grouping and order as qpSchema.toGraderSchema
 * (the grader reads it by position), plus question_number / subpart for lookups by key. */
export function toRubricJson(questions, rubric, { version, method }) {
  const byKey = new Map((rubric ?? []).map((r) => [canon(r.question_number, r.subpart), r]))
  const withAnswer = method === 'standard'
  const entry = (q, base) => {
    const r = byKey.get(canon(q.question_number, q.subpart)) ?? {}
    const out = { ...base, rubric: String(r.criteria || '') }
    if (withAnswer) out.standard_answer = String(r.standard_answer || '')
    return out
  }
  const out = groups(questions ?? []).map((group) => {
    const first = group[0]
    if (group.length === 1 && !first.subpart) return entry(first, { question_number: String(first.question_number) })
    return { question_number: String(first.question_number), rubric: '', subparts: group.map((q) => entry(q, { subpart: q.subpart })) }
  })
  return { source: 'approved', method, rubric_version: version, questions: out }
}

/** The pipeline's rubric keys (python-backend paths.Layout.rubric_json, both bases). */
export function rubricKeys(assignmentId, qpId, root = config.storage.pipelineRoot) {
  const folder = `${assignmentId}__${qpId}`
  return [
    `${root}/teachers/QP_Rubric/${folder}/rubric_jsons/${qpId}_rubric.json`,
    `${root}/teachers/QPRubricWithAnswers/${folder}/rubric_jsons/${qpId}_rubric.json`,
  ]
}

/** The answer key's S3 key (upload.service pipelineKey). */
export function solutionKey(assignmentId, qpId, root = config.storage.pipelineRoot) {
  return `${root}/teachers/QPRubricWithAnswers/${assignmentId}__${qpId}/solution_pdfs/${assignmentId}_${qpId}_answer.pdf`
}

const pipelineOn = () => Boolean(config.storage.pipelineBucket) && config.storage.uploadLayout === 'pipeline'

/** Writes `body` (an object) to both rubric files. → false when there is no pipeline bucket. */
async function writeBoth(assignment, body) {
  if (!pipelineOn()) return false
  const text = JSON.stringify(body)
  const store = storage()
  for (const key of rubricKeys(assignment.assignment_id, assignment.qp_id)) {
    await store.putObject(config.storage.pipelineBucket, key, text, 'application/json')
  }
  return true
}

/** The approved rubric for the grader. Papers without stored questions (migrated) get no file:
 * they grade through the "Start grading" payload, as before. → true when written. */
export async function writeRubricFiles(assignment, questions, rubric, { version, method }) {
  if (!questions?.length) return false
  return writeBoth(assignment, toRubricJson(questions, rubric, { version, method }))
}

/** After a method change: the old approval must never be graded (overwrite: no DeleteObject needed). */
export const writePendingRubric = (assignment) => writeBoth(assignment, PENDING_RUBRIC)
