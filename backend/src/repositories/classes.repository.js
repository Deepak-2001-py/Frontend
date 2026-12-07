// Class join codes (backend/CLASS_CODE_PLAN.md §1.1–§1.2). One row per class_name:
//   {class_name, join_code, code_created_at, code_created_by, code_rotations}
// Postgres: gradeant.classes (sql/008_class_codes.sql, unique join_code). DynamoDB: GradeAnt_Classes
// with the join_code-index GSI (dev/schema.js).
import config from '../config/index.js'
import { table } from '../data/index.js'

const classes = table(() => config.tables.classes)

export const getClass = (className) => classes.get({ class_name: className })

/**
 * The class whose CURRENT code is `code`, or null. The index is only a pointer: the row is re-read
 * by key and its join_code compared, so a code that was just regenerated away stops working at once
 * even while a DynamoDB GSI catches up. Two rows behind one code (impossible on Postgres, astronomically
 * unlikely on DynamoDB) is refused and logged rather than guessed.
 */
export async function classByCode(code) {
  const hits = await classes.queryAll({
    IndexName: 'join_code-index',
    KeyConditionExpression: 'join_code = :c',
    ExpressionAttributeValues: { ':c': code },
  })
  const names = [...new Set(hits.map((h) => h.class_name))]
  if (names.length > 1) {
    console.error(JSON.stringify({ level: 'error', msg: 'class code shared by several classes; join refused', classes: names.length }))
    return null
  }
  if (!names.length) return null
  const row = await getClass(names[0])
  return row && row.join_code === code ? row : null
}

/** True when some class already uses this code (checked before writing a new one). */
export async function codeInUse(code) {
  const hits = await classes.queryAll({
    IndexName: 'join_code-index',
    KeyConditionExpression: 'join_code = :c',
    ExpressionAttributeValues: { ':c': code },
  })
  return hits.length > 0
}

/**
 * Creates the class's row; fails with ConditionalCheckFailedException if the class already exists.
 * A code already used by another class is refused too: on Postgres by the unique index (the driver's
 * insert-on-conflict then reports TransactionConflictException), on DynamoDB only by codeInUse()
 * checked first. Either way the caller re-reads the class and, if it still has no row, tries a new code.
 */
export const createClassCode = (item) => classes.put(item, { ConditionExpression: 'attribute_not_exists(class_name)' })

/**
 * Replaces the code only if it is still `oldCode` (ConditionalCheckFailedException otherwise).
 * `rotations` is the new count (the expression translator has no ADD; the condition makes it safe).
 */
export const rotateClassCode = (className, oldCode, newCode, { by, at, rotations }) =>
  classes.update({
    Key: { class_name: className },
    UpdateExpression: 'SET join_code = :new, code_created_at = :at, code_created_by = :by, code_rotations = :n',
    ConditionExpression: 'join_code = :old',
    ExpressionAttributeValues: { ':new': newCode, ':old': oldCode, ':at': at, ':by': by, ':n': rotations },
  })

/** Every class row (admins see every class). */
export const allClassCodes = () => classes.scanAll()
