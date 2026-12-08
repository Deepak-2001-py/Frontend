# GradeAnt pilot mode: implementation plan

Status: IMPLEMENTED 2026-12-08 (plan by Fable 5.2; all O1–O10 recommended options chosen). Not yet committed.

As built (deviations and notes):
- Node `backend/src/services/workflow/pilot.js` holds the id rule, `pilotActive`, `requirePilot` and `addPilotStudent`.
- `StudentAnswerCorrection.tsx` exports the review panel as `AnswerReview` (in the same file, not a new
  components/correction/AnswerReview.tsx); the student page is a thin wrapper around it.
- The upload rule (`checkPilotSheet`) runs for every non-student sheet upload in both layouts, so the template
  layout returns 503 for pilot sheets as planned.
- Parity runs with Node's pilot switch off (`parity.mjs`), so the two new "off" cases match Python exactly.
- Browser QA used a local harness (`.playwright-mcp/qa-pilot.mjs`, not in git) that stands in for the AWS reader;
  the live reading and grading run on the existing pipeline.
Target: hybrid (ON), aws (OFF).

## 0. What the user asked for

There is one user. They do everything on one page:

1. Upload the question paper (QP).
2. Review the QP and how it was read.
3. Choose **AI grading** or **Standard solution**. For Standard solution they also upload the solution.
4. Create the assignment (approve the rubric).
5. Upload one or more student handwritten answer sheets.
6. Review the answers that were read from each sheet.
7. Grade.
8. Look at the results and make manual corrections.

Already decided: in pilot, the due-date rule and the "every answer reviewed by the student" rule do not apply. Pilot will be switched off later. Until then it is the compulsory path on hybrid.

## 1. What exists today (checked in code)

**Feature switches.**
- Node: `FEATURES = { invites, classCodes, inviteLinks }` at `backend/src/config/appConfig.js:86`. Unknown keys are refused at `:164-169`. `requireFeature()` is at `backend/src/lib/permissions.js:23`.
- Python: twin at `python-backend/gradeant_common/config.py:201`, with `features()` and `is_enabled()` at `:319-327`.
- Web: `web/vite.config.ts:30-35`, `web/src/config.ts:42`, and the type at `web/src/app-config.d.ts:34`.
- The lists are pinned by tests: `backend/test/appConfig.test.js:113-147` and `python-backend/tests/test_config_providers.py:120-134`.
- Precedent for a feature that only Node implements: the Python twin refuses the class-code operations with Node's "off" message (`python-backend/functions/workflow.py:1410-1415`, `:1514-1556`).

**Teacher wizard.** `web/src/pages/teacher/CreateAssignment.tsx`.
- Steps are defined at `:49-64`: Question, Review Qs, Method, Solution (standard only), Rubric/Review, Verify.
- The router is at `:70-169`. The step is kept in the URL (`?step=`), so the user can leave and come back.
- `QuestionStep` (`:173-252`) asks for title, class and due date (`:233`), uploads the QP, then calls `markQpUploaded`.
- `VerifyStep` (`:1034-1153`) ends in `GradingReadinessPanel` (`:1139`).
- None of the step components are exported. They live inside this one file.

**Answer-sheet upload.**
- Node `presignUploads`: in pipeline layout, a teacher already uploads a student sheet under any `body.studentId` (`backend/src/services/upload.service.js:76-80`), as long as they own the assignment (`:92-104`).
- Students may upload only to a **published** assignment of one of their own classes (`:96-100`).
- The S3 key is `<root>/students/assignments/<aid>__<qp>/original_pdf/<studentId>.pdf` (`:44-49`).
- Python twin: `python-backend/functions/upload.py:94` and `:113-123`.
- The pipeline takes the student id from the file name (`python-backend/gradeant_common/pipeline/paths.py:168-193`).
- Grading rows carry no teacher id (`pipeline/grading.py:278-300`). Ownership comes from the assignment's `teacher_id` (`backend/src/services/ownership.js`).
- **So a teacher can already upload a sheet "for" any student id, and everything after that works with no Users row behind the id.**

