// Audit log writes (the admin console's Audit Logs page reads them, admin.service.js listAuditLogs).
// Shared by the admin console and the class-code operations (backend/CLASS_CODE_PLAN.md §1.5).
import { randomUUID } from 'node:crypto'
import { auditLogs } from './admin.repository.js'

/** Never throws: a failed audit write must not break the action it records. Never pass secrets or codes. */
export async function writeAuditLog(actor, action, target) {
  try {
    await auditLogs.put({ log_id: randomUUID(), timestamp: Date.now() / 1000, actor, action, target })
  } catch (err) {
    console.warn(JSON.stringify({ level: 'warn', msg: 'failed to write audit log', action, target, error: err?.message }))
  }
}
