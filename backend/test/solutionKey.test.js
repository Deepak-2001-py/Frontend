// Answer-key parsing, Group 5 (python-backend/SOLUTION_PARSE_PLAN.md): the API side of answer keys.
// The worker's result is simulated by writing the assignment item the way
// python-backend/functions/jsonifier.py parse_solution stores it.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, beforeEach, describe, test } from 'node:test'
import { config, post, putUsers, startServer, stopServer, table, tokenFor } from './helpers.js'

const { readLocalObject, writeLocalObject } = await import('../src/aws/s3.js')
const { qpParseRequests, setQpParseSender } = await import('../src/aws/sqs.js')
const { setGradingSender } = await import('../src/aws/lambda.js')
const solution = await import('../src/services/workflow/solutionSchema.js')

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = JSON.parse(readFileSync(path.join(HERE, '..', '..', 'python-backend', 'tests', 'fixtures', 'solution', 'match.json'), 'utf8'))

const USERS = [
  { email: 't@x.edu', user_id: 'T1', name: 'T', userRole: 'teacher' },
  { email: 't2@x.edu', user_id: 'T2', name: 'T2', userRole: 'teacher' },
  { email: 's@x.edu', user_id: 'S1', name: 'S', userRole: 'student', classes: ['PHY'] },
]
const as = (uid) => ({ token: tokenFor(USERS.find((u) => u.user_id === uid)) })
const workflow = (operation, payload = {}, uid = 'T1') => post('/workflow', { operation, ...payload }, as(uid))
const assignments = () => table(config.tables.assignments)
const minutesAgo = (m) => new Date(Date.now() - m * 60_000).toISOString()

// The paper Q1, Q2a, Q2b with full marks (fixture questions 1–3), and the key's stored answers.
const QUESTIONS = FIXTURE.questions.slice(0, 3)
const ANSWERS = FIXTURE.stored

// Local storage outlives a run (PDFs, rubric files): ids are unique per run.
const RUN = Date.now().toString(36)
async function putAssignment(name, item = {}) {
  const id = `${name}-${RUN}`
  await assignments().put({
    assignment_id: id, qp_id: `QP-${id}`, teacher_id: 'T1', title: 'HW', class_name: 'PHY', content_status: 'published',
    qp_status: 'rubric_generated', method: 'standard', questions: QUESTIONS, questions_source: 'qp_parse',
    solution_status: 'solution_parsed', model_answers: ANSWERS, solution_parsed_at: minutesAgo(5),
    solution_source_etag: 'etag', solution_parse_model: 'm', solution_match: { matched: 3 },
    ...item,
  })
  return { assignment_id: id, qp_id: `QP-${id}` }
}
const stored = async (id) => assignments().get({ assignment_id: id })
const rubricFile = async (a, base = 'QP_Rubric') =>
  JSON.parse((await readLocalObject(config.storage.pipelineBucket, `Data_warehouse/teachers/${base}/${a.assignment_id}__${a.qp_id}/rubric_jsons/${a.qp_id}_rubric.json`)).body.toString('utf8'))

let saved
let sent
before(async () => {
  await startServer()
  await putUsers(USERS)
  saved = { storage: { ...config.storage }, qpParse: config.drivers.qpParse, url: config.qpParse.queueUrl, grading: config.drivers.grading, gq: config.grading.queueUrl }
  Object.assign(config.storage, { uploadLayout: 'pipeline', pipelineBucket: config.storage.uploadBucket || 'test-bucket', pipelineRoot: 'Data_warehouse' })
  config.storage.uploadBucket = config.storage.pipelineBucket
})
after(async () => {
  Object.assign(config.storage, saved.storage)
  config.drivers.qpParse = saved.qpParse
  config.qpParse.queueUrl = saved.url
  config.drivers.grading = saved.grading
  config.grading.queueUrl = saved.gq
  setQpParseSender(undefined)
  setGradingSender(undefined)
  await stopServer()
})
beforeEach(() => {
  sent = []
  config.drivers.qpParse = 'sqs'
  config.qpParse.queueUrl = 'https://sqs.eu-north-1.amazonaws.com/1/jsonifier'
  setQpParseSender(async (m) => sent.push(m))
})

