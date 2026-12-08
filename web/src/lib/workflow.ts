import { WORKFLOW_PATH } from '../config'
import { apiRequest } from './api'
import { apiCache } from './apiCache'
import type { ContentStatus, GradesStatus, QpStatus, SolutionStatus, SubmissionStatus } from './status'

/**
 * Assignment workflow API (wireframes §13–§15, §19, §20, §04): one resource
 * dispatching on `operation`, like /admin and /getgrades. Reads are cached per
 * exact query; any write clears every cached workflow read.
 *
 * The operation names and payloads below are the contract the screens are
 * built against — see web/WIREFRAMES.md "Workflow API".
 */

export type GradingMethod = 'ai' | 'standard'
export type Persona = 'balanced' | 'strict' | 'lenient'

export interface Assignment {
  assignment_id: string
  qp_id: string
  title: string
  class_name?: string
  due_at?: string
  question_count?: number
  total_marks?: number
  method?: GradingMethod
  persona?: Persona
  partial_credit?: boolean
  qp_status?: QpStatus
  /** The answer key (standard method): null when none was uploaded. */
  solution_status?: SolutionStatus | null
  content_status?: ContentStatus
  grades_status?: GradesStatus
  submitted?: number
  enrolled?: number
  /** A pilot assignment (features.pilot; backend/PILOT_PLAN.md): never shown to students. */
  pilot?: boolean
}

export interface ParsedQuestion {
  question_number: string | number
  subpart?: string | null
  question?: string | null
  /** null: the paper shows no marks for it — the teacher fills them in before confirming. */
  max_marks?: number | null
  ocr_confidence?: number | null
  question_reviewed?: boolean
}

/** Why the question paper couldn't be read (a fixed message from the server, never PDF text). */
export interface QpParseError {
  code: 'unreadable' | 'too_large' | 'structure_locked' | 'internal' | 'timeout' | string
  message?: string
}

export interface ParsedQuestions {
  qp_status?: QpStatus
  qp_parse_error?: QpParseError | null
  questions?: ParsedQuestion[]
  paper_total?: number
  /** qp_parse: read from the uploaded paper · grading_rows: older assignments, from students' answers. */
  source?: 'qp_parse' | 'grading_rows' | null
  marks_complete?: boolean
  editable_structure?: boolean
  /** "Try again" can re-read the uploaded PDF without a new upload. */
  reparse_available?: boolean
  qp_parsed_at?: string | null
}

export interface RubricItem {
  question_number: string | number
  subpart?: string | null
  title?: string
  max_marks: number
  /** AI method: what earns the marks · standard method: optional marking notes. */
  criteria?: string
  /** Standard method: the model answer the grader compares against. */
  standard_answer?: string
  /** How the key's answer was matched to this question (shown, never sent back as meaningful). */
  match?: 'exact' | 'whole_question' | 'joined_subparts' | 'missing'
  answer_confidence?: number | null
}

/** Why the answer key couldn't be read (a fixed message from the server, never PDF text). */
export interface SolutionParseError {
  code: 'unreadable' | 'no_answers' | 'too_long' | 'too_large' | 'no_match' | 'internal' | 'timeout' | string
  message?: string
}

/** The answer key's state on the rubric screen. */
export interface SolutionState {
  status: SolutionStatus | null
  error?: SolutionParseError | null
  parsed_at?: string | null
  /** How the key's answers matched the paper's questions. */
  report?: { matched: number; total: number; missing: string[]; extra: string[] } | null
  /** A key read after the rubric was approved: its answers come back as `suggested`. */
  newer_than_approval?: boolean
  /** "Try again" can re-read the uploaded key without a new upload. */
  reparse_available?: boolean
}

export interface RubricResponse {
  qp_status?: QpStatus
  rubric?: RubricItem[]
  solution?: SolutionState
  suggested?: RubricItem[]
}

export interface Submission {
  student_id: string
  student_name?: string
  status: SubmissionStatus
  submitted_at?: string
  late?: boolean
  pages?: number
  evaluation_id?: string
  total_marks?: number
  confidence?: number
  /** Open re-check request from the student (§14 step 5). */
  recheck?: { question_number: string | number; subpart?: string; note: string }[]
}

export interface FlaggedItem {
  evaluation_id: string
  student_id: string
  student_name?: string
  question_number: string | number
  subpart?: string
  confidence: number
  reference_answer?: string
  student_answer?: string
  proposed_marks: number
  max_marks: number
  /** answer_rewritten_after_ocr | student_marked_blank | null (low confidence). */
  flag_reason?: string | null
  /** The student confirmed "I left this blank". */
  blank?: boolean
}

