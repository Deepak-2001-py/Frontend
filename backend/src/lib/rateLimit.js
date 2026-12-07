// In-memory sliding-window limiter, per API instance (Render runs one; a restart resets it).
// It stops bursts and guessing, not a determined distributed attacker. Used by the contact form and
// by class-code joins (backend/CLASS_CODE_PLAN.md §1.5).

/** `{ windowMs, max }` → { blocked(key), record(key), take(key, error) }. */
export function createLimiter({ windowMs, max, maxKeys = 5000 }) {
  const recent = new Map()
  const live = (key) => {
    const now = Date.now()
    const hits = (recent.get(key) ?? []).filter((t) => now - t < windowMs)
    if (hits.length) recent.set(key, hits)
    else recent.delete(key)
    return hits
  }
  const record = (key) => {
    const hits = live(key)
    hits.push(Date.now())
    recent.set(key, hits)
    if (recent.size > maxKeys) recent.clear()
  }
  return {
    /** True once `max` hits fall inside the window. */
    blocked: (key) => live(key).length >= max,
    /** Counts one hit. */
    record,
    /** The contact form's rule: refuse when blocked (throws `error()`), else count this hit. */
    take(key, error) {
      if (live(key).length >= max) throw error()
      record(key)
    },
  }
}
