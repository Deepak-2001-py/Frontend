// Unsaved corrections kept on this computer (backend/SESSION_PLAN.md, Group 5), so a sign-out (idle,
// expired, another tab) or a closed tab doesn't lose typing. One entry per user + page + paper:
//   ga.draft.<userId>.<page>.<assignmentId>.<qpId> → { savedAt, items: [{ id, text, latex }] }
// Only edited, unsaved cards are stored; an entry is dropped once they're saved or discarded, and
// ignored after 7 days. Another user on the same computer never sees it (the user id is in the key).
export interface StoredDraft {
  id: string
  text: string
  latex: boolean
}

interface Entry {
  savedAt: number
  items: StoredDraft[]
}

const PREFIX = 'ga.draft.'
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

export const draftKey = (userId: string, page: string, assignmentId: string, qpId: string): string =>
  `${PREFIX}${[userId, page, assignmentId, qpId].map((p) => encodeURIComponent(p)).join('.')}`

export function readDrafts(key: string): Entry | null {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return null
    const entry = JSON.parse(raw) as Entry
    if (!entry || !Array.isArray(entry.items) || !(Date.now() - Number(entry.savedAt) < MAX_AGE_MS)) {
      localStorage.removeItem(key)
      return null
    }
    return entry
  } catch {
    return null
  }
}

export function writeDrafts(key: string, items: StoredDraft[]): void {
  try {
    if (items.length) localStorage.setItem(key, JSON.stringify({ savedAt: Date.now(), items }))
    else localStorage.removeItem(key)
  } catch {
    /* storage full or blocked: nothing more we can do */
  }
}

export function clearDrafts(key: string): void {
  localStorage.removeItem(key)
}

/** Drops every entry older than 7 days (any user); run once per page load. */
export function pruneOldDrafts(): void {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i)
      if (key?.startsWith(PREFIX)) readDrafts(key)
    }
  } catch {
    /* ignore */
  }
}
