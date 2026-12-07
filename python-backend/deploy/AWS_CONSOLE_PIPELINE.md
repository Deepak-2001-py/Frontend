# Grading pipeline on AWS Lambda: console setup, step by step (free-tier hybrid)

Deploy the two pipeline workers by hand in the AWS console. Do the **grader first**, then the
**jsonifier**. Each part ends with a test, so you know it works before you move on.

Region for everything: **eu-north-1 (Stockholm)**. Check the region picker (top right) on every
page.

```
student uploads PDF ──► Render /uploadpdf ──► presigned PUT ──► S3 assignmentgrader
                                                                   …/original_pdf/<student>.pdf
                                                                          │ S3 event (.pdf)
                                                                          ▼
                                                              SQS jsonifier queue
                                                                          ▼
                                     Gemini ◄──────────────── Lambda gradeant-jsonifier
                                                                          │ writes
                                                                          ▼
                                                     …/Parsed_pdfs/JSON/<student>.json
                                                                          │ S3 event (.json)
                                                                          ▼
teacher presses "Start grading" ─► Render ─► SQS Grader ◄─────────────────┘
                                                 ▼
                     Gemini ◄────────── Lambda gradeant-grader ──► Supabase gradeant.assignment_grading
                                                                          ▼
                                                               web app (Netlify) shows grades
```

No API Gateway route and no upload Lambda are needed. Render checks logins, hands out the
upload links and sends the "Start grading" messages.

---

## 0. Before you start

Have these ready:

| Item | Where to get it |
|---|---|
| The built zips | `python-backend/dist/` (run `python build.py --verify` in `python-backend/` if you changed code since 19 Nov) |
| AWS account ID (12 digits) | Console top right → your name |
| Gemini API key | Google AI Studio → API keys. Use a **paid-tier** key: free-tier prompts may be used for training. |
| Supabase service_role key | Supabase → `gradeant-eu` → Project Settings → API Keys → **service_role** (secret) |
| Supabase URL | `https://dlbjcqrnnbyguewgwntz.supabase.co` |
| Names of the OLD pipeline Lambdas | Lambda → Functions (probably `grader_lambda` and `excute_jsonifier`) |
| Name of the OLD jsonifier queue | S3 → `assignmentgrader` → Properties → Event notifications: the queue that gets `.pdf` files |

Files you will upload:

| File | Size | Becomes |
|---|---|---|
| `layer-gradeant-pipeline-deps.zip` | ≈ 52 MB | Layer: Gemini SDK, PyMuPDF, boto3, PyYAML |
| `layer-gradeant-python-common.zip` | ≈ 40 KB | Layer: shared GradeAnt code, prompts, `config/app.yaml` |
| `gradeant-grader.zip` | ≈ 4 KB | Function `gradeant-grader` |
| `gradeant-jsonifier.zip` | ≈ 1 KB | Function `gradeant-jsonifier` |

Everything is built for **Python 3.13 on arm64**. Pick exactly that everywhere, or the function
fails with `ImportError` / `Runtime.ImportModuleError`.

The teacher-side files the pipeline reads must already be in S3 (the same layout the old
pipeline used):

| File | Read by |
|---|---|
| `Data_warehouse/teachers/QP_Rubric/<aid>__<qp>/QP_pdfs/<qp>.pdf` | jsonifier |
| `…/QP_Rubric/<aid>__<qp>/QP_schemas/QP_schemas_answers/<qp>_schema_answer.txt` | jsonifier |
| `<base>/QP_schemas/QP_schemas_json/<qp>_schema.json` | grader (required) |
| `<base>/rubric_jsons/<qp>_rubric.json` | grader: written by the app when the teacher **approves** the rubric (`"source": "approved"`, under both bases); any other rubric file is ignored (Part F) |
| `…/QPRubricWithAnswers/<aid>__<qp>/solution_pdfs/<aid>_<qp>_answer.pdf` | jsonifier: the answer key, read into model answers (Part F) |

`<base>` is `teachers/QPRubricWithAnswers/<aid>__<qp>` when
`solution_pdfs/<aid>_<qp>_answer.pdf` exists there. Otherwise it is `teachers/QP_Rubric/<aid>__<qp>`.
The question-paper schema is written under both, so the choice no longer matters.

---

## Part A: shared layers (once, used by both functions)

### A1. Put the big layer in S3
The console only accepts direct zip uploads up to 50 MB.

1. **S3 → Buckets → `assignmentgrader` → Create folder** `lambda-layers` (outside
   `Data_warehouse/`, so it triggers nothing).
2. Open it → **Upload** → `layer-gradeant-pipeline-deps.zip` → **Upload**.
3. Click the uploaded file and copy its **Object URL**
   (`https://assignmentgrader.s3.eu-north-1.amazonaws.com/lambda-layers/layer-gradeant-pipeline-deps.zip`).

### A2. Create the two layers
**Lambda → Layers (left menu) → Create layer**, twice:

| Field | Layer 1 | Layer 2 |
|---|---|---|
| Name | `gradeant-pipeline-deps` | `gradeant-python-common` |
| Upload | **Upload a file from Amazon S3** → paste the URL from A1 | **Upload a .zip file** → `layer-gradeant-python-common.zip` |
| Compatible architectures | **arm64** | **arm64** |
| Compatible runtimes | **Python 3.13** | **Python 3.13** |

Click **Create** each time. Each gets **version 1**.

---

## Part B: the GRADER

### B1. Get the `Grader` queue ready
**SQS → Queues → `Grader`**

1. **Copy the ARN and the URL** from the Details box. You need them in B4 and B9.
2. **Dead-letter queue:** if there isn't one yet, **Create queue** → Standard → name
   `Grader-dlq` → Message retention **14 days** → Create.
