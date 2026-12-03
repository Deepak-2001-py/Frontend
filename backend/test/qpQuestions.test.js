// QP parse on upload, Group 4 (python-backend/QP_PARSE_PLAN.md): the API side of parsed question
// papers. The worker's result is simulated by writing the assignment item the way
// python-backend/functions/jsonifier.py stores it.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, beforeEach, describe, test } from 'node:test'
import { config, post, putUsers, startServer, stopServer, table, tokenFor } from './helpers.js'

const { readLocalObject } = await import('../src/aws/s3.js')
const { qpParseRequests, setQpParseSender } = await import('../src/aws/sqs.js')
const qpSchema = await import('../src/services/workflow/qpSchema.js')

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = JSON.parse(readFileSync(path.join(HERE, '..', '..', 'python-backend', 'tests', 'fixtures', 'qp_schema', 'mixed.json'), 'utf8'))

const USERS = [
  { email: 't@x.edu', user_id: 'T1', name: 'T', userRole: 'teacher' },
  { email: 't2@x.edu', user_id: 'T2', name: 'T2', userRole: 'teacher' },
  { email: 's@x.edu', user_id: 'S1', name: 'S', userRole: 'student', classes: ['PHY'] },
]
const as = (uid) => ({ token: tokenFor(USERS.find((u) => u.user_id === uid)) })
const workflow = (operation, payload = {}, uid = 'T1') => post('/workflow', { operation, ...payload }, as(uid))
const correction = (operation, payload = {}, uid = 'T1') => post('/correctanswer', { operation, ...payload }, as(uid))
const assignments = () => table(config.tables.assignments)
const grading = () => table(config.tables.grading)
const minutesAgo = (m) => new Date(Date.now() - m * 60_000).toISOString()

const PARSED = FIXTURE.flat // Q1 (5), Q2a (3), Q2b (4), Q3 (no marks printed)

async function putAssignment(id, item = {}) {
  await assignments().put({
    assignment_id: id, qp_id: `QP-${id}`, teacher_id: 'T1', title: 'HW', class_name: 'PHY', content_status: 'published',
    qp_status: 'qp_parsed', questions: PARSED, questions_source: 'qp_parse', questions_version: 1, qp_parsed_at: minutesAgo(1),
    ...item,
  })
  return { assignment_id: id, qp_id: `QP-${id}` }
}
const stored = async (id) => assignments().get({ assignment_id: id })
const readObject = async (key) => (await readLocalObject(config.storage.pipelineBucket, key)).body.toString('utf8')

let saved
let sent
before(async () => {
  await startServer()
  await putUsers(USERS)
  saved = { storage: { ...config.storage }, qpParse: config.drivers.qpParse, url: config.qpParse.queueUrl }
  Object.assign(config.storage, { uploadLayout: 'pipeline', pipelineBucket: config.storage.uploadBucket || 'test-bucket', pipelineRoot: 'Data_warehouse' })
  config.storage.uploadBucket = config.storage.pipelineBucket
})
after(async () => {
  Object.assign(config.storage, saved.storage)
  config.drivers.qpParse = saved.qpParse
  config.qpParse.queueUrl = saved.url
  setQpParseSender(undefined)
  await stopServer()
})
beforeEach(() => {
  sent = []
  config.drivers.qpParse = 'sqs'
  config.qpParse.queueUrl = 'https://sqs.eu-north-1.amazonaws.com/1/jsonifier'
  setQpParseSender(async (m) => sent.push(m))
})

