// MVP pilot mode (config/app.yaml features.pilot; backend/PILOT_PLAN.md). One teacher does the whole loop:
// question paper → review → AI or standard solution → create → upload answer sheets → review the
// answers → grade. A pilot assignment (item.pilot === true, content_status 'pilot') is never shown to
// students and has no roster; each uploaded sheet is filed under a server-made "pilot student" id
// (pilot-<12 hex>) that has no account, so nobody can sign in as one and it never joins a real class.
import { randomBytes } from 'node:crypto'
import { badRequest, conflict, forbidden } from '../../lib/errors.js'
import { isEnabled } from '../../lib/permissions.js'
import { pyStr, trunc } from '../../lib/py.js'
import * as wf from '../../repositories/workflow.repository.js'
import { loadAssignment, now, required, requireRole } from './context.js'

export const PILOT_OFF = 'Pilot mode is turned off on this server.'
export const PILOT_ID = /^pilot-[0-9a-f]{12}$/
export const MAX_PILOT_SHEETS = 30

export const isPilotItem = (item) => item?.pilot === true
/** The pilot rules (no due date, no wait for students) apply: a pilot assignment while the switch is on. */
export const pilotActive = (item) => isPilotItem(item) && isEnabled('pilot')
export const isPilotStudentId = (id) => typeof id === 'string' && PILOT_ID.test(id)

export function requirePilot() {
  if (!isEnabled('pilot')) throw forbidden(PILOT_OFF)
}

/** Stored submissions of the pilot students made for this assignment, oldest first. */
export async function pilotStudents(assignmentId) {
  const subs = await wf.submissionsForAssignment(assignmentId)
  return subs
    .filter((s) => s.pilot_student === true && isPilotStudentId(s.student_id))
    .sort((a, b) => pyStr(a.created_at).localeCompare(pyStr(b.created_at)))
}

/**
 * Teacher: a new pilot student to upload one answer sheet for. Only on their own pilot assignment, while
 * pilot mode is on, at most MAX_PILOT_SHEETS per assignment. → { student_id, student_label }
 */
export async function addPilotStudent(body, caller) {
  requireRole(caller, 'teacher', 'admin')
  requirePilot()
  const [assignmentId] = required(body, 'assignment_id')
  const item = await loadAssignment(assignmentId, caller)
  if (!isPilotItem(item)) throw badRequest('This is not a pilot assignment.')
  const existing = await pilotStudents(assignmentId)
  if (existing.length >= MAX_PILOT_SHEETS) throw conflict(`A pilot assignment takes at most ${MAX_PILOT_SHEETS} answer sheets.`)
  const given = typeof body.label === 'string' ? body.label.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : ''
  const label = trunc(given || `Student ${existing.length + 1}`, 80)
  const studentId = `pilot-${randomBytes(6).toString('hex')}`
  const at = now()
  await wf.updateSubmission(assignmentId, studentId, {
    UpdateExpression: 'SET #s = :s, pilot_student = :p, student_label = :l, created_at = :t, updated_at = :t',
    ExpressionAttributeNames: { '#s': 'status' },
    ExpressionAttributeValues: { ':s': 'upload_requested', ':p': true, ':l': label, ':t': at },
  })
  return { student_id: studentId, student_label: label }
}
