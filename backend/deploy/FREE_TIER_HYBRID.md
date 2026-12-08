# Free-tier hybrid: setup runbook

**Web** on Netlify Free · **Node API** on Render Free · **Database** on Supabase Free · **Grading pipeline** on AWS (S3 + SQS + 2 Lambdas, Gemini Flash).
Design and decisions: `backend/FREE_TIER_HYBRID_PLAN.md`. Do the steps in order. Nothing changes for users until step 9.

> **Before any real student paper:**
> - **Gemini terms:** paid tier only for student data, and EEA/UK/CH users must be on the paid tier. Google's terms also bar apps used by under-18s on every tier. This is a legal question for you (plan R1).
> - **Data residency:** confirm with the school that personal data may be stored in Frankfurt (Supabase, Render) and Stockholm (AWS) (plan O9).

## 1. Supabase (database)
1. Create a project on supabase.com: Free plan, region **Frankfurt (eu-central-1)**. Keep the database password safe.
2. Click **Connect** and copy the **Session pooler** URI (IPv4, port 5432). This is `SUPABASE_DB_URL`.
3. Create the tables from your PC:
   ```bash
   cd backend
   SUPABASE_DB_URL='postgresql://…' npm run sql:apply -- --dry-run   # lists 001, 002, 003
   SUPABASE_DB_URL='postgresql://…' npm run sql:apply
   ```
   Type the URI into your own terminal, never into a shared chat. On Windows PowerShell use `$env:SUPABASE_DB_URL='…'; npm run sql:apply`.
4. Go to **Project Settings → API → Exposed schemas** and add `gradeant`. The grader Lambda needs this.
5. Copy the **Project URL** (`SupabaseUrl`) and the **service_role** key (`SupabaseServiceRoleKey`). The service_role key is a secret; it goes only into the Lambda parameters (step 4).

## 2. Data: a fresh start
There is **no data migration** (decided 2026-11-18): the hybrid starts with an empty Supabase database. Teachers, students and admins are created again, through sign-up or admin invites, and assignments start fresh. The DynamoDB data stays where it is, untouched, for as long as you keep the AWS tables.

## 3. AWS: user for Render, bucket CORS
1. **IAM → Users → Create user** `gradeant-render`, with no console access. Attach an inline policy made from `backend/deploy/render-iam-policy.json` after replacing `PIPELINE_BUCKET`, `PROFILE_PHOTO_BUCKET`, `ACCOUNT_ID` and `GRADER_QUEUE_NAME`. It can only:
   - presign uploads into the three pipeline folders;
   - read, write and delete profile photos;
   - send to the grader queue.
2. **Create an access key** for it (type "Application running outside AWS"). It goes into Render (step 5), nowhere else. Rotate it if it ever leaks.
3. **Pipeline bucket → Permissions → CORS:** paste `backend/deploy/pipeline-bucket-cors.json` with your Netlify address. Do the same on the profile-photo bucket, allowing `PUT` and `GET`. Keep **Block all public access** on both buckets; photos are only reachable through presigned URLs.

## 3b. AWS: email for the website forms (SES)
The contact and request-a-pilot forms email `CONTACT_INBOX` through the SES **API over HTTPS**
(Render Free blocks only SMTP). Until this is done the forms tell the visitor
"We couldn't send your message. Please email us at …"; they never claim a message was sent.

1. **SES (region eu-north-1) → Identities → Create identity → Domain** for the domain of the sender
   address (e.g. `grade-ant.com`). Add the DKIM CNAME records it shows at your DNS host and wait for
   *Verified*. Choose the sender address on it, e.g. `website@grade-ant.com`; nobody needs to read that mailbox.
2. **Sandbox:** a new SES account is in the sandbox, where every recipient must be verified too. The
   forms only ever mail `CONTACT_INBOX`, so either verify that address (Identities → Email address →
   click the link it receives) or have it on the domain from step 1. Production access is only needed
   later, for invite emails to arbitrary addresses.
3. **IAM → `gradeant-render` → its policy:** add the `WebsiteFormsEmail` statement from
   `backend/deploy/render-iam-policy.json`, replacing `ACCOUNT_ID` and `CONTACT_SENDER_EMAIL`
   (`ses:SendEmail`, only from that one From address).
4. **Render → `gradeant-api` → Environment:** `CONTACT_SENDER_EMAIL` = the sender from step 1, and
   check `CONTACT_INBOX` (default `contact@grade-ant.com`). Do **not** set `SES_SENDER_EMAIL` yet: it
   turns on student reminder emails, which need SES production access.
