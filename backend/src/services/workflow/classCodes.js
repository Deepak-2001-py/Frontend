// Class join codes (backend/CLASS_CODE_PLAN.md §1.2–§1.5). A class is a class_name used on a
// teacher's assignments; its code adds that class_name to a student's classes (what an admin student
// invite writes), so the student sees every current and future published assignment of the class.
// All four operations refuse with 403 while app.yaml features.classCodes is off.
import { randomInt } from 'node:crypto'
import { HttpError, badRequest, conflict, forbidden, isConditionalCheckFailed, notFound } from '../../lib/errors.js'
import { requireFeature } from '../../lib/permissions.js'
import { createLimiter } from '../../lib/rateLimit.js'
import { writeAuditLog } from '../../repositories/audit.js'
import { classByCode, codeInUse, createClassCode, getClass, rotateClassCode } from '../../repositories/classes.repository.js'
import { getUserByEmail, setStudentClasses } from '../../repositories/users.repository.js'
import * as wf from '../../repositories/workflow.repository.js'
import { enrolledStudents, myAssignments, now, required, requireRole, usersById } from './context.js'

// No 0/O, 1/I/L or U: easy to read out and type. 30^8 ≈ 6.6·10^11 codes.
export const ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ'
export const CODE_LENGTH = 8
const CODE_RE = new RegExp(`^[${ALPHABET}]{${CODE_LENGTH}}$`)
export const MAX_CLASSES = 30
const OFF = 'Class codes are turned off on this server.'

