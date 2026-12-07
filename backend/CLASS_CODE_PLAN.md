# Join a class with a code: implementation plan

Status: IMPLEMENTED 2026-12-08, all five groups, with the deviations below; NOT deployed (deploy steps: `backend/deploy/FREE_TIER_HYBRID.md` §7b). Open decisions O1–O9 were all answered "recommended". Plan written by Fable 5.2 from a read of the code at `42e4e31`.

Deviations from this plan, as built:
- The student's class list is updated with a `classes_version` number condition, not `classes = :prev`: the DynamoDB emulator can't compare lists in a condition (§1.4 named this fallback).
- On Postgres the driver's insert uses ON CONFLICT DO NOTHING, so a duplicate `join_code` surfaces as `TransactionConflictException` (not `23505`); `ensureClassCode` re-reads the class and retries with a new code either way.
- `code_rotations` is set to the next number by the caller (the expression translator has no ADD).
- The create-assignment code notice is on the final **Verify** step (when the teacher is ready to share it), not right after creating; step 1 also warns when a typed class name doesn't exactly match an existing one.
- Docs went into `backend/deploy/FREE_TIER_HYBRID.md` §7b (the live runbook) rather than `FREE_TIER_HYBRID_PLAN.md`. The user approved these decisions before planning:
- **U1** One join code per class. A class is a `class_name` used on a teacher's assignments. Joining adds that `class_name` to the student's `Users.classes`, so the student sees every current and future assignment of the class.
- **U2** No "teacher adds a student by email".
- **U3** Two config switches, set per deployment target. `features.invites` is OFF for the MVP and `features.classCodes` is ON. Flipping either one needs no code change. A feature that is off hides its UI and its API operations refuse cleanly; its data stays.

Hybrid uses Supabase only. Both Node data drivers (memory/dynalite and pglite) run every test. New SQL goes in new numbered files (`008`, `009`). Work group by group, with a check-in after each group. Nothing is committed unless the user asks.

---

## 0. What is wrong today (checked in the code)

| Where | What it does now |
|---|---|
| Student visibility | `backend/src/services/workflow/context.js` `visibleAssignments(caller)` returns `[]` when `caller.user.classes` is empty. Otherwise it filters `wf.publishedAssignments()` by `classes.includes(a.class_name)`, an exact string match across **all** teachers. `enrolledStudents` (roster) and `announcementsForClasses` use the same `classes`. The Python twin is `functions/workflow.py` `_visible_assignments` and `enrolled_students`. |
| Only writer of `classes` | `admin.service.js completeFirstLogin` sets `classes: [invite.class_name]` for student invites. The invite comes from `inviteUsers` (admin only), and its link is sent **only by email** (`sendInviteEmail`). An SES failure is swallowed with a warning, and `inviteUsers` returns `{invited}` with no link. On hybrid, where SES isn't working, the invite path is therefore a dead end. |
| Self-signup | `auth.service.js signup` → `putUser({... userRole})` with no `classes`. `Signup.tsx` offers students only (`roles.teacher.signup: [invite]` since 13ebef3). A self-signed student sees an empty dashboard for good. `python-backend/tools/backfill_classes.py` only lists such students "for an admin to place by hand", and no UI for that exists. |
| Feature switches | None. `config/app.yaml` has `roles.<role>.signup` and `permissions.*` only. The web gets `urls/api/pages/roles` through `web/vite.config.ts loadAppConfig`. Node `appConfig.js` and Python `gradeant_common/config.py` validate the file; `test_config_providers.py` pins only the PROVIDERS lists. |
| Rate limiting | Only `contact.service.js rateLimit(client)`: a per-instance in-memory sliding window (5 per 10 min). `client` is the leftmost `X-Forwarded-For` (`contact.routes.js`), which is spoofable. `app.js` doesn't set `trust proxy`. The operations controller passes no client info to the operations (`fn(body, caller)`). |
| Audit | `admin.service.js writeAuditLog` is private (not exported). It writes to the `audit_logs` table and never throws; admins read it in `listAuditLogs`. |
| DB expressions | `data/expressions.js` supports `SET`/`REMOVE`, `if_not_exists`, `=`, `<>`, `IN`, `attribute_(not_)exists` and `AND`. There is no `OR`, no parentheses and no `list_append`. `<>` is true on a missing attribute. `sameValue` is a deep, type-strict equality, so `classes = :prev` works on lists. |
| Same class name, two teachers | Already shared today: a student in "10A" sees every teacher's published "10A" assignments, and each of those teachers sees the student on their roster. The 2026-11-16 security review closed teacher self-signup because of exactly this. |