3. Back on `Grader` → **Edit**:
   - **Visibility timeout: 5400 seconds** (90 min, which is 6 × the 15-minute Lambda timeout).
     AWS refuses the trigger in B7 if this is below 900.
   - **Message retention period: 4 days** (the default is fine).
   - **Dead-letter queue** section → **Enabled** → choose `Grader-dlq` → **Maximum receives: 3**.
   - **Encryption:** SSE-SQS (Amazon SQS key) is fine. If it uses a **customer KMS key**, S3
     can't publish to it without a KMS key policy. Switch it to SSE-SQS.
   - **Save**.

### B2. Create the function
**Lambda → Functions → Create function → Author from scratch**

| Field | Value |
|---|---|
| Function name | `gradeant-grader` |
| Runtime | **Python 3.13** |
| Architecture | **arm64** |
| Permissions | **Create a new role with basic Lambda permissions** (adds CloudWatch Logs) |

**Create function**, then:

1. **Code** tab → **Upload from → .zip file** → `gradeant-grader.zip` → Save.
2. **Code** tab → scroll to **Runtime settings → Edit** → Handler **`grader.lambda_handler`** → Save.
3. **Code** tab → bottom → **Layers → Add a layer → Custom layers**:
   - first `gradeant-pipeline-deps`, version 1 → Add
   - then `gradeant-python-common`, version 1 → Add
   
   Keep this order: deps first, common second.

### B3. General configuration and environment
**Configuration → General configuration → Edit**: Memory **1024 MB**, Ephemeral storage
**512 MB**, Timeout **15 min 0 sec** → Save.

**Configuration → Environment variables → Edit → Add**:

| Key | Value |
|---|---|
| `APP_ENV` | `production` |
| `AWS_DATA_REGION` | `eu-north-1` |
| `PIPELINE_BUCKET` | `assignmentgrader` |
| `PIPELINE_ROOT` | `Data_warehouse` |
| `GEMINI_API_KEY` | your Gemini key |
| `GEMINI_MODEL` | `gemini-3.5-flash` |
| `DATABASE_PROVIDER` | `supabase` |
| `SUPABASE_URL` | `https://dlbjcqrnnbyguewgwntz.supabase.co` |
| `SUPABASE_SERVICE_ROLE_KEY` | the service_role key |
| `GRADE_ON_UPLOAD` | `false` (rows wait for the teacher's **Start grading**) or `true` (grade as soon as a sheet is read) |
| `GRADER_MAX_WORKERS` | `4` (parallel Gemini calls per student) |

Save. Lambda encrypts these at rest. Only people with Lambda console access can read them.

> Optional: put the Gemini key in Secrets Manager (about $0.40/month) and set
> `GEMINI_API_KEY_ARN` instead of `GEMINI_API_KEY`. The role then also needs
> `secretsmanager:GetSecretValue` on that secret. The same works for `SUPABASE_SERVICE_ROLE_KEY_ARN`.

### B4. Permissions (IAM role)
**Configuration → Permissions → click the role name** (opens IAM) → **Add permissions → Create
inline policy → JSON**. Replace `ACCOUNT_ID`, then paste:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Sid": "PipelineFiles",
      "Effect": "Allow", "Action": ["s3:GetObject", "s3:PutObject"],
      "Resource": "arn:aws:s3:::assignmentgrader/Data_warehouse/*" },
    { "Sid": "MissingFileIs404Not403",
      "Effect": "Allow", "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::assignmentgrader",
      "Condition": { "StringLike": { "s3:prefix": "Data_warehouse/*" } } },
    { "Sid": "ReadGraderQueue",
      "Effect": "Allow",
      "Action": ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes", "sqs:ChangeMessageVisibility"],
      "Resource": "arn:aws:sqs:eu-north-1:ACCOUNT_ID:Grader" }
  ]
}
```

**Next** → name `gradeant-grader-pipeline` → **Create policy**. Leave the
`AWSLambdaBasicExecutionRole-…` policy that was already there.

### B5. Log retention
**CloudWatch → Log groups**. The group `/aws/lambda/gradeant-grader` appears after the first run.
If it isn't there yet, **Create log group** with that exact name. Then **Actions → Edit retention
setting → 14 days**. Logs never contain answer text.

### B6. Test the grader before connecting anything
**Test** tab → **Create new event** → paste each event → **Test**:

**Test 1: code and layers load** (event name `empty`):
```json
{ "Records": [] }
```
Expect: `{"batchItemFailures": []}`. If you get `Runtime.ImportModuleError`, the runtime,
architecture or layer order is wrong (B2).

**Test 2: bucket setting** (event name `skip-file`):
```json
{ "Records": [ { "messageId": "t2",
  "body": "{\"Records\":[{\"s3\":{\"bucket\":{\"name\":\"assignmentgrader\"},\"object\":{\"key\":\"Data_warehouse/test/readme.txt\"}}}]}" } ] }