export interface StudentAssignment extends Assignment {
  submission_status?: SubmissionStatus
  submitted_at?: string
  evaluation_id?: string
}

export interface AssistantMessage {
  role: 'user' | 'assistant'
  content: string
}

/** How long a workflow read may be reused (quick back/forward navigation stays instant). */
const READ_CACHE_MS = 15_000

const READS = new Set([
  'listAssignments',
  'getAssignment',
  'getParsedQuestions',
  'getRubric',
  'listSubmissions',
  'getGradingRun',
  'listFlagged',
  'listStudentAssignments',
  'getGradingQueue',
  'listStudents',
  'getTeacherAnalytics',
  'getTeacherSettings',
  'getProgress',
  'listAnnouncements',
  'listClassCodes',
  'listMyClasses',
])

export async function workflowRequest<T>(operation: string, payload: Record<string, unknown> = {}, force = false): Promise<T> {
  if (!READS.has(operation)) {
    const data = await apiRequest<T>(WORKFLOW_PATH, { body: { operation, ...payload } })
    apiCache.clearPrefix('workflow:')
    return data
  }
  // Short-lived: other people's actions (a teacher publishing, a student submitting)
  // change what these reads return, so don't keep them for the whole tab session.
  return apiCache.withCache(
    `workflow:${operation}:${JSON.stringify(payload)}`,
    force,
    () => apiRequest<T>(WORKFLOW_PATH, { body: { operation, ...payload } }),
    READ_CACHE_MS,
  )
}

// ---- Teacher: assignments (§13, §19) ----

export const listAssignments = (force = false) =>
  workflowRequest<{ assignments?: Assignment[] }>('listAssignments', {}, force).then((d) => d?.assignments ?? [])

export const getAssignment = (assignmentId: string, force = false) =>
  workflowRequest<Assignment>('getAssignment', { assignment_id: assignmentId }, force)

/** Creates the assignment row (contentStatus=draft) and returns the ids the QP upload is tagged with. */
export const createAssignment = (input: { title: string; class_name?: string; due_at?: string; pilot?: boolean }) =>
  workflowRequest<{ assignment_id: string; qp_id: string }>('createAssignment', input)

export const getParsedQuestions = (assignmentId: string, force = false) =>
  workflowRequest<ParsedQuestions>('getParsedQuestions', { assignment_id: assignmentId }, force)

/** Right after the question paper upload: the server shows it as being read straight away. */
export const markQpUploaded = (assignmentId: string) =>
  workflowRequest<{ ok: boolean; qp_status?: QpStatus }>('markQpUploaded', { assignment_id: assignmentId })

/** "Try again": the server reads the already-uploaded PDF once more. */
export const reparseQuestionPaper = (assignmentId: string) =>
  workflowRequest<{ ok: boolean; qp_status?: QpStatus }>('reparseQuestionPaper', { assignment_id: assignmentId })

export const confirmQuestions = (assignmentId: string) =>
  workflowRequest<{ ok: boolean }>('confirmQuestions', { assignment_id: assignmentId })

export const setGradingMethod = (
  assignmentId: string,
  method: GradingMethod,
  options: { persona?: Persona; partial_credit?: boolean } = {},
) => workflowRequest<{ qp_status?: QpStatus }>('setGradingMethod', { assignment_id: assignmentId, method, ...options })

export const getRubric = (assignmentId: string, force = false) =>
  workflowRequest<RubricResponse>('getRubric', { assignment_id: assignmentId }, force)

/** Right after the answer key upload: the server shows it as being read straight away. */
export const markSolutionUploaded = (assignmentId: string) =>
  workflowRequest<{ ok: boolean; solution_status?: SolutionStatus | null }>('markSolutionUploaded', { assignment_id: assignmentId })

/** "Try again" for the answer key: the server reads the already-uploaded key once more. */
export const reparseSolution = (assignmentId: string) =>
  workflowRequest<{ ok: boolean; solution_status?: SolutionStatus | null }>('reparseSolution', { assignment_id: assignmentId })

/** Saving moves QUESTION_PAPERS to rubric_reviewed — the teacher's fan-in gate input. */
export const approveRubric = (assignmentId: string, rubric: RubricItem[]) =>
  workflowRequest<{ qp_status?: QpStatus }>('approveRubric', { assignment_id: assignmentId, rubric })