---

## 1. Design

### 1.1 Where codes live: a new `classes` table (recommended over fields on assignments)

| Option | For | Against |
|---|---|---|
| Fields on assignment items | No DDL | One code per class would be duplicated on N assignments, and regenerating means updating all N without a transaction. Joining needs a scan of assignments by code, and draft-only classes are awkward. **Rejected.** |
| `settings` table with `class:<name>` and `code:<CODE>` keys | No DDL | Two non-atomic items, mixed into the admin's platform settings. Rejected. |
| **New table `classes`, keyed by `class_name`, index on `join_code`** | Exactly one row (and code) per class by construction. Regenerating is a single conditional update, so it is atomic. The table can later become a class registry (owner, school). | One SQL file plus a table spec in each driver. |

- **Postgres** (`backend/sql/008_class_codes.sql`): `gradeant.classes (class_name text primary key, item jsonb not null, join_code text generated always as (item->>'join_code') stored)` plus `create unique index classes_join_code_idx on gradeant.classes (join_code)`. The unique index enforces code uniqueness on Supabase.
- **DynamoDB** (dev emulator, and the reference for an all-AWS table): `GradeAnt_Classes`, HASH `class_name`, GSI `join_code-index`.
- **Item:** `{class_name, join_code, code_created_at, code_created_by, code_rotations}`.

### 1.2 Code format and generation
- **Alphabet:** `23456789ABCDEFGHJKMNPQRSTVWXYZ`, 30 characters. It leaves out 0/O, 1/I/L and U.
- **Length:** 8, giving 30^8 ≈ 6.6·10^11 (about 39 bits). Characters are drawn with `crypto.randomInt`, so there is no modulo bias. Codes are stored without separators and shown as `ABCD-EFGH`.
- **Entry normalization:** uppercase, then strip spaces and `-`. After that the code must match `^[alphabet]{8}$`; otherwise the answer is "That doesn't look like a class code" (400). Malformed input does not count against the rate limit.
- **Uniqueness:**
  - Before writing, query `join_code-index` for the new code and retry up to 3 times on a hit.
  - On Postgres, a `23505` unique violation is treated as a collision and retried. Group 2 checks that the driver surfaces `err.code`.
  - On DynamoDB, the GSI can't enforce uniqueness. If a lookup ever returns 2 rows, the join is refused and the event is logged at error level. The odds are about N/6.6·10^11 per code.
- **Lookup on join:** query `join_code-index`, then `get({class_name})`, which is strongly consistent, and check that `item.join_code === code`. A code that was just regenerated away therefore stops working at once, even while the DynamoDB GSI is still catching up.
- **Brute force:** with 1,000 live codes, one guess succeeds with probability about 1.5·10^-9. The rate limits in §1.5 make guessing pointless.

### 1.3 Who sees or regenerates a code, and two teachers with one `class_name`
- **Teacher:** only for a `class_name` that appears on at least one of `myAssignments(caller)` (any status). Any other name gets the same 403 as a missing class ("You don't teach that class"), so the reply doesn't reveal whether the class exists.
- **Admin:** every class (`scanAssignments`).
- **Created lazily:** the first `listClassCodes` that covers a class creates its row with `put` + `ConditionExpression: attribute_not_exists(class_name)`. If another request wins the race, the row is re-read and the winner's code is used. This covers existing and migrated assignments with **no backfill**.
- **Two teachers, same `class_name` (decided: one shared code).** Visibility is already keyed only by `class_name` (§0), so a separate code per teacher would only look like isolation: a student who joined "10A" through teacher A would still see teacher B's "10A" work.
  - Both teachers see the same code, and either can regenerate it. Regenerating rotates it for both.
  - The panel shows a "Shared with another teacher" pill when another `teacher_id` has assignments with this `class_name` (one assignments scan, fine at MVP scale). Teachers then know that a rotation affects a colleague, and that students see both teachers' work.
  - This is safe only while teachers are invite-only (admin-vetted). Real per-teacher classes would need class ids or namespacing (O3).