describe('solutionSchema.js matches the Python matcher and serializer (shared fixture)', () => {
  test('matchAnswers, rubricWithAnswers, toRubricJson', () => {
    const { rows, report } = solution.matchAnswers(FIXTURE.questions, FIXTURE.stored)
    assert.deepEqual(rows, FIXTURE.rows)
    assert.deepEqual(report, FIXTURE.report)
    assert.deepEqual(solution.rubricWithAnswers(FIXTURE.rubric_items, FIXTURE.questions, FIXTURE.stored), FIXTURE.rubric_with_answers)
    assert.deepEqual(solution.toRubricJson(FIXTURE.questions, FIXTURE.rubric_with_answers, { version: 3, method: 'standard' }), FIXTURE.rubric_json_standard)
    assert.deepEqual(solution.toRubricJson(FIXTURE.questions, FIXTURE.rubric_with_answers, { version: 1, method: 'ai' }), FIXTURE.rubric_json_ai)
  })

  test('applying a newer key never blanks an existing answer (same as Python)', () => {
    const items = [
      { question_number: '1', subpart: null, criteria: '', standard_answer: 'old 1' },
      { question_number: '9', subpart: null, criteria: '', standard_answer: 'kept' },
    ]
    const qs = [{ question_number: '1', subpart: null }, { question_number: '9', subpart: null }]
    const answers = [{ question_number: '1', subpart: null, answer: 'new 1', marking_notes: '', confidence: 0.9 }]
    assert.deepEqual(solution.rubricWithAnswers(items, qs, answers).map((r) => [r.standard_answer, r.match]), [['new 1', 'exact'], ['kept', 'missing']])
  })
})

describe('reading the rubric with the key', () => {
  test('standard method: each question gets its matched model answer, with an honest report', async () => {
    const a = await putAssignment('K-read')
    const [status, body] = await workflow('getRubric', { assignment_id: a.assignment_id })
    assert.equal(status, 200)
    assert.deepEqual(body.rubric.map((r) => [r.question_number, r.subpart, r.standard_answer, r.match]), [
      ['1', null, FIXTURE.stored[0].answer, 'exact'],
      ['2', 'a', 'F = kx for both parts.', 'whole_question'],
      ['2', 'b', 'F = kx for both parts.', 'whole_question'],
    ])
    assert.equal(body.rubric[0].criteria, '1 mark definition') // O4: marking notes pre-fill the criteria
    assert.equal(body.solution.status, 'solution_parsed')
    assert.deepEqual(body.solution.report, { matched: 3, total: 3, missing: [], extra: ['Q3a', 'Q3b', 'Q5b', 'Q7'] })
    assert.equal(body.solution.reparse_available, true)
    // The view never carries the answers or internal fields.
    const [, view] = await workflow('getAssignment', { assignment_id: a.assignment_id })
    assert.equal(view.solution_status, 'solution_parsed')
    for (const k of ['model_answers', 'solution_source_etag', 'solution_parse_model', 'solution_match']) assert.equal(k in view, false, k)
  })

  test('AI method ignores the key; no key, reading, stale and failed are reported as they are', async () => {
    const ai = await putAssignment('K-ai', { method: 'ai' })
    let [, body] = await workflow('getRubric', { assignment_id: ai.assignment_id })
    assert.equal(body.rubric.some((r) => 'standard_answer' in r), false)

    const none = await putAssignment('K-none', { solution_status: undefined, model_answers: undefined, solution_parsed_at: undefined })
    ;[, body] = await workflow('getRubric', { assignment_id: none.assignment_id })
    assert.equal(body.solution.status, null)
    assert.equal(body.solution.report, null)
    assert.equal(body.rubric.some((r) => 'standard_answer' in r), false)

    const reading = await putAssignment('K-reading', { solution_status: 'solution_parsing', model_answers: undefined, solution_parse_started_at: minutesAgo(1) })
    ;[, body] = await workflow('getRubric', { assignment_id: reading.assignment_id })
    assert.deepEqual([body.solution.status, body.solution.error], ['solution_parsing', null])

    const stale = await putAssignment('K-stale', { solution_status: 'solution_parsing', model_answers: undefined, solution_parse_started_at: minutesAgo(60) })
    ;[, body] = await workflow('getRubric', { assignment_id: stale.assignment_id })
    assert.equal(body.solution.status, 'solution_parse_failed')
    assert.equal(body.solution.error.code, 'timeout')

    const failed = await putAssignment('K-failed', {
      solution_status: 'solution_parse_failed', model_answers: undefined, solution_parse_error: { code: 'no_match', message: 'Not this paper.' },
    })
    ;[, body] = await workflow('getRubric', { assignment_id: failed.assignment_id })
    assert.deepEqual(body.solution.error, { code: 'no_match', message: 'Not this paper.' })
  })
})