/** What Start grading would do now (never cached: it depends on the clock and on students). */
export interface GradingReadiness {
  assignment_id: string
  /** The due day (YYYY-MM-DD) or null; state: none (no due date) | open (students can still submit) | passed. */
  due_on: string | null
  state: 'none' | 'open' | 'passed'
  /** The day grading opens: the day after the due date, on the school's clock (utc_offset). */
  opens_on: string | null
  utc_offset: string
  today: string
  ready: number
  waiting: number
  graded: number
  not_submitted: number
  enrolled: number
  can_start: boolean
  blocked_reason: string | null
  /** A pilot assignment: no due date, and read sheets count as ready (backend/PILOT_PLAN.md). */
  pilot?: boolean
}

export const getGradingReadiness = (assignmentId: string) =>
  workflowRequest<GradingReadiness>('getGradingReadiness', { assignment_id: assignmentId })

/** Pilot: a new pilot student to upload one answer sheet for (backend/PILOT_PLAN.md). */
export const addPilotStudent = (assignmentId: string, label?: string) =>
  workflowRequest<{ student_id: string; student_label: string }>('addPilotStudent', { assignment_id: assignmentId, ...(label ? { label } : {}) })

export const setDueDate = (assignmentId: string, dueAt: string) =>
  workflowRequest<{ due_on: string; state: string; opens_on: string; changed: boolean }>('setDueDate', { assignment_id: assignmentId, due_at: dueAt })

export const startGrading = (assignmentId: string) =>
  // waiting: students whose answers are read but not all reviewed yet (not graded by this start).
  workflowRequest<{ ok: boolean; triggered?: number; waiting?: number }>('startGrading', { assignment_id: assignmentId })

// ---- Teacher: grading run & review (§15, §16, §19) ----

export interface GradingRun {
  counts?: Partial<Record<SubmissionStatus, number>>
  total?: number
  submissions?: Submission[]
}

export const getGradingRun = (assignmentId: string, force = false) =>
  workflowRequest<GradingRun>('getGradingRun', { assignment_id: assignmentId }, force)

export const listSubmissions = (assignmentId: string, force = false) =>
  workflowRequest<{ submissions?: Submission[]; enrolled?: number }>('listSubmissions', { assignment_id: assignmentId }, force)

export const listFlagged = (assignmentId: string, force = false) =>
  workflowRequest<{ items?: FlaggedItem[] }>('listFlagged', { assignment_id: assignmentId }, force).then(
    (d) => d?.items ?? [],
  )

export const acceptFlagged = (item: FlaggedItem) =>
  workflowRequest<{ ok: boolean }>('acceptFlagged', {
    evaluation_id: item.evaluation_id,
    question_number: item.question_number,
    subpart: item.subpart,
  })

export const publishGrades = (assignmentId: string) =>
  workflowRequest<{ notified?: number }>('publishGrades', { assignment_id: assignmentId })

export const remindStudent = (assignmentId: string, studentId: string) =>
  workflowRequest<{ ok: boolean }>('remindStudent', { assignment_id: assignmentId, student_id: studentId })

// ---- Student (§14) ----

export const listStudentAssignments = (force = false) =>
  workflowRequest<{ assignments?: StudentAssignment[] }>('listStudentAssignments', {}, force).then(
    (d) => d?.assignments ?? [],
  )

export const requestRecheck = (
  assignmentId: string,
  evaluationId: string,
  items: { question_number: string | number; subpart?: string; note: string }[],
) => workflowRequest<{ ok: boolean }>('requestRecheck', { assignment_id: assignmentId, evaluation_id: evaluationId, items })

// ---- GradeFlow assistant (§04) ----

export const askAssistant = (context: { assignment_id?: string; evaluation_id?: string; student_id?: string }, messages: AssistantMessage[]) =>
  workflowRequest<{ reply?: string }>('askAssistant', { ...context, messages }).then((d) => d?.reply ?? '')

// ---- Teacher: grading queue, students, analytics, settings (§02, §11) ----

export type QueueState = 'review' | 'ready' | 'grading' | 'collecting' | 'setup' | 'published'

export interface QueueItem {
  assignment_id: string
  qp_id: string
  title: string
  class_name?: string
  due_at?: string
  state: QueueState
  papers: number
  graded: number
  grading: number
  flagged: number
}

export const getGradingQueue = (force = false) =>
  workflowRequest<{ queue?: QueueItem[]; waiting?: number }>('getGradingQueue', {}, force).then((d) => ({
    queue: d?.queue ?? [],
    waiting: d?.waiting ?? 0,
  }))