### 1.4 Operations (all under `/workflow`)

| Operation | Roles | Feature | Behaviour |
|---|---|---|---|
| `listClassCodes` | teacher, admin | classCodes | `{classes: [{class_name, code, assignments, students, shared, code_created_at}]}`. Creates missing rows lazily. `students` = `enrolledStudents` count (one `usersById` scan). |
| `regenerateClassCode` | teacher, admin | classCodes | `{class_name}` → ownership check → read the row → `SET join_code=:new, code_created_at, code_created_by, code_rotations` with `ConditionExpression: join_code = :old`. A failed condition → 409 "The code just changed. Reload to see it." Students who already joined **stay** in the class. |
| `joinClass` | student | classCodes | `{code}` → normalize → rate limit → lookup (§1.2) → add the class to the caller's `classes` (below) → `{class_name, already_member, assignments: <count newly visible>}`. A wrong code → 404 "That code didn't match a class. Check it with your teacher." |
| `listMyClasses` | student | classCodes | `{classes: caller.user.classes ?? []}`. It's a new op, not a new field on `listStudentAssignments`, so that op's shape (compared with the original Lambdas by parity tests) is unchanged. |

- **Adding the class to the student:** there's no `list_append`, so this is read-modify-write on `Users` (keyed by email).
  - `SET classes = :next, updated_at = :t`.
  - The condition is `classes = :prev`, or `attribute_not_exists(classes)` when the attribute is absent.
  - A failed condition re-reads the user and retries once, then answers 409.
  - Existing classes are never touched. A student can be in at most 30 classes (400 beyond that).
  - If either driver rejects list equality in a condition, Group 2's driver tests will catch it. The fallback is a `classes_version` counter.
- **Feature checks:** `lib/permissions.js` gets `requireFeature(name, message)`, which throws `HttpError(403, 'Class codes are turned off on this server.')`. It runs as the first line of each of the four operations, after the controller's `requirePermission`.

### 1.5 Rate limiting and logging
- **Shared limiter:** extract `contact.service.js rateLimit` into `src/lib/rateLimit.js` as `createLimiter({windowMs, max, message})` with `hit(key)` and `check(key)`. Contact keeps its exact behaviour (5 per 10 min). The limiter is in memory per instance; Render runs one instance, and a restart resets it, which is acceptable for the MVP.
- **Join limits, failures only:**
  - **Per user:** 8 failed codes per 15 min, keyed by `user_id`, which can't be spoofed.
  - **Per IP:** 30 per 15 min.
  - A blocked caller gets 429 "Too many tries. Wait 15 minutes and check the code with your teacher." A successful join doesn't count.
- **Client IP:** move `x-forwarded-for` parsing into `src/lib/clientIp.js`, used by both `contact.routes.js` and `operations.controller.js`. The controller adds `caller.client`. The IP limit is secondary because the leftmost XFF entry can be forged (O7).
- **Audit:** export `writeAuditLog` from a new `src/repositories/audit.js`; `admin.service.js` imports it from there. Entries are written for:
  - `Joined class via code` (actor = student id, target = class_name)
  - `Created class code` and `Regenerated class code` (actor = teacher or admin id, target = class_name)
  - Codes are never written to the audit log or to console logs.
- **Console logs:** failed joins go out as structured `console.warn` lines (`user_id`, client, failure count), not audit rows, so guessing can't flood the audit table. A 429 is logged at warn level too.

