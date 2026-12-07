// Corrected answer / question text must reach the database exactly as the student or teacher wrote it
// (LaTeX backslashes, $ and $$, Markdown, Unicode, newlines), and anything that isn't clean text must be
// refused with a clear message instead of being stored or crashing the write.
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'

process.env.DB_DRIVER = 'pglite'
const { config, post, putUsers, startServer, stopServer, tokenFor } = await import('./helpers.js')
const { sql } = await import('../src/data/postgres.js')

const USERS = [
  { email: 't@x.edu', user_id: 'T1', name: 'Priya', userRole: 'teacher' },
  { email: 'a@x.edu', user_id: 'S1', name: 'Okafor', userRole: 'student', classes: ['PHY-204'] },
]
const as = (email) => ({ token: tokenFor(USERS.find((u) => u.email === email)) })
const workflow = (email, operation, payload = {}) => post('/workflow', { operation, ...payload }, as(email))

const LATEX = String.raw`* **b)** $\rho_w = 1\text{ g/cm}^3 \quad \text{HW}\%_w = 11.11\%$
$$\frac{1\text{ g}_w}{\text{cm}^3} \times \frac{6.022 \times 10^{23}}{1} = \boxed{6.69 \times 10^{22}}$$
Δm·c² ≈ 931.5 MeV — "quoted" 'text' \\ back\slash \$5 🙂`

const row = (a, q, answer) => ({
  question: `Question ${q}`,
  student_answer: answer,
  ocr_answer: answer,
  max_marks: 5,
  question_number: q,
  answer_with: 'without_standard_answer',
  evaluation_id: `tx-${a.assignment_id}-${q}`,
  assignment_id: a.assignment_id,
  qp_id: a.qp_id,
  student_id: 'S1',
  timestamp: 1794931265,
})
const stored = async (id) => (await sql('select item from gradeant.assignment_grading where evaluation_id = $1', [id]))[0]?.item