```
Expect: `{"batchItemFailures": []}` and a log line `grader: skipped (not a parsed answer sheet)`.
If it says `Event from unexpected bucket`, fix `PIPELINE_BUCKET`.

**Test 3: Supabase connection** (event name `supabase`):
```json
{ "assignment_id": "deploy-test", "qp_id": "deploy-test", "student_id": "nobody" }
```
Expect an **error**: `PipelineInputError: No answer rows for student nobody on
deploy-test/deploy-test`. That error is the correct result: Supabase answered and found nothing.
Other results:
- `401` / `Invalid API key`: wrong `SUPABASE_SERVICE_ROLE_KEY`
- `404` / `PGRST106` / schema error: Supabase → Project Settings → API → Exposed schemas must include `gradeant`
- timeout: wrong `SUPABASE_URL`

### B7. Move the queue trigger from the old grader to the new one
Two functions must never read the same queue: they would compete for messages.

1. **Lambda → old grader (`grader_lambda`) → Configuration → Triggers** → tick the SQS
   `Grader` trigger → **Edit** → untick **Activate trigger** → Save. (Or **Delete** it.
   Disabling keeps the rollback one click away.)
2. **Lambda → `gradeant-grader` → Add trigger → SQS**:

| Field | Value |
|---|---|
| SQS queue | `Grader` |
| Activate trigger | ✔ |
| Batch size | **1** |
| Batch window | 0 |
| Maximum concurrency | **5** (caps parallel graders and so Gemini rate and cost) |
| Report batch item failures | ✔ **required**: the code reports failed messages one by one |

**Add**. The trigger shows **Enabled** after a few seconds.

### B8. S3 → Grader notification (parsed answer sheets)
**S3 → `assignmentgrader` → Properties → Event notifications.**

If a notification already sends parsed `.json` files to `Grader` (from the old pipeline), keep it
and check it matches below. Otherwise **Create event notification**:

| Field | Value |
|---|---|
| Name | `parsed-json-to-grader` |
| Prefix | `Data_warehouse/students/assignments/` |
| Suffix | `.json` |
| Event types | **All object create events** |
| Destination | **SQS queue** → `Grader` |

If the save fails with *"Unable to validate the following destination configurations"*, the
queue doesn't allow S3 to send to it. Go to **SQS → `Grader` → Access policy → Edit** and add this
statement inside `"Statement": [ … ]` (replace `ACCOUNT_ID`):

```json
{ "Sid": "S3SendsParsedSheets",
  "Effect": "Allow",
  "Principal": { "Service": "s3.amazonaws.com" },
  "Action": "sqs:SendMessage",
  "Resource": "arn:aws:sqs:eu-north-1:ACCOUNT_ID:Grader",
  "Condition": {
    "ArnLike": { "aws:SourceArn": "arn:aws:s3:::assignmentgrader" },
    "StringEquals": { "aws:SourceAccount": "ACCOUNT_ID" } } }
