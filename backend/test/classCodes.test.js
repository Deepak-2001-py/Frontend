// Class join codes, Group 3 (backend/CLASS_CODE_PLAN.md): the four /workflow operations end to end,
// on whichever data driver the suite runs with (npm test, and DB_DRIVER=pglite / npm run test:pg).
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { config, post, putUsers, startServer, stopServer, table, tokenFor } from './helpers.js'

const { joinLimits, normalizeCode, newCode, formatCode, ALPHABET } = await import('../src/services/workflow/classCodes.js')

const USERS = [
  { email: 't1@x.edu', user_id: 'T1', name: 'Priya', userRole: 'teacher' },
  { email: 't2@x.edu', user_id: 'T2', name: 'Omar', userRole: 'teacher' },
  { email: 't3@x.edu', user_id: 'T3', name: 'Lin', userRole: 'teacher' },
  { email: 'ad@x.edu', user_id: 'AD1', name: 'Admin', userRole: 'admin' },
  { email: 'new@x.edu', user_id: 'S1', name: 'New Student', userRole: 'student' },
  { email: 'inv@x.edu', user_id: 'S2', name: 'Invited', userRole: 'student', classes: ['PHY'] },
  { email: 'guess@x.edu', user_id: 'S3', name: 'Guesser', userRole: 'student' },
  { email: 'other@x.edu', user_id: 'S4', name: 'Other', userRole: 'student' },
  { email: 'late@x.edu', user_id: 'S5', name: 'Late', userRole: 'student' },
]
const as = (uid) => ({ token: tokenFor(USERS.find((u) => u.user_id === uid)) })
const wf = (uid, operation, payload = {}) => post('/workflow', { operation, ...payload }, as(uid))
const msg = (body) => body?.error ?? body?.message ?? ''
const userRow = (email) => table(config.tables.users).get({ email })
const codeOf = async (uid, className) => (await wf(uid, 'listClassCodes'))[1].classes.find((c) => c.class_name === className)?.code

before(async () => {
  await startServer()
  await putUsers(USERS)
  const put = (item) => table(config.tables.assignments).put({ content_status: 'published', qp_status: 'rubric_reviewed', created_at: '2026-12-01', ...item })
  await put({ assignment_id: 'C-1', qp_id: 'QP-C1', teacher_id: 'T1', title: 'Waves', class_name: '10A' })
  await put({ assignment_id: 'C-2', qp_id: 'QP-C2', teacher_id: 'T1', title: 'Optics', class_name: '10A' })
  await put({ assignment_id: 'C-3', qp_id: 'QP-C3', teacher_id: 'T1', title: 'Draft', class_name: '10A', content_status: 'draft' })
  await put({ assignment_id: 'C-4', qp_id: 'QP-C4', teacher_id: 'T2', title: 'Shared', class_name: '10A' })
  await put({ assignment_id: 'C-5', qp_id: 'QP-C5', teacher_id: 'T2', title: 'Chem', class_name: 'CHEM' })
})
after(stopServer)

describe('code format', () => {
  test('codes use the readable alphabet only; typing is forgiving', () => {
    assert.equal(ALPHABET.length, 30)
    assert.doesNotMatch(ALPHABET, /[01OILU]/)
    const seen = new Set()
    for (let i = 0; i < 10000; i++) {
      const c = newCode()
      assert.match(c, /^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{8}$/)
      seen.add(c)
    }
    assert.ok(seen.size > 9990) // no obvious repetition
    assert.equal(formatCode('ABCDEFGH'), 'ABCD-EFGH')
    assert.equal(normalizeCode(' abcd - efgh '), 'ABCDEFGH')
    assert.equal(normalizeCode('ABCD-EFG'), null) // too short
    assert.equal(normalizeCode('ABCD-EFG0'), null) // 0 is never used
    assert.equal(normalizeCode(42), null)
  })
})