### 1.6 Config switches (`features`, per deployment target)
```yaml
deployments:
  aws:
    providers: {...}
    features: { invites: true,  classCodes: false }
  hybrid:
    providers: {...}
    features: { invites: false, classCodes: true }
```
- **Defaults:** a missing `features` key means `{invites: true, classCodes: false}`, which is today's behaviour.
- **Validation:** unknown keys and non-boolean values stop startup, in both Node and Python. Every target is checked, as with `providers`.
- **Which target applies:** features come from the **selected `deployment:` target in every mode**, unlike providers, which are used only in production. That way `npm run dev`, `vite --mode test` and production agree, and the web and API always see the same switches.
- **Startup warning:** if `classCodes` is false, `invites` is false and `roles.student.signup` includes `self`, warn: "self-signed-up students have no way into a class".
- **What `features.invites` covers (O1, recommended):** the admin **student** invite path only.
  - `inviteUsers` refuses an invitee whose role is `student` (403 "Student invites are turned off. Students join with a class code.").
  - `getInviteDetails` and `completeFirstLogin` refuse student invites with the same message. Teacher and admin invites keep working, because they are the **only** way to create those accounts.
  - Pending invite rows are kept, and they work again when the switch is turned back on (subject to their TTL).
- **Web:** `vite.config.ts` adds `features` to `__APP_CONFIG__`, `app-config.d.ts` adds the type, and `config.ts` exports `FEATURES`. Features are not secrets, so the browser may see them (the `app.yaml` header comment is updated to say so).

### 1.7 Existing students, leaving a class, and the Python twin
- **Invited and backfilled students:** `classes` is only ever appended to, never rewritten. `visibleAssignments`, `enrolledStudents` and announcements are unchanged. Entering the code of a class they're already in returns `already_member: true`. Nothing is migrated.
- **Leaving a class:** not in the MVP. "Leave" with a confirm is cheap on the API side, but the student and teacher UI for membership is the real cost. Until then, an admin removes a wrong join with a one-line Supabase SQL in the runbook (Group 5).
- **Python twin (recommended): refuse, don't implement.** The aws target ships `classCodes: false`, and the Python API is only the all-AWS twin. Python still needs:
  - **(a)** `SUPPORTED` entries for the four ops. Without them, the shared `app.yaml` permissions fail Python validation with "unknown operation".
  - **(b)** validation of `features`.
  - **(c)** router stubs that refuse the four ops with the same 403 message as Node.
  - **(d)** the student-invite check in `functions/admin.py` behind `features.invites`, so the switch means the same thing on both stacks.
- **Node on Lambda (aws target):** it would need a real `GradeAnt_Classes` table before `classCodes` is turned on there. That stays documented in `dev/schema.js` and isn't needed now.

---

## 2. Group 1: config switches and op registration (no feature code yet)  *(check-in after)*
1. **`config/app.yaml`:**
   - add `features` under `deployments.aws` and `deployments.hybrid` (§1.6), with a comment block explaining them
   - add permissions `listClassCodes`, `regenerateClassCode: [teacher, admin]`, `joinClass` and `listMyClasses: [student]`
   - update the header note on what is compiled into the bundle

   *Why:* one switch per target; the operations stay governed by permissions.
2. **`backend/src/config/appConfig.js`:**
   - `FEATURES = { invites: true, classCodes: false }` (the defaults), and `readTarget` validates `features`
   - return `deployment.features` and the §1.6 warning
   - add the four ops to `SUPPORTED.workflow` (teacher ones in the TEACHERS list, `joinClass` and `listMyClasses: [S]`)
3. **`backend/src/config/index.js`:** expose `app.features`.
4. **`backend/src/lib/permissions.js`:** `isEnabled(name)` and `requireFeature(name, message)`.
5. **`backend/src/services/admin.service.js`:** apply the invites switch to student invites in `inviteUsers`, `getInviteDetails` and `completeFirstLogin` (O1).
6. **Python `gradeant_common/config.py`:**
   - the same `FEATURES`, validation in `_validate_deployments`, and a `features()` accessor
   - add the four ops to `SUPPORTED`

   **`functions/admin.py`:** the student-invite check.
