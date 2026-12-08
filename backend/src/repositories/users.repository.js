// Users table (login accounts), keyed by email. Written by /auth/*, read by
// every authenticated API to look up the caller's role.
import { table } from '../data/index.js'
import config from '../config/index.js'

const users = table(() => config.tables.users)

export const getUserByEmail = (email) => users.get({ email })

export const putUser = (item) => users.put(item)

/** Like putUser, but fails (ConditionalCheckFailedException) when the email is already taken. */
export const createUser = (item) => users.put(item, { ConditionExpression: 'attribute_not_exists(email)' })

export const setLastLogin = (email, at) =>
  users.update({
    Key: { email },
    UpdateExpression: 'set last_login = :login_time',
    ExpressionAttributeValues: { ':login_time': at },
  })

/**
 * password_changed_at (epoch milliseconds) is written with every new password: a sign-in that started
 * before it can no longer be refreshed (POST /auth/refresh; backend/SESSION_PLAN.md).
 */
export const setPassword = (email, passwordHash, at, changedAt = Date.now()) =>
  users.update({
    Key: { email },
    UpdateExpression: 'set password = :p, must_change_password = :f, updated_at = :t, password_changed_at = :pc',
    ExpressionAttributeValues: { ':p': passwordHash, ':f': false, ':t': at, ':pc': changedAt },
  })

export const setPhotoKey = (email, key) =>
  users.update({
    Key: { email },
    UpdateExpression: 'set photo_key = :k',
    ExpressionAttributeValues: { ':k': key },
  })

/** Admin-issued temp password; the condition stops it creating a stray item for a deleted account. */
export const setTempPassword = (email, userId, passwordHash) =>
  users.update({
    Key: { email },
    UpdateExpression: 'SET password = :p, must_change_password = :true, password_changed_at = :pc',
    ConditionExpression: '#uid = :uid',
    ExpressionAttributeNames: { '#uid': 'user_id' },
    ExpressionAttributeValues: { ':p': passwordHash, ':true': true, ':uid': userId, ':pc': Date.now() },
  })

/** Account status ('active' | 'suspended'); a no-op when there's no login account for that email. */
export async function setAccountStatus(email, status) {
  try {
    await users.update({
      Key: { email },
      UpdateExpression: 'SET #s = :s',
      ConditionExpression: 'attribute_exists(email)',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':s': status },
    })
  } catch (err) {
    if (err?.name !== 'ConditionalCheckFailedException') throw err
  }
}

export const setGradingSettings = (email, settings) =>
  users.update({
    Key: { email },
    UpdateExpression: 'SET gradeant_settings = :s',
    ExpressionAttributeValues: { ':s': settings },
  })

/** Everyone, with just the fields the workflow screens need. */
export const listDirectory = () =>
  users.scanAll({
    ProjectionExpression: 'user_id, email, #n, userRole, classes',
    ExpressionAttributeNames: { '#n': 'name' },
  })

/**
 * Sets a student's class list, only if nobody changed it since it was read: `prevVersion` is the
 * classes_version read with it (undefined = never set by a class code). A plain number condition,
 * because the DynamoDB emulator can't compare lists and the translator has no list_append. A
 * concurrent change fails with ConditionalCheckFailedException; the caller re-reads
 * (backend/CLASS_CODE_PLAN.md §1.4).
 */
export const setStudentClasses = (email, prevVersion, next, at) => {
  const known = typeof prevVersion === 'number'
  return users.update({
    Key: { email },
    UpdateExpression: 'SET classes = :next, classes_version = :v, updated_at = :at',
    ConditionExpression: known ? 'classes_version = :pv' : 'attribute_not_exists(classes_version)',
    ExpressionAttributeValues: { ':next': next, ':v': (known ? prevVersion : 0) + 1, ':at': at, ...(known ? { ':pv': prevVersion } : {}) },
  })
}
