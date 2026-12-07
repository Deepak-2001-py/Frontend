// Class join codes, Group 2 (backend/CLASS_CODE_PLAN.md): the storage layer on whichever data driver
// the suite runs with (npm test: DynamoDB emulator; npm run test:pg / DB_DRIVER=pglite: Postgres).
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { config, putUsers, startServer, stopServer, table } from './helpers.js'

const classes = await import('../src/repositories/classes.repository.js')
const { setStudentClasses, getUserByEmail } = await import('../src/repositories/users.repository.js')
const { writeAuditLog } = await import('../src/repositories/audit.js')
const { isConditionalCheckFailed } = await import('../src/lib/errors.js')

const RUN = Date.now().toString(36).toUpperCase()
const row = (name, code, extra = {}) => ({ class_name: name, join_code: code, code_created_at: 't0', code_created_by: 'T1', code_rotations: 0, ...extra })
const rejectsCondition = (promise) => assert.rejects(promise, (err) => isConditionalCheckFailed(err))

before(async () => {
  await startServer()
  await putUsers([
    { email: 'fresh@x.edu', user_id: 'S10', name: 'Fresh', userRole: 'student' },
    { email: 'invited@x.edu', user_id: 'S11', name: 'Invited', userRole: 'student', classes: ['PHY'] },
  ])
})
after(stopServer)

describe(`class codes storage (${config.drivers.db})`, () => {
  test('create is conditional: one row per class', async () => {
    await classes.createClassCode(row(`10A-${RUN}`, `AAAA${RUN}`.slice(0, 8)))
    await rejectsCondition(classes.createClassCode(row(`10A-${RUN}`, 'BBBBBBBB')))
    assert.equal((await classes.getClass(`10A-${RUN}`)).join_code, `AAAA${RUN}`.slice(0, 8))
    assert.equal(await classes.getClass(`nope-${RUN}`), undefined)
  })

  test('lookup by code finds the class, and a rotated-away code no longer does', async () => {
    const name = `10B-${RUN}`
    await classes.createClassCode(row(name, 'CCCC2345'))
    assert.equal((await classes.classByCode('CCCC2345')).class_name, name)
    assert.equal(await classes.codeInUse('CCCC2345'), true)
    assert.equal(await classes.classByCode('ZZZZ9999'), null)
    assert.equal(await classes.codeInUse('ZZZZ9999'), false)

    await classes.rotateClassCode(name, 'CCCC2345', 'DDDD2345', { by: 'T2', at: 't1', rotations: 1 })
    assert.equal(await classes.classByCode('CCCC2345'), null)
    const rotated = await classes.classByCode('DDDD2345')
    assert.equal(rotated.class_name, name)
    assert.equal(rotated.code_created_by, 'T2')
    assert.equal(rotated.code_rotations, 1)
    // A rotation based on a stale code fails and changes nothing.
    await rejectsCondition(classes.rotateClassCode(name, 'CCCC2345', 'EEEE2345', { by: 'T3', at: 't2', rotations: 2 }))
    assert.equal((await classes.getClass(name)).join_code, 'DDDD2345')
    assert.ok((await classes.allClassCodes()).some((c) => c.class_name === name))
  })

  test('a student\'s class list only changes from the version read', async () => {
    // Never set by a class code (a self-signed-up student): no classes_version yet.
    await setStudentClasses('fresh@x.edu', undefined, ['10A'], 't1')
    let fresh = await getUserByEmail('fresh@x.edu')
    assert.deepEqual([fresh.classes, fresh.classes_version], [['10A'], 1])
    await rejectsCondition(setStudentClasses('fresh@x.edu', undefined, ['X'], 't2')) // someone set it meanwhile
    await rejectsCondition(setStudentClasses('fresh@x.edu', 7, ['X'], 't2')) // stale version
    await setStudentClasses('fresh@x.edu', 1, ['10A', '10B'], 't3')
    fresh = await getUserByEmail('fresh@x.edu')
    assert.deepEqual([fresh.classes, fresh.classes_version], [['10A', '10B'], 2])
    // An invited student (classes set by the invite, no version) keeps the invited class.
    await setStudentClasses('invited@x.edu', undefined, ['PHY', '10A'], 't4')
    const invited = await getUserByEmail('invited@x.edu')
    assert.deepEqual(invited.classes, ['PHY', '10A'])
    assert.equal(invited.userRole, 'student')
  })

  test('audit writes never throw and land in the audit table', async () => {
    await writeAuditLog('S10', `Joined class via code ${RUN}`, '10A')
    const logs = await table(config.tables.auditLogs).scanAll()
    assert.ok(logs.some((l) => l.action === `Joined class via code ${RUN}` && l.target === '10A'))
  })

  test('Postgres refuses two classes with one code (unique index)', { skip: !['pglite', 'postgres'].includes(config.drivers.db) }, async () => {
    await classes.createClassCode(row(`10C-${RUN}`, 'FFFF2345'))
    // The driver's insert-on-conflict reports the unique-index refusal as TransactionConflictException.
    await assert.rejects(classes.createClassCode(row(`10D-${RUN}`, 'FFFF2345')),
      (err) => err?.name === 'TransactionConflictException' || err?.code === '23505')
    assert.equal(await classes.getClass(`10D-${RUN}`), undefined)
  })
})