7. **Web:**
   - `web/vite.config.ts`: `features` from `doc.deployments[doc.deployment]` in every mode, falling back to the defaults
   - `web/src/app-config.d.ts`, and `web/src/config.ts` `export const FEATURES`
   - `AdminUsers.tsx`: with `!FEATURES.invites`, the role select in step 2 drops `student` and the Class column is hidden. The copy says "Students join with a class code from their teacher."
8. **Tests:**
   - `backend/test/appConfig.test.js`:
     - the shipped file is valid
     - a missing `features` key → defaults
     - a non-boolean or unknown feature → a startup error
     - features follow `deployment:` in development and test modes
     - the warning case
   - `backend/test/security.test.js`, toggling `config.app.features.invites` as it already toggles roles:
     - a student invite is refused when off; a teacher invite still works
     - `completeFirstLogin` on a pending student invite is refused when off and works when on
   - Python `tests/test_config_providers.py`:
     - feature validation
     - **pin the feature names and defaults against `appConfig.js`**, like the PROVIDERS pin
   - Python `tests/test_security_fixes.py`: the student-invite refusal
   - Run `npm test` and `npm run test:pg`, then pytest on both venvs (`%TEMP%\g310`, `%TEMP%\g313`), then `npm run build` in `web`.

## 3. Group 2: storage (SQL, table specs, repositories)  *(check-in after)*
1. **New `backend/sql/008_class_codes.sql`:** the table, the generated `join_code` column and the unique index (§1.1). It is safe to re-run (`if not exists`) and runs on PGlite too.
2. **New `backend/sql/009_class_codes_access.sql`** (Supabase only):
   - `alter table gradeant.classes enable row level security`
   - `revoke all on gradeant.classes from public, anon, authenticated`
   - no grant to `service_role` (the Lambdas never read it)

   Add the file to `SUPABASE_ONLY_FILES` in `src/data/postgres.js`. *Why:* the RLS loop in 003 ran only once and doesn't cover new tables.
3. **Table specs:**
   - `src/data/tables.js`: `classes: { pg: 'classes', keys: ['class_name'], indexes: () => ({ 'join_code-index': 'join_code' }) }`
   - `src/config/index.js`: `tables.classes = str('CLASSES_TABLE', 'GradeAnt_Classes')`
   - `src/dev/schema.js`: the table with `gsi('join_code-index', 'join_code')`
4. **New `src/repositories/classes.repository.js`:**
   - `getClass(name)`
   - `classByCode(code)`: index query, then get, then compare
   - `createClassCode(item)`: conditional put
   - `rotateClassCode(name, old, next, by)`: conditional update

   **`users.repository.js`:** `setStudentClasses(email, prev, next, at)` with the §1.4 condition. **New `src/repositories/audit.js`:** `writeAuditLog`, moved out of `admin.service.js`.
5. **Tests** (both drivers via `npm test` and `npm run test:pg`):
   - new `backend/test/classCodesData.test.js`:
     - create is conditional (a second create fails with ConditionalCheckFailed)
     - lookup by code finds the row
     - rotate with a stale `old` fails
     - a rotated-away code is no longer found
     - `setStudentClasses` with a stale `prev` fails, for both an absent attribute and an existing list
   - PGlite only: a duplicate `join_code` raises `23505` (checks the error surfaces with `.code`)
   - `dataDrivers.test.js` / `hybridDrivers.test.js`: the new table appears in each driver's table list

## 4. Group 3: API operations, rate limiter, Python refusal  *(check-in after)*
1. **New `src/services/workflow/classCodes.js`:**
   - `ALPHABET`, `newCode()`, `normalizeCode()`, `formatCode()`
   - `ensureClassCode(name, caller)`
   - the four operations (§1.4), each starting with `requireRole` and `requireFeature('classCodes', …)`
   - the ownership check through `myAssignments(caller)`
   - `shared` computed from one `scanAssignments()`

   Register them in `services/workflow/index.js`.