5. **Test** (after the deploy): send one message on `/contact` and one on `/request-a-pilot`. Both arrive
   in `CONTACT_INBOX` within a minute, and **Reply** goes to the visitor's address. If the page says
   "couldn't send", Render's log has `contact form email failed` with the SES error (usually an
   unverified identity or a missing IAM statement).

## 4. AWS: the grading pipeline (Lambdas)
Follow `python-backend/DEPLOYMENT.md` **B15** and **B16** with `deploy/pipeline-template.yaml`:
- **Parameters:** `DatabaseProvider=supabase`, `SupabaseUrl`, `SupabaseServiceRoleKey`, `GeminiApiKey` (all NoEcho, so no Secrets Manager cost), the bucket, and the two queue ARNs.
- **Order:** deploy with `PipelineQueuesEnabled=false` first, then switch the queues over as B15 says.
- **Grader queue settings:** visibility timeout ≥ 5400 s, and a dead-letter queue (maxReceiveCount 3). "Start grading" jobs use this same queue.

## 5. Render (Node API)
1. Commit `render.yaml`, then go to **Render → New → Blueprint** and pick this repository. It creates `gradeant-api` (Free, Frankfurt).
2. Fill in the values marked `sync: false`:
   - `SUPABASE_DB_URL`
   - `JWT_SECRET`: a **new** random value of 32+ characters. The old one is in git history, so everyone signs in again once.
   - `SESSION_TOKEN_SECRET`
   - `GEMINI_API_KEY`
   - the `gradeant-render` access key pair
   - `UPLOAD_BUCKET` = `PIPELINE_BUCKET`
   - `PROFILE_PHOTO_BUCKET`
   - `GRADING_QUEUE_URL`
3. Check the first deploy's log for a config error. The server names every missing setting, for example `GEMINI_API_KEY is required…`.
   - **First-deploy check:** confirm the log does **not** say `config/app.yaml not found`. If it does, Render didn't keep the repository's `config/` folder, so set `APP_CONFIG_FILE=../config/app.yaml`.
4. Open `https://<service>.onrender.com/health/ready`. You should see `"checks": {"database": {"ok": true}, "jwtSecret": {"ok": true}}`.

## 6. Netlify (web)
1. **Add new site → Import from Git**. Base directory `web` (also set in `web/netlify.toml`).
2. Note the site address (`https://<name>.netlify.app`) and put it in `config/app.yaml` (step 7) and in the bucket CORS (step 3.3).

## 7. The switch: `config/app.yaml`
```yaml
deployment: hybrid
deployments:
  hybrid:
    urls:
      web: https://<name>.netlify.app
      api: https://<service>.onrender.com
      corsOrigins: [https://<name>.netlify.app]
```
Commit it. Render redeploys the API with Supabase, Gemini, SQS grading and log-only email, and Netlify rebuilds the web app pointing at Render.

## 7b. Feature switches: class codes on, student invites off (MVP)

`config/app.yaml` → `deployments.hybrid.features` (backend/CLASS_CODE_PLAN.md):

```yaml
    features:
      invites: false     # admins can't invite STUDENTS (teacher/admin invites still work)
      classCodes: true   # teachers share a per-class code; students enter it on their dashboard
```

Both the API and the web read the same switches, in every mode. Flipping one is a one-line commit:
Render and Netlify redeploy from it, no code change. A switch that is off hides its screens and its
API operations answer 403; nothing is deleted.

**First deploy of class codes (order matters):**
1. Supabase first. In `backend/` with `SUPABASE_DB_URL` = Supabase → Connect → Session pooler URI:
   `npm run sql:apply -- --dry-run` must list only `008_class_codes.sql` and `009_class_codes_access.sql`,
   then `npm run sql:apply`. Without the CLI: SQL Editor → paste `008`, Run, then `009`, Run.
   Check: `select count(*) from gradeant.classes;` → 0, and
   `select relrowsecurity from pg_class where relname = 'classes';` → true.
   The SQL is additive: the running API is unaffected.
2. Then push / merge. Render (API) and Netlify (web) redeploy from the same commit. No new Render
   environment variables, nothing on AWS.
3. Smoke test: a teacher sees "Class codes" on Assignments; a new student account enters the code on
   its dashboard and sees the class's published assignments; a wrong code says "didn't match";
   Admin → Audit logs shows "Joined class via code".