describe('qpSchema.js matches the Python serializer (shared fixture)', () => {
  test('grader schema and answer schema', () => {
    assert.deepEqual(qpSchema.toGraderSchema(FIXTURE.flat), FIXTURE.grader)
    assert.equal(qpSchema.toAnswerSchema(FIXTURE.flat), FIXTURE.answer)
    assert.equal(qpSchema.totalMarks(FIXTURE.flat), 12)
    assert.equal(qpSchema.marksComplete(FIXTURE.flat), false)
  })

  test('mergeEdits: text and marks only, unknown questions refused', () => {
    const { questions, changed } = qpSchema.mergeEdits(PARSED, [
      { question_number: '3', corrected_max_marks: 6 },
      { question_number: 2, subpart: '(A)', corrected_question: ' Hooke ', is_latex: true },
    ], { reviewer: 'T1', now: 't' })
    assert.equal(changed, 2)
    assert.equal(questions[3].max_marks, 6)
    assert.equal(questions[1].question, 'Hooke')
    assert.equal(PARSED[3].max_marks, null) // input untouched
    assert.equal(qpSchema.structureKey(questions), qpSchema.structureKey(PARSED))
    assert.throws(() => qpSchema.mergeEdits(PARSED, [{ question_number: '9', corrected_max_marks: 1 }]), /not on this paper/)
    assert.throws(() => qpSchema.mergeEdits(PARSED, [{ question_number: '1', corrected_max_marks: 'x' }]), /between 0 and 1000/)
    assert.throws(() => qpSchema.mergeEdits(PARSED, [{ question_number: '1', corrected_question: '  ' }]), /can't be empty/)
  })
})

describe('reading parsed questions', () => {
  test('stored questions come first, right after the parse (no student rows needed)', async () => {
    const a = await putAssignment('A-read')
    const [status, body] = await workflow('getParsedQuestions', { assignment_id: a.assignment_id })
    assert.equal(status, 200)
    assert.equal(body.qp_status, 'qp_parsed')
    assert.equal(body.source, 'qp_parse')
    assert.equal(body.questions.length, 4)
    assert.equal(body.paper_total, 12)
    assert.equal(body.marks_complete, false)
    assert.equal(body.reparse_available, true)
    assert.deepEqual(body.questions[1], { question_number: '2', subpart: 'a', question: "State Hooke's law.", max_marks: 3, ocr_confidence: 1, question_reviewed: false })

    const [, review] = await correction('getQuestionsForCorrection', a)
    assert.equal(review.questions.length, 4)
    assert.equal(review.questions[3].max_marks, null)

    // Payloads of the assignment views stay small: no questions array, no internal fields.
    const [, view] = await workflow('getAssignment', { assignment_id: a.assignment_id })
    assert.equal('questions' in view, false)
    assert.equal('qp_source_etag' in view, false)
    assert.equal(view.question_count, 4)
    assert.equal(view.total_marks, 12)
  })

  test('another teacher can not read them', async () => {
    const a = await putAssignment('A-other')
    assert.equal((await workflow('getParsedQuestions', { assignment_id: a.assignment_id }, 'T2'))[0], 403)
    assert.equal((await correction('getQuestionsForCorrection', a, 'T2'))[0], 403)
  })

  test('a parse stuck for longer than QP_PARSE_STALE_MINUTES is reported as failed', async () => {
    const a = await putAssignment('A-stale', { qp_status: 'qp_parsing', questions: undefined, qp_parse_started_at: minutesAgo(20) })
    const [, body] = await workflow('getParsedQuestions', { assignment_id: a.assignment_id })
    assert.equal(body.qp_status, 'qp_parse_failed')
    assert.equal(body.qp_parse_error.code, 'timeout')
    // A newer re-parse request is not stale even though the earlier attempt started long ago.
    await assignments().update({
      Key: { assignment_id: a.assignment_id },
      UpdateExpression: 'SET qp_parse_requested_at = :t',
      ExpressionAttributeValues: { ':t': minutesAgo(1) },
    })
    assert.equal((await workflow('getParsedQuestions', { assignment_id: a.assignment_id }))[1].qp_status, 'qp_parsing')
  })

  test('a worker failure is shown with its fixed message', async () => {
    const a = await putAssignment('A-fail', {
      qp_status: 'qp_parse_failed', questions: undefined, qp_parse_error: { code: 'unreadable', message: "We couldn't read the questions from this PDF." },
    })
    const [, body] = await workflow('getParsedQuestions', { assignment_id: a.assignment_id })
    assert.deepEqual([body.qp_status, body.qp_parse_error.code, body.questions], ['qp_parse_failed', 'unreadable', []])
    assert.equal((await workflow('setGradingMethod', { assignment_id: a.assignment_id, method: 'ai' }))[0], 409)
  })
})

describe('upload → parsing state', () => {
  test('markQpUploaded flips a fresh paper to parsing, never a parsed one back', async () => {
    const fresh = await putAssignment('A-mark', { qp_status: 'qp_uploaded', questions: undefined })
    let [status, body] = await workflow('markQpUploaded', { assignment_id: fresh.assignment_id })
    assert.deepEqual([status, body.qp_status], [200, 'qp_parsing'])
    assert.equal((await stored(fresh.assignment_id)).qp_status, 'qp_parsing')
    assert.equal((await workflow('setGradingMethod', { assignment_id: fresh.assignment_id, method: 'ai' }))[0], 409)

    const done = await putAssignment('A-mark2')
    ;[status, body] = await workflow('markQpUploaded', { assignment_id: done.assignment_id })
    assert.deepEqual([status, body.qp_status], [200, 'qp_parsed'])
    assert.equal((await stored(done.assignment_id)).qp_status, 'qp_parsed')
    assert.equal((await workflow('markQpUploaded', { assignment_id: done.assignment_id }, 'T2'))[0], 403)
  })
})

describe('re-parse ("Try again")', () => {
  test('sends one parse_qp message to the jsonifier queue and shows parsing', async () => {
    const a = await putAssignment('A-again', { qp_status: 'qp_parse_failed', questions: undefined, qp_parse_error: { code: 'unreadable' } })
    const { writeLocalObject } = await import('../src/aws/s3.js')
    await writeLocalObject(config.storage.pipelineBucket, `Data_warehouse/teachers/QP_Rubric/${a.assignment_id}__${a.qp_id}/QP_pdfs/${a.qp_id}.pdf`, Buffer.from('%PDF'), 'application/pdf')
    const [status, body] = await workflow('reparseQuestionPaper', { assignment_id: a.assignment_id })
    assert.deepEqual([status, body.qp_status], [200, 'qp_parsing'])
    assert.equal(sent.length, 1)
    assert.equal(sent[0].QueueUrl, config.qpParse.queueUrl)
    assert.deepEqual(JSON.parse(sent[0].MessageBody), { type: 'parse_qp', assignment_id: a.assignment_id, qp_id: a.qp_id })
    const item = await stored(a.assignment_id)
    assert.equal(item.qp_status, 'qp_parsing')
    assert.equal('qp_parse_error' in item, false)
  })

  test('refused without the PDF, when locked, and when not configured', async () => {
    const noPdf = await putAssignment('A-nopdf')
    assert.equal((await workflow('reparseQuestionPaper', { assignment_id: noPdf.assignment_id }))[0], 409)
    const locked = await putAssignment('A-locked', { qp_status: 'rubric_reviewed' })
    assert.equal((await workflow('reparseQuestionPaper', { assignment_id: locked.assignment_id }))[0], 409)
    config.drivers.qpParse = 'log'
    const before = qpParseRequests.length
    assert.equal((await workflow('reparseQuestionPaper', { assignment_id: noPdf.assignment_id }))[0], 503)
    assert.equal(qpParseRequests.length, before)
    assert.equal(sent.length, 0)
  })
})

describe('teacher edits and confirm', () => {
  test('confirm needs every mark; a marks edit then writes the grader files', async () => {
    const a = await putAssignment('A-confirm')
    let [status, body] = await workflow('confirmQuestions', { assignment_id: a.assignment_id })
    assert.equal(status, 409)
    assert.match(body.error ?? body.message ?? JSON.stringify(body), /add marks for Q3/)

    // No student rows yet: the stored copy alone is a success (was a 404 before).
    ;[status, body] = await correction('submitQuestionCorrections', { ...a, corrections: [{ question_number: '3', corrected_max_marks: 6 }] })
    assert.equal(status, 200)
    assert.equal(body.stored_updated, 1)
    assert.equal(body.schema_written, true)
    let item = await stored(a.assignment_id)
    assert.equal(item.questions[3].max_marks, 6)
    assert.equal(item.questions_version, 2)
    assert.equal(item.total_marks, 18)
    assert.equal(item.qp_schema_complete, true)

    const keys = qpSchema.schemaKeys(a.assignment_id, a.qp_id)
    const expected = qpSchema.toGraderSchema(item.questions)
    for (const key of keys.graderJson) assert.deepEqual(JSON.parse(await readObject(key)), expected)
    assert.equal(await readObject(keys.answerTxt), qpSchema.toAnswerSchema(item.questions))

    ;[status] = await workflow('confirmQuestions', { assignment_id: a.assignment_id })
    assert.equal(status, 200)
    item = await stored(a.assignment_id)
    assert.ok(item.questions_confirmed_at)
    assert.equal(item.total_marks, 18)
  })

  test('before marks are complete the grader file is a placeholder', async () => {
    const a = await putAssignment('A-pending')
    await correction('submitQuestionCorrections', { ...a, corrections: [{ question_number: '1', corrected_question: 'Define binding energy per nucleon.' }] })
    const [key] = qpSchema.schemaKeys(a.assignment_id, a.qp_id).graderJson
    assert.deepEqual(JSON.parse(await readObject(key)), qpSchema.MARKS_PENDING)
    assert.equal((await stored(a.assignment_id)).qp_schema_complete, false)
  })

  test('edits reach students\' rows that already exist; bad edits and edits while parsing are refused', async () => {
    const a = await putAssignment('A-fan')
    await grading().put({ evaluation_id: 'r1', assignment_id: a.assignment_id, qp_id: a.qp_id, student_id: 'S1', question_number: '3', question: 'old', max_marks: null, teacher_id: 'T1' })
    await grading().put({ evaluation_id: 's1', type: 'summary', assignment_id: a.assignment_id, qp_id: a.qp_id, student_id: 'S1', teacher_id: 'T1' })
    const [status, body] = await correction('submitQuestionCorrections', {
      ...a, corrections: [{ question_number: '3', corrected_question: 'Derive PV = nRT.', corrected_max_marks: 6 }],
    })
    assert.equal(status, 200)
    assert.equal(body.total_records_updated, 1)
    const row = await grading().get({ evaluation_id: 'r1' })
    assert.deepEqual([row.question, row.max_marks], ['Derive PV = nRT.', 6])

    assert.equal((await correction('submitQuestionCorrections', { ...a, corrections: [{ question_number: '9', corrected_max_marks: 1 }] }))[0], 400)
    assert.equal((await correction('submitQuestionCorrections', { ...a, corrections: [{ question_number: '1' }] }, 'T2'))[0], 403)
    await assignments().update({
      Key: { assignment_id: a.assignment_id },
      UpdateExpression: 'SET qp_status = :s, qp_parse_requested_at = :t',
      ExpressionAttributeValues: { ':s': 'qp_parsing', ':t': minutesAgo(0) },
    })
    assert.equal((await correction('submitQuestionCorrections', { ...a, corrections: [{ question_number: '1', corrected_max_marks: 2 }] }))[0], 409)
    assert.equal((await workflow('confirmQuestions', { assignment_id: a.assignment_id }))[0], 409)
  })
})