**Reviewing answers.**
- `getAnswersForCorrection` and `getSheetLink` already let the owning teacher read any student id on their assignment (`backend/src/services/correction.service.js:70-106`, `:462-486`).
- `submitAnswerCorrections` is student-only in three places:
  - `SUPPORTED` at `appConfig.js:31`
  - the role check at `correction.service.js:110`
  - the "row belongs to you" check at `:167`
  - Python twin: `corrections.py:125-128`
- The page `web/src/pages/student/StudentAnswerCorrection.tsx` hard-codes `session.userId` as the student (`:79`). It saves through `submitAnswerCorrections` (`:38-46`) and has "Save all" (`:136-160`).

**Grading gate.**
- `readiness()` and `gradingGate()` are at `backend/src/services/workflow/dueDates.js:43-69`. Grading needs a due date that has passed and at least one paper in the `corrected` state.
- `startGrading` (`assignments.js:386`) requires `qp_status === 'rubric_reviewed'`, applies the gate (`:392`), and only grades papers in `corrected` (`:401`).
- "Corrected" means every answer row is corrected (`derivedStatus`, `context.js:110`).
- Python twin: `_due_state`, `_readiness`, `_grading_gate` at `workflow.py:1438-1475`.

**Who can see an assignment.**
- `createAssignment` always sets `content_status: 'published'` (`assignments.js:81`; Python `workflow.py:344`).
- Students see published assignments whose `class_name` is in their `user.classes` (`context.js:57-62`).
- The roster is filled from the same class (`enrolledStudents`, `context.js:135`).
- Class codes are made for every class name a teacher uses (`classCodes.js:67`, `:77`).

**Names in results.** `submissions()` (`context.js:256-280`) takes `student_name` from the Users table (`:272`). A pilot id has no Users row, so its name would be null.

**Results pages.** `GradingRun.tsx` shows the readiness panel (`:143`), links each paper to `StudentDetails` (`:251`) and has a Publish button (`:270-277`). Flagged answers are handled there with `acceptFlagged`.

**Grade on upload (important).** The grader defaults to `GRADE_ON_UPLOAD=true` (`python-backend/functions/grader.py:41`). When the rubric is already approved, it grades a sheet the moment it is read (`:101-108`). In pilot the rubric is always approved before sheets are uploaded. If `GRADE_ON_UPLOAD` is true on `Grader_hybrid`, the "review answers" step would be skipped. **Prerequisite: `GRADE_ON_UPLOAD=false` on hybrid.** Real students need this too.

**Ids cannot collide.** User ids are `randomUUID()` (`auth.service.js:81`, `admin.service.js:157`), so a `pilot-` prefix can never match a real user.

## 2. Design (recommended)

### 2.1 Who is the pilot user
An ordinary **teacher** account. Teachers are invite-only (app.yaml `roles.teacher.signup: [invite]`) and already come in through "Request a pilot".

Do not add a role. Roles are built into the code (app.yaml comment). A new role would touch every `SUPPORTED` list, `RequireRole`, the sidebar and both backends.

Pilot is a deployment feature, `features.pilot`. While it is on, every teacher on that target gets pilot mode (see O2).

### 2.2 Whose sheet: (a) a server-made pilot student id, no Users row
Recommended: (a), a "sample student" per sheet. Reasons:
- The key layout, pipeline, grading rows, `getAnswersForCorrection`, `getSheetLink`, `getSingleStudentGrade`, `StudentDetails`, `GradingRun` and `acceptFlagged` already work for any student id the teacher owns. Nothing downstream changes.
- With no Users row, nobody can sign in as a pilot student, and the id never lands in a real class, a class code or an invite.
- Several sheets per assignment come for free: one id per sheet.

What gets added:
- **The id.** `pilot-` plus 12 hex characters, made by the server (`crypto.randomBytes`). It always passes the existing `validId`.
- **New workflow op `addPilotStudent`** (`{assignment_id, label?}`, teachers and admins). It:
  - requires `features.pilot`;
  - requires the caller to own the assignment (`loadAssignment`);
  - requires `item.pilot === true`;
  - caps sheets at **30 per assignment**;
  - writes the submission record `{status:'upload_requested', pilot_student:true, student_label}`. The label defaults to "Student N" and is trimmed to 80 characters. The record goes through `wf.updateSubmission`.
