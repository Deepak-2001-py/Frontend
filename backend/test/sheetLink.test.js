// getSheetLink (/correctanswer): a short-lived private link to a student's uploaded answer PDF, so
// answers (and blanks) can be checked against the paper. Students: only their own; teachers: only
// their assignments; no sheet → 404.
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { config, post, putUsers, startServer, stopServer, table, tokenFor } from './helpers.js'

const { writeLocalObject } = await import('../src/aws/s3.js')

const USERS = [
  { email: 't@x.edu', user_id: 'T1', name: 'Priya', userRole: 'teacher' },
  { email: 'other@x.edu', user_id: 'T2', name: 'Omar', userRole: 'teacher' },
  { email: 'a@x.edu', user_id: 'S1', name: 'Okafor', userRole: 'student', classes: ['PHY'] },
  { email: 'b@x.edu', user_id: 'S2', name: 'Bea', userRole: 'student', classes: ['PHY'] },
]
const link = (email, payload) => post('/correctanswer', { operation: 'getSheetLink', ...payload }, { token: tokenFor(USERS.find((u) => u.email === email)) })

describe('answer sheet links', () => {
  before(async () => {
    await startServer()
    await putUsers(USERS)
    Object.assign(config.storage, { pipelineBucket: config.storage.uploadBucket || 'test-bucket', pipelineRoot: 'Data_warehouse' })
    await table(config.tables.assignments).put({ assignment_id: 'A-S', qp_id: 'QP-S', teacher_id: 'T1', class_name: 'PHY', title: 'HW', content_status: 'published' })
    await writeLocalObject(config.storage.pipelineBucket, 'Data_warehouse/students/assignments/A-S__QP-S/original_pdf/S1.pdf', Buffer.from('%PDF-1.4 sheet'), 'application/pdf')
  })
  after(stopServer)

  test('a student opens their own sheet; the link serves the PDF', async () => {
    const [status, body] = await link('a@x.edu', { assignment_id: 'A-S' })
    assert.equal(status, 200, JSON.stringify(body))
    assert.equal(body.expires_in, 300)
    const res = await fetch(body.url)
    assert.equal(res.status, 200)
    assert.equal(Buffer.from(await res.arrayBuffer()).toString(), '%PDF-1.4 sheet')
  })

  test("a student can't open someone else's sheet; no upload is a 404", async () => {
    assert.equal((await link('a@x.edu', { assignment_id: 'A-S', student_id: 'S2' }))[0], 403)
    const [status, body] = await link('b@x.edu', { assignment_id: 'A-S' })
    assert.deepEqual([status, body.message ?? body.error], [404, 'No uploaded answer sheet was found for this assignment.'])
  })

  test('only the assignment\'s teacher (or an admin) opens a student\'s sheet', async () => {
    assert.equal((await link('t@x.edu', { assignment_id: 'A-S', student_id: 'S1' }))[0], 200)
    assert.equal((await link('other@x.edu', { assignment_id: 'A-S', student_id: 'S1' }))[0], 403)
    assert.equal((await link('t@x.edu', { assignment_id: 'A-S' }))[0], 400) // which student?
    assert.equal((await link('t@x.edu', { assignment_id: 'A-missing', student_id: 'S1' }))[0], 404)
  })
})
