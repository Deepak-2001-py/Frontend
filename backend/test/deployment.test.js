// The config/app.yaml `deployment:` switch, end to end through src/config/index.js:
// production takes its drivers from the selected target, explicit *_DRIVER variables
// still win, development keeps local drivers, and options whose code isn't built yet
// stop startup instead of failing half-way through a request.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SHIPPED = path.join(BACKEND, '..', 'config', 'app.yaml')

function yamlWith(deployment) {
  const dir = mkdtempSync(path.join(tmpdir(), 'gradeant-cfg-'))
  const file = path.join(dir, 'app.yaml')
  writeFileSync(file, readFileSync(SHIPPED, 'utf8').replace(/^deployment: [a-z]+\b/m,`deployment: ${deployment}`))
  return file
}

/** Loads src/config/index.js in a fresh process; returns {drivers, deployment} or {error}. */
function loadConfig({ mode = 'production', deployment = 'aws', env = {} } = {}) {
  const script = `import('./src/config/index.js').then(
    (m) => console.log(JSON.stringify({ drivers: m.default.drivers, deployment: m.default.deployment })),
    (e) => console.log(JSON.stringify({ error: e.message })))`
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/_DRIVER$|^APP_ENV$|^JWT_SECRET|^AWS_LAMBDA|^GEMINI_/.test(k)))
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: BACKEND,
    encoding: 'utf8',
    env: { ...clean, APP_ENV: mode, APP_CONFIG_FILE: yamlWith(deployment), JWT_SECRET: 'test-secret-at-least-32-characters-long', ...env },
  })
  const line = r.stdout.trim().split('\n').pop()
  assert.ok(line, `no output: ${r.stderr}`)
  return JSON.parse(line)
}