- It returns `{student_id, student_label}`.

Rejected: (b), filing sheets under the teacher's own id. Only one sheet would fit per assignment. Teacher ids would mix with student data on roster, analytics and grade screens. Every student-keyed check (`studentId !== caller.user_id`) would gain a confusing exception.

### 2.3 Pilot assignments: invisible to students, with no real roster
`createAssignment` gets an optional `pilot: true`. It is accepted only while `features.pilot` is on; otherwise it is refused with 403 "Pilot mode is turned off on this server.". When accepted it sets:
- `pilot: true`
- `content_status: 'pilot'`. Not `'published'`, so `visibleAssignments`, `publishedAssignments` and the student-upload check (`upload.service.js:98`) all keep students out with no new code.
- `class_name`: the user's text, or "Pilot" if they leave it empty.
- no `due_at`.

Guards that apply only when `item.pilot` is true (every other assignment is untouched):
- `enrolledStudents(item)` returns `[]`, so real students in a class with the same name never show up on a pilot roster.
- `classNamesOf` in `classCodes.js:67` skips pilot assignments, so no class code is ever made for a pilot class.
- `submissions()` adds stored `pilot_student` submissions. Sheets that are still being read then show as "upload_requested". The name falls back to `sub.student_label`.
- `publishGrades` refuses with 409 "Pilot results aren't published to students.". There are no students, and this avoids an SNS message for made-up ids.
- `remindStudent` already returns 404 for ids that have no user.

### 2.4 Upload rules (Node `upload.service.js` and Python `upload.py`)
These go in the non-student branch:
- If the assignment is a pilot assignment: require `features.pilot`, the pipeline layout (template layout returns 503), a `studentId` matching `^pilot-[0-9a-f]{12}$`, and an existing `pilot_student` submission for that id. That last check means the id must have been made by `addPilotStudent`.
- If the assignment is not a pilot assignment and the `studentId` starts with `pilot-`: refuse with 400. Pilot ids never leak into real assignments.
- Students: no change. They are already blocked by `content_status`.

### 2.5 The user reviews the answers
Add a new operation, **`corrections.submitPilotAnswerCorrections`**. Supported for teachers (`[T, A]`) in `SUPPORTED`, and listed in `app.yaml` as `[teacher, admin]`.

`submitAnswerCorrections` stays `[S]`. Widening it would put a teacher write path inside the student operation, which is the kind of weakening we were asked to avoid.

Implementation:
- Move the loop in `submitAnswerCorrections` (`correction.service.js:109-225`) into `applyAnswerCorrections(corrections, {who, allowRow})`. The text cleaning, latex/blank rules, lock check, `ocr_answer` preservation and the 200/207/404 reply all stay the same.
- The student operation calls it with `allowRow = row.student_id === caller.user_id`. Its behaviour and messages stay byte-identical, so parity holds.
- The pilot operation calls it with `allowRow`:
  - `features.pilot` is on;
  - the row's `student_id` matches the pilot id pattern;
  - the row's assignment has `pilot === true`;
  - `canManage(caller, row.assignment_id)` passes.

  `corrected_by` is set to the teacher's id.

Rows then reach `corrected`, so the normal "ready" logic counts them. The grader's similarity flag (`needs_review`) still works, so a heavily rewritten answer is flagged for the same user's review on GradingRun.

### 2.6 Skipping the waiting rules, safely
In `dueDates.js`, add `pilotActive(item) = item.pilot === true && isEnabled('pilot')`.
- `gradingGate`: when `pilotActive`, skip both due-date checks. Treat papers in `ocr_done` (read, not saved) as ready (`ready + waiting > 0`). Clicking Grade is the teacher's own confirmation.
- `startGrading` (`assignments.js:401`): when `pilotActive`, grade `corrected` and `ocr_done` papers. The grader regrades from `student_answer`, which equals the OCR text when not edited, so nothing is flagged as rewritten.
- `getGradingReadiness`: adds `pilot: true` only for pilot items. Other responses keep the same shape, so parity is unaffected.
- `qp_status === 'rubric_reviewed'` is still required. That is the "create the assignment" step.

