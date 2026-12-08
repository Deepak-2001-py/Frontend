// The database part of scripts/create-account.mjs, separate so tests can run it on PGlite.
// `query(text, params)` → { rows } (a pg Client's query). Never logs or returns the password.
import { randomUUID } from 'node:crypto'
import { hashAdminPassword, hashLoginPassword, passwordProblem } from '../../src/lib/passwords.js'
import { isoNaive } from '../../src/lib/py.js'

export const ACCOUNT_ROLES = ['admin', 'teacher']

/** The login account for this email, or undefined. */
export async function findAccount(query, email) {
  return (await query('select item from gradeant.users where email = $1', [email])).rows[0]?.item
}

/** Why this existing account can't be handled here, or null. */
export function refuseExisting(existing, wantedRole) {
  if (!ACCOUNT_ROLES.includes(existing.userRole)) {
    return `This script only handles teacher and admin accounts (this one is a ${existing.userRole}).`
  }
  if (wantedRole && wantedRole !== existing.userRole) return `The account is a ${existing.userRole}; this script never changes roles.`
  if (existing.status === 'suspended') return 'The account is suspended. Reactivate it in Admin → Users first.'
  return null
}

/**
 * Creates the account (new email) or sets a new password (existing teacher/admin), in one transaction:
 * gradeant.users, the Admin → Users row (created if missing) and an audit entry. → 'created' | 'password set'
 */
export async function upsertAccount(query, { email, role, name, password }) {
  email = String(email).trim().toLowerCase()
  const problem = passwordProblem(String(password))
  if (problem) throw new Error(problem)
  const at = isoNaive()
  const loginHash = await hashLoginPassword(String(password))
  const adminHash = await hashAdminPassword(String(password))

  await query('begin')
  try {
    const existing = await findAccount(query, email)
    let userId
    if (existing) {
      const refusal = refuseExisting(existing, role)
      if (refusal) throw new Error(refusal)
      userId = existing.user_id
      role = existing.userRole
      name = existing.name ?? ''
      // password_changed_at: sign-ins from before the new password can't be refreshed (SESSION_PLAN.md).
      const item = { ...existing, password: loginHash, must_change_password: false, updated_at: at, password_changed_at: Date.now() }
      await query('update gradeant.users set item = $2::jsonb where email = $1', [email, JSON.stringify(item)])
    } else {
      if (!ACCOUNT_ROLES.includes(role)) throw new Error(`Role must be one of: ${ACCOUNT_ROLES.join(', ')}.`)
      name = String(name ?? '').trim() || email
      userId = randomUUID()
      const item = { user_id: userId, email, name, password: loginHash, userRole: role, status: 'active', created_at: at, updated_at: at }
      await query('insert into gradeant.users (email, item) values ($1, $2::jsonb)', [email, JSON.stringify(item)])
    }
    const listed = (await query('select item from gradeant.admin_users where user_id = $1', [userId])).rows[0]?.item
    const listItem = { ...(listed ?? { user_id: userId, name, email, role, school: '' }), status: 'active', password_hash: adminHash }
    await query(
      'insert into gradeant.admin_users (user_id, item) values ($1, $2::jsonb) on conflict (user_id) do update set item = excluded.item',
      [userId, JSON.stringify(listItem)],
    )
    const action = existing ? 'Set password (script)' : 'Created account (script)'
    const log = { log_id: randomUUID(), timestamp: Date.now() / 1000, actor: 'create-account script', action, target: email }
    await query('insert into gradeant.audit_logs (log_id, item) values ($1, $2::jsonb)', [log.log_id, JSON.stringify(log)])
    await query('commit')
    return { result: existing ? 'password set' : 'created', role, userId }
  } catch (err) {
    await query('rollback')
    throw err
  }
}