**Support (Supabase SQL Editor):**
```sql
-- who is in a class
select email, item->>'name' as name from gradeant.users where item->'classes' ? 'PHY-204';
-- take a student out of a class (they joined the wrong one)
update gradeant.users set item = jsonb_set(item, '{classes}', (item->'classes') - 'PHY-204')
where email = '<student email>';
-- a class's current code (teachers also see it in the app)
select class_name, join_code from gradeant.classes where class_name = 'PHY-204';
```
A teacher's **New code** button is the way to stop an old code that was shared too widely.
Students who already joined stay in the class.

**Undo:** set `classCodes: false` (and `invites: true` if wanted) and push. Students keep the classes
they joined (the same data an invite writes); the codes stay in `gradeant.classes` for later.

**Later, back to invites:** set `invites: true, classCodes: false`; also set
`roles.student.signup: [invite]` if students should no longer sign themselves up (otherwise the API
warns at startup that self-signed-up students have no way into a class). Invite emails need SES
working (§3b).

## 7c. Invite links instead of invite emails (MVP), and the first admin

**Now (hybrid):** `features.inviteLinks: true`. Email isn't set up, so an invite sends **no email**:
1. An admin opens **Admin → Users → + Add User**, adds the person's email and name, picks the role
   (Teacher or Admin) and clicks **Create invite links**.
2. The wizard shows each person's setup link with **Copy link**. Send it yourself (chat, WhatsApp, …).
   A link works **once** and expires after **7 days**.
3. The person opens it, chooses a password, and lands on their dashboard. From then on they log in at
   `/login` with their role selected.
4. **Pending invites** (top of Admin → Users) lists invites not used yet: **Copy link** again, or
   **Cancel** (the link stops working; a never-activated person is removed from the list). Every
   invite and cancel is in the Audit log.

Only admins can create, see or cancel invites; the link is the only secret, so send it only to that person.
Teacher accounts stay invite-only (no self sign-up), and students still join with class codes (§7b).

**Later (email works):** set `features.inviteLinks: false` under `deployments.hybrid` in
`config/app.yaml` and push. Invites are emailed again and links are no longer shown; pending invites
keep working either way. (The `aws` target is already `false`.)

**The first admin / a forgotten password (no email needed):** run on your own machine, from `backend/`:

```bash
SUPABASE_DB_URL='postgresql://...' node scripts/create-account.mjs              # asks everything
SUPABASE_DB_URL='postgresql://...' node scripts/create-account.mjs --dry-run    # check, change nothing
```

`SUPABASE_DB_URL` is Supabase → Connect → **Session pooler** URI with the database password (the same
one `sql:apply` uses; keep it out of files and chats). The script asks for the email; a new email gets a
**teacher or admin** account (role and name asked), an existing teacher/admin gets a **new password**.
The password is typed hidden, twice, and only its hash is stored. It never changes a role, never
touches students or suspended accounts, and writes an Audit-log line. Logic and tests:
`scripts/lib/account.mjs`, `test/createAccount.test.js`.

## 7d. Sign-in sessions: idle sign-out, renewal while active (2026-12-08)

`config/app.yaml` `session:` (details in `backend/SESSION_PLAN.md`):
- **Idle sign-out:** no typing, clicking or scrolling for 30 min (students, admins) or 60 min (teachers)
  signs the user out of every tab. A warning with **Stay signed in** shows 60 seconds before. It applies
  with "Keep me signed in" too. Unsaved corrections are kept on that computer and offered back after
  signing in again ("We kept the corrections you hadn't saved yet").
- **Renewal:** while someone is active the site quietly swaps their token (`POST /auth/refresh`), so nobody
  is thrown out at the 24-hour mark mid-correction. One sign-in lasts at most **7 days** with "Keep me
  signed in", **12 hours** without; then the user signs in again (a notice warns 5 minutes before).
