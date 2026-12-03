// sql/004_qp_parse.sql: the two functions the Python jsonifier calls (through PostgREST) to store a
// parsed question paper on gradeant.assignments. Run on PGlite, the same SQL Supabase runs.
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'

process.env.DB_DRIVER = 'pglite'
await import('./helpers.js')
const { initDatabase, closeDatabase, sql } = await import('../src/data/postgres.js')

const put = (id, item) =>
  sql('insert into gradeant.assignments (assignment_id, item) values ($1, $2::jsonb) on conflict (assignment_id) do update set item = excluded.item', [
    id,
    JSON.stringify({ assignment_id: id, ...item }),
  ])
const get = async (id) => (await sql('select item from gradeant.assignments where assignment_id = $1', [id]))[0].item
const begin = async (id, qp, etag) =>
  (await sql('select gradeant.assignment_qp_parse_begin($1, $2, $3, $4) as r', [id, qp, etag, '2026-12-01T10:00:00Z']))[0].r
const finish = async (id, qp, etag, set, remove = []) =>
  (await sql('select gradeant.assignment_qp_parse_finish($1, $2, $3, $4::jsonb, $5::text[]) as r', [id, qp, etag, JSON.stringify(set), remove]))[0].r

const QUESTIONS = [{ question_number: '1', subpart: null, question: 'Define binding energy.', max_marks: 5 }]

describe('question-paper parse SQL functions (004)', () => {
  before(() => initDatabase({ seed: false, local: true }))
  after(closeDatabase)

  test('begin → finish stores the questions and bumps the version', async () => {
    await put('A-1', { qp_id: 'QP-1', qp_status: 'qp_uploaded', qp_parse_error: { code: 'x' }, title: 'HW' })
    assert.deepEqual(await begin('A-1', 'QP-1', 'e1'), { result: 'started', questions: null })
    let item = await get('A-1')
    assert.equal(item.qp_status, 'qp_parsing')
    assert.equal(item.qp_source_etag, 'e1')
    assert.equal(item.qp_parse_started_at, '2026-12-01T10:00:00Z')
    assert.equal('qp_parse_error' in item, false)

    assert.equal(await finish('A-1', 'QP-1', 'e1', { qp_status: 'qp_parsed', questions: QUESTIONS }, ['qp_parse_error']), 'applied')
    item = await get('A-1')
    assert.equal(item.qp_status, 'qp_parsed')
    assert.deepEqual(item.questions, QUESTIONS)
    assert.equal(item.questions_version, 1)
    assert.equal(item.title, 'HW') // the rest of the item is kept

    // A repeated SQS delivery of the same PDF does nothing.
    assert.deepEqual(await begin('A-1', 'QP-1', 'e1'), { result: 'duplicate' })
    // A new upload (new etag) parses again and hands back the stored list for the structure check.
    assert.deepEqual(await begin('A-1', 'QP-1', 'e2'), { result: 'started', questions: QUESTIONS })
    assert.equal(await finish('A-1', 'QP-1', 'e2', { qp_status: 'qp_parsed', questions: QUESTIONS }), 'applied')
    assert.equal((await get('A-1')).questions_version, 2)
  })

  test('a newer upload wins: the older parse result is stale', async () => {
    await put('A-2', { qp_id: 'QP-2', qp_status: 'qp_uploaded' })
    await begin('A-2', 'QP-2', 'old')
    await begin('A-2', 'QP-2', 'new')
    assert.equal(await finish('A-2', 'QP-2', 'old', { qp_status: 'qp_parsed', questions: QUESTIONS }), 'stale')
    const item = await get('A-2')
    assert.equal(item.qp_status, 'qp_parsing')
    assert.equal('questions' in item, false)
    // A failure for the current parse is recorded without bumping the version.
    assert.equal(await finish('A-2', 'QP-2', 'new', { qp_status: 'qp_parse_failed', qp_parse_error: { code: 'unreadable' } }), 'applied')
    const failed = await get('A-2')
    assert.equal(failed.qp_status, 'qp_parse_failed')
    assert.equal('questions_version' in failed, false)
    // …and a failed paper can be parsed again.
    assert.equal((await begin('A-2', 'QP-2', 'new')).result, 'started')
  })

  test('locked, missing and wrong question paper are refused without writing', async () => {
    await put('A-3', { qp_id: 'QP-3', qp_status: 'rubric_reviewed', questions: QUESTIONS })
    assert.deepEqual(await begin('A-3', 'QP-3', 'e'), { result: 'locked' })
    assert.equal((await get('A-3')).qp_status, 'rubric_reviewed')
    assert.equal(await finish('A-3', 'QP-3', 'e', { qp_status: 'qp_parsed' }), 'stale')

    assert.deepEqual(await begin('A-nope', 'QP-3', 'e'), { result: 'missing' })
    await put('A-4', { qp_id: 'QP-4', qp_status: 'qp_uploaded' })
    assert.deepEqual(await begin('A-4', 'QP-other', 'e'), { result: 'missing' })
    assert.equal((await get('A-4')).qp_status, 'qp_uploaded')
  })

  test('migrated assignments without qp_status can be parsed; p_set must be an object', async () => {
    await put('A-5', { qp_id: 'QP-5' })
    assert.equal((await begin('A-5', 'QP-5', 'e')).result, 'started')
    await assert.rejects(finish('A-5', 'QP-5', 'e', ['not', 'an', 'object']), /p_set must be a JSON object/)
  })
})