2. **New `src/lib/rateLimit.js`** (refactored from contact) and **`src/lib/clientIp.js`.** `contact.service.js` and `contact.routes.js` switch to them with the same limits and messages, and `operations.controller.js` adds `caller.client`.
3. **Python `functions/workflow.py`:** the router maps the four ops to a stub that raises the same 403 message (§1.7). No other Python behaviour changes.
4. **Tests:**
   - new `backend/test/classCodes.test.js` (real app, both drivers):
     - a teacher lists codes → a code is created lazily, the format is right, and a second call returns the same code
     - another teacher's class → 403; an admin sees all classes
     - regenerate → the old code returns 404 and the new one works; a stale regenerate → 409
     - two teachers with the same `class_name` → the same code, with `shared: true`
     - a student joins with a lowercase code containing spaces and a hyphen → `classes` gains the class, `listStudentAssignments` shows the class's published work, and the student appears in the teacher's `listStudents` and `listSubmissions`
     - joining again → `already_member`; the 30-class cap
     - an invited student (seeded `classes`) joins a second class → both classes kept
     - malformed input → 400 with no limiter hit; 8 wrong codes → 429 on the 9th, while a different user is unaffected
     - `features.classCodes = false` → all four ops return 403 with the message
     - a teacher calling `joinClass` / a student calling `listClassCodes` → 403 (permissions)
     - an audit row is written for join and regenerate, and contains no code
   - `backend/test/unit.test.js`:
     - `normalizeCode` and `newCode`: alphabet only, length 8; a distribution smoke test over 10k codes with no excluded characters
     - `rateLimit` window behaviour
     - the existing contact tests still pass
   - Python `tests/test_workflow.py`: the four ops refuse with 403 and the message
   - Parity: **do not** extend `scripts/parity.mjs`. It also runs against the original Lambdas, which don't have these ops, so each side has its own tests, as SOLUTION_PARSE did.

## 5. Group 4: web UI  *(check-in after)*
1. **`web/src/lib/workflow.ts`:** `listClassCodes`, `regenerateClassCode`, `joinClass` and `listMyClasses`, plus a `ClassCode` type. Writes clear the workflow cache, as they already do.
2. **New `web/src/components/ClassCodesPanel.tsx`** (teachers):
   - one row per class: name, code as `ABCD-EFGH` in a monospace pill, a **Copy** button (`navigator.clipboard`, toast "Copied"), the counts of students and assignments, and the "Shared with another teacher" pill
   - **New code** asks for confirmation first: "The old code stops working at once. Students who already joined stay in the class."
   - the whole panel renders nothing when `!FEATURES.classCodes`
3. **Teacher placement:**
   - `AssignmentList.tsx`: a "Class codes" panel under the header, collapsed when there are more than 3 classes
   - `Students.tsx`: the same panel above the roster; the empty-state text becomes "Share your class code so students can join."
   - `CreateAssignment.tsx`:
     - step 1's class input gets a `<datalist>` of the teacher's existing classes, so a typo like "10a" vs "10A" doesn't quietly create a second class
     - after the assignment is created, a Notice: "Students in **10A** join with code **ABCD-EFGH**" with Copy
     - both only when the feature is on
4. **Student placement:**
   - **New `web/src/components/JoinClassCard.tsx`:** a code input (auto-uppercase, accepts a hyphen, `maxLength` 9) and a **Join** button. Each reply has its own message:
     - 404 → "That code didn't match a class"
     - 429 → "Too many tries"
     - 403 → the card hides itself
     - success → "You joined 10A · 3 assignments", then the dashboard data reloads
   - `StudentDashboard.tsx`:
     - **no classes:** the card is the main content, with "Ask your teacher for your class code".
     - **otherwise:** a compact "Join another class" card, plus "Your classes" chips from `listMyClasses`
   - `AssignmentInbox.tsx`: its empty state links to the dashboard card.