Non-pilot assignments, and every assignment once the feature is off, use the unchanged gate.

**Python twin.** Add the same `_pilot_active` check (feature on and `item.pilot`) to `_grading_gate`, `_readiness` and `start_grading`. That is about 10 lines and keeps the two gates line-for-line equal. Pilot is off on aws, so it is inert there.

The pilot-only operations are refused in Python, the same way class codes are:
- `addPilotStudent` and `submitPilotAnswerCorrections` return 403 "Pilot mode is turned off on this server.".
- `create_assignment` refuses `pilot: true`.
- `upload.py` refuses pilot ids and pilot assignments.

That is exactly what Node does with the feature off, so it is a deliberate, acceptable difference. Pilot runs only on the Node API (hybrid). Document it in `python-backend/WHAT_CHANGED.md` and in this plan, like class-codes O8.

### 2.7 Navigation: one `/teacher/pilot` stepper built on CreateAssignment
Recommended: reuse `CreateAssignment.tsx` in a **pilot mode** instead of copying its steps.

**Routes:**
- `/teacher/pilot` is a hub. It lists pilot assignments, each with a "Continue" link to its current step and a "Results" link, plus a "Start a pilot" button.
- `/teacher/pilot/new` and `/teacher/pilot/:id?step=` render `CreateAssignment` with a `pilot` flag, taken from the route.
- `RequireRole` already wraps `/teacher`. Add a `RequireFeature('pilot')` that sends users to `/teacher/dashboard` when the feature is off.

**Pilot steps:** add `PILOT_STEPS` next to `STEPS` (`:49-64`):

`Question paper → Review Qs → Method (AI | Standard solution) → [Solution] → Rubric → Create → Student sheets → Review answers → Grade`

Changes to the existing steps:
- `QuestionStep`: in pilot, hide the due date and make class optional. Send `pilot: true`. Go to `/teacher/pilot/:id?step=review`.
- `VerifyStep`, labelled "Create": in pilot, swap `GradingReadinessPanel` for a "Create assignment → upload student sheets" button. It is enabled when the checklist is complete. Also hide the class-code notice.
- `go()`/`navigate` targets use a `base` path: `/teacher/assignments/:id/setup` or `/teacher/pilot/:id`.

New steps (in a new file, `web/src/pages/teacher/pilot/PilotSteps.tsx`):
- **`SheetsStep`.** A list of pilot students taken from `listSubmissions`. "Add a student sheet" asks for an optional name and uses `FileDrop`. It calls `addPilotStudent`, then `uploadFiles({uploadType:'student', assignmentId, qpId, studentId}, ...)` from `web/src/lib/upload.ts:83`. It polls `listSubmissions` until the status reaches `ocr_done`, using the same back-off as `pollDelay`. If a sheet is not read after a time limit, it shows "Still reading. Upload again" (which calls `addPilotStudent` again; the stale id stays harmless).
- **`AnswersStep`.** Pick a student (tabs), then the extracted `AnswerReview` component (below). It shows the question text with each answer, "View sheet" (`getSheetLink`, already allowed for teachers) and "Save all".
- **`GradeStep`.** `GradingReadinessPanel` with `pilot` hiding the due-date block and the "students still reviewing" confirmation. It shows "N sheets ready · M with unsaved review (graded as read)". On start it goes to the existing `/teacher/assignments/:id/grading` (GradingRun) for results, with flagged items and links to StudentDetails.

**Pull `AnswerReview` out of `StudentAnswerCorrection.tsx`.** Move the body (load, drafts, editors, Save all, View sheet) into `web/src/components/correction/AnswerReview.tsx`. It takes:
- `studentId`
- `assignmentId`
- `qpId`
- `saveOperation`: `'submitAnswerCorrections' | 'submitPilotAnswerCorrections'`
- `draftScope`