describe('corrected text is stored exactly, and bad input is refused', () => {
  let a
  before(async () => {
    assert.equal(config.drivers.db, 'pglite')
    await startServer()
    await putUsers(USERS)
    ;[, a] = await workflow('t@x.edu', 'createAssignment', { title: 'Nuclear HW', class_name: 'PHY-204' })
    await sql('select gradeant.grading_replace_rows($1::jsonb, $2::text[])', [JSON.stringify([1, 2, 3].map((q) => row(a, q, `read ${q}`))), []])
  })
  after(stopServer)

  const correct = (corrections) => post('/correctanswer', { operation: 'submitAnswerCorrections', corrections }, as('a@x.edu'))

  test('a LaTeX + Markdown + Unicode answer round-trips byte for byte', async () => {
    const id = `tx-${a.assignment_id}-1`
    const [status, body] = await correct([{ evaluation_id: id, question_number: 1, corrected_answer: LATEX, is_latex: true }])
    assert.equal(status, 200, JSON.stringify(body))
    const item = await stored(id)
    assert.equal(item.student_answer, LATEX)
    assert.equal(item.is_latex, true)
    assert.equal(item.ocr_answer, 'read 1') // the text as read from the paper is kept
    assert.equal(item.status, 'corrected')

    const [, back] = await post('/correctanswer', { operation: 'getAnswersForCorrection', student_id: 'S1', assignment_id: a.assignment_id }, as('a@x.edu'))
    const answer = back.answers.find((x) => x.evaluation_id === id)
    assert.equal(answer.student_answer, LATEX)
    assert.equal(answer.is_latex, true)
  })

  test('Windows line endings become \\n; outer blank lines go; inner spacing stays', async () => {
    const id = `tx-${a.assignment_id}-2`
    const [status] = await correct([{ evaluation_id: id, question_number: 2, corrected_answer: '\r\n  line 1\r\n\r\n    indented $x$\r\n', is_latex: false }])
    assert.equal(status, 200)
    const item = await stored(id)
    assert.equal(item.student_answer, '  line 1\n\n    indented $x$')
    assert.equal(item.is_latex, false)
  })

  test('refused, nothing stored: non-text answers, control characters, oversize text, a non-boolean is_latex', async () => {
    const id = `tx-${a.assignment_id}-3`
    for (const [bad, why] of [
      [{ corrected_answer: 42 }, /must be text/],
      [{ corrected_answer: { x: 1 } }, /must be text/],
      [{ corrected_answer: 'a\u0000b' }, /characters that can't be stored/],
      [{ corrected_answer: 'x'.repeat(20_001) }, /longer than 20000/],
      [{ corrected_answer: 'fine', is_latex: 'false' }, /is_latex must be true or false/],
      [{ corrected_answer: '   \n ' }, /required/],
    ]) {
      const [status, body] = await correct([{ evaluation_id: id, question_number: 3, ...bad }])
      assert.equal(status, 404, JSON.stringify(body)) // nothing was corrected
      assert.equal(body.success, false)
      assert.match(body.errors.join(' '), why)
    }
    const item = await stored(id)
    assert.equal(item.student_answer, 'read 3')
    assert.equal(item.status, undefined)
  })

  test('a mix of good and bad corrections: 207, the good one saved, the bad one named', async () => {
    const [status, body] = await correct([
      { evaluation_id: `tx-${a.assignment_id}-3`, question_number: 3, corrected_answer: 'ok $y$', is_latex: true },
      { evaluation_id: `tx-${a.assignment_id}-2`, question_number: 2, corrected_answer: 7 },
    ])
    assert.equal(status, 207)
    assert.equal(body.success, false)
    assert.equal(body.total_updated, 1)
    assert.equal((await stored(`tx-${a.assignment_id}-3`)).student_answer, 'ok $y$')
  })

  test('a blank answer can be confirmed as blank, and only explicitly', async () => {
    const id = `tx-${a.assignment_id}-2`
    // Empty without the confirmation is still refused, so an answer can't be wiped by accident.
    let [status, body] = await correct([{ evaluation_id: id, question_number: 2, corrected_answer: '' }])
    assert.equal(status, 404)
    assert.match(body.errors.join(' '), /required/)
    for (const [bad, why] of [
      [{ corrected_answer: 'some text', blank: true }, /blank is only for an empty answer/],
      [{ corrected_answer: '', blank: 'yes' }, /blank must be true or false/],
    ]) {
      ;[status, body] = await correct([{ evaluation_id: id, question_number: 2, ...bad }])
      assert.equal(status, 404, JSON.stringify(body))
      assert.match(body.errors.join(' '), why)
    }
    // Confirmed: stored empty, marked blank, counts as reviewed.
    ;[status, body] = await correct([{ evaluation_id: id, question_number: 2, corrected_answer: '', blank: true, is_latex: true }])
    assert.equal(status, 200, JSON.stringify(body))
    assert.equal(body.updated_items[0].blank, true)
    const item = await stored(id)
    assert.equal(item.student_answer, '')
    assert.equal(item.answer_blank, true)
    assert.equal(item.is_latex, false)
    assert.equal(item.status, 'corrected')
    const [, back] = await post('/correctanswer', { operation: 'getAnswersForCorrection', student_id: 'S1', assignment_id: a.assignment_id }, as('a@x.edu'))
    assert.equal(back.answers.find((x) => x.evaluation_id === id).blank, true)
    // Typing an answer later clears the blank mark.
    ;[status] = await correct([{ evaluation_id: id, question_number: 2, corrected_answer: 'found it after all' }])
    assert.equal(status, 200)
    assert.equal((await stored(id)).answer_blank, false)
  })

  test('a teacher question fix stores the same cleaned text on every student copy', async () => {
    const text = '\r\n' + String.raw`Find $\Delta E$ for \textbf{U-235}: $$E = \Delta m c^2$$` + '\r\n'
    const [status, body] = await post(
      '/correctanswer',
      {
        operation: 'submitQuestionCorrections',
        qp_id: a.qp_id,
        assignment_id: a.assignment_id,
        corrections: [{ question_number: 1, corrected_question: text, is_latex: true }],
      },
      as('t@x.edu'),
    )
    assert.ok(status === 200, JSON.stringify(body))
    const item = await stored(`tx-${a.assignment_id}-1`)
    assert.equal(item.question, String.raw`Find $\Delta E$ for \textbf{U-235}: $$E = \Delta m c^2$$`)
    assert.equal(item.question_is_latex, true)

    for (const [bad, why] of [
      [{ corrected_question: ['x'] }, /must be text/],
      [{ corrected_question: 'q\u0007' }, /characters that can't be stored/],
      [{ corrected_question: 'ok', is_latex: 1 }, /is_latex must be true or false/],
    ]) {
      const [st, res] = await post(
        '/correctanswer',
        { operation: 'submitQuestionCorrections', qp_id: a.qp_id, assignment_id: a.assignment_id, corrections: [{ question_number: 1, ...bad }] },
        as('t@x.edu'),
      )
      assert.ok(st >= 400 || res.success === false, JSON.stringify(res))
      assert.match((res.errors ?? [res.error ?? res.message]).join(' '), why)
    }
    assert.equal((await stored(`tx-${a.assignment_id}-1`)).question, String.raw`Find $\Delta E$ for \textbf{U-235}: $$E = \Delta m c^2$$`)
  })
})
