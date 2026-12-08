// Pilot mode (config/app.yaml features.pilot; backend/PILOT_PLAN.md): one teacher does the whole loop on a
// pilot assignment that students never see, files sheets under server-made pilot students, reviews the
// read answers and grades without a due date. Everything else keeps its normal rules.
import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, test } from 'node:test'
import { config, post, putUsers, startServer, stopServer, table, tokenFor } from './helpers.js'

const T1 = { email: 't1@x.edu', user_id: 'T1', name: 'Priya', userRole: 'teacher' }
const T2 = { email: 't2@x.edu', user_id: 'T2', name: 'Omar', userRole: 'teacher' }
const S1 = { email: 's1@x.edu', user_id: 'S1', name: 'Riya', userRole: 'student', classes: ['Pilot', 'PHY'] }
const wf = (user, operation, payload = {}) => post('/workflow', { operation, ...payload }, { token: tokenFor(user) })
const correct = (user, operation, payload = {}) => post('/correctanswer', { operation, ...payload }, { token: tokenFor(user) })
const upload = (user, body) => post('/uploadpdf', body, { token: tokenFor(user) })
const PDF = [{ name: 'sheet.pdf', type: 'application/pdf', size: 1000 }]

let savedFeatures
let savedStorage
before(async () => {
  await startServer()
  savedFeatures = { ...config.app.features }
  savedStorage = { ...config.storage }
  await putUsers([T1, T2, S1])
})
after(async () => {
  config.app.features = savedFeatures
  Object.assign(config.storage, savedStorage)
  await stopServer()
})
beforeEach(() => {
  config.app.features = { ...savedFeatures, pilot: true, classCodes: true }
  Object.assign(config.storage, { uploadLayout: 'pipeline', pipelineBucket: config.storage.uploadBucket, pipelineRoot: 'Data_warehouse' })
})

async function pilotAssignment(user = T1, extra = {}) {
  const [status, body] = await wf(user, 'createAssignment', { title: 'Pilot HW', pilot: true, ...extra })
  assert.equal(status, 200, JSON.stringify(body))
  return body
}

describe('pilot assignments', () => {
  test('need the switch; are hidden from students, have no roster and no class code', async () => {
    config.app.features.pilot = false
    const [off, offBody] = await wf(T1, 'createAssignment', { title: 'X', pilot: true })
    assert.deepEqual([off, offBody.error], [403, 'Pilot mode is turned off on this server.'])
    config.app.features.pilot = true

    const { assignment_id: aId } = await pilotAssignment()
    const item = await table(config.tables.assignments).get({ assignment_id: aId })
    assert.equal(item.pilot, true)
    assert.equal(item.content_status, 'pilot')
    assert.equal(item.class_name, 'Pilot') // default label
    assert.equal(item.due_at, undefined)

    // A real student in a class called "Pilot" never sees it.
    const [, mine] = await wf(S1, 'listStudentAssignments')
    assert.ok(!JSON.stringify(mine).includes(aId))
    const [, view] = await wf(T1, 'getAssignment', { assignment_id: aId })
    assert.equal(view.enrolled, undefined)
    const [, codes] = await wf(T1, 'listClassCodes')
    assert.ok(!codes.classes.some((c) => c.class_name === 'Pilot'))
  })

  test('normal assignments still need a class and stay published', async () => {
    assert.equal((await wf(T1, 'createAssignment', { title: 'HW' }))[0], 400)
    const [, made] = await wf(T1, 'createAssignment', { title: 'HW', class_name: 'PHY', due_at: '2026-12-31' })
    const item = await table(config.tables.assignments).get({ assignment_id: made.assignment_id })
    assert.equal(item.content_status, 'published')
    assert.equal(item.pilot, undefined)
  })
})

