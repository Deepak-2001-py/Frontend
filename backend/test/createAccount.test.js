// scripts/create-account.mjs (its database part, scripts/lib/account.mjs) on PGlite: the account it
// makes logs in through the real API, a password reset works, and it refuses what it must not do.
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'

process.env.DB_DRIVER = 'pglite'
const { config, post, putUsers, startServer, stopServer } = await import('./helpers.js')
const { sql } = await import('../src/data/postgres.js')
const { upsertAccount } = await import('../scripts/lib/account.mjs')

const query = async (text, params) => {
  const out = await sql(text, params)
  return Array.isArray(out) ? { rows: out } : out
}
const login = (email, password, userType) => post('/auth/login', { email, password, userType })

describe('create-account script (database part)', () => {
  before(async () => {
    assert.equal(config.drivers.db, 'pglite')
    await startServer()
    await putUsers([
      { email: 'kid@x.edu', user_id: 'S1', name: 'Kid', userRole: 'student' },
      { email: 'off@x.edu', user_id: 'T9', name: 'Off', userRole: 'teacher', status: 'suspended' },
    ])
  })
  after(stopServer)

  test('creates a working admin login, listed in Admin → Users, with an audit entry', async () => {
    const done = await upsertAccount(query, { email: ' Boss@School.edu ', role: 'admin', name: 'Boss', password: 'Firstpass1' })
    assert.equal(done.result, 'created')
    const [status, session] = await login('boss@school.edu', 'Firstpass1', 'admin')
    assert.equal(status, 200)
    assert.equal(session.userRole, 'admin')
    const [ls, list] = await post('/admin', { operation: 'listUsers' }, { token: session.token })
    assert.equal(ls, 200)
    assert.ok(list.users.some((u) => u.email === 'boss@school.edu' && u.role === 'admin' && u.status === 'active'))
    const audit = await query("select item from gradeant.audit_logs where item->>'target' = 'boss@school.edu'")
    assert.equal(audit.rows[0].item.action, 'Created account (script)')
    assert.ok(!JSON.stringify(audit.rows).includes('Firstpass1'))
    const stored = (await query("select item from gradeant.users where email = 'boss@school.edu'")).rows[0].item
    assert.ok(!JSON.stringify(stored).includes('Firstpass1'))
  })

  test('sets a new password on an existing teacher/admin; the old one stops working', async () => {
    await upsertAccount(query, { email: 'tea@x.edu', role: 'teacher', name: 'Tea', password: 'Oldpass123' })
    const done = await upsertAccount(query, { email: 'tea@x.edu', password: 'Newpass456' })
    assert.equal(done.result, 'password set')
    assert.equal(done.role, 'teacher')
    assert.equal((await login('tea@x.edu', 'Newpass456', 'teacher'))[0], 200)
    assert.equal((await login('tea@x.edu', 'Oldpass123', 'teacher'))[0], 401)
  })

  test('refuses students, role changes, suspended accounts and weak passwords, changing nothing', async () => {
    const before = (await query('select count(*)::int as n from gradeant.users')).rows[0].n
    await assert.rejects(upsertAccount(query, { email: 'kid@x.edu', password: 'Newpass456' }), /only handles teacher and admin/)
    await assert.rejects(upsertAccount(query, { email: 'tea@x.edu', role: 'admin', password: 'Newpass456' }), /never changes roles/)
    await assert.rejects(upsertAccount(query, { email: 'off@x.edu', password: 'Newpass456' }), /suspended/)
    await assert.rejects(upsertAccount(query, { email: 'new@x.edu', role: 'student', password: 'Newpass456' }), /Role must be one of/)
    await assert.rejects(upsertAccount(query, { email: 'new@x.edu', role: 'teacher', password: 'short' }), /at least 8/)
    assert.equal((await query('select count(*)::int as n from gradeant.users')).rows[0].n, before)
    assert.equal((await login('tea@x.edu', 'Newpass456', 'teacher'))[0], 200) // untouched by the refused role change
  })
})