export interface ClassStudent {
  student_id: string
  student_name?: string
  email?: string
  classes: string[]
  assigned: number
  submitted: number
  late: number
  average: number | null
  at_risk: boolean
  last_submitted_at: string | null
  latest: { assignment_id: string; qp_id: string } | null
}

export const listStudents = (force = false) =>
  workflowRequest<{ students?: ClassStudent[]; classes?: string[] }>('listStudents', {}, force).then((d) => ({
    students: d?.students ?? [],
    classes: d?.classes ?? [],
  }))

export interface TeacherAnalytics {
  classes: string[]
  class_name: string | null
  totals: {
    assignments: number
    enrolled: number
    submitted: number
    submission_rate: number | null
    graded: number
    average: number | null
    at_risk: number
  }
  distribution: Record<'A' | 'B' | 'C' | 'D' | 'F', number>
  weekly: { date: string; label: string; count: number }[]
  assignments: {
    assignment_id: string
    qp_id: string
    title: string
    class_name?: string
    enrolled: number
    submitted: number
    graded: number
    average: number | null
    at_risk: number
    grades_status?: GradesStatus
  }[]
  hardest: { assignment_id: string; title: string; label: string; average: number }[]
  insight: string | null
  upcoming: { assignment_id: string; title: string; class_name?: string; due_at: string }[]
}

export const getTeacherAnalytics = (className: string | null, force = false) =>
  workflowRequest<TeacherAnalytics>('getTeacherAnalytics', className ? { class_name: className } : {}, force)

export interface TeacherSettings {
  default_persona: Persona
  partial_credit: boolean
  notify_submissions: boolean
  notify_flagged: boolean
}

export const getTeacherSettings = (force = false) =>
  workflowRequest<{ settings: TeacherSettings }>('getTeacherSettings', {}, force).then((d) => d.settings)

export const updateTeacherSettings = (settings: Partial<TeacherSettings>) =>
  workflowRequest<{ settings: TeacherSettings }>('updateTeacherSettings', { settings }).then((d) => d.settings)

// ---- Student: progress + announcements (§03, §12) ----

export interface ProgressResult {
  assignment_id: string
  qp_id: string
  title: string
  class_name?: string
  marks: number
  max: number
  percent: number
  date?: string
  submitted_at?: string | null
  due_at?: string
  early?: boolean | null
  on_time?: boolean | null
}

export interface Progress {
  results: ProgressResult[]
  average: number | null
  by_class: { class_name: string; average: number; count: number }[]
  todo: { assignment_id: string; qp_id: string; title: string; class_name?: string; due_at?: string }[]
  streak: number
  insight: string | null
}

export const getProgress = (force = false) => workflowRequest<Progress>('getProgress', {}, force)

export interface Announcement {
  announcement_id: string
  class_name: string
  title: string
  message: string
  author_name?: string
  created_at: string
}

export const listAnnouncements = (force = false) =>
  workflowRequest<{ announcements?: Announcement[] }>('listAnnouncements', {}, force).then((d) => d?.announcements ?? [])

export const postAnnouncement = (input: { class_name: string; title: string; message: string }) =>
  workflowRequest<{ announcement: Announcement }>('postAnnouncement', input).then((d) => d.announcement)

export const deleteAnnouncement = (announcementId: string) =>
  workflowRequest<{ ok: boolean }>('deleteAnnouncement', { announcement_id: announcementId })

// ---- Class join codes (backend/CLASS_CODE_PLAN.md; only while FEATURES.classCodes) ----

/** One of the teacher's classes and its current join code (shown as ABCD-EFGH). */
export interface ClassCode {
  class_name: string
  code: string
  assignments: number
  students: number
  /** Another teacher uses this class name too: they share the code. */
  shared: boolean
  code_created_at?: string | null
}

export const listClassCodes = (force = false) =>
  workflowRequest<{ classes?: ClassCode[] }>('listClassCodes', {}, force).then((d) => d?.classes ?? [])

/** A new code for the class; the old one stops working at once. Students who joined stay. */
export const regenerateClassCode = (className: string) =>
  workflowRequest<{ class_name: string; code: string }>('regenerateClassCode', { class_name: className })

/** Students: join a class with the code from their teacher. */
export const joinClass = (code: string) =>
  workflowRequest<{ class_name: string; already_member: boolean; assignments: number }>('joinClass', { code })

export const listMyClasses = (force = false) =>
  workflowRequest<{ classes?: string[] }>('listMyClasses', {}, force).then((d) => d?.classes ?? [])
