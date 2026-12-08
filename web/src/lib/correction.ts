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

/**
 * Opens a student's uploaded answer sheet (a private link that expires in a few minutes; students get
 * only their own, teachers only for their assignments). The tab opens on the click itself, then loads
 * the link, so pop-up blockers allow it. Throws (and closes the tab) when there's no sheet or no access.
 */
export async function openAnswerSheet(assignmentId: string, studentId?: string): Promise<void> {
  const tab = window.open('', '_blank')
  if (tab) tab.document.title = 'Opening answer sheet…'
  try {
    const res = await correctionRequest<{ url?: string }>({
      operation: 'getSheetLink',
      assignment_id: assignmentId,
      ...(studentId ? { student_id: studentId } : {}),
    })
    if (!res?.url) throw new Error('No link came back.')
    if (tab) {
      tab.opener = null
      tab.location.href = res.url
    } else {
      window.location.assign(res.url)
    }
  } catch (err) {
    tab?.close()
    throw err
  }
}
