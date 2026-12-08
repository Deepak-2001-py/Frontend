// A due date is a calendar day ("2026-12-10"), not a moment in time. `new Date("2026-12-10")` reads it
// as midnight UTC, so anywhere west of UTC (the Americas) it showed as the day BEFORE, and a teacher
// who changed the due date saw the wrong day on every list. These helpers read it as that day, in
// the viewer's own calendar. (Grading itself opens by the school's clock: backend dueDates.js.)

/** "YYYY-MM-DD" of a stored due date (or the date part of an ISO timestamp), else null. */
export function dueDay(value: string | null | undefined): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value ?? ''))
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null
}

/** The due day as a local Date at midnight, or null. */
export function dueDate(value: string | null | undefined): Date | null {
  const day = dueDay(value)
  if (!day) return null
  const [y, m, d] = day.split('-').map(Number)
  return new Date(y, m - 1, d)
}

/** The due day for display, e.g. "Thu, 10 Dec" with `{ weekday: 'short', day: 'numeric', month: 'short' }`. */
export function formatDue(value: string | null | undefined, options?: Intl.DateTimeFormatOptions): string {
  const date = dueDate(value)
  return date ? date.toLocaleDateString(undefined, options) : ''
}

/** Whole days from today to the due day: 0 = due today, 1 = tomorrow, negative = overdue. Null without one. */
export function daysUntilDue(value: string | null | undefined, now = new Date()): number | null {
  const date = dueDate(value)
  if (!date) return null
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  return Math.round((date.getTime() - today.getTime()) / 86_400_000)
}