describe('approving writes the grader file', () => {
  test('standard: answers go to both rubric files and the DB; the version counts up', async () => {
    const a = await putAssignment('K-approve')
    const [, got] = await workflow('getRubric', { assignment_id: a.assignment_id })
    const rubric = got.rubric.map((r, i) => ({ ...r, standard_answer: i === 2 ? 'Edited by the teacher.' : r.standard_answer }))
    assert.equal((await workflow('approveRubric', { assignment_id: a.assignment_id, rubric }))[0], 200)
    const file = await rubricFile(a)
    assert.deepEqual(await rubricFile(a, 'QPRubricWithAnswers'), file)
    assert.equal(file.source, 'approved')
    assert.equal(file.method, 'standard')
    assert.equal(file.rubric_version, 1)
    assert.equal(file.questions[1].subparts[1].standard_answer, 'Edited by the teacher.')
    assert.equal(file.questions[0].rubric, '1 mark definition')
    let item = await stored(a.assignment_id)
    assert.equal(item.qp_status, 'rubric_reviewed')
    assert.equal(item.rubric_version, 1)
    assert.equal(item.rubric_file_written, true)
    assert.equal(item.rubric[2].standard_answer, 'Edited by the teacher.')
    assert.equal(item.rubric[0].match, undefined) // UI-only fields are not stored

    await workflow('approveRubric', { assignment_id: a.assignment_id, rubric })
    item = await stored(a.assignment_id)
    assert.equal(item.rubric_version, 2)
    assert.equal((await rubricFile(a)).rubric_version, 2)
  })

  test('AI method: no answers in the file; migrated papers get no file; too long is refused', async () => {
    const ai = await putAssignment('K-approve-ai', { method: 'ai' })
    await workflow('approveRubric', { assignment_id: ai.assignment_id, rubric: [{ question_number: '1', max_marks: 2, criteria: 'c', standard_answer: 'ignored' }] })
    const file = await rubricFile(ai)
    assert.equal(file.method, 'ai')
    assert.equal('standard_answer' in file.questions[0], false)
    assert.equal('standard_answer' in (await stored(ai.assignment_id)).rubric[0], false)

    const migrated = await putAssignment('K-migrated', { questions: undefined })
    assert.equal((await workflow('approveRubric', { assignment_id: migrated.assignment_id, rubric: [{ question_number: 1, max_marks: 2 }] }))[0], 200)
    assert.equal((await stored(migrated.assignment_id)).rubric_file_written, false)
    await assert.rejects(rubricFile(migrated))

    const long = 'x'.repeat(3999)
    const huge = Array.from({ length: 60 }, (_, i) => ({ question_number: String(i + 1), max_marks: 1, criteria: long, standard_answer: long }))
    assert.equal((await workflow('approveRubric', { assignment_id: (await putAssignment('K-huge')).assignment_id, rubric: huge }))[0], 400)
  })

  test('changing the method makes the files "pending" so the old approval is never graded', async () => {
    const a = await putAssignment('K-switch')
    const [, got] = await workflow('getRubric', { assignment_id: a.assignment_id })
    await workflow('approveRubric', { assignment_id: a.assignment_id, rubric: got.rubric })
    assert.equal((await rubricFile(a)).source, 'approved')
    assert.equal((await workflow('setGradingMethod', { assignment_id: a.assignment_id, method: 'ai' }))[0], 200)
    assert.deepEqual(await rubricFile(a), solution.PENDING_RUBRIC)
    assert.deepEqual(await rubricFile(a, 'QPRubricWithAnswers'), solution.PENDING_RUBRIC)
    const item = await stored(a.assignment_id)
    assert.equal('rubric_file_written' in item, false)
    assert.equal(item.rubric_version, 1) // only ever counts up
  })

  test('a key read after the approval is offered, not applied', async () => {
    const a = await putAssignment('K-newer', {
      qp_status: 'rubric_reviewed', rubric_reviewed_at: minutesAgo(10), solution_parsed_at: minutesAgo(1),
      rubric: [{ question_number: '1', title: 't', max_marks: 2, criteria: 'mine', standard_answer: 'old' }],
    })
    const [, body] = await workflow('getRubric', { assignment_id: a.assignment_id })
    assert.equal(body.rubric[0].standard_answer, 'old')
    assert.equal(body.solution.newer_than_approval, true)
    assert.equal(body.suggested[0].standard_answer, FIXTURE.stored[0].answer)
    assert.equal(body.suggested[0].criteria, 'mine') // the teacher's criteria are kept
  })
})

