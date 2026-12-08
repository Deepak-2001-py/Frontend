// config/app.yaml: the shipped file is valid in every mode, and mistakes stop
// startup with a message naming the problem.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { SESSION_DEFAULTS, validateAppConfig } from '../src/config/appConfig.js'

const FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../config/app.yaml')
// The file as shipped, with the deployment switch pinned to aws: these checks are about the
// aws URLs, whatever target config/app.yaml currently selects. Hybrid tests set it themselves.
const shipped = () => ({ ...parse(readFileSync(FILE, 'utf8')), deployment: 'aws' })
const fails = (mutate, pattern, mode = 'development') => {
  const doc = shipped()
  mutate(doc)
  assert.throws(() => validateAppConfig(doc, mode), pattern)
}

describe('config/app.yaml', () => {
  test('the shipped file is valid for development, test and production', () => {
    for (const mode of ['development', 'test', 'production']) {
      const c = validateAppConfig(shipped(), mode)
      assert.equal(c.api.workflow, '/workflow')
      assert.deepEqual(c.roles.teacher.signup, ['invite']) // teachers join by admin invite only
    }
    assert.deepEqual(validateAppConfig(shipped(), 'production').urls.corsOrigins, ['https://app.gradeant.io', 'https://grade-ant.com', 'https://www.grade-ant.com'])
  })

  test('a role cannot be given more than the code supports', () => {
    fails((d) => (d.permissions.marks.updateMarks = ['student', 'teacher']), /permissions\.marks\.updateMarks: student can't be given this/)
  })

  test('every operation must be listed, and names must be real', () => {
    fails((d) => delete d.permissions.workflow.publishGrades, /permissions\.workflow\.publishGrades is missing/)
    fails((d) => (d.permissions.workflow.publishGradez = ['teacher']), /publishGradez: unknown operation/)
    fails((d) => (d.permissions.grades.getAllStudentGrades = ['teachers']), /must be a list of roles/)
  })

  test('admins can never sign themselves up; roles are fixed', () => {
    fails((d) => (d.roles.admin.signup = ['self', 'invite']), /roles\.admin\.signup can't include "self"/)
    fails((d) => (d.roles.owner = { label: 'Owner', signup: ['invite'] }), /roles\.owner: unknown role/)
    fails((d) => (d.roles.teacher.signup = ['email']), /roles\.teacher\.signup must be a list of: self, invite/)
  })

  test('paths and URLs are checked', () => {
    fails((d) => (d.api.workflow = 'workflow'), /api\.workflow must be a path/)
    fails((d) => (d.api.marks = '/getgrades'), /"\/getgrades" is used for two different APIs/)
    fails((d) => (d.urls.production.api = 'not a url'), /urls\.production\.api must be an http\(s\) URL/, 'production')
    fails((d) => delete d.urls.staging, /urls\.staging is missing/, 'staging')
  })

  test('turning an operation off ([]) is allowed', () => {
    const doc = shipped()
    doc.permissions.workflow.askAssistant = []
    assert.deepEqual(validateAppConfig(doc, 'development').permissions.workflow.askAssistant, [])
  })
})

describe('config/app.yaml deployment switch', () => {
  const AWS = { database: 'dynamodb', ai: 'gemini', email: 'ses', secrets: 'aws', grading: 'lambda' }

  test('the aws target has the AWS providers', () => {
    const doc = shipped()
    doc.deployment = 'aws'
    const c = validateAppConfig(doc, 'production')
    assert.equal(c.deployment.name, 'aws')
    assert.deepEqual(c.deployment.providers, AWS)
  })

  test('a file without the section behaves as aws (older app.yaml files and fixtures)', () => {
    const doc = shipped()
    delete doc.deployment
    delete doc.deployments
    const c = validateAppConfig(doc, 'production')
    assert.equal(c.deployment.name, 'aws')
    assert.deepEqual(c.deployment.providers, AWS)
    assert.deepEqual(c.urls, validateAppConfig(shipped(), 'production').urls)
  })

  test('hybrid: providers switch and its urls are merged over urls.production only', () => {
    const doc = shipped()
    doc.deployment = 'hybrid'
    const prod = validateAppConfig(doc, 'production')
    assert.deepEqual(prod.deployment.providers, { database: 'supabase', ai: 'gemini', email: 'ses', secrets: 'env', grading: 'sqs' })
    assert.equal(prod.urls.api, 'https://gradeant-api.onrender.com')
    assert.equal(prod.urls.web, 'https://grade-ant.com')
    assert.deepEqual(prod.urls.corsOrigins, ['https://grade-ant.com', 'https://www.grade-ant.com', 'https://grade-ant.netlify.app', 'https://gradeant.netlify.app'])
    // development and tests keep their own urls
    assert.equal(validateAppConfig(doc, 'development').urls.api, 'http://localhost:8787')
  })

  test('mistakes in the switch stop startup with a clear message', () => {
    fails((d) => (d.deployment = 'heroku'), /deployment: "heroku" is not defined under deployments/)
    fails((d) => (d.deployments.hybrid.providers.database = 'mongodb'), /providers\.database must be one of dynamodb, supabase/)
    fails((d) => (d.deployments.hybrid.providers.queue = 'kafka'), /providers\.queue: unknown provider/)
    fails((d) => (d.deployments.hybrid.urls.paths = '/x'), /urls\.paths: only web, api, upload, corsOrigins can be set here/)
    fails((d) => { d.deployment = 'hybrid'; d.deployments.hybrid.urls.api = 'not a url' }, /urls\.production\.api must be an http\(s\) URL/, 'production')
  })

  test('supabase with Secrets Manager secrets gets a warning', () => {
    const doc = shipped()
    doc.deployment = 'hybrid'
    doc.deployments.hybrid.providers.secrets = 'aws'
    assert.match(validateAppConfig(doc, 'production').deployment.warnings[0], /use secrets: env off AWS/)
  })
})

describe('config/app.yaml feature switches (backend/CLASS_CODE_PLAN.md §1.6)', () => {
  test('shipped: hybrid has class codes and invite links on, student invites off; aws keeps emailed invites', () => {
    const doc = shipped()
    assert.deepEqual(validateAppConfig(doc, 'production').features, { invites: true, classCodes: false, inviteLinks: false, pilot: false })
    doc.deployment = 'hybrid'
    for (const mode of ['development', 'test', 'production']) {
      // Features follow the selected target in EVERY mode (unlike providers), so dev, tests and the web agree.
      assert.deepEqual(validateAppConfig(doc, mode).features, { invites: false, classCodes: true, inviteLinks: true, pilot: true }, mode)
    }
  })

  test('a target without features keeps today\'s behaviour', () => {
    const doc = shipped()
    delete doc.deployments.aws.features
    assert.deepEqual(validateAppConfig(doc, 'production').features, { invites: true, classCodes: false, inviteLinks: false, pilot: false })
    delete doc.deployments
    delete doc.deployment
    assert.deepEqual(validateAppConfig(doc, 'production').features, { invites: true, classCodes: false, inviteLinks: false, pilot: false })
  })

  test('mistakes in the switches stop startup, in any target', () => {
    fails((d) => (d.deployments.hybrid.features.classcodes = true), /features\.classcodes: unknown feature/)
    fails((d) => (d.deployments.hybrid.features.invites = 'no'), /features\.invites must be true or false/)
    fails((d) => (d.deployments.aws.features = ['invites']), /deployments\.aws\.features must be a mapping/)
    fails((d) => (d.deployments.hybrid.features.inviteLinks = 'yes'), /features\.inviteLinks must be true or false/)
  })

  test('the pending-invite operations are admin-only', () => {
    fails((d) => (d.permissions.admin.listInvites = ['teacher']), /listInvites: teacher can't be given this/)
    fails((d) => delete d.permissions.admin.cancelInvite, /cancelInvite is missing/)
  })

  test('both off while students can sign themselves up gets a warning', () => {
    const doc = shipped()
    doc.deployment = 'hybrid'
    doc.deployments.hybrid.features = { invites: false, classCodes: false }
    assert.match(validateAppConfig(doc, 'production').deployment.warnings.join('\n'), /self-signed-up students have no way into a class/)
    doc.deployments.hybrid.features.classCodes = true
    assert.deepEqual(validateAppConfig(doc, 'production').deployment.warnings, [])
  })

  test('the class-code operations are registered for the right roles only', () => {
    fails((d) => (d.permissions.workflow.joinClass = ['teacher']), /joinClass: teacher can't be given this/)
    fails((d) => (d.permissions.workflow.listClassCodes = ['student']), /listClassCodes: student can't be given this/)
    fails((d) => delete d.permissions.workflow.regenerateClassCode, /regenerateClassCode is missing/)
  })
})

describe('config/app.yaml sign-in sessions (backend/SESSION_PLAN.md)', () => {
  const hybrid = () => ({ ...shipped(), deployment: 'hybrid' })

  test('shipped: hybrid signs idle users out and refreshes active ones; aws keeps refresh off', () => {
    for (const mode of ['development', 'test', 'production']) {
      assert.deepEqual(validateAppConfig(hybrid(), mode).session, {
        idleMinutes: { student: 30, teacher: 60, admin: 30 },
        warnSeconds: 60,
        maxLifetimeHours: { remember: 168, default: 12 },
        refresh: true,
      }, mode)
    }
    const aws = validateAppConfig(shipped(), 'production').session
    assert.equal(aws.refresh, false)
    assert.equal(aws.idleMinutes.student, 30)
    assert.equal(validateAppConfig(shipped(), 'production').api.auth.refresh, '/refresh')
  })

  test('without the section nothing changes: no idle sign-out, no refresh, 24-hour cap', () => {
    const doc = shipped()
    delete doc.session
    delete doc.deployments.aws.session
    assert.deepEqual(validateAppConfig(doc, 'production').session, SESSION_DEFAULTS)
    assert.deepEqual(SESSION_DEFAULTS, {
      idleMinutes: { student: 0, teacher: 0, admin: 0 }, warnSeconds: 60, maxLifetimeHours: { remember: 168, default: 24 }, refresh: false,
    })
  })

  test('a target overrides single values and keeps the rest', () => {
    const doc = hybrid()
    doc.deployments.hybrid.session = { idleMinutes: { admin: 15 }, warnSeconds: 30 }
    const s = validateAppConfig(doc, 'production').session
    assert.deepEqual(s.idleMinutes, { student: 30, teacher: 60, admin: 15 })
    assert.equal(s.warnSeconds, 30)
    assert.equal(s.refresh, true)
  })

  test('mistakes stop startup, in any target', () => {
    fails((d) => (d.session.idleMinutes.parent = 10), /session\.idleMinutes\.parent: unknown/)
    fails((d) => (d.session.idleMinutes.student = -1), /idleMinutes\.student must be a whole number from 0 to 1440/)
    fails((d) => (d.session.idleMinutes.student = 2.5), /idleMinutes\.student must be a whole number/)
    fails((d) => (d.session.warnSeconds = 5), /warnSeconds must be a whole number from 10 to 600/)
    fails((d) => (d.session.maxLifetimeHours.default = 0), /maxLifetimeHours\.default must be a whole number from 1/)
    fails((d) => (d.session.refresh = 'yes'), /session\.refresh must be true or false/)
    fails((d) => (d.session.timeout = 5), /session\.timeout: unknown setting/)
    fails((d) => (d.session = [1]), /session must be a mapping/)
    fails((d) => (d.deployments.hybrid.session = { refresh: 1 }), /deployments\.hybrid\.session\.refresh must be true or false/)
    fails((d) => (d.deployments.hybrid.session = { idleMinutes: { admin: 1 }, warnSeconds: 60 }), /deployments\.hybrid\.session\.warnSeconds must be shorter/)
    fails((d) => delete d.api.auth.refresh, /api\.auth\.refresh must be a path/)
  })

  test('0 turns idle sign-out off for that role and is not checked against the warning', () => {
    const doc = hybrid()
    doc.session.idleMinutes = { student: 0, teacher: 0, admin: 0 }
    assert.equal(validateAppConfig(doc, 'production').session.idleMinutes.student, 0)
  })
})
