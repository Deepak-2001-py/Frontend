// Grading opens only after the due date (decided 2026-12-08): a due date is a calendar day that is
// over at midnight at config/app.yaml schedule.utcOffset (India: +05:30). No due date → grading stays
// locked until the teacher sets one. Start grading also refuses when no paper is ready, so a click by
// mistake changes nothing. Twin: python-backend/functions/workflow.py (_due_state, _grading_gate).
import config from '../../config/index.js'
import { badRequest, conflict } from '../../lib/errors.js'
import { pyStr, truthy } from '../../lib/py.js'
import * as wf from '../../repositories/workflow.repository.js'
import { pilotActive } from './pilot.js'
import { derivedStatus, enrolledStudents, gradingRows, loadAssignment, now, required, requireRole, usersById } from './context.js'

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/

function offsetMinutes() {
  const offset = config.app.schedule?.utcOffset ?? '+05:30'
  const [, sign, h, m] = /^([+-])(\d{2}):(\d{2})$/.exec(offset) ?? [null, '+', '05', '30']
  return (sign === '-' ? -1 : 1) * (Number(h) * 60 + Number(m))
}

/** Today's date (YYYY-MM-DD) on the school's clock. */
export function schoolToday(at = Date.now()) {
  return new Date(at + offsetMinutes() * 60_000).toISOString().slice(0, 10)
}

/** A real calendar day "YYYY-MM-DD" (or the date part of an ISO timestamp), else null. */
export function dueDay(value) {
  const text = pyStr(value ?? '').slice(0, 10)
  const m = DAY.exec(text)
  if (!m) return null
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
  return d.toISOString().slice(0, 10) === text ? text : null
}

const nextDay = (day) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)

/** { due_on, state: 'none' | 'open' | 'passed', opens_on } — `open` means students can still submit. */
export function dueState(item, today = schoolToday()) {
  const day = truthy(item.due_at) ? dueDay(item.due_at) : null
  if (!day) return { due_on: null, state: 'none', opens_on: null }
  return { due_on: day, state: today > day ? 'passed' : 'open', opens_on: nextDay(day) }
}

/** Papers by readiness: ready (all answers reviewed), waiting (read, still reviewing), graded, not submitted. */
export async function readiness(item) {
  const users = await usersById()
  const byStudent = await gradingRows(item, users)
  let ready = 0
  let waiting = 0
  let graded = 0
  for (const entry of byStudent.values()) {
    const status = derivedStatus(entry)
    if (status === 'corrected') ready += 1
    else if (status === 'ocr_done') waiting += 1
    else if (entry.summary !== null) graded += 1
  }
  const enrolled = enrolledStudents(item, users).map((u) => u.user_id)
  const notSubmitted = enrolled.filter((id) => !byStudent.has(id)).length
  return { ready, waiting, graded, not_submitted: notSubmitted, enrolled: enrolled.length }
}

/** Why Start grading can't run now (409), or nothing. Same wording as the Python twin. */
export function gradingGate(item, counts, today = schoolToday()) {
  // Pilot (features.pilot on, a pilot assignment): no due date, and a sheet that has been read is ready.
  if (pilotActive(item)) {
    if (counts.ready + counts.waiting === 0) {
      throw conflict(counts.graded > 0
        ? 'Every read sheet is graded. Upload more sheets to grade them. Nothing was started.'
        : 'No answer sheets have been read yet. Upload a sheet and wait for it to be read. Nothing was started.')
    }
    return
  }
  const due = dueState(item, today)
  if (due.state === 'none') throw conflict('Set a due date first. Grading opens the day after it.')
  if (due.state === 'open') throw conflict(`Grading opens on ${due.opens_on}, after the due date (${due.due_on}).`)
  if (counts.ready === 0) {
    const parts = [`${counts.waiting} still reviewing their answers`, `${counts.not_submitted} not submitted`]
    throw conflict(`No papers are ready to grade yet (${parts.join(', ')}). Nothing was started.`)
  }
}

/** Teacher: what Start grading would do now. */
export async function getGradingReadiness(body, caller) {
  requireRole(caller, 'teacher', 'admin')
  const [assignmentId] = required(body, 'assignment_id')
  const item = await loadAssignment(assignmentId, caller)
  const due = dueState(item)
  const counts = await readiness(item)
  let blocked = null
  try {
    gradingGate(item, counts)
  } catch (err) {
    blocked = err.message
  }
  return {
    assignment_id: assignmentId,
    ...(item.pilot === true ? { pilot: true } : {}),
    ...due,
    utc_offset: config.app.schedule?.utcOffset ?? '+05:30',
    today: schoolToday(),
    ...counts,
    can_start: blocked === null,
    blocked_reason: blocked,
  }
}

/** Teacher: set or change the due date (a calendar day). Each change is kept: who, when, from → to. */
export async function setDueDate(body, caller) {
  requireRole(caller, 'teacher', 'admin')
  const [assignmentId] = required(body, 'assignment_id')
  const day = dueDay(body.due_at)
  if (!day || typeof body.due_at !== 'string' || body.due_at.length !== 10) throw badRequest('due_at must be a date like 2026-12-31.')
  if (day < '2000-01-01' || day > '2100-12-31') throw badRequest('That due date is out of range.')
  const item = await loadAssignment(assignmentId, caller)
  const previous = truthy(item.due_at) ? pyStr(item.due_at) : null
  if (previous === day) return { assignment_id: assignmentId, ...dueState({ due_at: day }), changed: false }
  const at = now()
  const history = [...(Array.isArray(item.due_at_history) ? item.due_at_history : []), { from: previous, to: day, by: caller.user_id, at }].slice(-20)
  await wf.updateAssignment(assignmentId, {
    UpdateExpression: 'SET due_at = :d, due_at_history = :h, due_changed_at = :t, due_changed_by = :u',
    ExpressionAttributeValues: { ':d': day, ':h': history, ':t': at, ':u': caller.user_id },
  })
  return { assignment_id: assignmentId, ...dueState({ due_at: day }), changed: true }
}
