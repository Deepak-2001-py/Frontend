// "The sign-in is about to end": pages with unsaved work (the correction editors) register a
// handler that saves it locally, and whatever ends the sign-in (an idle sign-out, a 401 from the
// API, a sign-out in another tab) calls flushBeforeSessionEnds() first. Handlers must be quick and
// synchronous: the page navigates away right after. See backend/SESSION_PLAN.md (Group 5).

type Handler = () => void
const handlers = new Set<Handler>()

/** Registers a handler; returns the function that removes it. */
export function onSessionEnding(handler: Handler): () => void {
  handlers.add(handler)
  return () => {
    handlers.delete(handler)
  }
}

let leaving = false

/** True once the sign-in is ending: "leave this page?" prompts must not block the sign-out. */
export const isSessionEnding = (): boolean => leaving

/** Runs every handler; one that throws never stops the others or the sign-out. */
export function flushBeforeSessionEnds(): void {
  leaving = true
  for (const handler of [...handlers]) {
    try {
      handler()
    } catch {
      /* keep signing out */
    }
  }
}

/** Unsaved edits a page reports while it has them (for the idle warning's wording). */
const dirty = new Set<string>()

export function setUnsavedWork(key: string, unsaved: boolean): void {
  if (unsaved) dirty.add(key)
  else dirty.delete(key)
}

export const hasUnsavedWork = (): boolean => dirty.size > 0