describe(`class codes (${config.drivers.db})`, () => {
  test('a teacher gets one code per class, created once, with counts', async () => {
    const [status, body] = await wf('T1', 'listClassCodes')
    assert.equal(status, 200)
    assert.deepEqual(body.classes.map((c) => c.class_name), ['10A'])
    const tenA = body.classes[0]
    assert.match(tenA.code, /^[2-9A-Z]{4}-[2-9A-Z]{4}$/)
    assert.equal(tenA.assignments, 3) // drafts count: they are this teacher's class too
    assert.equal(tenA.shared, true) // T2 also teaches 10A
    assert.equal((await wf('T1', 'listClassCodes'))[1].classes[0].code, tenA.code) // stable
    // T2 sees the same 10A code (one code per class) plus CHEM; T3 teaches nothing.
    const t2 = (await wf('T2', 'listClassCodes'))[1].classes
    assert.deepEqual(t2.map((c) => [c.class_name, c.code === tenA.code]), [['10A', true], ['CHEM', false]])
    assert.deepEqual((await wf('T3', 'listClassCodes'))[1].classes, [])
    // Admins see every class.
    assert.deepEqual((await wf('AD1', 'listClassCodes'))[1].classes.map((c) => c.class_name), ['10A', 'CHEM'])
    // Creation is audited; the code itself never is.
    const logs = await table(config.tables.auditLogs).scanAll()
    const created = logs.filter((l) => l.action === 'Created class code')
    assert.ok(created.some((l) => l.target === '10A'))
    assert.ok(!logs.some((l) => JSON.stringify(l).includes(tenA.code.replace('-', ''))))
  })

  test('a new student joins with a sloppily typed code and sees the class\'s published work', async () => {
    const code = await codeOf('T1', '10A')
    assert.deepEqual((await wf('S1', 'listStudentAssignments'))[1].assignments, [])
    const [status, body] = await wf('S1', 'joinClass', { code: ` ${code.toLowerCase().replace('-', ' - ')} ` })
    assert.equal(status, 200)
    assert.deepEqual(body, { class_name: '10A', already_member: false, assignments: 3 }) // C-1, C-2, C-4 (not the draft)
    assert.deepEqual((await userRow('new@x.edu')).classes, ['10A'])
    const visible = (await wf('S1', 'listStudentAssignments'))[1].assignments.map((a) => a.assignment_id).sort()
    assert.deepEqual(visible, ['C-1', 'C-2', 'C-4'])
    assert.deepEqual((await wf('S1', 'listMyClasses'))[1], { classes: ['10A'] })
    // The teacher's roster now has the student.
    const roster = (await wf('T1', 'listStudents'))[1].students ?? []
    assert.ok(roster.some((s) => s.student_id === 'S1' || s.user_id === 'S1' || s.email === 'new@x.edu'), JSON.stringify(roster).slice(0, 300))
    // Joining again changes nothing.
    assert.deepEqual((await wf('S1', 'joinClass', { code }))[1], { class_name: '10A', already_member: true, assignments: 3 })
    assert.deepEqual((await userRow('new@x.edu')).classes, ['10A'])
    const logs = await table(config.tables.auditLogs).scanAll()
    assert.equal(logs.filter((l) => l.action === 'Joined class via code' && l.actor === 'S1').length, 1)
  })

  test('an invited student keeps the invited class when joining another', async () => {
    const code = await codeOf('T2', 'CHEM')
    assert.equal((await wf('S2', 'joinClass', { code }))[0], 200)
    assert.deepEqual((await userRow('inv@x.edu')).classes, ['PHY', 'CHEM'])
  })

  test('a new code replaces the old one at once; students who joined stay', async () => {
    const old = await codeOf('T1', '10A')
    const [status, body] = await wf('T1', 'regenerateClassCode', { class_name: '10A' })
    assert.equal(status, 200)
    assert.notEqual(body.code, old)
    assert.equal(await codeOf('T2', '10A'), body.code) // rotated for the other teacher too
    assert.equal((await wf('S5', 'joinClass', { code: old }))[0], 404)
    assert.equal((await wf('S5', 'joinClass', { code: body.code }))[0], 200)
    assert.deepEqual((await userRow('new@x.edu')).classes, ['10A']) // S1 still in
    const logs = await table(config.tables.auditLogs).scanAll()
    assert.ok(logs.some((l) => l.action === 'Regenerated class code' && l.actor === 'T1' && l.target === '10A'))
  })

  test('teachers can only touch their own classes', async () => {
    assert.equal((await wf('T1', 'regenerateClassCode', { class_name: 'CHEM' }))[0], 403) // T2's class
    const [status, body] = await wf('T1', 'regenerateClassCode', { class_name: 'NOPE' })
    assert.equal(status, 403)
    assert.match(msg(body), /You don't teach that class/) // same answer: no probing for class names
    assert.equal((await wf('T1', 'regenerateClassCode', {}))[0], 400)
    assert.equal((await wf('AD1', 'regenerateClassCode', { class_name: 'CHEM' }))[0], 200) // admins may
  })

  test('wrong codes are limited per student; a typo in the shape is not a guess', async () => {
    const [bad, badBody] = await wf('S3', 'joinClass', { code: 'nope' })
    assert.equal(bad, 400)
    assert.match(msg(badBody), /8 letters and numbers/)
    for (let i = 0; i < 8; i++) {
      const [status, body] = await wf('S3', 'joinClass', { code: 'ZZZZ-ZZZZ' })
      assert.equal(status, 404, `try ${i + 1}`)
      assert.match(msg(body), /didn't match a class/)
    }
    const [blocked, blockedBody] = await wf('S3', 'joinClass', { code: await codeOf('T1', '10A') }) // even the right code now
    assert.equal(blocked, 429)
    assert.match(msg(blockedBody), /Too many tries/)
    assert.equal((await wf('S4', 'joinClass', { code: 'ZZZZ-ZZZZ' }))[0], 404) // another student is not blocked
  })

  test('roles: students can\'t list or rotate codes, teachers can\'t join', async () => {
    assert.equal((await wf('S1', 'listClassCodes'))[0], 403)
    assert.equal((await wf('S1', 'regenerateClassCode', { class_name: '10A' }))[0], 403)
    assert.equal((await wf('T1', 'joinClass', { code: 'ABCD-EFGH' }))[0], 403)
    assert.equal((await wf('T1', 'listMyClasses'))[0], 403)
  })

  test('features.classCodes off: all four operations refuse, joined classes stay', async () => {
    const saved = config.app.features.classCodes
    config.app.features.classCodes = false
    try {
      for (const [uid, op, payload] of [['T1', 'listClassCodes', {}], ['T1', 'regenerateClassCode', { class_name: '10A' }],
        ['S4', 'joinClass', { code: 'ABCD-EFGH' }], ['S1', 'listMyClasses', {}]]) {
        const [status, body] = await wf(uid, op, payload)
        assert.equal(status, 403, op)
        assert.match(msg(body), /Class codes are turned off/, op)
      }
      // Students keep the classes they joined (same data an invite writes).
      assert.ok((await wf('S1', 'listStudentAssignments'))[1].assignments.length > 0)
    } finally {
      config.app.features.classCodes = saved
    }
  })

  test('limits reset per window (unit)', () => {
    joinLimits.perUser.record('unit-x')
    assert.equal(joinLimits.perUser.blocked('unit-x'), false)
  })
})