`StudentAnswerCorrection` becomes a thin wrapper that passes `session.userId` and the student operation, so its behaviour does not change. The pilot draft key is `draftKey(teacherId, 'pilot-answers:'+studentId, aId, qp)` (`lib/draftStore.ts:20`).

**On GradingRun, when the assignment is a pilot assignment:**
- hide the Publish card;
- keep "Grade ready papers", which re-runs for any new sheets;
- the back link goes to `/teacher/pilot`.

**"Compulsory now" (see O3):**
- When `FEATURES.pilot` is on, the teacher index route and the post-login landing go to `/teacher/pilot`.
- The sidebar CTA becomes "Start a pilot", and the teacher nav shrinks to Pilot, Settings and Profile. The pages pilot links to (GradingRun, StudentDetails, the question-correction page) stay reachable through those links.
- Hide "New assignment" and the class-code panels.

**Shown and hidden in pilot:**
- Hidden: due date, class codes or invites, Publish, Remind, Students, Analytics and Queue nav.
- Shown: everything in the setup wizard, the answer sheet viewer, flagged-answer review and StudentDetails manual mark edits (`updateMarks`, unchanged).

### 2.8 Switching it off later (`features.pilot: false`)
- **Web.** Pilot routes redirect to the dashboard. The nav and landing go back to normal. Pilot assignments still appear in Assignments under the "Drafts" tab, because they are not published (`AssignmentList.tsx:15`). Add a "Pilot" pill there. GradingRun and StudentDetails stay readable.
- **API.**
  - `addPilotStudent`, `submitPilotAnswerCorrections` and `createAssignment{pilot:true}` return 403.
  - Uploads to pilot assignments return 403.
  - The gate goes back to the normal rules. Pilot papers cannot be regraded unless a due date is set, and unsaved (`ocr_done`) pilot papers stay waiting, which is what we want.
  - Pilot data is never visible to students, since it stays `content_status: 'pilot'`.
- **Data.** Kept: assignments, rows, S3 objects. Cleanup is a separate, optional admin script later (see O7).

## 3. Security review (non-pilot users)
- No `SUPPORTED` list is widened. Both new operations are new names, teacher-only, gated by the feature, and check ownership.
- Students:
  - Their correction operation keeps the same code path and messages.
  - They cannot see pilot assignments (`content_status`).
  - They cannot upload to them (existing check).
  - They cannot read pilot grades (`studentId !== caller.user_id`).
- A teacher cannot use pilot to file a sheet under a real student's id: pilot assignments only accept server-made pilot ids. They also cannot push pilot ids into real assignments.
- Each relaxed gate needs **both** `item.pilot === true` (set only by the server, while the feature is on, for an assignment the caller owns) **and** the feature on right now.
- No change to the class or roster for real classes: pilot items return an empty roster and get no class code.

## 4. Tests

**Node (`npm test` and `npm run test:pg`, both drivers).** Add `backend/test/pilot.test.js`:
- **Feature switch:**
  - `FEATURES` now includes `pilot:false`.
  - hybrid → `pilot:true`.
  - Unknown-key validation still works.
  - Update `appConfig.test.js:113-147` and `deployment.test.js` to the new lists.
- **`createAssignment`:**
  - `{pilot:true}` with the feature off returns 403.
  - With the feature on: `content_status:'pilot'` and `pilot:true`.
  - The assignment is absent from `listStudentAssignments` for a student in a class with the same name.
  - No class code is made for it.
- **`addPilotStudent`:**
  - The owner gets a `pilot-…` id.
  - Another teacher gets 403.
  - A non-pilot assignment returns 409/400.
  - The cap of 30 is enforced.
  - The feature off returns 403.
- **Upload (pipeline layout; extend `uploadPipeline.test.js`):**
  - A pilot assignment with a made id gives the right key.
  - Rejected: an id that was not made, a real UUID, the feature off, template layout.
  - A `pilot-` id on a normal assignment returns 400.
  - A student uploading to a pilot assignment returns 403.