5. **`Signup.tsx`** (student, feature on): one hint line, "Got a class code? You'll enter it on your dashboard." (O5)
6. **QA:**
   - **Build:** `npm run build` in `web` (tsc + vite).
   - **Safe local setup:**
     - backend: `cd backend && npm run dev` (memory DB, seeded users)
     - web: **`npx vite --mode test`**, so `.env.development.local` (which points at real AWS) is **not** loaded, and the API is `urls.test.api` = `http://localhost:8787`
   - **Playwright, as written:**
     1. sign up a new student → the empty dashboard shows the Join card
     2. log in as the seeded teacher → Assignments shows the class codes; copy one
     3. as the student, enter the code in lowercase with spaces → assignments appear, and the class chip shows
     4. as the teacher, the student appears on the Students page
     5. regenerate → the old code fails for a second student
     6. 9 wrong codes → the "Too many tries" message
     7. create an assignment → the datalist and the code Notice appear
   - **Flipped switches:** run both servers with `APP_CONFIG_FILE` pointing at a copy of `app.yaml` in the scratchpad, with hybrid `invites: true, classCodes: false`. Then:
     - no class-code UI anywhere
     - the four ops return 403 (checked in devtools)
     - the admin invite wizard offers students again
   - Take screenshots of each state.

## 6. Group 5: docs, deploy and rollback  *(check-in after)*
1. **Docs:**
   - `backend/FREE_TIER_HYBRID_PLAN.md`: a short "Class codes" section covering the switches, SQL 008/009, the support runbook below, and the rollback
   - `config/app.yaml` comments (done in Group 1)
   - `python-backend/WHAT_CHANGED.md`: Python refuses the ops and honours `features.invites` for students
   - `web/WIREFRAMES.md` "Workflow API": the four ops
2. **Support runbook** (Supabase SQL editor), to remove a student from a class:
   ```sql
   update gradeant.users
   set item = jsonb_set(item, '{classes}', (item->'classes') - '10A')
   where email = '<email>';
   ```
   To list a class's members: `select email from gradeant.users where item->'classes' ? '10A';`.
3. **Deploy order:**
   1. `cd backend && SUPABASE_DB_URL=… npm run sql:apply -- --dry-run` should list only `008_class_codes.sql` and `009_class_codes_access.sql`.
   2. Run `npm run sql:apply`.
   3. Check:
      - `select count(*) from gradeant.classes;` returns 0
      - `select relrowsecurity from pg_class where relname='classes';` returns true

      The SQL is additive, so the running (old) Render code is unaffected.
   4. Push or merge to the branch that Render and Netlify deploy (auto-deploy on push). Both build from the same commit, so the web and the API get the same `app.yaml` switches. No new Render env vars are needed (`CLASSES_TABLE` defaults to the right name, and Postgres uses the table name from `tables.js`). Nothing changes on AWS: no Lambda, layer or IAM changes.
4. **Smoke test on the live site:**
   - a teacher sees codes on Assignments
   - a fresh student account joins and sees that class's assignments
   - a wrong code gives 404
   - Admin → Audit logs shows "Joined class via code"
5. **Rollback:**
   - **Fast:** flip the switches in `config/app.yaml` (hybrid `classCodes: false`, and `invites: true` if wanted). It is a one-line commit with no code change, and Render and Netlify redeploy on push. Joined students keep their classes, and the `classes` rows stay.
   - **Full:** redeploy the previous Render and Netlify deploys (one click each). Old code ignores `gradeant.classes`, and `classes` entries on users are the same data an invite writes. Dropping the table is optional and not recommended.
6. **Later flip (invites ON, class codes OFF):**
   - set hybrid `features: {invites: true, classCodes: false}`
   - also set `roles.student.signup: [invite]` if self-signup should close (otherwise the §1.6 warning fires)
   - make sure invite links can actually be delivered (SES working, or O6)

---

## 7. Test matrix

| Layer | Command | New / changed |
|---|---|---|
| Node, emulator driver | `cd backend && npm test` | appConfig, security (invites), classCodesData, classCodes, unit (codes, limiter), contact (unchanged behaviour) |
| Node, Postgres driver | `cd backend && npm run test:pg` | the same suites on PGlite, plus the 23505 uniqueness case |
| Python | `%TEMP%\g310\Scripts\python -m pytest python-backend/tests`, and the same with `g313` | test_config_providers (features + pin), test_security_fixes (student invites), test_workflow (refusals) |
| Web | `cd web && npm run build`; Playwright against `npx vite --mode test` + local Node | dashboard join card, teacher panels, create-flow notice, switches flipped |
| Parity | unchanged (`scripts/parity.mjs` not extended) | none |