describe('pilot students and sheet uploads', () => {
  test('only the owner, only on a pilot assignment, at most 30', async () => {
    const { assignment_id: aId, qp_id: qp } = await pilotAssignment()
    const [status, made] = await wf(T1, 'addPilotStudent', { assignment_id: aId, label: '  Aarav \u0007 ' })
    assert.equal(status, 200)
    assert.match(made.student_id, /^pilot-[0-9a-f]{12}$/)
    assert.equal(made.student_label, 'Aarav')
    assert.equal((await wf(T1, 'addPilotStudent', { assignment_id: aId }))[1].student_label, 'Student 2')
    assert.equal((await wf(T2, 'addPilotStudent', { assignment_id: aId }))[0], 403)
    assert.equal((await wf(S1, 'addPilotStudent', { assignment_id: aId }))[0], 403)

    const [, normal] = await wf(T1, 'createAssignment', { title: 'HW', class_name: 'PHY' })
    assert.equal((await wf(T1, 'addPilotStudent', { assignment_id: normal.assignment_id }))[0], 400)

    // The roster lists made sheets by label, read or not.
    const [, subs] = await wf(T1, 'listSubmissions', { assignment_id: aId })
    const names = (subs.submissions ?? subs.subs ?? subs).map?.((s) => s.student_name) ?? JSON.stringify(subs)
    assert.ok(JSON.stringify(names).includes('Aarav'))

    for (let i = 0; i < 28; i++) await wf(T1, 'addPilotStudent', { assignment_id: aId })
    const [full, fullBody] = await wf(T1, 'addPilotStudent', { assignment_id: aId })
    assert.deepEqual([full, fullBody.error], [409, 'A pilot assignment takes at most 30 answer sheets.'])

    config.app.features.pilot = false
    assert.equal((await wf(T1, 'addPilotStudent', { assignment_id: aId }))[0], 403)
    void qp
  })

  test('a sheet goes under a made pilot student only; pilot ids never reach normal assignments', async () => {
    const { assignment_id: aId, qp_id: qp } = await pilotAssignment()
    const [, made] = await wf(T1, 'addPilotStudent', { assignment_id: aId })
    const base = { uploadType: 'student', assignmentId: aId, qpId: qp, files: PDF }

    const [ok, body] = await upload(T1, { ...base, studentId: made.student_id })
    assert.equal(ok, 200, JSON.stringify(body))
    assert.ok(JSON.stringify(body).includes(`Data_warehouse/students/assignments/${aId}__${qp}/original_pdf/${made.student_id}.pdf`))

    assert.equal((await upload(T1, { ...base, studentId: 'pilot-000000000000' }))[0], 400) // not made
    assert.equal((await upload(T1, { ...base, studentId: 'S1' }))[0], 400) // a real student
    assert.equal((await upload(T2, { ...base, studentId: made.student_id }))[0], 403) // not the owner
    assert.equal((await upload(S1, { ...base }))[0], 403) // students can't see pilot work

    const [, normal] = await wf(T1, 'createAssignment', { title: 'HW', class_name: 'PHY' })
    const onNormal = await upload(T1, { uploadType: 'student', assignmentId: normal.assignment_id, qpId: normal.qp_id, files: PDF, studentId: made.student_id })
    assert.equal(onNormal[0], 400)

    config.storage.uploadLayout = 'template'
    assert.equal((await upload(T1, { ...base, studentId: made.student_id }))[0], 503)
    config.storage.uploadLayout = 'pipeline'
    config.app.features.pilot = false
    assert.equal((await upload(T1, { ...base, studentId: made.student_id }))[0], 403)
  })
})

/** A pilot assignment with an approved rubric and one read sheet (rows in ocr_done). */
async function readSheet(user = T1) {
  const { assignment_id: aId, qp_id: qp } = await pilotAssignment(user)
  await table(config.tables.assignments).update({
    Key: { assignment_id: aId },
    UpdateExpression: 'SET qp_status = :q, rubric = :r',
    ExpressionAttributeValues: { ':q': 'rubric_reviewed', ':r': [] },
  })
  const [, made] = await wf(user, 'addPilotStudent', { assignment_id: aId })
  const sid = made.student_id
  for (const n of ['1', '2']) {
    await table(config.tables.grading).put({
      evaluation_id: `${sid}-${n}`, assignment_id: aId, qp_id: qp, student_id: sid, question_number: n, status: 'ocr_done', student_answer: `read ${n}`,
    })
  }
  return { aId, qp, sid }
}