- **`submitPilotAnswerCorrections`:**
  - Owner with a pilot row: rows become `corrected` and `ocr_answer` is kept.
  - Rejected: a real student's row, another teacher's pilot row, the feature off, a student caller (permission).
  - `submitAnswerCorrections` behaves the same (the existing `correctionText.test.js` and `security.test.js` must pass unchanged).
- **Gate (`dueDates.test.js`):**
  - A pilot assignment with no due date and only `ocr_done` papers: `can_start` is true, `startGrading` triggers them.
  - The same assignment with the feature off: the original messages.
  - A non-pilot assignment: unchanged.
  - `publishGrades` on a pilot assignment returns 409.
- **`submissions`/`listSubmissions`:** pilot labels are shown, and made-but-unread students are listed.

**Python (`pytest python-backend/tests`).**
- `FEATURES` includes `pilot` and the pin test is updated (`test_config_providers.py:120-134`).
- `SUPPORTED` lists the two new operations (`config.py:24`, `check_permissions.py`).
- `test_workflow.py`: both new operations return 403 with the off message. `create_assignment{pilot:true}` returns 403. The gate is unchanged for normal items. A pilot item with the feature forced on skips the due date (the twin code is exercised).
- `test_upload_pipeline.py`: a `pilot-` id or a pilot assignment returns 403/400.
- `corrections.py`: the stub returns 403.

**Parity (`npm run check:parity`, both `PARITY_PYTHON` modes).**
- No existing case changes: pilot fields only appear on pilot items.
- Add two cases (`workflow.addPilotStudent.off`, `correct.pilot.off`) and run them with the feature off. They must match with no `KNOWN_DIFFERENCES` entry.
- The feature-on behaviour is Node-only and covered by Node tests.

**Web.**
- `npm run build` (tsc) and `npm run lint`.
- Check `StudentAnswerCorrection` still works by hand: it is a wrapper now.

**Playwright QA on local dev (hybrid features, dev drivers).** Teacher login lands on `/teacher/pilot`. Then:
1. Upload the QP, review it, choose Standard and upload the key, approve, Create.
2. Add two sheets.
3. Wait for `ocr_done` (in dev, the dev seed or the jsonifier stub writes rows).
4. Edit one answer and save all. Leave the other sheet unsaved.
5. Grade. GradingRun shows two papers, Publish is hidden, and StudentDetails opens.
6. Repeat with AI grading.
7. Flip `pilot:false` and rebuild: the routes redirect and the API refuses.
8. A student account cannot see the pilot assignment.

## 5. Docs
- This file (`backend/PILOT_PLAN.md`).
- `config/app.yaml` comments for `features.pilot` and the two new permissions.
- `backend/README.md`: the operations table.
- `python-backend/WHAT_CHANGED.md`: the Node-only note.
- `backend/FREE_TIER_HYBRID_PLAN.md`: rollout steps, plus the `GRADE_ON_UPLOAD=false` prerequisite.
- `web/README.md`: the pilot route.

## 6. Rollout and rollback

**Rollout:**
1. Check that `Grader_hybrid` has `GRADE_ON_UPLOAD=false`. Check `UPLOAD_LAYOUT=pipeline` on Render.
2. Deploy the Node API, then the Python Lambdas (refusing stubs plus the inert gate), then the web build.
3. Smoke test with the pilot teacher account.
4. No data migration: new fields are optional.

**Rollback without a code change:** set `deployments.hybrid.features.pilot: false`, restart Render and rebuild Netlify. Data is kept.

**Full rollback:** revert the commits. Pilot assignments stay as unpublished drafts.