/** A fresh random code (crypto.randomInt: no modulo bias). Stored without the dash. */
export const newCode = () => Array.from({ length: CODE_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')

/** What a student typed → the stored form, or null: case, spaces and dashes don't matter. */
export function normalizeCode(input) {
  if (typeof input !== 'string') return null
  const code = input.toUpperCase().replace(/[\s-]/g, '')
  return CODE_RE.test(code) ? code : null
}

/** ABCDEFGH → ABCD-EFGH (how teachers see and share it). */
export const formatCode = (code) => (code ? `${code.slice(0, 4)}-${code.slice(4)}` : code)

// Wrong codes only (a successful join never counts): per account first (can't be forged), per
// address second (X-Forwarded-For can be). In memory, per API instance (§1.5, O7).
export const joinLimits = {
  perUser: createLimiter({ windowMs: 15 * 60 * 1000, max: 8 }),
  perIp: createLimiter({ windowMs: 15 * 60 * 1000, max: 30 }),
}
const TOO_MANY = 'Too many tries. Wait 15 minutes and check the code with your teacher.'

/** A create that lost to something else: the same class (a race) or a code another class holds. */
const lostCreate = (err) => isConditionalCheckFailed(err) || err?.name === 'TransactionConflictException' || err?.code === '23505'

/** The class's row, created with a fresh code the first time anyone lists it (no backfill needed). */
async function ensureClassCode(className, by) {
  const existing = await getClass(className)
  if (existing) return existing
  for (let attempt = 0; attempt < 4; attempt++) {
    const code = newCode()
    if (await codeInUse(code)) continue
    const item = { class_name: className, join_code: code, code_created_at: now(), code_created_by: by, code_rotations: 0 }
    try {
      await createClassCode(item)
      await writeAuditLog(by, 'Created class code', className)
      return item
    } catch (err) {
      if (!lostCreate(err)) throw err
      const winner = await getClass(className) // another request created it meanwhile: use theirs
      if (winner) return winner
    }
  }
  throw new HttpError(503, 'Could not create a class code. Please try again.')
}

// Pilot assignments' classes are only labels: no code is ever made for them (backend/PILOT_PLAN.md).
const classNamesOf = (assignments) => [...new Set(assignments.filter((a) => a.pilot !== true).map((a) => a.class_name).filter((c) => typeof c === 'string' && c.trim()))].sort()

/** Teachers: codes of the classes they have assignments in. Admins: every class. */
export async function listClassCodes(body, caller) {
  requireRole(caller, 'teacher', 'admin')
  requireFeature('classCodes', OFF)
  const mine = await myAssignments(caller)
  const all = caller.role === 'admin' ? mine : await wf.scanAssignments()
  const users = await usersById()
  const classes = []
  for (const className of classNamesOf(mine)) {
    const row = await ensureClassCode(className, caller.user_id)
    const teachers = new Set(all.filter((a) => a.class_name === className).map((a) => a.teacher_id))
    classes.push({
      class_name: className,
      code: formatCode(row.join_code),
      assignments: mine.filter((a) => a.class_name === className).length,
      students: enrolledStudents({ class_name: className }, users).length,
      // Another teacher uses this class name too: they share the code, and students see both teachers' work (§1.3).
      shared: caller.role === 'admin' ? teachers.size > 1 : [...teachers].some((t) => t !== caller.user_id),
      code_created_at: row.code_created_at ?? null,
    })
  }
  return { classes }
}

/** A new code for one class; the old one stops working at once. Students who joined stay. */
export async function regenerateClassCode(body, caller) {
  requireRole(caller, 'teacher', 'admin')
  requireFeature('classCodes', OFF)
  const [className] = required(body, 'class_name')
  // Same answer for "not yours" and "doesn't exist", so it reveals nothing.
  if (!classNamesOf(await myAssignments(caller)).includes(className)) throw forbidden("You don't teach that class.")
  const row = await ensureClassCode(className, caller.user_id)
  for (let attempt = 0; attempt < 4; attempt++) {
    const code = newCode()
    if (code === row.join_code || (await codeInUse(code))) continue
    try {
      await rotateClassCode(className, row.join_code, code, { by: caller.user_id, at: now(), rotations: Number(row.code_rotations ?? 0) + 1 })
    } catch (err) {
      if (isConditionalCheckFailed(err)) throw conflict('The code just changed. Reload to see it.')
      if (err?.code === '23505') continue // another class took this code a moment ago (Postgres unique index)
      throw err
    }
    await writeAuditLog(caller.user_id, 'Regenerated class code', className)
    return { class_name: className, code: formatCode(code) }
  }
  throw new HttpError(503, 'Could not create a new code. Please try again.')
}

/** Students: enter a teacher's code to join that class. */
export async function joinClass(body, caller) {
  requireRole(caller, 'student')
  requireFeature('classCodes', OFF)
  const code = normalizeCode(body.code)
  // A typo in the shape doesn't count as a guess.
  if (!code) throw badRequest("That doesn't look like a class code. It has 8 letters and numbers, like ABCD-EFGH.")
  const userKey = caller.user_id
  const ipKey = caller.client || 'unknown'
  if (joinLimits.perUser.blocked(userKey) || joinLimits.perIp.blocked(ipKey)) {
    console.warn(JSON.stringify({ level: 'warn', msg: 'class code join blocked (too many wrong codes)', user_id: userKey, client: ipKey }))
    throw new HttpError(429, TOO_MANY)
  }
  const found = await classByCode(code)
  if (!found) {
    joinLimits.perUser.record(userKey)
    joinLimits.perIp.record(ipKey)
    // Never the code itself: logs must not hold working (or nearly working) codes.
    console.warn(JSON.stringify({ level: 'warn', msg: 'class code join: no match', user_id: userKey, client: ipKey }))
    throw notFound("That code didn't match a class. Check it with your teacher.")
  }
  const className = found.class_name

  let user = caller.user
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = Array.isArray(user?.classes) ? user.classes : []
    if (current.includes(className)) return { class_name: className, already_member: true, assignments: await publishedCount(className) }
    if (current.length >= MAX_CLASSES) throw badRequest(`You're already in ${MAX_CLASSES} classes, the most allowed.`)
    try {
      await setStudentClasses(caller.email, user?.classes_version, [...current, className], now())
      await writeAuditLog(caller.user_id, 'Joined class via code', className)
      return { class_name: className, already_member: false, assignments: await publishedCount(className) }
    } catch (err) {
      if (!isConditionalCheckFailed(err)) throw err
      user = await getUserByEmail(caller.email) // changed meanwhile (another join): re-read and try again
    }
  }
  throw conflict('Your classes changed while joining. Please try again.')
}

const publishedCount = async (className) => (await wf.publishedAssignments()).filter((a) => a.class_name === className).length

/** Students: the classes on their account. */
export async function listMyClasses(body, caller) {
  requireRole(caller, 'student')
  requireFeature('classCodes', OFF)
  return { classes: Array.isArray(caller.user.classes) ? caller.user.classes : [] }
}
