// Creates a teacher or admin login on the live Supabase database, or sets a new password on an
// existing teacher/admin account — for when no admin can log in yet, or email can't deliver
// invites / password resets. Run it on your own machine: the password is typed here (hidden,
// twice) and only its hash is stored.
//
//   SUPABASE_DB_URL=postgresql://... node scripts/create-account.mjs
//   SUPABASE_DB_URL=postgresql://... node scripts/create-account.mjs --email you@school.edu --role admin --name "Your Name"
//   ... --dry-run    check everything, change nothing
//
// SUPABASE_DB_URL: Supabase → Connect → Session pooler URI, with the database password. Read from the
// environment only; never pass it, or the account password, on the command line.
//
// What it writes, in one transaction (the same records the invite flow writes):
//   gradeant.users        the login account (email, role, hashed password, status active)
//   gradeant.admin_users  the row Admin → Users lists (created if missing)
//   gradeant.audit_logs   "Created account (script)" / "Set password (script)", never the password
// It never changes an existing account's role, and never touches students. Logic: scripts/lib/account.mjs.
import readline from 'node:readline'
import pg from 'pg'
import { passwordProblem } from '../src/lib/passwords.js'
import { ACCOUNT_ROLES, findAccount, refuseExisting, upsertAccount } from './lib/account.mjs'

const args = process.argv.slice(2)
const flag = (name) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : undefined
}
const dryRun = args.includes('--dry-run')
if (args.includes('--password')) {
  console.error('Never pass a password on the command line (it stays in your shell history). The script asks for it.')
  process.exit(2)
}
const url = process.env.SUPABASE_DB_URL || process.env.DATABASE_URL
if (!url) {
  console.error('Set SUPABASE_DB_URL first (Supabase → Connect → Session pooler URI, with the database password).')
  process.exit(2)
}
if (!process.stdin.isTTY) {
  console.error('Run this in a terminal: it asks for the password with hidden typing.')
  process.exit(2)
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true })
const ask = (q) => new Promise((resolve) => rl.question(q, (a) => resolve(a.trim())))
/** Typed characters aren't echoed. */
function askHidden(q) {
  return new Promise((resolve) => {
    const write = rl._writeToOutput
    rl._writeToOutput = (s) => {
      if (s.startsWith(q) || s === '\r\n' || s === '\n') write.call(rl, s)
    }
    rl.question(q, (a) => {
      rl._writeToOutput = write
      process.stdout.write('\n')
      resolve(a)
    })
  })
}

const ca = (process.env.PG_SSL_CA ?? '').replace(/\\n/g, '\n')
const client = new pg.Client({ connectionString: url, ssl: ca ? { ca, rejectUnauthorized: true } : { rejectUnauthorized: false } })
const query = (text, params) => client.query(text, params)

try {
  const email = (flag('email') ?? (await ask('Email: '))).trim().toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('That is not an email address.')
  await client.connect()

  const existing = await findAccount(query, email)
  let role = flag('role')?.toLowerCase()
  let name = flag('name')
  if (existing) {
    console.log(`Found ${email}: ${existing.userRole} account "${existing.name ?? ''}", status ${existing.status ?? 'active'}.`)
    const refusal = refuseExisting(existing, role)
    if (refusal) throw new Error(refusal)
    console.log('A new password will be set.')
  } else {
    role ??= (await ask(`No account for ${email}. Role (${ACCOUNT_ROLES.join(' / ')}): `)).toLowerCase()
    if (!ACCOUNT_ROLES.includes(role)) throw new Error(`Role must be one of: ${ACCOUNT_ROLES.join(', ')}.`)
    name ??= await ask('Full name: ')
    console.log(`A new ${role} account will be created for ${name || email} <${email}>.`)
  }

  const password = await askHidden('New password (hidden; 8+ characters, an uppercase letter and a number): ')
  const problem = passwordProblem(password)
  if (problem) throw new Error(problem)
  if ((await askHidden('Type it again: ')) !== password) throw new Error("The two passwords don't match. Nothing was changed.")

  if (dryRun) {
    console.log(`Dry run: would ${existing ? 'set the password of' : 'create'} ${email}. Nothing was changed.`)
  } else {
    const done = await upsertAccount(query, { email, role, name, password })
    const label = done.role[0].toUpperCase() + done.role.slice(1)
    console.log(`Done (${done.result}). ${email} can log in at /login with "${label}" selected.`)
  }
} catch (err) {
  console.error(`Stopped: ${err.message}`)
  process.exitCode = 1
} finally {
  rl.close()
  await client.end().catch(() => {})
}