## 7. Work groups (in order)
1. **Config switch.** Add `pilot` to `FEATURES` in Node (`appConfig.js:86`), Python (`config.py:201`), web (`vite.config.ts`, `config.ts`, `app-config.d.ts`). Set app.yaml hybrid `pilot: true` and aws `pilot: false`. Add the two operations to `SUPPORTED` (both backends) and to the app.yaml permissions. Update the pin tests.
2. **Pilot assignments (Node).** `createAssignment{pilot}`, the empty roster in `enrolledStudents`, the `classNamesOf` skip, the `submissions()` labels and made-but-unread students, the `publishGrades` refusal. Tests.
3. **Pilot students and upload (Node).** `addPilotStudent`, the `upload.service.js` pilot rules. Tests.
4. **Teacher answer review (Node).** Extract `applyAnswerCorrections`, add `submitPilotAnswerCorrections`. Tests. Confirm student behaviour is unchanged.
5. **Gate (Node).** `pilotActive` in `gradingGate`, `readiness` and `startGrading`, plus the `pilot` flag in the readiness response. Tests.
6. **Python twin.** The gate check, refusing stubs for the new operations, `create_assignment` and `upload.py` refusals, tests, two parity cases, the WHAT_CHANGED note.
7. **Web: shared pieces.** Extract `AnswerReview` (StudentAnswerCorrection becomes a wrapper). Add `pilot` handling to `GradingReadinessPanel`. Add new client calls in `lib/workflow.ts` (`addPilotStudent`) and `lib/correction.ts`.
8. **Web: pilot flow.** Routes and `RequireFeature`. Pilot mode for `CreateAssignment` (`PILOT_STEPS`, base path, QuestionStep and VerifyStep tweaks). `PilotSteps.tsx` (Sheets, Answers, Grade). The `/teacher/pilot` hub. Pilot tweaks on GradingRun. Landing, sidebar and nav. The pill in AssignmentList.
9. **QA and docs.** Playwright walkthrough (both methods, switch off, student isolation). Docs. Rollout checklist.

## 8. Open decisions (each with a recommendation)
- **O1. Pilot user.** A teacher account with pilot mode, or a new role? **Recommend a teacher account.** Roles are built in, and teachers already arrive through "Request a pilot".
- **O2. Scope of the switch.** Every teacher on the target while `features.pilot` is on, or a per-teacher `pilot` flag set by an admin? **Recommend every teacher on the target**: simplest, and hybrid is the MVP. A per-user flag can be added later.
- **O3. How compulsory.** Only the pilot nav plus the pages it links to, or the full teacher app with pilot as the landing page? **Recommend pilot-only nav while on** (Pilot, Settings, Profile; results pages reachable by link). Normal assignment creation stays possible through the API for admins.
- **O4. Student identity.** (a) Server-made `pilot-…` ids with no Users row, or (b) the teacher's own id? **Recommend (a).**
- **O5. Unsaved answers at Grade.** Grade papers in `ocr_done` as read, or require Save all first? **Recommend grading them as read**, matching "skip the review rule", with a count shown in the Grade step. Make it a one-line switch if the team prefers to require saving.
- **O6. Sheets per assignment.** One, or many? **Recommend many, capped at 30**, each with an optional name (default "Student N").
- **O7. Pilot data after switch-off.** Keep read-only, delete, or convert into normal assignments? **Recommend keeping it read-only** (unpublished, empty roster). Write an admin cleanup script only if it is ever needed.
- **O8. Python twin.** Full pilot support in Python, or refusing stubs plus the same gate check? **Recommend refusing stubs plus the gate check.** Pilot is hybrid/Node only, and the "off" responses match Node exactly.
- **O9. Publish in pilot.** Hide and refuse, or allow? **Recommend hide and refuse (409).** There are no real students to notify.
- **O10. Class field in pilot.** Hidden (always "Pilot"), or optional free text? **Recommend optional free text, default "Pilot"**, only as a label. A pilot item's roster is empty, so the name cannot reach real students.

### Critical files for implementation
- `backend/src/services/workflow/dueDates.js` (and `assignments.js`: `createAssignment`, `startGrading`)
- `backend/src/services/upload.service.js`
- `backend/src/services/correction.service.js`
- `web/src/pages/teacher/CreateAssignment.tsx` (plus `web/src/pages/student/StudentAnswerCorrection.tsx` → `components/correction/AnswerReview.tsx`)
- `python-backend/functions/workflow.py` (plus `config/app.yaml`, `backend/src/config/appConfig.js`, `python-backend/gradeant_common/config.py`)