## 8. Open decisions (recommended option first)
- **O1 What `features.invites` covers.** Recommended: only the **student** invite path, as in §1.6. Teacher and admin invites stay available because they are the only way to create those accounts. The alternative is turning off all invites, which leaves no way to add a teacher while the switch is off.
- **O2 Code length and alphabet.** Recommended: 8 characters from the 30-character alphabet, shown as `XXXX-XXXX`. The alternative is 6 characters (about 29 bits), which is easier to read aloud but leaves less margin against guessing.
- **O3 Two teachers using the same `class_name`.** Recommended: one shared code, with the "shared" pill (§1.3), since it matches today's visibility rules. The alternative is to scope classes per teacher (or per school) with class ids, which changes `visibleAssignments`, `enrolledStudents`, announcements and the Python twin; a later project.
- **O4 Leaving or removing.** Recommended: neither in the MVP; the admin uses the SQL runbook. The alternative is to add a teacher "Remove from class" op now (about half a day, since `setStudentClasses` already exists).
- **O5 Joining from a link or at signup.** Recommended: code entry on the dashboard only, plus the signup hint. The alternative is a `/join?code=` link and an optional code field on Signup. The login flow doesn't keep a return URL today, so a link needs a stored pending code; defer it.
- **O6 Teacher onboarding while SES is down.** Recommended: a separate small task, outside this plan. `inviteUsers` would return the setup link to the admin when the email fails, so an admin can copy it to a new teacher. The alternative is to leave it as is (teacher invites are undeliverable on hybrid today).
- **O7 Rate-limit keying.** Recommended: per user first, plus the per-IP limit from the leftmost `X-Forwarded-For` (spoofable, so secondary), kept in memory. The alternative is to set `app.set('trust proxy', 1)` and use `req.ip` everywhere, contact included. That is more correct on Render but changes contact's keying, so verify Render's proxy hop count first.
- **O8 Python twin.** Recommended: refuse the four ops and honour `features.invites`, as in §1.7. The alternative is a full Python implementation, needed only if the all-AWS target ever turns class codes on.
- **O9 Emergency kill switch without a commit.** Recommended: none, because a one-line `app.yaml` commit redeploys both sides consistently. The alternative is a Render env override (`FEATURE_CLASS_CODES=false`), which makes the API refuse while the web still shows the UI.

### Critical files for implementation
- `config/app.yaml` (with `backend/src/config/appConfig.js` and `python-backend/gradeant_common/config.py`)
- `backend/src/services/workflow/classCodes.js` (new; with `context.js` `visibleAssignments` / `myAssignments` and `services/workflow/index.js`)
- `backend/sql/008_class_codes.sql` (new; with `009_class_codes_access.sql`, `src/data/tables.js`, `src/data/postgres.js` `SUPABASE_ONLY_FILES`, `src/dev/schema.js`)
- `backend/src/services/admin.service.js` (invites switch; `writeAuditLog` moves to `src/repositories/audit.js`) and `src/services/contact.service.js` (limiter extracted to `src/lib/rateLimit.js`)
- `web/src/pages/student/StudentDashboard.tsx` (with the new `JoinClassCard.tsx` / `ClassCodesPanel.tsx`, `pages/teacher/AssignmentList.tsx`, `Students.tsx`, `CreateAssignment.tsx`, `pages/admin/AdminUsers.tsx`, `web/vite.config.ts`, `web/src/config.ts`)

Also touched: `backend/src/repositories/users.repository.js`, `backend/src/controllers/operations.controller.js`, `backend/src/lib/permissions.js`, `python-backend/functions/workflow.py`, `python-backend/functions/admin.py`, `backend/FREE_TIER_HYBRID_PLAN.md`.
