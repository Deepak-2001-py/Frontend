// features.inviteLinks (config/app.yaml): while email delivery isn't set up, an invite sends no email
// and the admin copies the link instead. Off again → invites are emailed and links are never shown.
// Either way only an admin can create, see or cancel invites, and an invite link works once.
import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, test } from 'node:test'
import { config, post, putUsers, startServer, stopServer, table, tokenFor } from './helpers.js'

const { hashLoginPassword } = await import('../src/lib/passwords.js')
const { sentMail } = await import('../src/aws/ses.js')

const PASSWORD = 'Password123!'
const USERS = [
  { email: 'admin@x.edu', user_id: 'A1', name: 'Alex', userRole: 'admin' },
  { email: 't@x.edu', user_id: 'T1', name: 'Priya', userRole: 'teacher' },
]
const admin = () => ({ token: tokenFor(USERS[0]) })
const teacher = () => ({ token: tokenFor(USERS[1]) })
const adminOp = (operation, payload = {}, auth = admin()) => post('/admin', { operation, ...payload }, auth)
const tokenOf = (link) => new URL(link).searchParams.get('token')

before(async () => {
  await startServer()
  const password = await hashLoginPassword(PASSWORD)
  await putUsers(USERS.map((u) => ({ ...u, password })))
})
after(stopServer)

describe('invite links (features.inviteLinks on)', () => {
  beforeEach(() => {
    config.app.features.inviteLinks = true
  })

  test('an invite sends no email and gives the admin a link that creates the account once', async () => {
    const mailBefore = sentMail.length
    const [status, res] = await adminOp('inviteUsers', { invitees: [{ email: 'newt@x.edu', name: 'New Teacher', role: 'teacher' }] })
    assert.equal(status, 200)
    assert.equal(sentMail.length, mailBefore, 'no email in link mode')
    assert.equal(res.invited, 1)
    assert.equal(res.delivery, 'link')
    const [one] = res.links
    assert.equal(one.email, 'newt@x.edu')
    assert.equal(one.role, 'teacher')
    assert.match(one.link, /\/first-login\?token=[A-Za-z0-9_-]{20,}$/)
    assert.ok(one.expiresAt > Date.now() / 1000 + 6 * 24 * 3600)

    // The person opens the link and sets a password → a working teacher login.
    const token = tokenOf(one.link)
    assert.equal((await adminOp('getInviteDetails', { token }, {}))[1].role, 'teacher')
    const [done] = await adminOp('completeFirstLogin', { token, password: 'Welcome123' }, {})
    assert.equal(done, 200)
    assert.equal((await post('/auth/login', { email: 'newt@x.edu', password: 'Welcome123', userType: 'teacher' }))[0], 200)
    // Used once: the link no longer works and it's gone from the pending list.
    assert.equal((await adminOp('completeFirstLogin', { token, password: 'Welcome123' }, {}))[0], 400)
    const [, list] = await adminOp('listInvites')
    assert.ok(!list.invites.some((i) => i.email === 'newt@x.edu'))
  })

  test('pending invites list the link again; cancelling makes it stop working', async () => {
    await adminOp('inviteUsers', { invitees: [{ email: 'later@x.edu', name: 'Later', role: 'teacher' }] })
    const [status, list] = await adminOp('listInvites')
    assert.equal(status, 200)
    assert.equal(list.delivery, 'link')
    const row = list.invites.find((i) => i.email === 'later@x.edu')
    assert.ok(row && row.link && !row.expired)
    assert.equal(row.role, 'teacher')
    const token = tokenOf(row.link)

    const [cs, cancelled] = await adminOp('cancelInvite', { userId: row.userId })
    assert.equal(cs, 200)
    assert.equal(cancelled.cancelled, 1)
    assert.deepEqual((await adminOp('getInviteDetails', { token }, {})).slice(0, 2), [400, { message: 'This invite was cancelled. Ask your admin for a new one.' }])
    assert.equal((await adminOp('completeFirstLogin', { token, password: 'Welcome123' }, {}))[0], 400)
    assert.equal(await table(config.tables.users).get({ email: 'later@x.edu' }), undefined)
    // Never activated → removed from the user list too; cancelling again is a 404.
    assert.equal(await table(config.tables.adminUsers).get({ user_id: row.userId }), undefined)
    assert.equal((await adminOp('cancelInvite', { userId: row.userId }))[0], 404)
    assert.equal((await adminOp('cancelInvite', {}))[0], 400)

    const [, audit] = await adminOp('listAuditLogs')
    assert.ok(JSON.stringify(audit).includes('Cancelled invite'))
  })

  test('an expired invite is listed as expired, without a link', async () => {
    await adminOp('inviteUsers', { invitees: [{ email: 'old@x.edu', name: 'Old', role: 'teacher' }] })
    const [, list] = await adminOp('listInvites')
    const row = list.invites.find((i) => i.email === 'old@x.edu')
    const all = await table(config.tables.invites).scanAll()
    const invite = all.find((i) => i.user_id === row.userId)
    await table(config.tables.invites).put({ ...invite, expires_at: Date.now() / 1000 - 60 })
    const [, again] = await adminOp('listInvites')
    const expired = again.invites.find((i) => i.email === 'old@x.edu')
    assert.equal(expired.expired, true)
    assert.equal(expired.link, undefined)
  })

  test('only admins can list or cancel invites', async () => {
    for (const op of ['listInvites', 'cancelInvite']) {
      assert.equal((await adminOp(op, { userId: 'x' }, teacher()))[0], 403, op)
      assert.equal((await adminOp(op, { userId: 'x' }, {}))[0], 401, op)
    }
  })
})

describe('emailed invites (features.inviteLinks off)', () => {
  beforeEach(() => {
    config.app.features.inviteLinks = false
  })

  test('an invite is emailed and its link is never returned or listed', async () => {
    const mailBefore = sentMail.length
    const [status, res] = await adminOp('inviteUsers', { invitees: [{ email: 'mailed@x.edu', name: 'Mailed', role: 'teacher' }] })
    assert.equal(status, 200)
    assert.deepEqual(res, { invited: 1, delivery: 'email' })
    assert.equal(sentMail.length, mailBefore + 1)
    assert.equal(sentMail.at(-1).to, 'mailed@x.edu')
    const [, list] = await adminOp('listInvites')
    assert.equal(list.delivery, 'email')
    const row = list.invites.find((i) => i.email === 'mailed@x.edu')
    assert.ok(row)
    assert.equal(row.link, undefined)
    assert.ok(!JSON.stringify(list).includes('token='))
  })

  test('flipping the switch keeps pending invites working', async () => {
    config.app.features.inviteLinks = true
    const [, res] = await adminOp('inviteUsers', { invitees: [{ email: 'flip@x.edu', name: 'Flip', role: 'teacher' }] })
    const token = tokenOf(res.links[0].link)
    config.app.features.inviteLinks = false
    assert.equal((await adminOp('completeFirstLogin', { token, password: 'Welcome123' }, {}))[0], 200)
  })
})
