import { API } from '../config'
import { apiRequest } from './api'

/** POST to correct_questions_answer.py, which dispatches on `operation`. */
export function correctionRequest<T = unknown>(payload: Record<string, unknown>): Promise<T> {
  return apiRequest<T>(API.corrections,{ body: payload })
}

interface SaveReply {
  success?: boolean
  errors?: string[]
  message?: string
}

/**
 * The corrections API answers 207 (some saved, some refused) or success: false with the reasons in
 * `errors`. Those are failures for the item being saved: never show "Saved" for them.
 */
export function requireSaved<T extends SaveReply>(reply: T | null | undefined): T {
  if (reply && reply.success === false) {
    const reasons = (reply.errors ?? []).filter(Boolean)
    throw new Error(reasons.length ? reasons.join('; ') : reply.message || 'The server did not save this.')
  }
  return reply as T
}