describe('Start grading sends no answers, and the version only when the file was written', () => {
  test('payload', async () => {
    const saved = { driver: config.drivers.grading, url: config.grading.queueUrl }
    config.drivers.grading = 'sqs'
    config.grading.queueUrl = 'https://sqs.eu-north-1.amazonaws.com/1/grader'
    const jobs = []
    setGradingSender(async (m) => jobs.push(JSON.parse(m.MessageBody)))
    try {
      const a = await putAssignment('K-grade', {
        due_at: '2020-01-01', // grading opens only after the due date
        qp_status: 'rubric_reviewed', rubric_version: 3, rubric_file_written: true,
        rubric: [{ question_number: '1', title: 't', max_marks: 2, criteria: 'c', standard_answer: 'secret answer' }],
      })
      await table(config.tables.grading).put({
        evaluation_id: 'K-grade-row', assignment_id: a.assignment_id, qp_id: a.qp_id, student_id: 'S1', question_number: '1', status: 'corrected',
      })
      const [status, body] = await workflow('startGrading', { assignment_id: a.assignment_id })
      assert.deepEqual([status, body.triggered], [200, 1])
      assert.equal(jobs[0].rubric_version, 3)
      assert.deepEqual(jobs[0].rubric, [{ question_number: '1', title: 't', max_marks: 2, criteria: 'c' }])

      await putAssignment('K-grade', {
        due_at: '2020-01-01',
        qp_status: 'rubric_reviewed', rubric_version: 3, rubric_file_written: false,
        rubric: [{ question_number: '1', title: 't', max_marks: 2, criteria: 'c' }],
      })
      await table(config.tables.grading).put({
        evaluation_id: 'K-grade-row', assignment_id: a.assignment_id, qp_id: a.qp_id, student_id: 'S1', question_number: '1', status: 'corrected',
      })
      await workflow('startGrading', { assignment_id: a.assignment_id })
      assert.equal('rubric_version' in jobs.at(-1), false)
    } finally {
      config.drivers.grading = saved.driver
      config.grading.queueUrl = saved.url
      setGradingSender(undefined)
    }
  })
})

describe('upload and "Try again"', () => {
  test('markSolutionUploaded shows reading at once, never moves a parsed key back', async () => {
    const fresh = await putAssignment('K-mark', { solution_status: undefined, model_answers: undefined })
    let [status, body] = await workflow('markSolutionUploaded', { assignment_id: fresh.assignment_id })
    assert.deepEqual([status, body.solution_status], [200, 'solution_parsing'])
    assert.equal((await stored(fresh.assignment_id)).solution_status, 'solution_parsing')

    const failed = await putAssignment('K-mark-failed', { solution_status: 'solution_parse_failed', solution_parse_error: { code: 'x' } })
    ;[, body] = await workflow('markSolutionUploaded', { assignment_id: failed.assignment_id })
    assert.equal(body.solution_status, 'solution_parsing')
    assert.equal('solution_parse_error' in (await stored(failed.assignment_id)), false)

    const done = await putAssignment('K-mark-done')
    ;[status, body] = await workflow('markSolutionUploaded', { assignment_id: done.assignment_id })
    assert.deepEqual([status, body.solution_status], [200, 'solution_parsed'])
    assert.equal((await stored(done.assignment_id)).solution_status, 'solution_parsed')
    assert.equal((await workflow('markSolutionUploaded', { assignment_id: done.assignment_id }, 'T2'))[0], 403)
  })

  test('reparseSolution sends one parse_solution message; refused without the key or when not configured', async () => {
    const a = await putAssignment('K-again', { solution_status: 'solution_parse_failed', solution_parse_error: { code: 'unreadable' } })
    assert.equal((await workflow('reparseSolution', { assignment_id: a.assignment_id }))[0], 409) // no PDF yet
    await writeLocalObject(config.storage.pipelineBucket, solution.solutionKey(a.assignment_id, a.qp_id), Buffer.from('%PDF'), 'application/pdf')
    const [status, body] = await workflow('reparseSolution', { assignment_id: a.assignment_id })
    assert.deepEqual([status, body.solution_status], [200, 'solution_parsing'])
    assert.equal(sent.length, 1)
    assert.deepEqual(JSON.parse(sent[0].MessageBody), { type: 'parse_solution', assignment_id: a.assignment_id, qp_id: a.qp_id })
    assert.equal('solution_parse_error' in (await stored(a.assignment_id)), false)

    config.drivers.qpParse = 'log'
    const before = qpParseRequests.length
    assert.equal((await workflow('reparseSolution', { assignment_id: a.assignment_id }))[0], 503)
    assert.equal(qpParseRequests.length, before)
    assert.equal((await workflow('reparseSolution', { assignment_id: a.assignment_id }, 'T2'))[0], 403)
  })
})
