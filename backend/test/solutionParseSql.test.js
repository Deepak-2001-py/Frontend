// sql/006_solution_parse.sql: the two functions the Python jsonifier calls (through PostgREST) to store
// the model answers read from an answer key. Run on PGlite, the same SQL Supabase runs.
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
  (await sql('select gradeant.assignment_solution_parse_begin($1, $2, $3, $4) as r', [id, qp, etag, '2026-12-07T10:00:00Z']))[0].r
const finish = async (id, qp, etag, set, remove = []) =>
  (await sql('select gradeant.assignment_solution_parse_finish($1, $2, $3, $4::jsonb, $5::text[]) as r', [id, qp, etag, JSON.stringify(set), remove]))[0].r

const QUESTIONS = [{ question_number: '1', subpart: null, question: 'Define binding energy.', max_marks: 5 }]
const ANSWERS = [{ question_number: '1', subpart: null, answer: 'The energy to split a nucleus.', marking_notes: '', confidence: 0.9, truncated: false }]
const parsed = { solution_status: 'solution_parsed', model_answers: ANSWERS, solution_parsed_at: '2026-12-07T10:01:00Z' }

describe('answer-key parse SQL functions (006)', () => {
  before(() => initDatabase({ seed: false, local: true }))
  after(closeDatabase)

  test('begin → finish stores the answers, bumps the version and never touches qp_status', async () => {
    await put('S-1', { qp_id: 'QP-1', qp_status: 'rubric_reviewed', questions: QUESTIONS, solution_parse_error: { code: 'x' }, title: 'HW' })
    assert.deepEqual(await begin('S-1', 'QP-1', 'e1'), { result: 'started', questions: QUESTIONS })
    let item = await get('S-1')
    assert.equal(item.solution_status, 'solution_parsing')
    assert.equal(item.solution_source_etag, 'e1')
    assert.equal(item.solution_parse_started_at, '2026-12-07T10:00:00Z')
    assert.equal('solution_parse_error' in item, false)
    assert.equal(item.qp_status, 'rubric_reviewed')

    assert.equal(await finish('S-1', 'QP-1', 'e1', parsed, ['solution_parse_failed_at']), 'applied')
    item = await get('S-1')
    assert.equal(item.solution_status, 'solution_parsed')
    assert.deepEqual(item.model_answers, ANSWERS)
    assert.equal(item.model_answers_version, 1)
    assert.equal(item.qp_status, 'rubric_reviewed')
    assert.deepEqual(item.questions, QUESTIONS)
    assert.equal(item.title, 'HW')

    // A repeated SQS delivery of the same key does nothing.
    assert.deepEqual(await begin('S-1', 'QP-1', 'e1'), { result: 'duplicate' })
    // A new upload parses again, even after the rubric was approved.
    assert.equal((await begin('S-1', 'QP-1', 'e2')).result, 'started')
    assert.equal(await finish('S-1', 'QP-1', 'e2', parsed), 'applied')
    assert.equal((await get('S-1')).model_answers_version, 2)
  })

  test('a newer upload wins: the older parse result is stale', async () => {
    await put('S-2', { qp_id: 'QP-2', qp_status: 'qp_parsed' })
    assert.deepEqual(await begin('S-2', 'QP-2', 'old'), { result: 'started', questions: null })
    await begin('S-2', 'QP-2', 'new')
    assert.equal(await finish('S-2', 'QP-2', 'old', parsed), 'stale')
    const item = await get('S-2')
    assert.equal(item.solution_status, 'solution_parsing')
    assert.equal('model_answers' in item, false)
    // A failure for the current parse is recorded without bumping the version…
    const failure = { solution_status: 'solution_parse_failed', solution_parse_error: { code: 'unreadable', message: 'x' } }
    assert.equal(await finish('S-2', 'QP-2', 'new', failure), 'applied')
    const failed = await get('S-2')
    assert.equal(failed.solution_status, 'solution_parse_failed')
    assert.equal('model_answers_version' in failed, false)
    // …a finish after the failure is stale, and the same key can be read again.
    assert.equal(await finish('S-2', 'QP-2', 'new', parsed), 'stale')
    assert.equal((await begin('S-2', 'QP-2', 'new')).result, 'started')
  })

  test('missing and wrong question paper are refused without writing; p_set must be an object', async () => {
    assert.deepEqual(await begin('S-nope', 'QP-3', 'e'), { result: 'missing' })
    await put('S-4', { qp_id: 'QP-4', qp_status: 'qp_uploaded' })
    assert.deepEqual(await begin('S-4', 'QP-other', 'e'), { result: 'missing' })
    assert.equal('solution_status' in (await get('S-4')), false)
    assert.equal(await finish('S-4', 'QP-other', 'e', parsed), 'stale')
    await begin('S-4', 'QP-4', 'e')
    await assert.rejects(finish('S-4', 'QP-4', 'e', ['not', 'an', 'object']), /p_set must be a JSON object/)
  })
})