describe('deployment switch → drivers', () => {
  test('aws in production: DynamoDB, SES, Lambda grading, and Gemini for AI (key from Secrets Manager)', () => {
    const c = loadConfig({ env: { GEMINI_API_KEY_ARN: 'arn:aws:secretsmanager:eu-north-1:1:secret:gemini' } })
    assert.equal(c.error, undefined)
    assert.deepEqual(
      { db: c.drivers.db, ai: c.drivers.ai, mail: c.drivers.mail, grading: c.drivers.grading, storage: c.drivers.storage, notify: c.drivers.notify, jobs: c.drivers.jobs },
      { db: 'dynamodb', ai: 'gemini', mail: 'ses', grading: 'lambda', storage: 's3', notify: 'sns', jobs: 'inline' },
    )
    assert.equal(c.drivers.secrets, 'aws')
    assert.equal(c.deployment.name, 'aws')
  })

  test('Gemini is the only AI: without a key production refuses to start', () => {
    assert.match(loadConfig().error, /GEMINI_API_KEY \(or GEMINI_API_KEY_ARN\) is required/)
    assert.match(loadConfig({ env: { AI_DRIVER: 'bedrock' } }).error, /AI_DRIVER must be one of canned, gemini/)
  })

  test('development ignores the providers and keeps local drivers', () => {
    const c = loadConfig({ mode: 'development', deployment: 'hybrid' })
    assert.deepEqual([c.drivers.db, c.drivers.ai, c.drivers.mail, c.drivers.grading], ['memory', 'canned', 'log', 'log'])
  })

  test('an explicit *_DRIVER variable wins over app.yaml', () => {
    const c = loadConfig({ env: { MAIL_DRIVER: 'log', AI_DRIVER: 'canned' } })
    assert.equal(c.drivers.mail, 'log')
    assert.equal(c.drivers.ai, 'canned')
    assert.equal(c.drivers.db, 'dynamodb')
  })

  test('hybrid names every setting it is missing', () => {
    const c = loadConfig({ deployment: 'hybrid' })
    assert.match(c.error, /SUPABASE_DB_URL is required/)
    assert.match(c.error, /GEMINI_API_KEY is required/)
    assert.match(c.error, /GRADING_QUEUE_URL is required/)
    assert.doesNotMatch(c.error, /not available yet/)
  })

  test('a fully configured hybrid starts with Supabase, Gemini, SQS grading and SES email', () => {
    const c = loadConfig({
      deployment: 'hybrid',
      env: {
        SUPABASE_DB_URL: 'postgresql://u:p@db.example:5432/postgres',
        GEMINI_API_KEY: 'g-key',
        GRADING_QUEUE_URL: 'https://sqs.eu-north-1.amazonaws.com/123456789012/gradeant-grader',
      },
    })
    assert.equal(c.error, undefined)
    assert.deepEqual(
      { db: c.drivers.db, ai: c.drivers.ai, mail: c.drivers.mail, grading: c.drivers.grading, secrets: c.drivers.secrets },
      { db: 'postgres', ai: 'gemini', mail: 'ses', grading: 'sqs', secrets: 'env' },
    )
  })

  test('hybrid uses the postgres driver and needs SUPABASE_DB_URL', () => {
    const env = { AI_DRIVER: 'canned', GRADING_DRIVER: 'log' }
    assert.match(loadConfig({ deployment: 'hybrid', env }).error, /SUPABASE_DB_URL is required/)
    const c = loadConfig({ deployment: 'hybrid', env: { ...env, SUPABASE_DB_URL: 'postgresql://u:p@db.example:5432/postgres' } })
    assert.equal(c.drivers.db, 'postgres')
    assert.equal(c.drivers.secrets, 'env')
  })

  test('hybrid is Supabase only: DB_DRIVER can not switch it to DynamoDB', () => {
    const env = { AI_DRIVER: 'canned', GRADING_DRIVER: 'log', SUPABASE_DB_URL: 'postgresql://u:p@db.example:5432/postgres' }
    assert.match(
      loadConfig({ deployment: 'hybrid', env: { ...env, DB_DRIVER: 'dynamodb' } }).error,
      /deployment "hybrid" uses the Supabase database only; DB_DRIVER=dynamodb is not allowed/,
    )
    assert.equal(loadConfig({ deployment: 'hybrid', env: { ...env, DB_DRIVER: 'postgres' } }).drivers.db, 'postgres')
    // The all-AWS target keeps its choice.
    const aws = loadConfig({ deployment: 'aws', env: { DB_DRIVER: 'dynamodb', AI_DRIVER: 'canned', GRADING_DRIVER: 'log' } })
    assert.equal(aws.error, undefined)
    assert.equal(aws.drivers.db, 'dynamodb')
  })

  test('the in-process databases are refused in production', () => {
    assert.match(loadConfig({ env: { DB_DRIVER: 'pglite' } }).error, /DB_DRIVER=pglite is for local development only/)
    assert.match(loadConfig({ env: { DB_DRIVER: 'memory' } }).error, /DB_DRIVER=memory is for local development only/)
  })

  test('secrets: env needs the value itself, not a Secrets Manager ARN', () => {
    const c = loadConfig({
      deployment: 'hybrid',
      env: { JWT_SECRET: '', JWT_SECRET_ARN: 'arn:aws:secretsmanager:eu-north-1:1:secret:x', SUPABASE_DB_URL: 'postgresql://u:p@db.example:5432/postgres', AI_DRIVER: 'canned', GRADING_DRIVER: 'log' },
    })
    assert.match(c.error, /JWT_SECRET is required \(deployment providers\.secrets: env/)
  })
})

describe('website contact form in production', () => {
  /** Calls contact.service submit() in a fresh production process; returns {status, message} or {result}. */
  function submitIn(env) {
    const script = `import('./src/services/contact.service.js').then((m) => m.submit({ name: 'Ada', email: 'ada@school.edu', message: 'Hi' }, 'test'))
      .then((r) => console.log(JSON.stringify({ result: r })), (e) => console.log(JSON.stringify({ status: e.status, message: e.message })))`
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/_DRIVER$|^APP_ENV$|^JWT_SECRET|^AWS_|^GEMINI_/.test(k)))
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: BACKEND,
      encoding: 'utf8',
      env: {
        ...clean,
        APP_ENV: 'production',
        APP_CONFIG_FILE: yamlWith('aws'),
        JWT_SECRET: 'test-secret-at-least-32-characters-long',
        GEMINI_API_KEY_ARN: 'arn:aws:secretsmanager:eu-north-1:1:secret:gemini',
        ...env,
      },
    })
    const line = r.stdout.trim().split('\n').pop()
    assert.ok(line, `no output: ${r.stderr}`)
    return JSON.parse(line)
  }

  test('log-only email never reports "sent": the visitor is told to email the inbox', () => {
    const out = submitIn({ MAIL_DRIVER: 'log', CONTACT_INBOX: 'team@example.edu' })
    assert.equal(out.result, undefined)
    assert.equal(out.status, 503)
    assert.match(out.message, /couldn't send your message\. Please email us at team@example\.edu/)
  })

  test('an SES failure (e.g. sender not verified yet) is a 502 with the inbox address, not "sent"', () => {
    // No credentials and an unreachable endpoint: the SES call fails fast.
    const out = submitIn({
      MAIL_DRIVER: 'ses',
      CONTACT_INBOX: 'team@example.edu',
      AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE',
      AWS_SECRET_ACCESS_KEY: 'example',
      AWS_ENDPOINT_URL_SES: 'http://127.0.0.1:9',
      AWS_MAX_ATTEMPTS: '1',
    })
    assert.equal(out.result, undefined)
    assert.equal(out.status, 502)
    assert.match(out.message, /Please email us at team@example\.edu/)
  })
})
