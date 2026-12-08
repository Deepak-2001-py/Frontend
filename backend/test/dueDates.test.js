// Grading opens only after the due date (services/workflow/dueDates.js): the school's midnight
// (app.yaml schedule.utcOffset, India +05:30), no due date → locked, nothing ready → nothing changes.
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { config, post, putUsers, startServer, stopServer, table, tokenFor } from './helpers.js'

const { dueDay, dueState, gradingGate, schoolToday } = await import('../src/services/workflow/dueDates.js')

const USERS = [{ email: 't@x.edu', user_id: 'T1', name: 'Priya', userRole: 'teacher' }]
const wf = (operation, payload = {}) => post('/workflow', { operation, ...payload }, { token: tokenFor(USERS[0]) })

describe('due-date rules', () => {
  test('the day ends at midnight India time, not UTC', () => {
    assert.equal(config.app.schedule.utcOffset, '+05:30')
    // 18:29 UTC on 31 Jan is 23:59 IST: still the 31st. 18:30 UTC is 00:00 IST on 1 Feb.
    assert.equal(schoolToday(Date.parse('2026-01-31T18:29:00Z')), '2026-01-31')
    assert.equal(schoolToday(Date.parse('2026-01-31T18:30:00Z')), '2026-02-01')
    const item = { due_at: '2026-01-31' }
    assert.equal(dueState(item, schoolToday(Date.parse('2026-01-31T18:29:00Z'))).state, 'open')
    assert.equal(dueState(item, schoolToday(Date.parse('2026-01-31T18:30:00Z'))).state, 'passed')
    assert.deepEqual(dueState(item, '2026-01-31'), { due_on: '2026-01-31', state: 'open', opens_on: '2026-02-01' })
  })

  test('only real calendar days count as due dates', () => {
    assert.equal(dueDay('2026-02-28'), '2026-02-28')
    assert.equal(dueDay('2026-02-30'), null)
    assert.equal(dueDay('2026-12-31T10:00:00+05:30'), '2026-12-31') // a timestamp: its date
    for (const bad of ['31/12/2026', '', null, undefined, 'soon']) assert.equal(dueDay(bad), null)
    assert.equal(dueState({}).state, 'none')
    assert.equal(dueState({ due_at: 'not a date' }).state, 'none')
  })

  test('the gate: no due date, before the day after, nothing ready', () => {
    const counts = { ready: 2, waiting: 1, not_submitted: 3 }
    assert.throws(() => gradingGate({}, counts, '2026-02-01'), /Set a due date first/)
    assert.throws(() => gradingGate({ due_at: '2026-01-31' }, counts, '2026-01-31'), /Grading opens on 2026-02-01/)
    assert.throws(() => gradingGate({ due_at: '2026-01-31' }, { ...counts, ready: 0 }, '2026-02-01'), /No papers are ready to grade yet \(1 still reviewing their answers, 3 not submitted\)\. Nothing was started\./)
    assert.doesNotThrow(() => gradingGate({ due_at: '2026-01-31' }, counts, '2026-02-01'))
  })
})

describe('Start grading on an assignment with no due date', () => {
  before(async () => {
    await startServer()
    await putUsers(USERS)
  })
  after(stopServer)

  test('is refused and changes nothing; setting a past due date opens it', async () => {
    await table(config.tables.assignments).put({
      assignment_id: 'A-nodue', qp_id: 'QP-nodue', teacher_id: 'T1', class_name: 'PHY', title: 'HW', content_status: 'published',
      qp_status: 'rubric_reviewed', grades_status: 'not_started', rubric: [],
    })
    await table(config.tables.grading).put({ evaluation_id: 'nodue-1', assignment_id: 'A-nodue', qp_id: 'QP-nodue', student_id: 'S9', question_number: '1', status: 'corrected' })
    const [status, body] = await wf('startGrading', { assignment_id: 'A-nodue' })
    assert.deepEqual([status, body.error], [409, 'Set a due date first. Grading opens the day after it.'])
    const item = await table(config.tables.assignments).get({ assignment_id: 'A-nodue' })
    assert.equal(item.grades_status, 'not_started')
    assert.equal(item.grading_started_at, undefined)

    assert.equal((await wf('setDueDate', { assignment_id: 'A-nodue', due_at: '2020-02-30' }))[0], 400)
    assert.equal((await wf('setDueDate', { assignment_id: 'A-nodue', due_at: '1999-12-31' }))[0], 400)
    assert.equal((await wf('setDueDate', { assignment_id: 'A-nodue', due_at: 20200101 }))[0], 400)
    assert.equal((await wf('setDueDate', { assignment_id: 'A-nodue', due_at: '2020-01-01' }))[1].state, 'passed')
    const [ok, started] = await wf('startGrading', { assignment_id: 'A-nodue' })
    assert.deepEqual([ok, started.triggered], [200, 1])
  })
})