describe('reviewing a pilot sheet', () => {
  test('the owner saves corrections; real students’ rows and other teachers are refused', async () => {
    const { aId, sid } = await readSheet()
    const fix = { evaluation_id: `${sid}-1`, question_number: '1', corrected_answer: 'fixed 1' }
    const [ok, body] = await correct(T1, 'submitPilotAnswerCorrections', { corrections: [fix] })
    assert.equal(ok, 200, JSON.stringify(body))
    const row = await table(config.tables.grading).get({ evaluation_id: `${sid}-1` })
    assert.equal(row.status, 'corrected')
    assert.equal(row.student_answer, 'fixed 1')
    assert.equal(row.ocr_answer, 'read 1')
    assert.equal(row.corrected_by, 'T1')

    assert.equal((await correct(T2, 'submitPilotAnswerCorrections', { corrections: [fix] }))[0], 404)
    assert.equal((await correct(S1, 'submitPilotAnswerCorrections', { corrections: [fix] }))[0], 403)
    // The student operation is unchanged: a teacher can't use it.
    assert.equal((await correct(T1, 'submitAnswerCorrections', { corrections: [fix] }))[0], 403)

    // A real student's row on a normal assignment is never a pilot row.
    await table(config.tables.grading).put({ evaluation_id: 'real-1', assignment_id: 'A-real', qp_id: 'QP-real', student_id: 'S1', question_number: '1', status: 'ocr_done', student_answer: 'x' })
    const [real, realBody] = await correct(T1, 'submitPilotAnswerCorrections', { corrections: [{ evaluation_id: 'real-1', question_number: '1', corrected_answer: 'y' }] })
    assert.equal(real, 404)
    assert.match(realBody.errors[0], /not a pilot answer you can review/)

    config.app.features.pilot = false
    assert.equal((await correct(T1, 'submitPilotAnswerCorrections', { corrections: [fix] }))[0], 403)
    void aId
  })
})

describe('grading a pilot assignment', () => {
  test('no due date, read sheets count as ready, publish is refused', async () => {
    const { aId } = await readSheet()
    const [, ready] = await wf(T1, 'getGradingReadiness', { assignment_id: aId })
    assert.equal(ready.pilot, true)
    assert.equal(ready.can_start, true, JSON.stringify(ready))
    const [ok, started] = await wf(T1, 'startGrading', { assignment_id: aId })
    assert.deepEqual([ok, started.triggered, started.waiting], [200, 1, 0])
    const [pub, pubBody] = await wf(T1, 'publishGrades', { assignment_id: aId })
    assert.deepEqual([pub, pubBody.error], [409, "Pilot results aren't published to students."])
  })

  test('with the switch off the normal rules come back', async () => {
    const { aId } = await readSheet()
    config.app.features.pilot = false
    const [, ready] = await wf(T1, 'getGradingReadiness', { assignment_id: aId })
    assert.equal(ready.can_start, false)
    const [status, body] = await wf(T1, 'startGrading', { assignment_id: aId })
    assert.deepEqual([status, body.error], [409, 'Set a due date first. Grading opens the day after it.'])
  })

  test('flagged answers show the pilot student’s name; a fully graded pilot says so', async () => {
    const { aId, qp, sid } = await readSheet()
    await table(config.tables.grading).put({ evaluation_id: `${sid}-1`, assignment_id: aId, qp_id: qp, student_id: sid, question_number: '1', status: 'corrected', student_answer: 'x', marks: 1, confidence: 0.5, max_marks: 4 })
    await table(config.tables.grading).put({ evaluation_id: `${sid}-2`, assignment_id: aId, qp_id: qp, student_id: sid, question_number: '2', status: 'corrected', student_answer: 'y', marks: 6, confidence: 0.99, max_marks: 6 })
    await table(config.tables.grading).put({ evaluation_id: `${sid}-summary`, assignment_id: aId, qp_id: qp, student_id: sid, type: 'summary', total_marks: 7 })
    const [, flagged] = await wf(T1, 'listFlagged', { assignment_id: aId })
    assert.equal(flagged.items[0].student_name, 'Student 1')
    const [, ready] = await wf(T1, 'getGradingReadiness', { assignment_id: aId })
    assert.match(ready.blocked_reason, /Every read sheet is graded/)
  })

  test('nothing read yet: refused, nothing changes', async () => {
    const { assignment_id: aId } = await pilotAssignment()
    await table(config.tables.assignments).update({ Key: { assignment_id: aId }, UpdateExpression: 'SET qp_status = :q', ExpressionAttributeValues: { ':q': 'rubric_reviewed' } })
    const [status, body] = await wf(T1, 'startGrading', { assignment_id: aId })
    assert.equal(status, 409)
    assert.match(body.error, /No answer sheets have been read yet/)
  })
})