```

Save, then create the notification again. S3 sends one `s3:TestEvent` to the queue, and the
grader acknowledges and skips it.

### B9. Connect Render (the "Start grading" button)
1. **IAM → Users → `gradeant-render`** (create it per `backend/deploy/FREE_TIER_HYBRID.md` §3 if it
   doesn't exist yet). Its policy must include:
   ```json
   { "Effect": "Allow", "Action": "sqs:SendMessage",
     "Resource": "arn:aws:sqs:eu-north-1:ACCOUNT_ID:Grader" }
   ```
2. **Render → `gradeant-api` → Environment**. These must be set:
   - `GRADING_QUEUE_URL` = the `Grader` queue **URL** from B1 (not the ARN)
   - `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` = the `gradeant-render` key
   - `AWS_DATA_REGION` = `eu-north-1`

   Save. Render redeploys by itself.

### B10. Test the grader end to end
You need one assignment whose teacher files exist in S3 (§0) and one parsed sheet.

1. **Parsed sheet → rows.** Upload a parsed answer JSON (for example one the old pipeline made) to
   `Data_warehouse/students/assignments/<aid>__<qp>/Parsed_pdfs/JSON/<student_id>.json`.
   Within about 30 s, **CloudWatch → `/aws/lambda/gradeant-grader`** shows
   `grader: answer sheet processed`, and **Supabase → Table Editor → `gradeant.assignment_grading`**
   has that student's rows: ungraded with `GRADE_ON_UPLOAD=false`, graded with a `summary` row
   with `true`.
2. **Start grading → grades.** In https://gradeant.netlify.app, the student submits their
   corrections, then the teacher presses **Start grading**. The log shows `grader: regraded` and
   the roster shows *AI graded*, or *Queued for review* for a rewritten answer.
3. **No failures:** no `grader: message failed` lines, **SQS → `Grader-dlq`** shows 0 messages
   available.

A repeated message for the same sheet logs `skipped (answers already graded/corrected)` and
never overwrites a student's corrections or a teacher's edits.

---

## Part C: the JSONIFIER

### C1. Get the jsonifier queue ready
**SQS → Queues → the old jsonifier queue** (found in §0). If there isn't one, **Create queue** →
Standard → name `Jsonifier`.

Then, as in B1:
1. Copy its **ARN**.
2. Create `Jsonifier-dlq` (Standard, 14 days retention).
3. **Edit** the queue: **Visibility timeout 5400 s**, **Dead-letter queue** → `Jsonifier-dlq`,
   **Maximum receives 3**, SSE-SQS encryption → Save.

Below, `JSONIFIER_QUEUE` stands for that queue's name.

### C2. Create the function
**Lambda → Create function → Author from scratch**: name `gradeant-jsonifier`, **Python 3.13**,
**arm64**, *Create a new role with basic Lambda permissions* → Create. Then:

1. **Upload from → .zip file** → `gradeant-jsonifier.zip` → Save.
2. **Runtime settings → Edit** → Handler **`jsonifier.lambda_handler`** → Save.
3. **Layers → Add a layer**: `gradeant-pipeline-deps` v1, then `gradeant-python-common` v1.

### C3. General configuration and environment
**General configuration → Edit**: Memory **2048 MB** (PyMuPDF and the PDF in memory), Ephemeral
storage **512 MB**, Timeout **15 min** → Save.

**Environment variables:**

| Key | Value |
|---|---|
| `APP_ENV` | `production` |
| `AWS_DATA_REGION` | `eu-north-1` |
| `PIPELINE_BUCKET` | `assignmentgrader` |
| `PIPELINE_ROOT` | `Data_warehouse` |
| `GEMINI_API_KEY` | your Gemini key |
| `GEMINI_MODEL` | `gemini-3.5-flash` |
| `DATABASE_PROVIDER` | `supabase` |
| `SUPABASE_URL` | `https://dlbjcqrnnbyguewgwntz.supabase.co` |
| `SUPABASE_SERVICE_ROLE_KEY` | the service_role key from §0 |
| `QP_PARSE_MAX_ATTEMPTS` | `2` (keep it below the queue's **Maximum receives 3**) |

The jsonifier writes to the database only when it reads a **question paper** or an **answer key**:
it stores the questions (or model answers) on the assignment through the functions in
`backend/sql/004_qp_parse.sql` and `006_solution_parse.sql`, which the service_role key may call and
nothing else on `gradeant.assignments` (`005`, `007`). Hybrid is
Supabase only: never set `DATABASE_PROVIDER=dynamodb` here.

### C4. Permissions
Role → **Create inline policy → JSON** (replace `ACCOUNT_ID` and `JSONIFIER_QUEUE`), name
`gradeant-jsonifier-pipeline`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Sid": "PipelineFiles",
      "Effect": "Allow", "Action": ["s3:GetObject", "s3:PutObject"],
      "Resource": "arn:aws:s3:::assignmentgrader/Data_warehouse/*" },
    { "Sid": "MissingFileIs404Not403",
      "Effect": "Allow", "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::assignmentgrader",
      "Condition": { "StringLike": { "s3:prefix": "Data_warehouse/*" } } },
    { "Sid": "ReadJsonifierQueue",
      "Effect": "Allow",
      "Action": ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes", "sqs:ChangeMessageVisibility"],
      "Resource": "arn:aws:sqs:eu-north-1:ACCOUNT_ID:JSONIFIER_QUEUE" }
  ]
}
```

Set log retention on `/aws/lambda/gradeant-jsonifier` to 14 days, as in B5.

Reading question papers needs nothing more: `QP_pdfs/` and `QP_schemas/` are inside
`Data_warehouse/*`, and Supabase is reached over HTTPS.

### C5. Test before connecting
- `{ "Records": [] }` → `{"batchItemFailures": []}`
- the `skip-file` event from B6 → log line `jsonifier: skipped (not a student answer sheet)`
- question paper (only after Supabase has `004`/`005`, E1, and **before** the C7 question-paper
  notification exists): upload any small PDF to
  `Data_warehouse/teachers/QP_Rubric/nope__nope/QP_pdfs/nope.pdf`, then a test event with one
  record whose `body` is `{"type":"parse_qp","assignment_id":"nope","qp_id":"nope"}` →
  `jsonifier: skipped (question paper missing)` and `{"batchItemFailures": []}`. That line
  proves S3 **and** Supabase work (no assignment `nope` exists, so nothing is changed). Without
  the file it stops earlier at `skipped (question paper PDF is gone)`. Delete the test PDF after.

### C6. Move the queue trigger
1. Old jsonifier (`excute_jsonifier`) → Configuration → Triggers → its SQS trigger → **Edit →
   untick Activate trigger** → Save.
2. `gradeant-jsonifier` → **Add trigger → SQS** → `JSONIFIER_QUEUE`, batch size **1**, batch
   window 0, maximum concurrency **5**, ✔ **Report batch item failures** → Add.

### C7. S3 → jsonifier notification (uploaded PDFs)
**S3 → `assignmentgrader` → Properties → Event notifications.** Keep the existing `.pdf` one if
it matches. Otherwise create:

| Field | Value |
|---|---|
| Name | `answer-pdf-to-jsonifier` |
| Prefix | `Data_warehouse/students/assignments/` |
| Suffix | `.pdf` |
| Event types | All object create events |
| Destination | SQS queue → `JSONIFIER_QUEUE` |

The same validation error and fix apply as in B8, with the jsonifier queue ARN and Sid
`S3SendsAnswerPdfs`.

Then create a **second** one for the teachers' question papers (QP parse on upload):

| Field | Value |
|---|---|
| Name | `qp-pdf-to-jsonifier` |
| Prefix | `Data_warehouse/teachers/QP_Rubric/` |
| Suffix | `.pdf` |
| Event types | All object create events |
| Destination | SQS queue → `JSONIFIER_QUEUE` |

The queue's access policy from above already covers it if its statement is scoped to the bucket
ARN (the usual case). If it is scoped to a prefix, add a matching statement for this one.

Since Part F there is a **third** one, `solution-pdf-to-jsonifier` (prefix
`Data_warehouse/teachers/QPRubricWithAnswers/`, suffix `.pdf`), and the old `QP_rubric` Lambda has
none. None of the notifications overlap: student `.pdf`, teacher question-paper `.pdf` (`QP_Rubric/`),
answer-key `.pdf` (`QPRubricWithAnswers/`), and `.json` for the grader. The jsonifier's own `.txt` and schema files trigger nothing.

### C8. Connect the browser upload (Render + bucket CORS)
1. `gradeant-render` user policy: `s3:PutObject` on
   `arn:aws:s3:::assignmentgrader/Data_warehouse/students/assignments/*/original_pdf/*` (plus the
   teacher folders, see `backend/deploy/render-iam-policy.json`).
2. **S3 → `assignmentgrader` → Permissions → Cross-origin resource sharing (CORS) → Edit**:
   ```json
   [ { "AllowedOrigins": ["https://gradeant.netlify.app"],
       "AllowedMethods": ["PUT"],
       "AllowedHeaders": ["content-type"],
       "MaxAgeSeconds": 3000 } ]
   ```
   If profile photos use this bucket too, add `"GET"` to `AllowedMethods`.
3. Keep **Block all public access: On**. Uploads go through one-time presigned links.
4. Render env: `UPLOAD_LAYOUT=pipeline`, `UPLOAD_BUCKET=assignmentgrader`,
   `PIPELINE_BUCKET=assignmentgrader`, `PIPELINE_ROOT=Data_warehouse`.

### C9. Test the whole pipeline end to end
1. On https://gradeant.netlify.app a **student uploads** an answer-sheet PDF for an assignment
   whose teacher files exist.
2. S3 shows `…/<aid>__<qp>/original_pdf/<student>.pdf`.
3. `/aws/lambda/gradeant-jsonifier` logs `jsonifier: answer sheet parsed`. This takes 1 to 3 minutes
   for a few pages. Then `Parsed_pdfs/JSON/<student>.json` appears.
4. That file triggers the grader within seconds. Continue with B10 step 1 onwards.
5. Both dead-letter queues stay at 0.

If the browser shows a **CORS error** on upload, the origin in C8.2 doesn't match the site
address exactly (no trailing `/`).

---

## Part E: question papers read on upload (update, Dec 2026)

Do this on the **already running** deployment, in this order. Each step says why its place
matters. **Don't push / merge the code to the branch Render and Netlify deploy from until E7 and
E8.1 are done:** they redeploy on push, and before then *Confirm* can't write the schema files
(AccessDenied) and new uploads would wait on "reading…" for a worker that isn't connected yet. Plan: `python-backend/QP_PARSE_PLAN.md`. Cost: no new Lambda, queue, layer or secret;
one Gemini Flash call per uploaded question paper.

### E1. Supabase: the two parse functions (first: the new worker calls them)
In `backend/`, with `SUPABASE_DB_URL` = Supabase → Connect → **Session pooler** URI:
```
npm run sql:apply
```
It applies only files it hasn't applied before (`004_qp_parse.sql`, `005_qp_parse_access.sql`);
add `--dry-run` first to see the list.
Without the CLI: Supabase → **SQL Editor** → paste `004`, Run, then `005`, Run.

Check in the SQL Editor:
```sql
select gradeant.assignment_qp_parse_begin('nope','nope','x','t');   -- {"result": "missing"}
```

### E2. Build (already done 3 Dec 2026)
`python build.py --verify` in `python-backend/` → `dist/`. The **deps layer is unchanged**
(`google-genai==3.4.0`, same pin as deployed): don't re-upload `layer-gradeant-pipeline-deps.zip`.

### E3. New shared-code layer version (before the function code that imports it)
**Lambda → Layers → `gradeant-python-common` → Create version** → upload
`dist/layer-gradeant-python-common.zip` (≈ 50 KB), arm64, Python 3.13.
Then **both** `gradeant-jsonifier` and `gradeant-grader` → **Layers → Edit** →
`gradeant-python-common` → the new version → Save. (The grader doesn't use the new code, but
both on one version keeps updates simple.)

### E4. Jsonifier code
`gradeant-jsonifier` → **Code → Upload from → .zip file** → `dist/gradeant-jsonifier.zip` → Save.

### E5. Jsonifier environment
Add the four new rows from C3: `DATABASE_PROVIDER=supabase`, `SUPABASE_URL`,
`SUPABASE_SERVICE_ROLE_KEY`, `QP_PARSE_MAX_ATTEMPTS=2`. Check `APP_ENV=production` and
`AWS_DATA_REGION=eu-north-1` are there. Timeout stays 15 min, memory 2048 MB.

### E6. Test the worker before connecting S3
Run the third test in C5 (test PDF under `nope__nope`, then the `parse_qp` event for `nope`).
It must log `skipped (question paper missing)`. Any `message failed` means E1 or E5 is wrong (see
the `detail` in the log line): fix it before E7. Delete the test PDF afterwards (before E7, so it
never triggers a parse).

### E7. S3 → jsonifier for question papers
Create `qp-pdf-to-jsonifier` as in C7. From now on every question-paper upload is read
automatically.

### E8. Render: re-parse button and schema writes
1. **IAM → Users → `gradeant-render` → its policy → Edit (JSON)**: add the three new statements
   from `backend/deploy/render-iam-policy.json` (replace `PIPELINE_BUCKET`, `ACCOUNT_ID`,
   `JSONIFIER_QUEUE_NAME`):
   - `QuestionPaperSchemaFiles`: `s3:PutObject` on `…/QP_Rubric/*/QP_schemas/*` and
     `…/QPRubricWithAnswers/*/QP_schemas/*` (confirming questions writes the schema the
     grader reads)
   - `ReparseChecksTheQuestionPaperExists` (renamed `ReparseChecksThePdfExists` in Part F, which
     adds the answer keys): `s3:GetObject` on `…/QP_Rubric/*/QP_pdfs/*`
     (**Try again** checks the PDF is there before sending)
   - `ReparseThroughTheJsonifierQueue`: `sqs:SendMessage` on the jsonifier queue
2. **Render → `gradeant-api` → Environment**: `QP_PARSE_DRIVER=sqs`,
   `QP_PARSE_QUEUE_URL` = the jsonifier queue **URL** (not the ARN). Save; Render redeploys.
3. Now push / merge the code: Render (API) and Netlify (web) redeploy from the same commit, so
   the Review step shows the new states. If `QP_PARSE_QUEUE_URL` is still empty, the API starts
   anyway and only hides **Try again**.

### E9. Re-read the live assignment `A-578776feb0`
Either click **Try again** on its Review step, or from `python-backend/` with AWS credentials
that can list/read the bucket and send to the queue:
```
python tools/reparse_qp.py --assignment A-578776feb0 --bucket assignmentgrader                  # dry run
python tools/reparse_qp.py --assignment A-578776feb0 --bucket assignmentgrader --send --queue-url <jsonifier queue URL>
```
The tool refuses migrated assignments (`ass_123`, `ASG01`, `assignment_3`, `assignments_4`):
they keep their questions from the grading rows.

### E10. Test end to end
1. CloudWatch `/aws/lambda/gradeant-jsonifier`: `jsonifier: question paper parsed`
   with `questions=N`. S3 has `<qp>_schema_answer.txt` under `QP_Rubric/…/QP_schemas/QP_schemas_answers/`
   and `<qp>_schema.json` under **both** `QP_Rubric/` and `QPRubricWithAnswers/`.
2. Supabase → `gradeant.assignments` → that row: `qp_status = qp_parsed`, `questions` filled.
3. On the site: create an assignment → upload a question paper → the Review step shows the
   questions within about a minute → fill any missing marks → **Confirm** → a student uploads an
   answer sheet → it is graded.
4. `Jsonifier-dlq` stays at 0. Optional: CloudWatch Logs metric filter on
   `"question paper parse failed"` → alarm (free).

### E11. Rollback
- **Fast, no deploy:** delete or disable `qp-pdf-to-jsonifier`, set Render
  `QP_PARSE_DRIVER=log`. New assignments go back to getting questions from grading rows.
- **Code:** re-select the previous `gradeant-python-common` version on both functions and
  upload the previous jsonifier zip; redeploy the previous Render / Netlify deploy. The stored
  questions are ignored by old code and the SQL functions are additive: no data cleanup.

## Part F: answer keys read on upload (update, Dec 2026)

The teacher's answer key (standard method) is read into model answers, matched to the paper's
questions, reviewed and approved by the teacher, and the grader uses **only the approved rubric**
(`rubric_jsons/<qp>_rubric.json` with `"source": "approved"`). The old `QP_rubric` Lambda and its
auto rubric are retired. Plan: `python-backend/SOLUTION_PARSE_PLAN.md`. Cost: no new Lambda,
queue, layer or secret; one Gemini Flash call per uploaded key.

Live function names: the guide says `gradeant-grader` / `gradeant-jsonifier`; in this account they
are **`Grader_hybrid`** and **`Grader_jsonifier`** (role `Grader_hybrid-role-ua6wmw0a`).

**Order matters, and it is not the order of Part E.** Render goes **before** the Lambdas:

- new Render + old Lambdas works: the old grader reads the approved rubric file like any rubric file,
  and still finds model answers on the rows;
- new Lambdas + old Render does not: the new grader grades on upload only with an approved file,
  which the old Render never writes, so new sheets would wait for "Start grading".

So: SQL → Render (IAM, then push) → Lambdas → test → switch S3 → stuck assignments → end to end.
Do F4 to F8 in one sitting: between the push and F8, a key uploaded on the site shows "Reading…"
until it times out (15 min), because nothing reads it yet.

### F0. Look first (read-only, 5 minutes)
1. **S3 → `assignmentgrader` → Properties → Event notifications.** Write down every row: name,
   prefix, suffix, **event types**, destination. Or with the CLI:
   `aws s3api get-bucket-notification-configuration --bucket assignmentgrader`.
   - Is there a row for the old `QP_rubric` Lambda on `QP_Rubric/` and one on `QPRubricWithAnswers/`?
   - Does `qp-pdf-to-jsonifier` exist, and are its event types **All object create events**
     (`s3:ObjectCreated:*`)? S3 refuses two notifications whose prefix/suffix **and** event types
     overlap, so if both the old Lambda and `qp-pdf-to-jsonifier` are listed for `QP_Rubric/…pdf`,
     one of them must be on a narrower event type (e.g. only `Post` or `Copy`). A presigned
     browser upload is a **`Put`**, so only the config holding `Put` sees it. **This is the likely
     reason a re-upload didn't reach the new worker in E9.** F8 fixes it.
2. **`Grader_hybrid` → Configuration → Environment variables:** note `GRADE_ON_UPLOAD`
   (missing = `true`). With `true`, a sheet is graded on upload only once the teacher has approved
   the rubric; before that it is stored and graded by "Start grading" (decision O7).
3. **`GEMINI_MODEL`** on both functions should be **`gemini-3.5-flash`** (the old default
   `gemini-3.5-flash-preview` answered 404). The code defaults (`llm.py`, `backend/src/config/index.js`,
   `render.yaml`, `config/app.yaml`, the templates) say `gemini-3.5-flash` since 7 Dec (decision O8).

### F1. Supabase: the two answer-key functions (first: the new worker calls them)
In `backend/`, with `SUPABASE_DB_URL` = Supabase → Connect → **Session pooler** URI:
```
npm run sql:apply -- --dry-run      # lists 006_solution_parse.sql, 007_solution_parse_access.sql
npm run sql:apply
```
Without the CLI: Supabase → **SQL Editor** → paste `backend/sql/006_solution_parse.sql`, Run, then
`007_solution_parse_access.sql`, Run.

Check in the SQL Editor:
```sql
select gradeant.assignment_solution_parse_begin('nope','nope','x','t');   -- {"result": "missing"}
```

### F2. The model name, everywhere
`GEMINI_MODEL` = `gemini-3.5-flash` on **`Grader_hybrid`**, **`Grader_jsonifier`** and **Render**
(`gradeant-api` → Environment). Test it before anything else with the C5 question-paper event: a
404 from Gemini shows as `message failed … NotFound` in the log.

### F3. Build
`python build.py --verify` in `python-backend/` → `dist/`. The **deps layer is unchanged**
(`google-genai==3.4.0`): don't re-upload `layer-gradeant-pipeline-deps.zip`.

### F4. Render: permissions, then push
1. **IAM → Users → `gradeant-render` → its policy → Edit (JSON)**, from
   `backend/deploy/render-iam-policy.json` (replace `PIPELINE_BUCKET`):
   - **add** `ApprovedRubricFiles`: `s3:PutObject` on `…/QP_Rubric/*/rubric_jsons/*` and
     `…/QPRubricWithAnswers/*/rubric_jsons/*` (approving the rubric writes the grader's file;
     **without it Approve fails with 502**)
   - **replace** `ReparseChecksTheQuestionPaperExists` with `ReparseChecksThePdfExists`:
     `s3:GetObject` on `…/QP_Rubric/*/QP_pdfs/*` **and** `…/QPRubricWithAnswers/*/solution_pdfs/*`
     (the key's **Try again** checks the PDF is there)
2. Render env: nothing new (`QP_PARSE_DRIVER=sqs` and `QP_PARSE_QUEUE_URL` from E8 also carry the
   key's re-read messages).
3. **Push / merge** the code: Render (API) and Netlify (web) redeploy from the same commit.
   (grade-ant.com needs the merge to `main`; ask before merging.)

### F5. New shared-code layer version
**Lambda → Layers → `gradeant-python-common` → Create version** → upload
`dist/layer-gradeant-python-common.zip`, arm64, Python 3.13. Then **both** `Grader_jsonifier` and
`Grader_hybrid` → **Layers → Edit** → the new version → Save. (The new prompts, answer-key code and
the grader's approved-rubric rule are in this layer.)

### F6. Function code
- `Grader_jsonifier` → **Code → Upload from → .zip file** → `dist/gradeant-jsonifier.zip` → Save.
- `Grader_hybrid` → **Code → Upload from → .zip file** → `dist/gradeant-grader.zip` → Save.

No environment change beyond F2.

### F7. Test before connecting S3
1. Upload any small PDF to
   `Data_warehouse/teachers/QPRubricWithAnswers/nope__nope/solution_pdfs/nope_nope_answer.pdf`.
2. `Grader_jsonifier` → **Test** with the event `J7 parse-solution` from `LAMBDA_TEST_EVENTS.md`
   (body `{"type":"parse_solution","assignment_id":"nope","qp_id":"nope"}`) →
   log `jsonifier: skipped (answer key missing)` and `{"batchItemFailures": []}`. That proves S3
   **and** Supabase (`006`/`007`) work; nothing is changed (no assignment `nope`).
   `message failed` → read the `detail`: usually F1 not run, or the service key.
3. Delete the test PDF (before F8, so it never triggers a read).
4. `Grader_hybrid`: the B6 tests still pass.

### F8. S3 switch (in this order)
**S3 → `assignmentgrader` → Properties → Event notifications:**
1. **Delete** the old `QP_rubric` Lambda's notification for `QPRubricWithAnswers/` `.pdf`.
2. **Delete** the old `QP_rubric` Lambda's notification for `QP_Rubric/` `.pdf`.
3. Create (or fix) `qp-pdf-to-jsonifier`: prefix `Data_warehouse/teachers/QP_Rubric/`, suffix `.pdf`,
   **All object create events**, destination SQS → the jsonifier queue.
4. Create `solution-pdf-to-jsonifier`:

   | Field | Value |
   |---|---|
   | Name | `solution-pdf-to-jsonifier` |
   | Prefix | `Data_warehouse/teachers/QPRubricWithAnswers/` |
   | Suffix | `.pdf` |
   | Event types | All object create events |
   | Destination | SQS queue → the jsonifier queue |

The jsonifier queue's access policy already covers these if its statement is scoped to the bucket
ARN (C7). **Keep the old `QP_rubric` function itself** (rollback); after two quiet weeks it can
be deleted (decision O10).

### F9. The two stuck assignments (`A-7b5cba8732`, `A-75245bd640`)
1. Supabase → SQL Editor → paste `python-backend/tools/stuck_assignments.sql` → Run (read-only).
2. `stored_questions = 0` → read the paper first:
   `python tools/reparse_qp.py --assignment <id> --bucket assignmentgrader --send --queue-url <jsonifier queue URL>`
3. Read the key (dry run first: it also **lists** what the old Lambda left behind, for deleting by
   hand in S3):
   ```
   python tools/reparse_qp.py --assignment <id> --bucket assignmentgrader --solution
   python tools/reparse_qp.py --assignment <id> --bucket assignmentgrader --solution --send --queue-url <jsonifier queue URL>
   ```
   Or simply re-upload the key on the site (Solution step).
4. The teacher opens the assignment → Review step → checks the model answers → **Approve**.
5. Only if `graded_without_model_answers > 0` and those students should be graded against the key
   (decision O9):
   ```
   python tools/regrade.py --assignment <id> --bucket assignmentgrader --all-graded                 # dry run
   python tools/regrade.py --assignment <id> --bucket assignmentgrader --all-graded --send --queue-url <Grader queue URL>
   ```
   It needs `DATABASE_PROVIDER=supabase`, `SUPABASE_URL` and the service key in the environment
   (to read the grading rows). Students whose marks a teacher edited are skipped. If grades were
   published, publish again so students see the new marks.

### F10. Test end to end
1. On the site: create an assignment → question paper → confirm questions → **Standard solution**
   → upload a key → the Review step shows "Reading your answer key…", then the matched answers
   within about a minute (`/aws/lambda/Grader_jsonifier`: `jsonifier: answer key parsed answers=N matched=M`).
2. Edit an answer → **Approve**. S3 has `rubric_jsons/<qp>_rubric.json` under **both**
   `QP_Rubric/` and `QPRubricWithAnswers/` with `"source": "approved"`.
3. A student uploads an answer sheet → corrects it → **Start grading** → `Grader_hybrid` logs
   `grader: regraded`; Supabase summary row has `answer_with = standard_answer`.
4. Upload a key for the wrong paper on a test assignment → the Review step says none of its answers
   match (`no_match`), with **Try again** and **Upload a different PDF**.
5. `Jsonifier-dlq` / `Grader-dlq` (if created) stay at 0. Optional: a Logs metric filter on
   `"solution parse failed"` → alarm.

### F11. Rollback
- **Fast, no deploy:** delete `solution-pdf-to-jsonifier` (keys are stored but no longer read);
  Render `QP_PARSE_DRIVER=log` hides **Try again**. Re-adding the old Lambda's notifications is
  possible but **not recommended**: it brings back the wrong ids and the auto rubric.
- **Lambdas:** re-select the previous `gradeant-python-common` version on both functions and upload
  the previous `gradeant-jsonifier.zip` / `gradeant-grader.zip`. The previous grader reads the
  approved rubric files fine (as a normal rubric). The prompts are in the layer, so this also
  restores the old prompt wording.
- **Render / Netlify:** redeploy the previous deploy (one click each). `model_answers` and
  `solution_*` fields are ignored by old code; SQL `006`/`007` are additive (drop the two functions
  only if you want).

---

## Part G: long answer sheets are read in full (2026-12-08)

**Why:** a 5-7 page answer sheet came back with about one page of text (PDF 889 KB → transcript
2.4 KB → 2 answers). The whole PDF went to the model in one call with a 5,120-token output limit,
and `gemini-3.5-flash` spends part of that limit on thinking; the cut-off reply was used as if it were
complete. Questions that were never transcribed can't get marks.

**Now (code in the shared layer only):** every page is read on its own model call (4 at a time) with a
32,768-token limit; sorting into questions and the JSON step get 65,536. A reply that still hits the
limit, or a page the model can't read (and that has no text layer), **fails the sheet** instead of
being stored half-read. Blank pages are marked, not dropped. The log shows counts only: pages,
characters and tokens per page, and which question slots came back empty (`jsonifier: answers found`).
No answer text is ever logged. The grader and the question-paper / answer-key readers share the same
guard: a cut-off model reply is never used.

### G1. Make a failed sheet retry, then land somewhere visible (do this first)
1. **SQS → Create queue** → Standard → name `ParserJsonfier-dlq` → Create.
2. **SQS → `ParserJsonfier` → Edit**: **Visibility timeout 5400 s**; **Dead-letter queue: Enabled** →
   `ParserJsonfier-dlq`, **Maximum receives 3** → Save.
3. **Lambda → `Grader_jsonifier` → Configuration → Triggers** → the `ParserJsonfier` trigger → **Edit** →
   tick **Report batch item failures** → Save. (Without it a failed sheet is deleted, never retried.)
   Keep **Batch size 1**.

### G2. New shared-code layer version
**Lambda → Layers → `grader-python-common` → Create version** → upload
`python-backend/dist/layer-gradeant-python-common.zip`, arm64, Python 3.13. Then **both**
`Grader_jsonifier` and `Grader_hybrid` → **Layers → Edit** → `grader-python-common` the new version → Save.
No function zip, environment or database change. (Rebuilt 2026-12-08: the same new version also has
the grader's blank-answer rule, an empty answer gets 0 marks without a model call. One upload covers both.)

### G3. Check
- `Grader_jsonifier` → **Test** `{"Records": []}` → `{"batchItemFailures": []}`.
- Upload a multi-page answer sheet, then in `/aws/lambda/Grader_jsonifier` look for
  `jsonifier: transcribed` with `"pages": N` equal to the PDF's pages and a non-zero `chars` for each
  written page, then `jsonifier: answers found` (`answered` / `slots`, `empty` lists the question
  labels with no answer).
- A `message failed` with `hit the ... token limit` means a single page was too long even for 32,768
  tokens (very unlikely): tell the developer; nothing half-read was stored.

### G4. Sheets read before this fix
Their stored answers may be incomplete. To read one again: delete its
`Parsed_pdfs/JSON/<student>.json` (the reader skips sheets that already have one), then send its
`original_pdf/<student>.pdf` key to `ParserJsonfier` (S3 → the PDF → copy it onto itself, or the
`J` test events in `LAMBDA_TEST_EVENTS.md`). The grader then stores the new answers; check the student's
correction page before grading.
**But:** the grader never rewrites a student's rows once they were corrected by the student, edited by a
teacher or graded (log `grader: skipped (answers already corrected)`). For such a sheet the old rows
must be cleared first, which also drops the student's saved corrections: a deliberate, per-student
decision — ask the developer for the exact SQL, and tell the student to review again.

### G5. Rollback
`Grader_jsonifier` and `Grader_hybrid` → **Layers → Edit** → `grader-python-common` version 3.

## Part D: monitoring (recommended, free tier)

1. **SNS → Topics → Create topic** (Standard) `gradeant-alerts` → **Create subscription** →
   Email → your address → confirm the email.
2. **CloudWatch → Alarms → Create alarm**, three times:
   - Lambda → By function name → `gradeant-grader` → **Errors**, Sum, 5 min, ≥ 5 → notify
     `gradeant-alerts`
   - the same for `gradeant-jsonifier`
   - SQS → `Grader-dlq` and `Jsonifier-dlq` → **ApproximateNumberOfMessagesVisible**, Max, ≥ 1 → notify

Ten alarms are free. To retry a dead-lettered message after fixing the cause: **SQS → the DLQ
→ Start DLQ redrive** → back to the source queue.

## Common errors

| Symptom (CloudWatch log) | Cause | Fix |
|---|---|---|
| `Runtime.ImportModuleError` | wrong runtime/arch, missing layer, wrong handler | Python 3.13 + arm64, deps layer first, handler name |
| `Event from unexpected bucket` | `PIPELINE_BUCKET` doesn't match | set `assignmentgrader` |
| `PIPELINE_BUCKET is not set` | env var missing | B3 / C3 |
| `AccessDenied` on S3 | inline policy missing or wrong prefix | B4 / C4 |
| `Question-paper schema not found` / `Question-paper PDF not found` | teacher files missing for that assignment | upload them to the §0 paths |
| `LLMError` / `429` | Gemini key wrong or rate-limited | check key and tier; lower Maximum concurrency |
| `Task timed out after 900 seconds` | very long PDF | jsonifier memory → 3008 MB (more CPU) |
| Messages pile up, nothing in logs | trigger disabled, or old Lambda still attached | B7 / C6 |

## Cost (MVP, about 50 students × 5 assignments a month)
Lambda, SQS, S3 requests and CloudWatch all stay inside the AWS free tier. S3 storage of a few GB
is about $0.05 to $0.15. **Gemini Flash is the main cost**, roughly a few cents per answer sheet
(read + grade), so about $5 to $15 a month at that volume.

## Updating later
1. `python build.py --verify` in `python-backend/`.
2. **Function code only:** function → Code → Upload from .zip → the new `gradeant-*.zip`.
3. **Shared code or prompts:** Layers → `gradeant-python-common` → **Create version** → upload the
   new zip. Then, on **both** functions: Layers → Edit → choose the new version.
4. **Dependencies:** the same for `gradeant-pipeline-deps`, through S3 (A1).

## Rollback
1. Disable the two new SQS triggers (`gradeant-grader`, `gradeant-jsonifier`).
2. Re-activate the old Lambdas' triggers.

The old Lambdas write to DynamoDB, so the grades they produce won't show in the hybrid web app,
which reads Supabase.