- **Deploy order:** push once; Render (API) and Netlify (web) both redeploy. No SQL is needed
  (`password_changed_at` lives in the users' `item` JSON). Sign-ins from before keep working.
- **Check:** sign in, open the browser's dev tools → Network: after a few minutes of activity a
  `POST /auth/refresh` answers 200. Leave a tab alone for 30 minutes: the warning, then "You were signed out".
- **Undo without a code change:** `refresh: false` and/or `idleMinutes: { student: 0, teacher: 0, admin: 0 }`
  in `config/app.yaml`, then push (the web reads these at build time).

## 7e. Pilot mode (MVP, 2026-12-08)

`features.pilot: true` under `deployments.hybrid` (details: `backend/PILOT_PLAN.md`). Teachers land on the Pilot
page and do the whole loop themselves: question paper → review → AI grading or standard solution → create →
upload each student's handwritten sheet → review the read answers → grade → results and manual corrections.
Pilot assignments are never shown to students and are never published.
- **Before going live (AWS console):** the grading Lambda `Grader_hybrid` must have `GRADE_ON_UPLOAD=false`.
  With it `true`, a sheet would be graded the moment it is read, before the review step. Real student papers
  need the same setting. Render must have `UPLOAD_LAYOUT=pipeline` (already the hybrid setting).
- **Deploy:** push once; no SQL needed (new fields live in the rows' `item` JSON).
- **Check:** log in as a teacher → Pilot → Start a pilot; upload a question paper; after the questions are read,
  choose a method, approve, Create; upload a sheet; when it shows "Read", review the answers; Grade.
- **Turn it off later, no code change:** `pilot: false`, push. The Pilot page and pilot actions go away, the normal
  teacher app comes back, pilot data stays (read-only drafts with a "Pilot" label).

## 8. Keep it awake, and keep an eye on it (plan O6)
- **Render Free** sleeps after 15 idle minutes and takes about a minute to wake. **Supabase Free** pauses after a week without activity.
- **Keep-alive:** a free external uptime monitor (for example UptimeRobot or cron-job.org) calling `GET /health/ready` every 14 minutes keeps both awake and records uptime. That's about 3,100 requests a month, the minimum that works.
  - A GitHub Actions cron is **not** recommended: on a private repository each run bills at least one minute, about 3,100 minutes a month, which is more than the 2,000 free.
- **Watch these:**
  - the monitor's uptime report;
  - Render → Metrics;
  - Supabase → Reports (database size, against the 500 MB limit);
  - the `gradeant-pipeline-errors` CloudWatch alarm;
  - the grader DLQ.

## 8b. Weekly backups with a restore test (plan O8)
Supabase Free keeps no backups, so `.github/workflows/supabase-backup.yml` runs every Monday (about 3 Actions minutes):
1. It dumps every `gradeant` table (`npm run backup -- backup --out …`).
2. It **restore-tests** the file: it loads it into a fresh Postgres built from `backend/sql`, and every table's row count and checksum must match.
3. It uploads the file to a private, encrypted S3 bucket.

A failed run emails you; it's also the first sign that Supabase was paused.

**Setup (once):**
1. **S3:** create a private bucket for backups, for example `gradeant-backups-<account>`, in eu-north-1, with **Block all public access** on and default encryption. Under **Management → Lifecycle rules**, add `backend/deploy/backup-lifecycle.json`: it keeps 8 weekly backups (56 days).
2. **IAM:** create a user `gradeant-backup` with only `backend/deploy/backup-iam-policy.json` (write new files under `backups/`; it can't read or delete). Create an access key for it.
3. **GitHub → Settings → Secrets and variables → Actions:**
   - secrets `SUPABASE_DB_URL`, `BACKUP_AWS_ACCESS_KEY_ID`, `BACKUP_AWS_SECRET_ACCESS_KEY`, and optionally `PG_SSL_CA`;
   - variables `BACKUP_BUCKET` and `BACKUP_REGION`.

   The job skips itself until `BACKUP_BUCKET` is set.
4. **Run it once by hand:** Actions → *Supabase backup* → **Run workflow**. The log should end with `restore test passed` and `stored s3://…`.

**Restoring after a disaster:**
1. Download the latest file from the bucket.
2. Test it locally: `npm run backup -- verify FILE`.
3. Create the tables on the new or emptied project: `npm run sql:apply`.
4. Load the rows: `SUPABASE_DB_URL=… npm run backup -- restore FILE --yes`.

The restore upserts every row; generated index columns are recomputed.

## 9. Smoke test (staging first)
1. A student uploads a PDF in the web app. The browser PUT goes to S3, and the network tab shows 200.
2. `Parsed_pdfs/JSON/<student>.json` appears, then rows appear in Supabase `gradeant.assignment_grading`.
3. The student corrects, the teacher presses **Start grading**, and the roster shows *AI graded* (or *Queued for review* for a rewritten answer).
4. Publish, and the student sees the grade.
5. Note the cold-start time once (the first request after 15+ idle minutes).
6. Send one message on `/contact` and one on `/request-a-pilot`: both arrive in `CONTACT_INBOX` (§3b).

## Rollback
- Class codes only: see §7b (one switch).
- Set `deployment: aws` in `config/app.yaml`.
- Point the web build back with the next Netlify deploy, or use the AWS-hosted web app.
- Set the grader's `DatabaseProvider=dynamodb`.
- The two stores aren't synchronised (no migration): after a rollback the app shows the DynamoDB data again, and whatever was created in Supabase stays only there.
